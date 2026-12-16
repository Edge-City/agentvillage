"""The box image's build scripts, run here on test values and fake trees: check_pins.py, image_hygiene.py,
check_approval_help.py, write_approval_wrapper.py and check_approval_md_lock.py. The Dockerfile runs each as root under /usr/bin/python3 -I; here they run as this user,
with image_hygiene's ROOT and OWNER_UID pointed at a folder and a uid of the test's own.

Token-shaped strings below are built from pieces at run time: this file is in the overlay tree the image carries,
which the hygiene step sweeps, so its source must not look like a token itself.
"""
import importlib.util
import json
import os
import shutil
import stat
import subprocess
import sys
from pathlib import Path

import pytest

BOX = Path(__file__).resolve().parents[1]
PINS = BOX / "pins.env"


def _load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


check_pins = _load("box_check_pins_scripts", BOX / "check_pins.py")
hygiene = _load("box_image_hygiene_scripts", BOX / "image_hygiene.py")
helpcheck = _load("box_check_approval_help", BOX / "check_approval_help.py")
lockcheck = _load("box_check_approval_md_lock_scripts", BOX / "check_approval_md_lock.py")
APPROVAL_LOCK = BOX / "approval-md" / "package-lock.json"


# ---- check_pins.py --------------------------------------------------------------------------------------------------

def with_value(name, value, text=None):
    """The repo's pins text with `name`'s value replaced (a test value; the real file is never changed)."""
    text = PINS.read_text() if text is None else text
    lines = [f"{name}={value}" if line.startswith(name + "=") else line for line in text.split("\n")]
    return "\n".join(lines)


def run_check(tmp_path, text, *extra):
    path = tmp_path / "pins.env"
    path.write_text(text, newline="")
    proc = subprocess.run([sys.executable, "-I", str(BOX / "check_pins.py"), str(path), *extra],
                          capture_output=True, text=True, timeout=30)
    return proc.returncode, proc.stdout.strip(), proc.stderr


@pytest.mark.parametrize("name", sorted(check_pins.SHAPES))
def test_a_pin_left_pending_stops_the_build(tmp_path, name):
    code, word, err = run_check(tmp_path, with_value(name, "PENDING"))
    assert (code, word) == (1, "pins=pending")
    assert name in err


@pytest.mark.parametrize("name", sorted(check_pins.SHAPES))
def test_an_empty_or_missing_pin_stops_the_build(tmp_path, name):
    assert run_check(tmp_path, with_value(name, ""))[:2] == (1, "pins=empty")
    text = "\n".join(line for line in PINS.read_text().split("\n") if not line.startswith(name + "="))
    assert run_check(tmp_path, text)[:2] == (1, "pins=missing")


@pytest.mark.parametrize("name, value", [
    ("BUN_VERSION", "latest"), ("BUN_VERSION", "1.1.9"), ("BUN_VERSION", "1.4"),
    ("BUN_SHA256", "36368FAE" + "0" * 56), ("BUN_SHA256", "0" * 63),
    ("NODE_VERSION", "18.20.0"), ("NODE_VERSION", "v22.1.0"), ("NODE_SHA256", "g" * 64),
    ("APPROVAL_MD_VERSION", "0.4"), ("APPROVAL_MD_VERSION", "latest"),
    ("APPROVAL_MD_INTEGRITY", "sha256-abc="), ("APPROVAL_MD_INTEGRITY", "sha512-" + "A" * 85 + "=="),
    ("CP_COMMIT", "78bcebec"), ("APPROVALD_LAUNCHER_SHA256", "0" * 65), ("SHELL_HOOKS_PATCH_SHA256", "x"),
    ("APPROVAL_MD_LOCK_SHA256", "0" * 63), ("APPROVAL_MD_LOCK_SHA256", "sha256-" + "0" * 64),
    ("HERMES_VERSION", "v2026.9.20"), ("HERMES_VERSION", "2026.9.24"), ("HERMES_VERSION", "latest"),
])
def test_a_misshapen_pin_stops_the_build(tmp_path, name, value):
    assert run_check(tmp_path, with_value(name, value))[:2] == (1, "pins=misshapen")


@pytest.mark.parametrize("line, word", [
    ("NODE_VERSION='22.1.0'", "bad-line"),
    ("NODE_VERSION=$(id)", "bad-line"),
    ("NODE_VERSION=22.1.0 # note", "bad-line"),
    ("export NODE_VERSION=22.1.0", "bad-line"),
    (" # an indented comment", "bad-line"),
    ("NODE_VERISON=22.1.0", "unknown"),
    ("BUN_VERSION=1.4.2", "duplicate"),
])
def test_a_line_the_shell_would_read_otherwise_stops_the_build(tmp_path, line, word):
    assert run_check(tmp_path, PINS.read_text() + line + "\n")[:2] == (1, f"pins={word}")


def test_a_crlf_file_stops_the_build(tmp_path):
    assert run_check(tmp_path, PINS.read_text().replace("\n", "\r\n"))[:2] == (1, "pins=bad-line")


def pinned_image():
    values = check_pins.check_text(PINS.read_text())[2]
    return values["HERMES_IMAGE_REPO"], values["HERMES_IMAGE_DIGEST"]


def test_the_image_must_be_named_by_digest(tmp_path):
    for bad in ("", "nousresearch/hermes-agent:v2026.9.24", "nousresearch/hermes-agent", "x@sha256:" + "a" * 63,
                "x@sha256:" + "A" * 64, "nousresearch/hermes-agent@" + "a" * 64):
        assert run_check(tmp_path, PINS.read_text(), "--image", bad)[:2] == (1, "pins=image-not-by-digest"), bad


def test_the_image_matching_both_pins_passes():
    repo, digest = pinned_image()
    assert (repo, digest) == ("nousresearch/hermes-agent",
                              "sha256:fca358f12efd65bfaaca05884166f15c0e2788375ca30d77061ac1ebc96452b7")
    assert check_pins.check(PINS.read_text(), f"{repo}@{digest}")[:2] == ("ok", "")


