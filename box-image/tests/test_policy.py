"""The supervisor's job policy (v3 O4; Fly path spec v2.1, 2.8): the control plane's job list, AV_COMMUNITY_JOBS, from
the host env to a root-owned file the overlay reads, never to Hermes's environment. What it does turns on AV_SLEEP_MODE
(the six rows of the table, README: Job policy). Run directly, not as root: the file's owner is then this user; in the
image it is root, which the overlay's reader insists on (that check needs a built image)."""
import importlib.util
import json
import os
import re
import signal
from pathlib import Path

import pytest

BOX = Path(__file__).resolve().parents[1]
REPO = BOX.parent
POLICY_TS = REPO / "skills/index-network/scripts/post-village-policy.ts"
#: The overlay's sleep switch: install/sleep_switch.ts where it exists, else install/config.ts (where it lived before).
SWITCH_TS = next(p for p in (REPO / "install/sleep_switch.ts", REPO / "install/config.ts") if p.exists())

_spec = importlib.util.spec_from_file_location("av_box_world_policy", Path(__file__).with_name("box_world.py"))
bw = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(bw)

FAST = {"AV_BOX_STOP_GRACE_S": "0.5", "AV_BOX_APPROVALD_STOP_GRACE_S": "0.4"}
#: A list the tests use, and a malformed one carrying a mark that must never reach a line, a child or a file.
JOBS = "zzz_pairs,daily_digest,welcome_seed"
MARK = "Mark-Value-7731"
MALFORMED = [
    "daily_digest,no_such_job",  # an unknown key
    "daily_digest,daily_digest",  # a repeat
    "daily_digest, zzz_pairs",  # a space
    "daily_digest ",  # a trailing space
    " ",  # a space alone (not empty)
    ",daily_digest",  # a leading comma: an empty item
    "daily_digest,",  # a trailing comma
    "daily_digest,,zzz_pairs",  # a doubled comma
    ",",
    "Daily_digest",  # a capital
    "DAILY_DIGEST",
    "daily-digest",  # another character
    "daily_digest;zzz_pairs",
    "daily_digest\nzzz_pairs",
    f"daily_digest,{MARK}",
]
OFF = [{}, {"AV_SLEEP_MODE": ""}, {"AV_SLEEP_MODE": "0"}, {"AV_SLEEP_MODE": "off"}, {"AV_SLEEP_MODE": "enabled"}]
ON = [{"AV_SLEEP_MODE": "1"}, {"AV_SLEEP_MODE": "true"}, {"AV_SLEEP_MODE": " On "}, {"AV_SLEEP_MODE": "YES\n"}]


