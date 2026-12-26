"""The supervisor's community record (v3 O2a): the control plane's audience id and sharing label, from the host env to
a root-owned file the plugins read, never to Hermes's environment. Run directly, not as root (the file's owner is then
this user; in the image it is root, and the readers insist on root)."""
import importlib.util
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

BOX = Path(__file__).resolve().parents[1]
REPO = BOX.parent
VECTORS = json.loads((REPO / "skills/index-network/scripts/tests/community-audience-vectors.json").read_text())
MOX = {"AV_COMMUNITY_AUDIENCE_ID": "agentvillage/mox2026", "AV_COMMUNITY_SHARE_LABEL": "Mox 2026"}


def load(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


@pytest.fixture()
def sup():
    return load(BOX / "supervisor.py", "av_test_box_supervisor")


@pytest.fixture()
def reader():
    """memory_signal_gate.py's community_audience, one of the readers (the copies are one code)."""
    return load(REPO / "skills/index-network/scripts/memory_signal_gate.py", "av_test_box_reader")


def test_the_path_and_names_are_the_readers_and_never_reach_hermes(sup, reader):
    assert str(sup.COMMUNITY_FILE) == reader.COMMUNITY_FILE == "/opt/av-box/community.json"
    assert sup.AUDIENCE_ID_SHAPE.pattern == reader.AUDIENCE_ID_SHAPE.pattern
    assert sup.SHARE_LABEL_SHAPE.pattern == reader.SHARE_LABEL_SHAPE.pattern
    names = sup.named_list()
    assert sup.AUDIENCE_VAR not in names and sup.LABEL_VAR not in names
    assert sup.child_env({**MOX, "PATH": "/bin"}, names) == {"PATH": "/bin"}


def test_a_mox_record_is_written_whole_and_the_readers_take_it(sup, reader, tmp_path, monkeypatch):
    path = tmp_path / "community.json"
    old = os.umask(0o077)
    try:
        body = sup.write_community(MOX, path)
    finally:
        os.umask(old)
    assert json.loads(path.read_text()) == {"version": 1, "audience_id": "agentvillage/mox2026", "share_label": "Mox 2026"}
    assert path.read_text() == body and oct(path.stat().st_mode & 0o777) == "0o644"
    assert [p.name for p in tmp_path.iterdir()] == ["community.json"]  # no temp file left
    monkeypatch.setattr(reader, "COMMUNITY_FILE", str(path))
    monkeypatch.setattr(reader, "COMMUNITY_FILE_OWNER", os.getuid())
    assert reader.community_audience() == ("agentvillage/mox2026", "Mox 2026")


@pytest.mark.parametrize("env", [{}, {"AV_COMMUNITY_AUDIENCE_ID": "", "AV_COMMUNITY_SHARE_LABEL": ""}])
def test_no_community_named_is_refused_and_a_file_left_from_before_stays(sup, tmp_path, env):
    """Review S2 on ov#647: an image box with no community named never runs as India (what no file reads as). The
    refusal changes nothing on disk: removing the old file would make it read as India too."""
    path = tmp_path / "community.json"
    body = sup.write_community(MOX, path)
    with pytest.raises(ValueError) as err:
        sup.write_community(env, path)
    assert path.read_text() == body
    assert "AV_COMMUNITY_AUDIENCE_ID" in str(err.value) and "mox" not in str(err.value).lower()
    with pytest.raises(ValueError):
        sup.write_community(env, tmp_path / "none.json")
    assert not (tmp_path / "none.json").exists()


def test_a_rewrite_replaces_the_file(sup, tmp_path):
    path = tmp_path / "community.json"
    sup.write_community(MOX, path)
    sup.write_community({**MOX, "AV_COMMUNITY_SHARE_LABEL": "Mox SF"}, path)
    assert json.loads(path.read_text())["share_label"] == "Mox SF"


@pytest.mark.parametrize("env", [
    {"AV_COMMUNITY_AUDIENCE_ID": "agentvillage/mox2026"},
    {"AV_COMMUNITY_SHARE_LABEL": "Mox 2026"},
    {**MOX, "AV_COMMUNITY_AUDIENCE_ID": "agentvillage/private"},
    {**MOX, "AV_COMMUNITY_SHARE_LABEL": "Private"},
    {**MOX, "AV_COMMUNITY_AUDIENCE_ID": "agentvillage/mox-2026"},
    {**MOX, "AV_COMMUNITY_AUDIENCE_ID": " agentvillage/mox2026"},
    {**MOX, "AV_COMMUNITY_SHARE_LABEL": "Mox (SF)"},
    {**MOX, "AV_COMMUNITY_SHARE_LABEL": "you"},
])
def test_a_half_set_or_misshapen_pair_is_refused_and_writes_nothing(sup, tmp_path, env):
    path = tmp_path / "community.json"
    with pytest.raises(ValueError) as err:
        sup.write_community(env, path)
    assert not path.exists()
    assert "mox" not in str(err.value).lower()  # names, never values


def test_every_label_and_id_the_readers_take_the_writer_takes(sup, tmp_path):
    """The writer refuses nothing the readers accept and writes nothing they refuse (the shared cases)."""
    for case in VECTORS["cases"]:
        if not isinstance(case["want"], list):
            continue
        audience, label = case["want"]
        assert sup.write_community({sup.AUDIENCE_VAR: audience, sup.LABEL_VAR: label}, tmp_path / "c.json")


@pytest.mark.skipif(os.geteuid() == 0, reason="the supervisor refuses an empty AV_BOX_USER as root")
@pytest.mark.parametrize("named", [{}, {"AV_COMMUNITY_AUDIENCE_ID": "", "AV_COMMUNITY_SHARE_LABEL": ""}])
def test_no_community_named_stops_the_box_with_exit_78_and_starts_nothing(tmp_path, named):
    """Run as the image runs it (the script itself): neither name set, exit 78 before any command starts."""
    child = tmp_path / "child.py"
    child.write_text("import pathlib\npathlib.Path(__file__).with_name('ran').write_text('up')\n")
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "AV_BOX_USER": "", **named}
    done = subprocess.run([sys.executable, str(BOX / "supervisor.py"), sys.executable, str(child)], env=env,
                          capture_output=True, text=True, timeout=30)
    assert done.returncode == 78, done.stderr
    assert "refused to start" in done.stderr and "AV_COMMUNITY_AUDIENCE_ID" in done.stderr
    assert "started" not in done.stderr and not (tmp_path / "ran").exists()