def test_a_tag_only_image_is_refused_even_the_pinned_release(tmp_path):
    repo, _ = pinned_image()
    for tag in (f"{repo}:v2026.9.24", f"{repo}:latest", repo):
        assert run_check(tmp_path, PINS.read_text(), "--image", tag)[:2] == (1, "pins=image-not-by-digest"), tag


def test_another_digest_is_refused(tmp_path):
    repo, digest = pinned_image()
    # The amd64 manifest's digest, read the same day, is not the pinned index digest: refused too.
    for other in ("sha256:" + "a" * 64, "sha256:2fd023efbb8d3d2b0ce1a73d028b07370cff34f567cfe0e999553e8c327ea283"):
        assert other != digest
        code, word, err = run_check(tmp_path, PINS.read_text(), "--image", f"{repo}@{other}")
        assert (code, word) == (1, "pins=image-digest-mismatch") and "HERMES_IMAGE_DIGEST" in err


def test_another_repository_or_a_tag_beside_the_digest_is_refused(tmp_path):
    repo, digest = pinned_image()
    for other in ("nousresearch/hermes-agent-fork", "evil/hermes-agent", "docker.io/nousresearch/hermes-agent",
                  "ghcr.io/nousresearch/hermes-agent", f"{repo}:v2026.9.24", "NousResearch/hermes-agent"):
        code, word, err = run_check(tmp_path, PINS.read_text(), "--image", f"{other}@{digest}")
        assert (code, word) == (1, "pins=image-repo-mismatch"), other
        assert "HERMES_IMAGE_REPO" in err


def test_the_image_check_uses_the_file_it_was_given(tmp_path):
    """A pins file naming another base accepts that base and refuses the repo's: the check reads the file, nothing
    else (so the Dockerfile's first step holds the argument to the pins file the image carries)."""
    other = "sha256:" + "b" * 64
    text = with_value("HERMES_IMAGE_DIGEST", other)
    assert run_check(tmp_path, text, "--image", f"nousresearch/hermes-agent@{other}")[:2] == (0, "pins=ok")
    repo, digest = pinned_image()
    assert run_check(tmp_path, text, "--image", f"{repo}@{digest}")[:2] == (1, "pins=image-digest-mismatch")


@pytest.mark.parametrize("name, value", [
    ("HERMES_IMAGE_REPO", "NousResearch/hermes-agent"), ("HERMES_IMAGE_REPO", "nousresearch/hermes-agent:v2026.9.24"),
    ("HERMES_IMAGE_REPO", "/hermes-agent"), ("HERMES_IMAGE_REPO", "hermes-agent/"), ("HERMES_IMAGE_REPO", "a//b"),
    ("HERMES_IMAGE_REPO", "-a/b"),
    ("HERMES_IMAGE_DIGEST", "fca358f12efd65bfaaca05884166f15c0e2788375ca30d77061ac1ebc96452b7"),
    ("HERMES_IMAGE_DIGEST", "sha256:" + "a" * 63), ("HERMES_IMAGE_DIGEST", "sha256:" + "A" * 64),
    ("HERMES_IMAGE_DIGEST", "sha512:" + "a" * 64), ("HERMES_IMAGE_DIGEST", "v2026.9.24"),
])
def test_a_misshapen_base_pin_stops_the_build(tmp_path, name, value):
    assert run_check(tmp_path, with_value(name, value))[:2] == (1, "pins=misshapen"), value


def test_a_colon_is_the_only_new_character_a_pin_line_may_hold(tmp_path):
    """The digest needs `:`; it stays inert in sh (no `~` may follow it). Nothing else the shell reads is let in."""
    assert check_pins.LINE.fullmatch("HERMES_IMAGE_DIGEST=sha256:" + "a" * 64)
    for line in ("HERMES_IMAGE_DIGEST=sha256:~/x", "HERMES_IMAGE_REPO=a/b;id", "HERMES_IMAGE_REPO=a/b c",
                 "HERMES_IMAGE_DIGEST=sha256:$x", "HERMES_IMAGE_REPO=a/b`id`", "HERMES_IMAGE_REPO=a/b*"):
        assert not check_pins.LINE.fullmatch(line), line
        assert run_check(tmp_path, PINS.read_text() + line + "\n")[:2] == (1, "pins=bad-line"), line


def test_the_overlay_ref_must_be_a_full_commit(tmp_path):
    assert run_check(tmp_path, PINS.read_text(), "--overlay-ref", "3bb6ebe8" + "0" * 32)[:2] == (0, "pins=ok")
    for bad in ("", "main", "v2.2.6", "3bb6ebe8", "3BB6EBE8" + "0" * 32, "0" * 41):
        assert run_check(tmp_path, PINS.read_text(), "--overlay-ref", bad)[:2] == (1, "pins=overlay-ref-misshapen")


def test_an_unreadable_file_and_a_bad_call(tmp_path):
    proc = subprocess.run([sys.executable, "-I", str(BOX / "check_pins.py"), str(tmp_path / "none")],
                          capture_output=True, text=True, timeout=30)
    assert (proc.returncode, proc.stdout.strip()) == (1, "pins=unreadable")
    proc = subprocess.run([sys.executable, "-I", str(BOX / "check_pins.py")], capture_output=True, text=True, timeout=30)
    assert proc.returncode == 64


# ---- check_approval_help.py -----------------------------------------------------------------------------------------

UP_HELP = """Usage: approval up [options]
  --dir <path>        every daemon run flag
  --no-preflight      skip the preflight
  --no-web            no web UI
  --api-base <url>    relay
  --no-telegram       no Telegram channel
"""
SERVE_HELP = """Usage: approval serve [--dir <path>] [--listen <127.0.0.1:port|unix:<path>>]
  --hook-harness-cap <d>
  --hook-threads <n>
  --as <agent>
"""


def test_every_launcher_flag_and_a_unix_listen_pass():
    assert helpcheck.check({"up": UP_HELP, "serve": SERVE_HELP}) == ("ok", [])