def load():
    spec = importlib.util.spec_from_file_location("av_test_box_supervisor_policy", BOX / "supervisor.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture()
def sup():
    return load()


def body(keys):
    return json.dumps({"version": 1, "enabled": keys}) + "\n"


# --- held equal to the overlay ------------------------------------------------------------------------------------

def test_the_keys_are_the_overlays_post_village_keys_in_its_order(sup):
    text = POLICY_TS.read_text()
    found = re.findall(r"^export const POST_VILLAGE_KEYS = \[([^\]]*)\] as const;$", text, re.M)
    assert len(found) == 1
    assert tuple(re.findall(r'"([^"]*)"', found[0])) == sup.POLICY_KEYS
    assert len(sup.POLICY_KEYS) == 9
    # The overlay's shape, read from its parser: two keys, version 1 and the list of enabled keys.
    assert "export type PostVillagePolicy = { version: 1; enabled: PostVillageKey[] };" in text
    assert "Object.keys(record).length !== 2 || record.version !== 1 || !Array.isArray(record.enabled)" in text


def test_the_sleep_switch_is_the_overlays(sup):
    """The overlay's switch file: TRUTHY, and sleepModeOn reading AV_SLEEP_MODE trimmed and lowercased."""
    text = SWITCH_TS.read_text()
    truthy = re.findall(r"^(?:export )?const TRUTHY = new Set\(\[([^\]]*)\]\);$", text, re.M)
    assert len(truthy) == 1
    assert tuple(re.findall(r'"([^"]*)"', truthy[0])) == sup.TRUTHY
    assert 'export const SLEEP_MODE_ENV = "AV_SLEEP_MODE";' in text and sup.SLEEP_MODE_VAR == "AV_SLEEP_MODE"
    fn = text[text.index("export function sleepModeOn("):]
    fn = fn[:fn.index("\n}\n")]
    assert 'return TRUTHY.has((raw ?? "").trim().toLowerCase());' in fn


@pytest.mark.parametrize("value, on", [
    ("1", True), ("true", True), ("yes", True), ("on", True), ("TRUE", True), (" On ", True), ("\tyes\n", True),
    ("\u00a0on\u3000", True), ("\ufeff1", True),  # JavaScript's trim() takes these
    ("", False), ("0", False), ("false", False), ("off", False), ("sleep", False), ("enabled", False), ("o n", False),
    ("\x1c1", False), ("\x851", False),  # Python's strip() would take these; trim() does not
])
def test_sleep_mode_on_reads_as_the_overlay_reads(sup, value, on):
    assert sup.sleep_mode_on({"AV_SLEEP_MODE": value}) is on
    assert sup.sleep_mode_on({}) is False


def test_the_job_list_never_reaches_hermes(sup):
    names = sup.named_list()
    assert "AV_COMMUNITY_JOBS" not in names and sup.JOBS_VAR == "AV_COMMUNITY_JOBS"
    assert sup.child_env({"AV_COMMUNITY_JOBS": JOBS, "PATH": "/bin"}, names) == {"PATH": "/bin"}
    assert str(sup.POLICY_FILE) == "/opt/av-box/post-village-policy.json"


# --- the table, unit by unit ----------------------------------------------------------------------------------------

def test_the_exact_bytes_of_two_cases(sup, tmp_path):
    """Pinned: the body the overlay's parser takes (parsePostVillagePolicy: version 1, the enabled keys)."""
    path = tmp_path / "policy.json"
    old = os.umask(0o077)
    try:
        assert sup.write_policy({"AV_SLEEP_MODE": "1", "AV_COMMUNITY_JOBS": "zzz_pairs,daily_digest"}, path)
        assert path.read_bytes() == b'{"version": 1, "enabled": ["daily_digest", "zzz_pairs"]}\n'
        assert oct(path.stat().st_mode & 0o777) == "0o644"
        assert sup.write_policy({"AV_SLEEP_MODE": "1"}, path)
        assert path.read_bytes() == b'{"version": 1, "enabled": []}\n'
    finally:
        os.umask(old)
    assert [p.name for p in tmp_path.iterdir()] == ["policy.json"]  # no temp file left


@pytest.mark.parametrize("on", ON)
def test_row_1_on_and_a_valid_list_writes_those_keys_in_order(sup, tmp_path, on):
    path = tmp_path / "policy.json"
    written = sup.write_policy({**on, "AV_COMMUNITY_JOBS": JOBS}, path)
    assert written == path.read_text() == body(["daily_digest", "zzz_pairs", "welcome_seed"])
    every = ",".join(reversed(sup.POLICY_KEYS))
    assert sup.write_policy({**on, "AV_COMMUNITY_JOBS": every}, path) == body(list(sup.POLICY_KEYS))
    assert sup.write_policy({**on, "AV_COMMUNITY_JOBS": "pending_alert"}, path) == body(["pending_alert"])


@pytest.mark.parametrize("on", ON)
@pytest.mark.parametrize("jobs", [None, ""])
def test_row_2_on_and_no_list_writes_an_empty_enabled_list(sup, tmp_path, on, jobs):
    path = tmp_path / "policy.json"
    env = dict(on) if jobs is None else {**on, "AV_COMMUNITY_JOBS": jobs}
    assert sup.write_policy(env, path) == path.read_text() == body([])


@pytest.mark.parametrize("jobs", MALFORMED)
def test_row_3_on_and_a_malformed_list_is_refused_and_writes_nothing(sup, tmp_path, capsys, jobs):
    path = tmp_path / "policy.json"
    with pytest.raises(ValueError) as err:
        sup.write_policy({"AV_SLEEP_MODE": "1", "AV_COMMUNITY_JOBS": jobs}, path)
    assert "AV_COMMUNITY_JOBS" in str(err.value)
    for item in jobs.split(","):
        assert item.strip() == "" or item not in str(err.value)  # names, never the value
    assert MARK not in str(err.value) and "daily" not in str(err.value).lower()
    assert list(tmp_path.iterdir()) == []
    assert capsys.readouterr().err == ""


@pytest.mark.parametrize("off", OFF)
@pytest.mark.parametrize("jobs", [None, ""])
def test_row_4_off_and_no_list_writes_nothing_and_touches_nothing(sup, tmp_path, capsys, off, jobs):
    path = tmp_path / "policy.json"
    env = dict(off) if jobs is None else {**off, "AV_COMMUNITY_JOBS": jobs}
    assert sup.write_policy(env, path) is None
    assert list(tmp_path.iterdir()) == []
    path.write_text("an earlier start's file\n")  # left as it is: today's behaviour touches nothing
    before = os.stat(path)
    assert sup.write_policy(env, path) is None
    assert path.read_text() == "an earlier start's file\n" and os.stat(path).st_mtime_ns == before.st_mtime_ns
    assert capsys.readouterr().err == ""


@pytest.mark.parametrize("off", OFF)
@pytest.mark.parametrize("jobs", MALFORMED)
def test_row_5_off_and_a_malformed_list_is_ignored_with_one_line_and_no_value(sup, tmp_path, capsys, off, jobs):
    path = tmp_path / "policy.json"
    assert sup.write_policy({**off, "AV_COMMUNITY_JOBS": jobs}, path) is None
    assert list(tmp_path.iterdir()) == []
    err = capsys.readouterr().err
    lines = err.splitlines()
    assert len(lines) == 1 and "AV_COMMUNITY_JOBS" in lines[0] and lines[0].startswith("[supervisor] ")
    assert MARK not in err and "daily" not in err.lower() and "zzz" not in err


@pytest.mark.parametrize("off", OFF)
def test_row_6_off_and_a_valid_list_writes_the_file(sup, tmp_path, off):
    path = tmp_path / "policy.json"
    assert sup.write_policy({**off, "AV_COMMUNITY_JOBS": JOBS}, path) == path.read_text()
    assert path.read_text() == body(["daily_digest", "zzz_pairs", "welcome_seed"])


def test_a_refusal_leaves_a_file_from_an_earlier_start_as_it_was(sup, tmp_path):
    path = tmp_path / "policy.json"
    written = sup.write_policy({"AV_SLEEP_MODE": "1", "AV_COMMUNITY_JOBS": JOBS}, path)
    before = os.stat(path)
    for jobs in MALFORMED:
        with pytest.raises(ValueError):
            sup.write_policy({"AV_SLEEP_MODE": "1", "AV_COMMUNITY_JOBS": jobs}, path)
    assert path.read_text() == written and os.stat(path).st_ino == before.st_ino
    assert [p.name for p in tmp_path.iterdir()] == ["policy.json"]


def test_a_rewrite_replaces_the_file_whole(sup, tmp_path):
    path = tmp_path / "policy.json"
    sup.write_policy({"AV_SLEEP_MODE": "1", "AV_COMMUNITY_JOBS": JOBS}, path)
    sup.write_policy({"AV_SLEEP_MODE": "1"}, path)
    assert path.read_text() == body([])


def test_a_rewrite_is_a_whole_temp_file_renamed_over_the_old_one(sup, tmp_path, monkeypatch):
    """A reader (the overlay, at any moment of a start) sees the old file whole or the new file whole, never none and
    never a part: the new body is complete in a temp file beside it before one rename puts it in place. The old file
    is not written in place (its inode keeps the old bytes) and is never removed first."""
    path = tmp_path / "policy.json"
    sup.write_policy({"AV_SLEEP_MODE": "1", "AV_COMMUNITY_JOBS": JOBS}, path)
    old_body, new_body = path.read_text(), body([])
    old_inode = path.stat().st_ino
    kept = open(path)  # the old file, held open across the rewrite
    seen = []
    real_replace = sup.os.replace

    def replace(src, dst):
        # The moment of the rename: the target is still there, whole and old; the temp file is whole and new.
        seen.append((Path(dst).read_text(), Path(src).read_text(), Path(src).name, Path(dst).stat().st_ino))
        return real_replace(src, dst)

    monkeypatch.setattr(sup.os, "replace", replace)
    sup.write_policy({"AV_SLEEP_MODE": "1"}, path)
    assert seen == [(old_body, new_body, ".policy.json.tmp", old_inode)]
    assert path.read_text() == new_body and path.stat().st_ino != old_inode
    assert kept.read() == old_body  # never written in place
    kept.close()
    assert sorted(p.name for p in tmp_path.iterdir()) == ["policy.json"]  # no temp file left


def test_a_link_at_the_temp_name_is_not_followed(sup, tmp_path):
    """The temp name is removed and made afresh with O_EXCL and O_NOFOLLOW: a link there never takes the write."""
    path = tmp_path / "policy.json"
    target = tmp_path / "elsewhere"
    target.write_text("untouched\n")
    (tmp_path / ".policy.json.tmp").symlink_to(target)
    sup.write_policy({"AV_SLEEP_MODE": "1", "AV_COMMUNITY_JOBS": JOBS}, path)
    assert target.read_text() == "untouched\n" and path.read_text() == body(["daily_digest", "zzz_pairs", "welcome_seed"])


# --- the table, end to end through the supervisor in the stand-in box ------------------------------------------------

pytestmark_e2e = pytest.mark.skipif(os.geteuid() == 0, reason="written for an unprivileged run: the fake users are this uid")


@pytest.fixture()
def world(tmp_path):
    w = bw.World(tmp_path)
    yield w
    w.cleanup()


def run_up(world, env):
    """Start the box with `env`, wait for the gateway, stop it: (exit code, stdout, stderr)."""
    world.provision()
    world.start(env_extra={**FAST, **env})
    world.wait_event("gateway start")
    world.signal(signal.SIGTERM)
    return world.finish()


def child_names(world):
    gateway = json.loads((world.stubs / "gateway.1.json").read_text())
    approvald = json.loads((world.stubs / "approvald.json").read_text())
    return gateway, approvald


def mark_as_secret(world, *values):
    """The stub gateway reports any of these values found in its environment."""
    cfg = json.loads((world.stubs / "world.json").read_text())
    cfg["secrets"] = [*cfg["secrets"], *values]
    (world.stubs / "world.json").write_text(json.dumps(cfg))


@pytestmark_e2e
def test_e2e_row_1_on_and_a_list_writes_the_file_and_the_box_starts(world):
    mark_as_secret(world, JOBS)
    code, out, err = run_up(world, {"AV_SLEEP_MODE": "1", "AV_COMMUNITY_JOBS": JOBS})
    assert code == 128 + signal.SIGTERM, err
    assert world.policy_file.read_bytes() == b'{"version": 1, "enabled": ["daily_digest", "zzz_pairs", "welcome_seed"]}\n'
    assert oct(world.policy_file.stat().st_mode & 0o777) == "0o644"
    gateway, approvald = child_names(world)
    assert "AV_COMMUNITY_JOBS" not in gateway["names"] and "AV_COMMUNITY_JOBS" not in approvald["names"]
    assert gateway["secret_values"] == []
    assert JOBS not in err and JOBS not in out and "AV_COMMUNITY_JOBS" not in err


@pytestmark_e2e
@pytest.mark.parametrize("jobs", [None, ""])
def test_e2e_row_2_on_and_no_list_writes_an_empty_list_and_the_box_starts(world, jobs):
    env = {"AV_SLEEP_MODE": "1"} if jobs is None else {"AV_SLEEP_MODE": "1", "AV_COMMUNITY_JOBS": jobs}
    code, _out, err = run_up(world, env)
    assert code == 128 + signal.SIGTERM, err
    assert world.policy_file.read_bytes() == b'{"version": 1, "enabled": []}\n'


@pytestmark_e2e
@pytest.mark.parametrize("jobs", [f"daily_digest,{MARK}", "daily_digest,daily_digest", "daily_digest, zzz_pairs",
                                  "daily_digest,", "Daily_digest"])
def test_e2e_row_3_on_and_a_malformed_list_exits_78_starts_nothing_writes_nothing(world, jobs):
    world.provision()
    code, out, err = world.run(env_extra={**FAST, "AV_SLEEP_MODE": "1", "AV_COMMUNITY_JOBS": jobs})
    assert code == 78, err
    refusals = [line for line in err.splitlines() if "refused to start" in line]
    assert len(refusals) == 1 and "AV_COMMUNITY_JOBS" in refusals[0]
    assert MARK not in err and "daily" not in err.lower() and MARK not in out
    assert world.approvald_starts() == 0 and world.gateway_starts() == 0 and "started" not in err
    assert not world.policy_file.exists() and not world.socket_dir.exists()


@pytestmark_e2e
def test_e2e_row_3_leaves_a_file_from_an_earlier_start_as_it_was(world):
    world.policy_file.write_text(body(["daily_digest"]))
    before = os.stat(world.policy_file)
    world.provision()
    code, _out, err = world.run(env_extra={**FAST, "AV_SLEEP_MODE": "1", "AV_COMMUNITY_JOBS": f"x,{MARK}"})
    assert code == 78, err
    assert world.policy_file.read_text() == body(["daily_digest"])
    assert os.stat(world.policy_file).st_ino == before.st_ino
    assert world.approvald_starts() == 0 and world.gateway_starts() == 0


@pytestmark_e2e
@pytest.mark.parametrize("env", [{}, {"AV_COMMUNITY_JOBS": ""}, {"AV_SLEEP_MODE": "0"},
                                 {"AV_SLEEP_MODE": "", "AV_COMMUNITY_JOBS": ""}])
def test_e2e_row_4_off_and_no_list_writes_nothing_and_the_box_starts_as_today(world, env):
    code, _out, err = run_up(world, env)
    assert code == 128 + signal.SIGTERM, err
    assert not world.policy_file.exists()
    assert "AV_COMMUNITY_JOBS" not in err and [p.name for p in world.root.glob("*policy*")] == []


@pytestmark_e2e
@pytest.mark.parametrize("off", [{}, {"AV_SLEEP_MODE": "off"}])
def test_e2e_row_5_off_and_a_malformed_list_starts_the_box_with_one_line_and_no_value(world, off):
    jobs = f"daily_digest,{MARK}"
    mark_as_secret(world, jobs, MARK)
    code, out, err = run_up(world, {**off, "AV_COMMUNITY_JOBS": jobs})
    assert code == 128 + signal.SIGTERM, err
    assert world.gateway_starts() == 1 and world.approvald_starts() == 1
    assert not world.policy_file.exists()
    assert len([line for line in err.splitlines() if "AV_COMMUNITY_JOBS" in line]) == 1
    assert MARK not in err and MARK not in out and "daily" not in err.lower()
    gateway, approvald = child_names(world)
    assert gateway["secret_values"] == []
    assert "AV_COMMUNITY_JOBS" not in gateway["names"] and "AV_COMMUNITY_JOBS" not in approvald["names"]
    assert MARK not in (world.stubs / "gateway.1.json").read_text() + (world.stubs / "approvald.json").read_text()


@pytestmark_e2e
def test_e2e_row_6_off_and_a_valid_list_writes_the_file(world):
    code, _out, err = run_up(world, {"AV_COMMUNITY_JOBS": "welcome_seed,daily_digest"})
    assert code == 128 + signal.SIGTERM, err
    assert world.policy_file.read_bytes() == b'{"version": 1, "enabled": ["daily_digest", "welcome_seed"]}\n'


@pytestmark_e2e
def test_e2e_the_policy_is_written_once_a_sigusr1_does_not_write_it_again(world):
    """A one-time check: the file is written before HOLD, and a recheck runs only the ready check."""
    world.provision()
    world.installed_ref.unlink()
    world.start(env_extra={**FAST, "AV_SLEEP_MODE": "1", "AV_COMMUNITY_JOBS": JOBS})
    world.wait_err("av-box: hold reason=install-ref-missing")
    assert world.policy_file.exists()
    world.policy_file.unlink()
    world.write_installed_ref()
    world.signal(signal.SIGUSR1)
    world.wait_event("gateway start")
    assert not world.policy_file.exists()
    world.signal(signal.SIGTERM)
    code, _out, err = world.finish()
    assert code == 128 + signal.SIGTERM, err


@pytestmark_e2e
def test_e2e_the_policy_is_written_after_the_community_and_a_community_refusal_writes_neither(world):
    world.provision()
    code, _out, err = world.run(env_extra={**FAST, "AV_SLEEP_MODE": "1", "AV_COMMUNITY_JOBS": JOBS,
                                           "AV_COMMUNITY_SHARE_LABEL": ""})
    assert code == 78, err
    assert not world.policy_file.exists() and not world.community_file.exists()


@pytestmark_e2e
def test_e2e_the_job_list_is_read_from_the_host_env_only(world):
    """The agent's own .env (under HERMES_HOME, in its home) is never read for either name."""
    world.provision()
    (world.home / ".env").write_text("AV_SLEEP_MODE=1\nAV_COMMUNITY_JOBS=daily_digest\n")
    code, _out, err = run_up(world, {"HERMES_HOME": str(world.home)})
    assert code == 128 + signal.SIGTERM, err
    assert not world.policy_file.exists()