@pytest.mark.skipif(os.geteuid() == 0, reason="the supervisor refuses an empty AV_BOX_USER as root")
def test_a_misshapen_pair_stops_the_box_with_exit_78(tmp_path):
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "AV_BOX_USER": "", "AV_COMMUNITY_AUDIENCE_ID": "agentvillage/x"}
    done = subprocess.run([sys.executable, str(BOX / "supervisor.py"), "/usr/bin/true"], env=env,
                          capture_output=True, text=True, timeout=30)
    assert done.returncode == 78
    assert "AV_COMMUNITY_SHARE_LABEL" in done.stderr and "refused to start" in done.stderr


def test_the_image_makes_the_folder_root_s_and_closed_to_hermes():
    text = (BOX / "Dockerfile").read_text()
    # B2: the build's first RUN makes it (the pins and build scripts are copied in just before), and makes sure of
    # root's ownership and 0755 even where a COPY made the folder first.
    made = text.index("install -d -o root -g root -m 0755 /opt/av-box /opt/av-box/build;")
    assert made < text.index("chmod 0755 /opt/av-box /opt/av-box/build;")
    assert made < text.index("COPY --chown=root:root --chmod=0755 box-image/supervisor.py /opt/av-box/supervisor.py")
    assert text.index("USER root") < made