def test_a_missing_flag_fails_and_a_longer_flag_does_not_count():
    up = UP_HELP.replace("--no-web            no web UI", "--no-web-ui         no web UI")
    assert helpcheck.check({"up": up, "serve": SERVE_HELP}) == ("missing-flags", ["up --no-web"])
    serve = SERVE_HELP.replace("--as <agent>", "--as-agent <agent>")
    assert helpcheck.check({"up": UP_HELP, "serve": serve}) == ("missing-flags", ["serve --as"])


def test_a_serve_without_unix_sockets_fails():
    serve = SERVE_HELP.replace("|unix:<path>", "")
    assert helpcheck.check({"up": UP_HELP, "serve": serve}) == ("no-unix-listen", [])


def test_no_help_fails(tmp_path):
    assert helpcheck.check({"up": "", "serve": SERVE_HELP})[0] == "no-help"
    (tmp_path / "up.txt").write_text(UP_HELP)
    (tmp_path / "serve.txt").write_text(SERVE_HELP)
    script = str(BOX / "check_approval_help.py")
    proc = subprocess.run([sys.executable, "-I", script, str(tmp_path / "up.txt"), str(tmp_path / "serve.txt")],
                          capture_output=True, text=True, timeout=30)
    assert (proc.returncode, proc.stdout.strip()) == (0, "approval_md_capabilities=ok")
    proc = subprocess.run([sys.executable, "-I", script, str(tmp_path / "up.txt"), str(tmp_path / "none.txt")],
                          capture_output=True, text=True, timeout=30)
    assert (proc.returncode, proc.stdout.strip()) == (1, "approval_md_capabilities=no-help")


# ---- image_hygiene.py -----------------------------------------------------------------------------------------------

def put(root, path, text="x\n", mode=0o644):
    real = root / path.lstrip("/")
    real.parent.mkdir(parents=True, exist_ok=True)
    real.write_text(text)
    real.chmod(mode)
    return real


@pytest.fixture
def image(tmp_path, monkeypatch):
    """A clean fake image: every tree the build installs, owned by this uid (standing in for root), modes as built."""
    root = tmp_path / "root"
    root.mkdir()
    put(root, "/opt/av-box/supervisor.py", mode=0o755)
    put(root, "/opt/av-box/hermes-env.names")
    put(root, "/opt/av-box/OVERLAY_REF", "3bb6ebe8" + "0" * 32 + "\n")
    put(root, "/opt/av-box/pins.env", PINS.read_text())
    put(root, "/opt/av-box/bin/bun", mode=0o755)
    put(root, "/opt/av-box/overlay/install/install.ts")
    put(root, "/opt/av-box/overlay/node_modules/yaml/package.json", "{}\n")
    put(root, "/opt/approvald/bin/approvald", mode=0o755)
    put(root, "/opt/node/bin/node", mode=0o755)
    put(root, "/opt/node/bin/npm", mode=0o755)
    put(root, "/opt/node/bin/npx", mode=0o755)
    put(root, "/opt/node/lib/node_modules/approval-md/dist/cli.js", mode=0o755)
    os.symlink("../lib/node_modules/approval-md/dist/cli.js", root / "opt/node/bin/approval")  # npm's own bin link
    put(root, "/usr/local/bin/node", "the base's own node\n", mode=0o755)  # kept: the build links npm and npx only
    for b in ("npm", "npx"):
        os.symlink(f"../../../opt/node/bin/{b}", root / "usr/local/bin" / b)
    put(root, "/usr/local/bin/approval", "#!/bin/sh\nexec /opt/node/bin/node /opt/node/lib/node_modules/approval-md/"
                                         "dist/cli.js \"$@\"\n", mode=0o755)
    put(root, "/opt/hermes/agent/shell_hooks.py")
    put(root, "/opt/hermes/plugins/platforms/telegram/adapter.py")
    put(root, "/etc/passwd", "root:x:0:0::/root:/bin/sh\nhermes:x:10000:10000::/home/hermes:/bin/bash\n"
                             "approvald:x:10001:999::/nonexistent:/usr/sbin/nologin\n")
    put(root, "/etc/group", "root:x:0:\nsudo:x:27:\nhermes:x:10000:\napprovald:x:999:\n")
    put(root, "/etc/sudoers", "root ALL=(ALL:ALL) ALL\n%sudo ALL=(ALL:ALL) ALL\n", mode=0o440)
    (root / "home/hermes").mkdir(parents=True)
    for current, dirs, _ in os.walk(root):
        for d in dirs:
            os.chmod(os.path.join(current, d), 0o755)
    root.chmod(0o755)
    monkeypatch.setattr(hygiene, "ROOT", str(root))
    monkeypatch.setattr(hygiene, "OWNER_UID", os.getuid())
    monkeypatch.setattr(hygiene, "caps_of", lambda path: False)
    return root


EXTRA = ("/opt/hermes/agent/shell_hooks.py", "/opt/hermes/plugins/platforms/telegram/adapter.py")


def kinds(findings):
    return sorted(findings)


def test_a_clean_tree_passes(image, capsys, tmp_path):
    before = hygiene.baseline()
    assert hygiene.check(before, EXTRA) == []
    base = tmp_path / "baseline.json"
    assert hygiene.main(["image_hygiene.py", "baseline", str(base)]) == 0
    assert capsys.readouterr().out.strip() == "image_hygiene_baseline=taken"
    assert hygiene.main(["image_hygiene.py", "check", str(base), *EXTRA]) == 0
    assert capsys.readouterr().out.strip() == "image_hygiene=clean"


def test_a_setuid_file_the_build_added_is_found_and_one_the_base_had_is_not(image, capsys, tmp_path):
    put(image, "/usr/bin/passwd", mode=0o755)
    (image / "usr/bin/passwd").chmod(0o4755)
    before = hygiene.baseline()
    assert before["setid"] == ["/usr/bin/passwd"]
    put(image, "/usr/bin/added", mode=0o755)
    (image / "usr/bin/added").chmod(0o4755)
    if not (image / "usr/bin/added").stat().st_mode & stat.S_ISUID:
        pytest.skip("this filesystem drops a setuid bit set by its owner")
    assert hygiene.check(before, EXTRA) == [("setid", "/usr/bin/added")]
    base = tmp_path / "baseline.json"
    base.write_text(json.dumps(before))
    assert hygiene.main(["image_hygiene.py", "check", str(base), *EXTRA]) == 1
    out = capsys.readouterr()
    assert out.out.strip() == "image_hygiene=dirty"
    assert "dirty setid /usr/bin/added" in out.err


def test_a_setuid_file_inside_an_installed_tree_is_found_even_in_the_baseline(image):
    (image / "opt/av-box/bin/bun").chmod(0o4755)
    if not (image / "opt/av-box/bin/bun").stat().st_mode & stat.S_ISUID:
        pytest.skip("this filesystem drops a setuid bit set by its owner")
    before = hygiene.baseline()
    assert ("setid-installed", "/opt/av-box/bin/bun") in hygiene.check(before, EXTRA)


@pytest.mark.parametrize("path", ["/opt/av-box/overlay/install/install.ts", "/opt/approvald/bin/approvald",
                                  "/opt/av-box/overlay", "/opt", "/opt/hermes/agent/shell_hooks.py",
                                  "/opt/node/lib/node_modules/approval-md/dist/cli.js", "/usr/local/bin/approval"])
def test_a_group_writable_file_or_folder_is_found(image, path):
    before = hygiene.baseline()
    real = image / path.lstrip("/")
    real.chmod(real.stat().st_mode | 0o020)
    found = hygiene.check(before, EXTRA)
    assert ("writable", path) in found and {kind for kind, _ in found} == {"writable"}
    if path.endswith("cli.js"):  # and npm's own bin link to it, judged by what it points at
        assert ("writable", "/opt/node/bin/approval") in found


def test_a_setgid_folder_above_the_trees_passes_and_one_inside_a_tree_is_found(image):
    """Debian's /usr/local may be setgid staff (not writable by the group): a distribution folder above the trees is
    judged on owner and write bits only, as the control plane judges it. Inside a tree a setgid folder is found."""
    before = hygiene.baseline()
    (image / "usr/local").chmod(0o2755)
    (image / "opt/av-box/overlay").chmod(0o2755)
    if not (image / "usr/local").stat().st_mode & stat.S_ISGID:
        pytest.skip("this filesystem does not let the owner set a folder's setgid bit")
    assert hygiene.check(before, EXTRA) == [("setid-installed", "/opt/av-box/overlay")]
    (image / "usr/local").chmod(0o2775)
    assert ("writable", "/usr/local") in hygiene.check(before, EXTRA)


def test_the_images_node_tree_is_judged_through_the_link_the_build_made(image):
    before = hygiene.baseline()
    (image / "opt/node/bin/npx").chmod(0o757)
    assert hygiene.check(before, EXTRA) == [("writable", "/opt/node/bin/npx")]


def base_node(image, target="usr/lib/nodejs/node"):
    """/usr/local/bin/node as a base might ship it: a link to a root-owned file elsewhere."""
    (image / "usr/local/bin/node").unlink()
    put(image, "/" + target, mode=0o755)
    for current in [image / "usr/lib", image / "usr/lib/nodejs"]:
        current.chmod(0o755)
    os.symlink("../../../" + target, image / "usr/local/bin/node")


def test_a_kept_name_that_is_group_writable_is_found(image):
    before = hygiene.baseline()
    (image / "usr/local/bin/node").chmod(0o775)
    assert hygiene.check(before, EXTRA) == [("writable", "/usr/local/bin/node")]


def test_a_kept_link_to_a_root_owned_target_passes(image):
    base_node(image)
    assert hygiene.check(hygiene.baseline(), EXTRA) == []


def test_a_kept_link_whose_target_sits_in_an_other_writable_folder_is_found(image):
    base_node(image)
    before = hygiene.baseline()
    (image / "usr/lib/nodejs").chmod(0o757)
    assert hygiene.check(before, EXTRA) == [("writable", "/usr/lib/nodejs")]
    (image / "usr/lib/nodejs").chmod(0o755)
    (image / "usr/lib/nodejs/node").chmod(0o4755)
    if (image / "usr/lib/nodejs/node").stat().st_mode & stat.S_ISUID:
        assert ("setid-installed", "/usr/lib/nodejs/node") in hygiene.check(before, EXTRA)


def test_a_kept_dangling_link_or_one_not_roots_is_found(image, monkeypatch):
    before = hygiene.baseline()
    (image / "usr/local/bin/node").unlink()
    os.symlink("../lib/nowhere/node", image / "usr/local/bin/node")
    assert hygiene.check(before, EXTRA) == [("dangling-link", "/usr/local/bin/node")]
    (image / "usr/local/bin/node").unlink()
    put(image, "/usr/local/bin/node", mode=0o755)
    monkeypatch.setattr(hygiene, "OWNER_UID", os.getuid() + 1)
    assert ("owner", "/usr/local/bin/node") in hygiene.check(before, EXTRA)


def test_all_three_names_absent_passes(image):
    before = hygiene.baseline()
    for name in ("node", "npm", "npx"):
        (image / "usr/local/bin" / name).unlink()
    assert hygiene.check(before, EXTRA) == []


def test_a_file_not_roots_is_found(image, monkeypatch):
    before = hygiene.baseline()
    monkeypatch.setattr(hygiene, "OWNER_UID", os.getuid() + 1)
    found = hygiene.check(before, EXTRA)
    assert ("owner", "/opt/av-box/supervisor.py") in found and ("owner", "/") in found
    assert {kind for kind, _ in found} == {"owner"}


def test_a_dangling_link_and_a_missing_tree_are_found(image):
    before = hygiene.baseline()
    os.symlink("/nowhere/at/all", image / "opt/av-box/overlay/stale")
    (image / "opt/node/lib/node_modules/approval-md/dist/cli.js").unlink()
    found = kinds(hygiene.check(before, EXTRA))
    assert found == [("dangling-link", "/opt/av-box/overlay/stale"), ("dangling-link", "/opt/node/bin/approval")]
    (image / "usr/local/bin/approval").unlink()
    assert ("missing", "/usr/local/bin/approval") in hygiene.check(before, EXTRA)


def test_a_missing_installed_tree_is_found(image):
    before = hygiene.baseline()
    for current, dirs, files in os.walk(image / "opt/approvald", topdown=False):
        for name in files:
            os.unlink(os.path.join(current, name))
        for name in dirs:
            os.rmdir(os.path.join(current, name))
    os.rmdir(image / "opt/approvald")
    assert hygiene.check(before, EXTRA) == [("missing", "/opt/approvald")]


def secret_lines():
    return {
        "private key": "-----BEGIN " + "OPENSSH PRIVATE" + " KEY-----\nAAAA\n",
        "github": "token: " + "gh" + "p_" + "A1b2" * 9 + "\n",
        "telegram": "bot = '" + "123456789" + ":A" + "A" + "b" * 33 + "'\n",
        "env line": "APPROVAL_SERVE_AGENT" + "_TOKEN=" + "q" * 32 + "\n",
        "openrouter": "key = " + "sk-" + "or-v1-" + "0" * 64 + "\n",
    }


@pytest.mark.parametrize("what", sorted(secret_lines()))
def test_a_token_shaped_content_is_found(image, what):
    before = hygiene.baseline()
    put(image, "/opt/av-box/overlay/skills/notes.txt", secret_lines()[what])
    assert hygiene.check(before, EXTRA) == [("token", "/opt/av-box/overlay/skills/notes.txt")]


@pytest.mark.parametrize("name", [".env", ".npmrc", "agent-token", "server.pem", "tls.key", "id_ed25519"])
def test_a_token_shaped_name_is_found(image, name):
    before = hygiene.baseline()
    put(image, f"/opt/approvald/{name}", "nothing secret\n")
    found = hygiene.check(before, EXTRA)
    assert ("token", f"/opt/approvald/{name}") in found


def test_a_token_like_name_outside_the_two_trees_is_not_a_token_finding(image):
    before = hygiene.baseline()
    put(image, "/opt/hermes/docs/example.env.md", "PLAIN=1\n")
    put(image, "/usr/share/doc/notes/tls.key", "public notes\n")
    assert hygiene.check(before, EXTRA) == []


@pytest.mark.parametrize("path", ["/home/hermes/.approvald/env", "/var/lib/approvald/t1/env",
                                  "/home/hermes/.hermes/approval/agent-token", "/run/av-approvald/serve.sock",
                                  "/run/av-approvald-store/env", "/opt/data/.approvald/data/x",
                                  "/srv/anything/agent-token"])
def test_an_approvald_store_env_or_token_anywhere_is_found(image, path):
    before = hygiene.baseline()
    put(image, path)
    found = hygiene.check(before, EXTRA)
    assert found and {kind for kind, _ in found} == {"store"}, found


def test_empty_store_folders_pass(image):
    for path in ("/var/lib/approvald", "/run/av-approvald", "/run/av-approvald-store"):
        (image / path.lstrip("/")).mkdir(parents=True)
    assert hygiene.check(hygiene.baseline(), EXTRA) == []


def test_a_file_capability_the_build_added_is_found(image, monkeypatch):
    marked = {str(image / "usr/bin/ping")}
    put(image, "/usr/bin/ping", mode=0o755)
    monkeypatch.setattr(hygiene, "caps_of", lambda path: path in marked)
    before = hygiene.baseline()
    assert before["caps"] == ["/usr/bin/ping"]
    assert hygiene.check(before, EXTRA) == []
    put(image, "/opt/av-box/bin/helper", mode=0o755)
    marked.add(str(image / "opt/av-box/bin/helper"))
    assert hygiene.check(before, EXTRA) == [("capability", "/opt/av-box/bin/helper")]


def test_a_sudo_rule_or_a_privileged_group_is_found(image):
    before = hygiene.baseline()
    put(image, "/etc/sudoers.d/agent", "hermes ALL=(ALL) NOPASSWD: ALL\n", mode=0o440)
    assert hygiene.check(before, EXTRA) == [("sudoers", "/etc/sudoers.d/agent")]
    (image / "etc/sudoers.d/agent").unlink()
    put(image, "/etc/group", "root:x:0:\nsudo:x:27:approvald\nhermes:x:10000:\napprovald:x:999:\n")
    assert hygiene.check(before, EXTRA) == [("group", "approvald:sudo")]


def test_the_images_own_build_files_are_not_token_shaped(image):
    """The pins (hashes), the build scripts and both vendored files sit under /opt/av-box and /opt/approvald."""
    before = hygiene.baseline()
    for source in ["pins.env", "check_pins.py", "image_hygiene.py", "check_approval_help.py", "supervisor.py",
                   "patch_telegram_conflict.py", "vendor/hermes-shell-hooks-fail-closed.py",
                   "vendor/approvald-launcher.sh"]:
        put(image, f"/opt/av-box/build/{Path(source).name}", (BOX / source).read_text())
    put(image, "/opt/approvald/bin/approvald", (BOX / "vendor/approvald-launcher.sh").read_text(), mode=0o755)
    put(image, "/opt/av-box/build/baseline.json", json.dumps(before))
    assert hygiene.check(before, EXTRA) == []


def fake_hermes_python(image, lines, code=0):
    """The image's Hermes interpreter, faked: a script that prints `lines` (as the real one prints the two patched
    files' image paths) and exits `code`; it records that it was run with -I."""
    put(image, hygiene.HERMES_PYTHON, "#!/bin/sh\n"
        f"[ \"$1\" = -I ] && [ \"$2\" = -c ] || exit 9\nprintf '%s' '{''.join(l + chr(10) for l in lines)}'\nexit {code}\n",
        mode=0o755)


def test_hermes_patched_finds_the_two_files_by_hermes_own_interpreter(image, capsys, tmp_path):
    """`check <baseline> --hermes-patched` (the build's last step and the image check) judges what Hermes's own
    interpreter names: the same files as listing them by hand."""
    fake_hermes_python(image, list(EXTRA))
    base = tmp_path / "baseline.json"
    assert hygiene.main(["image_hygiene.py", "baseline", str(base)]) == 0
    capsys.readouterr()
    assert hygiene.hermes_patched_files() == list(EXTRA)
    assert hygiene.main(["image_hygiene.py", "hermes-patched"]) == 0
    assert capsys.readouterr().out.splitlines() == list(EXTRA)
    assert hygiene.main(["image_hygiene.py", "check", str(base), "--hermes-patched"]) == 0
    assert capsys.readouterr().out.strip() == "image_hygiene=clean"
    (image / "opt/hermes/plugins/platforms/telegram/adapter.py").chmod(0o666)
    assert hygiene.main(["image_hygiene.py", "check", str(base), "--hermes-patched"]) == 1
    out = capsys.readouterr()
    assert out.out.strip() == "image_hygiene=dirty"
    assert "dirty writable /opt/hermes/plugins/platforms/telegram/adapter.py" in out.err


@pytest.mark.parametrize("lines, code", [
    ([], 0), (list(EXTRA[:1]), 0), (list(EXTRA) + ["/a/third"], 0), (["agent/shell_hooks.py", EXTRA[1]], 0),
    (list(EXTRA), 1),
])
def test_hermes_patched_refuses_an_interpreter_that_cannot_name_both(image, capsys, tmp_path, lines, code):
    fake_hermes_python(image, lines, code)
    base = tmp_path / "baseline.json"
    assert hygiene.main(["image_hygiene.py", "baseline", str(base)]) == 0
    capsys.readouterr()
    assert hygiene.main(["image_hygiene.py", "check", str(base), "--hermes-patched"]) == 1
    assert capsys.readouterr().out.strip() == "image_hygiene=no-hermes"
    assert hygiene.main(["image_hygiene.py", "hermes-patched"]) == 1


def test_hermes_patched_without_an_interpreter_is_no_hermes(image, capsys, tmp_path):
    base = tmp_path / "baseline.json"
    assert hygiene.main(["image_hygiene.py", "baseline", str(base)]) == 0
    capsys.readouterr()
    assert hygiene.main(["image_hygiene.py", "check", str(base), "--hermes-patched"]) == 1
    assert capsys.readouterr().out.strip() == "image_hygiene=no-hermes"


# ---- write_approval_wrapper.py --------------------------------------------------------------------------------------

wrapper = _load("box_write_approval_wrapper", BOX / "write_approval_wrapper.py")


@pytest.fixture
def node_tree(tmp_path):
    """A fake /opt/node: a `node` that prints its argv, and approval-md with its bin script."""
    node = tmp_path / "node" / "bin" / "node"
    node.parent.mkdir(parents=True)
    node.write_text('#!/bin/sh\nprintf "node:%s\\n" "$*"\n')
    node.chmod(0o755)
    package = tmp_path / "node" / "lib" / "node_modules" / "approval-md"
    (package / "dist").mkdir(parents=True)
    (package / "dist" / "cli.js").write_text("// the CLI\n")
    (package / "package.json").write_text(json.dumps({"name": "approval-md", "bin": {"approval": "./dist/cli.js"}}))
    out = tmp_path / "usr" / "local" / "bin"
    out.mkdir(parents=True)
    return package, node, out / "approval"


def test_the_wrapper_runs_the_bin_script_on_the_given_node_by_absolute_path(node_tree):
    package, node, out = node_tree
    assert wrapper.write(str(package), str(node), str(out)) == "written"
    script = os.path.realpath(package / "dist" / "cli.js")
    assert out.read_text() == f'#!/bin/sh\nexec {node} {script} "$@"\n'
    assert stat.S_IMODE(out.stat().st_mode) == 0o755
    assert "env" not in out.read_text().split("\n", 1)[1]
    proc = subprocess.run([str(out), "--version", "x"], capture_output=True, text=True, timeout=30,
                          env={"PATH": "/nonexistent"})  # no PATH lookup: the wrapper still runs
    assert (proc.returncode, proc.stdout.strip()) == (0, f"node:{script} --version x")
    assert sorted(os.listdir(out.parent)) == ["approval"]


def test_a_bin_given_as_a_string_is_read_too(node_tree):
    package, node, out = node_tree
    (package / "package.json").write_text(json.dumps({"bin": "dist/cli.js"}))
    assert wrapper.write(str(package), str(node), str(out)) == "written"
    assert os.path.realpath(package / "dist" / "cli.js") in out.read_text()


@pytest.mark.parametrize("meta, word", [
    ({"bin": {"other": "./dist/cli.js"}}, "no-bin"),
    ({"name": "approval-md"}, "no-bin"),
    ({"bin": ""}, "no-bin"),
    ({"bin": "../../outside.js"}, "bin-escapes"),
    ({"bin": "/etc/passwd"}, "bin-escapes"),
    ({"bin": "dist"}, "bin-not-file"),
    ({"bin": "dist/none.js"}, "bin-not-file"),
])
def test_a_bin_that_is_missing_escapes_or_is_not_a_file_is_refused(node_tree, meta, word):
    package, node, out = node_tree
    (package.parent / "outside.js").write_text("// not approval-md's\n")
    (package / "package.json").write_text(json.dumps(meta))
    assert wrapper.write(str(package), str(node), str(out)) == word
    assert not os.path.lexists(out)


def test_a_bin_link_that_leads_out_of_the_package_is_refused(node_tree, tmp_path):
    package, node, out = node_tree
    (tmp_path / "elsewhere.js").write_text("// elsewhere\n")
    os.symlink(tmp_path / "elsewhere.js", package / "dist" / "link.js")
    (package / "package.json").write_text(json.dumps({"bin": {"approval": "dist/link.js"}}))
    assert wrapper.write(str(package), str(node), str(out)) == "bin-escapes"


def test_no_package_json_no_node_an_existing_command_or_an_unsafe_path_is_refused(node_tree, tmp_path):
    package, node, out = node_tree
    assert wrapper.write(str(tmp_path / "none"), str(node), str(out)) == "no-package-json"
    assert wrapper.write(str(package), str(tmp_path / "no-node"), str(out)) == "node-missing"
    out.write_text("the base's own approval\n")
    assert wrapper.write(str(package), str(node), str(out)) == "exists"
    assert out.read_text() == "the base's own approval\n"
    out.unlink()
    spaced = tmp_path / "a b"
    shutil.copytree(package, spaced)
    assert wrapper.write(str(spaced), str(node), str(out)) == "path-unsafe"
    assert not os.path.lexists(out)


def test_the_wrapper_script_prints_one_word(node_tree):
    package, node, out = node_tree
    script = str(BOX / "write_approval_wrapper.py")
    proc = subprocess.run([sys.executable, "-I", script, str(package), str(node), str(out)],
                          capture_output=True, text=True, timeout=30)
    assert (proc.returncode, proc.stdout.strip()) == (0, "approval_wrapper=written")
    proc = subprocess.run([sys.executable, "-I", script, str(package), str(node), str(out)],
                          capture_output=True, text=True, timeout=30)
    assert (proc.returncode, proc.stdout.strip()) == (1, "approval_wrapper=exists")


# ---- check_approval_md_lock.py --------------------------------------------------------------------------------------

def a_lock():
    """The repo's lock, parsed (a copy each call: a test changes its own)."""
    return json.loads(APPROVAL_LOCK.read_text())


def version_of(lock):
    return lock["packages"][""]["version"]


def run_lockcheck(*args):
    proc = subprocess.run([sys.executable, "-I", str(BOX / "check_approval_md_lock.py"), *map(str, args)],
                          capture_output=True, text=True, timeout=60)
    return proc.returncode, proc.stdout.strip(), proc.stderr


def test_the_repos_lock_passes_and_a_bad_call_is_refused(tmp_path):
    lock = a_lock()
    assert run_lockcheck("lock", APPROVAL_LOCK, version_of(lock))[:2] == (0, "approval_md_lock=ok")
    assert run_lockcheck("lock", tmp_path / "none", version_of(lock))[:2] == (1, "approval_md_lock=unreadable")
    (tmp_path / "list.json").write_text("[]")
    assert run_lockcheck("lock", tmp_path / "list.json", version_of(lock))[:2] == (1, "approval_md_lock=unreadable")
    assert run_lockcheck("lock", APPROVAL_LOCK)[0] == 64
    assert run_lockcheck("other", APPROVAL_LOCK, "0.4.8")[0] == 64


def bad_lock(change):
    lock = a_lock()
    version = version_of(lock)
    change(lock["packages"], lock)
    return lockcheck.check_lock(lock, version)[0]


def an_installed(packages, name="node_modules/yaml"):
    assert name in packages and not packages[name].get("dev")
    return packages[name]


@pytest.mark.parametrize("change, word", [
    (lambda p, l: l.update(lockfileVersion=2), "lock-version"),
    (lambda p, l: l.update(version="0.4.9"), "root-mismatch"),
    (lambda p, l: p[""].update(version="0.4.9"), "root-mismatch"),
    (lambda p, l: p[""].update(name="approval-mx"), "root-mismatch"),
    (lambda p, l: p.pop(""), "root-mismatch"),
    (lambda p, l: p.update({"lib/evil": {"version": "1.0.0"}}), "bad-path"),
    (lambda p, l: p.update({"node_modules/approval-md": dict(p["node_modules/yaml"])}), "bad-path"),
    (lambda p, l: an_installed(p).pop("integrity"), "unpinned"),
    (lambda p, l: an_installed(p).update(integrity="sha1-" + "A" * 27 + "="), "unpinned"),
    (lambda p, l: an_installed(p).update(integrity=an_installed(p)["integrity"][:-3] + "=="), "unpinned"),
    (lambda p, l: an_installed(p).pop("resolved"), "unpinned"),
    (lambda p, l: an_installed(p).update(resolved="https://registry.example.com/yaml/-/yaml-2.9.0.tgz"), "unpinned"),
    (lambda p, l: an_installed(p).update(resolved="git+ssh://git@github.com/eemeli/yaml.git#abc"), "unpinned"),
    (lambda p, l: an_installed(p).update(resolved="file:../yaml-2.9.0.tgz"), "unpinned"),
    (lambda p, l: an_installed(p).update(version="2.9.1"), "unpinned"),
    (lambda p, l: an_installed(p).update(link=True), "unpinned"),
    (lambda p, l: an_installed(p).update(inBundle=True), "unpinned"),
    (lambda p, l: an_installed(p).update(name="yaml-alias"), "unpinned"),
    (lambda p, l: an_installed(p).update(hasInstallScript=True), "install-script"),
    (lambda p, l: p["node_modules/better-sqlite3"].update(dev=True), "native-missing"),
    (lambda p, l: p.pop("node_modules/better-sqlite3"), "native-missing"),
])
def test_a_lock_the_build_must_not_install_from_is_refused(change, word):
    assert bad_lock(change) == word


def test_a_development_tool_with_an_install_script_is_not_installed_so_passes():
    def change(packages, _):
        dev = next(path for path, entry in packages.items() if path and entry.get("dev"))
        packages[dev]["hasInstallScript"] = True
    assert bad_lock(change) == "ok"


def fake_tree(root, lock):
    """What `npm ci --omit=dev` makes from the lock, as far as the check reads it: each kept entry's package.json."""
    for path, entry in lock["packages"].items():
        if path and not entry.get("dev"):
            folder = root / path
            folder.mkdir(parents=True, exist_ok=True)
            (folder / "package.json").write_text(json.dumps({"name": path.rsplit("node_modules/", 1)[1],
                                                             "version": entry["version"]}))
    native = root / "node_modules" / "better-sqlite3"
    (native / "package.json").write_text(json.dumps({
        "name": "better-sqlite3", "version": lock["packages"]["node_modules/better-sqlite3"]["version"],
        "scripts": {"install": "prebuild-install || node-gyp rebuild --release"}}))
    (native / "binding.gyp").write_text("{}\n")
    (root / "node_modules" / ".bin").mkdir(exist_ok=True)  # npm's own folders are not packages
    (root / "node_modules" / ".package-lock.json").write_text("{}")
    return root


def test_the_tree_npm_ci_makes_from_the_lock_passes(tmp_path):
    tree = fake_tree(tmp_path / "approval-md", a_lock())
    assert lockcheck.check_tree(str(tree), a_lock()) == ("ok", "")
    assert run_lockcheck("tree", tree, APPROVAL_LOCK)[:2] == (0, "approval_md_tree=ok")
    assert run_lockcheck("tree", tree, tmp_path / "none")[:2] == (1, "approval_md_tree=unreadable")


def test_a_tree_that_is_not_the_locks_is_refused(tmp_path):
    lock = a_lock()
    tree = fake_tree(tmp_path / "approval-md", lock)
    extra = tree / "node_modules" / "@evil" / "pkg"
    extra.mkdir(parents=True)
    (extra / "package.json").write_text(json.dumps({"name": "@evil/pkg", "version": "1.0.0"}))
    assert lockcheck.check_tree(str(tree), lock)[0] == "tree-mismatch"
    shutil.rmtree(tree / "node_modules" / "@evil")
    shutil.rmtree(tree / "node_modules" / "yaml")
    assert lockcheck.check_tree(str(tree), lock)[0] == "tree-mismatch"
    tree = fake_tree(tmp_path / "again", lock)
    (tree / "node_modules" / "yaml" / "package.json").write_text(json.dumps({"name": "yaml", "version": "2.9.1"}))
    assert lockcheck.check_tree(str(tree), lock)[0] == "tree-mismatch"
    (tree / "node_modules" / "yaml" / "package.json").write_text("not json")
    assert lockcheck.check_tree(str(tree), lock)[0] == "unreadable"


@pytest.mark.parametrize("hook", ["preinstall", "install", "postinstall", "binding.gyp"])
def test_an_installed_package_with_an_install_script_the_lock_did_not_admit_is_refused(tmp_path, hook):
    """Read from the installed package.json, not the registry's word in the lock: a tarball whose manifest says more
    than its registry entry is still found."""
    lock = a_lock()
    tree = fake_tree(tmp_path / "approval-md", lock)
    folder = tree / "node_modules" / "yaml"
    if hook == "binding.gyp":
        (folder / "binding.gyp").write_text("{}\n")
    else:
        meta = json.loads((folder / "package.json").read_text())
        meta["scripts"] = {hook: "node steal.js"}
        (folder / "package.json").write_text(json.dumps(meta))
    assert lockcheck.check_tree(str(tree), lock)[0] == "install-script"
    assert run_lockcheck("tree", tree, APPROVAL_LOCK)[:2] == (1, "approval_md_tree=install-script")


def test_a_prepare_script_is_not_an_install_script(tmp_path):
    """npm never runs `prepare` for a registry tarball; several packages in the tree declare one."""
    lock = a_lock()
    tree = fake_tree(tmp_path / "approval-md", lock)
    meta_path = tree / "node_modules" / "yaml" / "package.json"
    meta = json.loads(meta_path.read_text())
    meta["scripts"] = {"prepare": "npm run build", "prepublish": "npm run build"}
    meta_path.write_text(json.dumps(meta))
    assert lockcheck.check_tree(str(tree), lock) == ("ok", "")


# ---- approvald-launcher.sh: the agent's home as the children's HOME -------------------------------------------

def test_the_launchers_children_get_the_agents_home_and_the_store_keeps_the_state():
    """The hook anchors its guarded list on HOME; with the store as HOME every path under /home/hermes is "another
    user's home" and the two first-reply gates come back files.write.guarded. The launcher gives its children the
    agent's home as HOME and names the daemon's own state in the store, before any child starts."""
    text = (BOX / "vendor/approvald-launcher.sh").read_text()
    exports = [line for line in text.splitlines() if line.startswith("export ")]
    hermes = exports.index("export APPROVAL_HERMES_HOME=/home/hermes/.hermes")
    assert exports[hermes + 1] == 'export APPROVAL_STATE_DIR="$APPROVAL_STORE/state"'
    assert exports[hermes + 2] == "export HOME=/home/hermes"
    assert sum(1 for line in exports if line.startswith("export HOME=")) == 1
    first_child = min(text.index(word) for word in ("  approval init --dir", "up_args=(", "serve_args=("))
    assert text.index("export HOME=/home/hermes") < first_child


def test_no_configuration_the_daemon_reads_comes_from_the_agents_home():
    """HOME is the agent's and the agent can write there, so git's global config and every XDG location point into the
    store, before any child starts."""
    text = (BOX / "vendor/approvald-launcher.sh").read_text()
    exports = [line for line in text.splitlines() if line.startswith("export ")]
    want = [
        'export GIT_CONFIG_GLOBAL="$APPROVAL_STORE/gitconfig"',
        'export XDG_CONFIG_HOME="$APPROVAL_STORE/xdg/config"',
        'export XDG_CACHE_HOME="$APPROVAL_STORE/xdg/cache"',
        'export XDG_DATA_HOME="$APPROVAL_STORE/xdg/data"',
        'export XDG_STATE_HOME="$APPROVAL_STORE/xdg/state"',
    ]
    home = exports.index("export HOME=/home/hermes")
    assert exports[home + 1 : home + 1 + len(want)] == want
    first_child = min(text.index(word) for word in ("  approval init --dir", "up_args=(", "serve_args=("))
    assert all(text.index(line) < first_child for line in want)
