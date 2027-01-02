# The Village box image for hosts that take an image (Fly, Maritime): v3 hosting spec 3.1.
# Railway boxes are a checkpoint, not an image, and never use this file.
#
# B2 of the v3 plan: Hermes under the root supervisor, which owns approvald and the gateway; the overlay at the
# commit being built; Bun, Node and approval-md; the approvald user and the control plane's launcher; both Hermes
# patches and its bytecode; and a hygiene check last. Every piece is built as root outside /home/hermes (the box's
# volume mounts there and hides whatever the image put there). The box agent is not in B2.
#
# Build from the repo root (the overlay tree goes into the image), on the host's own builder (a push of the 3 GB
# image from a laptop failed, spec 3.1), linux/amd64 only. HERMES_IMAGE is the pins file's HERMES_IMAGE_REPO and
# HERMES_IMAGE_DIGEST joined by `@` (box-image/README.md gives the exact command; CI's box-image workflow runs it):
#   docker build -f box-image/Dockerfile --build-arg HERMES_IMAGE=<HERMES_IMAGE_REPO>@<HERMES_IMAGE_DIGEST> \
#     --build-arg OVERLAY_REF=<the 40-hex commit being built> .
#
# HERMES_IMAGE has no default on purpose (a FROM cannot read the pins file): the base is a pinned Hermes image that
# has `hermes` and python3, and the first step fails the build unless the argument is exactly the pinned repository
# and digest, so nothing unpinned or other than the reviewed base is built on. Every version and checksum is in
# box-image/pins.env, checked by check_pins.py before any step sources it; no pin's value is repeated in this file.
# Each step prints one `<step>=<word>` line and fails the build on anything unexpected.
ARG HERMES_IMAGE
FROM ${HERMES_IMAGE}

USER root
ARG HERMES_IMAGE

# The build's own check scripts and the pins, root's (/opt/av-box/build is read by nothing at run time).
COPY --chown=root:root --chmod=0644 box-image/pins.env /opt/av-box/pins.env
COPY --chown=root:root --chmod=0644 box-image/check_pins.py box-image/image_hygiene.py box-image/check_approval_help.py box-image/write_approval_wrapper.py box-image/check_approval_md_lock.py /opt/av-box/build/

# The first step, before this build changes anything: /opt/av-box is root's and 0755; the supervisor's interpreter
# is checked (below); the pins are checked, and HERMES_IMAGE against them (by digest, and exactly the pinned
# repository and digest); and the base's setuid, setgid and
# file-capability files are recorded, so the hygiene step can refuse any this build adds.
#
# The supervisor's interpreter, by absolute path (push security review on main d8c57c4b, item 2): never a PATH lookup.
# The base's PATH lists /opt/data/.local/bin, a folder the agent can write, after /opt/hermes/bin and
# /opt/hermes/.venv/bin; a bare `python3` resolves there to /opt/hermes/.venv/bin/python3, a link to Debian's
# /usr/bin/python3, root's. Read by docker create and export (never started) of F-37's cached image of an earlier
# Hermes release; the pin's own digest is not in this repo. /usr/bin/python3 is that interpreter without the venv's
# site-packages: the supervisor and every build script here are standard library only. The build fails unless it
# resolves to a file root owns, in root's directories, none writable by group or other, and runs with -I.
RUN set -eu; \
    install -d -o root -g root -m 0755 /opt/av-box /opt/av-box/build; \
    chown root:root /opt/av-box /opt/av-box/build; \
    chmod 0755 /opt/av-box /opt/av-box/build; \
    real="$(readlink -f /usr/bin/python3)"; \
    for path in "$real" "$(dirname "$real")" /usr/bin /usr /; do \
      [ "$(stat -c %u "$path")" = 0 ] && [ -z "$(find "$path" -maxdepth 0 -perm /022)" ] \
        || { echo "not root's alone: $path" >&2; exit 1; }; \
    done; \
    /usr/bin/python3 -I -c 'import sys; assert sys.flags.isolated'; \
    /usr/bin/python3 -I /opt/av-box/build/check_pins.py /opt/av-box/pins.env --image "$HERMES_IMAGE"; \
    /usr/bin/python3 -I /opt/av-box/build/image_hygiene.py baseline /opt/av-box/build/baseline.json

# No Hermes managed scope. Hermes's managed scope (hermes_cli/managed_scope.py get_managed_dir) is /etc/hermes whenever
# that directory exists, whether or not it holds a config.yaml or a .env; the pinned base ships the directory with
# one file in it, its build's provenance record (image-provenance.json). A box on that base is in managed scope, so
# the approval gate's live self-check (skills/approval/scripts/live_selfcheck.py) reports `hermes-managed-scope` and
# the installer refuses the gate: every install on the image fails, and so does `install_approval.ts --check`.
# This step, as root, before anything else runs Hermes: the build fails unless /etc/hermes is a real directory
# holding exactly that one regular file (anything else there is a scope this build was not reviewed against); the
# file moves to /opt/av-box/hermes-image-provenance.json (root's, 0444), for the record, and the directory goes.
# Hermes reads the record only to refuse an in-place `hermes update` (hermes_cli/update_contract.py), and still
# refuses without it: the base's own /opt/hermes/.install_method stamp says `docker`. A base without /etc/hermes
# passes as `absent`. Either way the step ends by asking Hermes's own code, which must answer no managed scope.
RUN set -eu; \
    d=/etc/hermes; \
    f=/etc/hermes/image-provenance.json; \
    kept=/opt/av-box/hermes-image-provenance.json; \
    if [ -e "$d" ] || [ -L "$d" ]; then \
      [ -d "$d" ] && [ ! -L "$d" ] || { echo hermes_managed_scope=not-a-directory; exit 1; }; \
      [ "$(ls -A "$d")" = image-provenance.json ] || { echo hermes_managed_scope=unexpected-entries; exit 1; }; \
      [ -f "$f" ] && [ ! -L "$f" ] || { echo hermes_managed_scope=provenance-not-a-file; exit 1; }; \
      [ ! -e "$kept" ] && [ ! -L "$kept" ] || { echo hermes_managed_scope=kept-exists; exit 1; }; \
      install -o root -g root -m 0444 "$f" "$kept"; \
      cmp -s "$f" "$kept" || { echo hermes_managed_scope=copy-differs; exit 1; }; \
      rm -f "$f"; \
      rmdir "$d"; \
      echo hermes_managed_scope=removed; \
    else \
      echo hermes_managed_scope=absent; \
    fi; \
    [ ! -e "$d" ] && [ ! -L "$d" ] || { echo hermes_managed_scope=still-there; exit 1; }; \
    [ -z "${HERMES_MANAGED_DIR:-}" ] || { echo hermes_managed_scope=env-set; exit 1; }; \
    /opt/hermes/.venv/bin/python -I -c 'import sys; from hermes_cli import managed_scope; sys.exit(0 if managed_scope.get_managed_dir() is None else 1)' \
      || { echo hermes_managed_scope=hermes-still-managed; exit 1; }; \
    echo hermes_managed_scope=none

# The non-root user Hermes runs as, and its home: /home/hermes on every host, as on Railway (lead ruling on ov#647
# review N1). A base image that already has the user keeps its uid. The pinned Hermes base has
# `hermes:x:10000:10000::/opt/data:/bin/sh`: its home was /opt/data, the base's HERMES_HOME volume, which the build
# leaves holding only the skeleton dotfiles. That home is replaced: `usermod -d` without `-m`, so nothing is moved
# or copied from /opt/data, which stays as the base left it and is no one's home. /home/hermes is hermes's and 0700,
# what useradd -m makes on Debian trixie (HOME_MODE 0700), the base's distribution and, by the control plane's
# notes, Railway's. On Fly the control plane mounts the box's volume directly at /home/hermes, hiding this
# directory; the supervisor hands a fresh, root-owned mount's top directory to hermes at each start (ensure_home) and
# then gives approvald's group search on it, nothing more (open_home).
RUN set -eu; \
    id -u hermes >/dev/null 2>&1 || useradd --create-home --home-dir /home/hermes --shell /bin/bash hermes; \
    [ "$(getent passwd hermes | cut -d: -f6)" = /home/hermes ] || usermod -d /home/hermes hermes; \
    install -d -o hermes -g "$(id -g hermes)" -m 0700 /home/hermes; \
    test "$(getent passwd hermes | cut -d: -f6)" = /home/hermes

# Hermes's data folder is under that home, so on the box's volume. The pinned base's config has
# `ENV HERMES_HOME=/opt/data` (and `VOLUME /opt/data`), and every process in a container inherits an image's ENV:
# left as it was, Hermes and the installer would read and write /opt/data, off the volume, and never see the
# `$HOME/.hermes/.env` the control plane's setEnv writes. The supervisor gives its own child this value whatever the
# host says; this line is for the processes it does not start (the control plane's host exec).
ENV HERMES_HOME=/home/hermes/.hermes
# The mode Hermes gives that folder and the ones it keeps in it: 0701, so approvald, which the home above lets
# through, can look up a path the agent writes to, and lists nothing. The supervisor gives its own child the same
# value (GATEWAY_CONSTANTS); this line is for the host execs, which would otherwise close the folder again.
ENV HERMES_HOME_MODE=0701

# The programs the control plane's host exec runs (`runuser -u hermes -- bash ...` as the agent, `bash` as root),
# and /bin/sh, which the supervisor starts approvald's loop with: each must be on the base, and the file it
# resolves to, and every folder above that, root's and not writable by group or other. Nobody had checked the
# base carries runuser and bash; the build now does.
RUN set -eu; \
    for prog in /usr/sbin/runuser /bin/bash /bin/sh; do \
      real="$(readlink -f "$prog")" && [ -f "$real" ] && [ -x "$real" ] || { echo "exec_programs=missing $prog"; exit 1; }; \
      path="$real"; \
      while :; do \
        [ "$(stat -c %u "$path")" = 0 ] && [ -z "$(find "$path" -maxdepth 0 -perm /022)" ] \
          || { echo "exec_programs=unsafe $path"; exit 1; }; \
        [ "$path" = / ] && break; \
        path="$(dirname "$path")"; \
      done; \
    done; \
    echo exec_programs=ok

# Root-owned and not writable by hermes: the agent cannot edit its own supervisor or the named list, nor the
# community record the supervisor writes here at each start (community.json; the plugins insist on root's file).
COPY --chown=root:root --chmod=0755 box-image/supervisor.py /opt/av-box/supervisor.py
COPY --chown=root:root --chmod=0755 box-image/fly_proxy.py /opt/av-box/fly_proxy.py
COPY --chown=root:root --chmod=0644 box-image/hermes-env.names /opt/av-box/hermes-env.names

# The Telegram conflict patch (docs/sleep-mode.md): upstream's fix carried early (NousResearch/hermes-agent PR #150983,
# first in v0.23.1). Under AV_SLEEP_MODE, Hermes's 409 restart keeps the updates Telegram holds instead of discarding
# them. Applied here, as root, because /opt/hermes is root's and read-only for hermes (the base copies it
# --chmod=a+rX,go-w), so the overlay install, run as hermes, cannot write it. patch_telegram_conflict.py is the Python
# port of install/hermes_runtime_patches.ts (Bun is installed later in this build, after the patches and the
# bytecode). The build passes on `applied`, or `upstream-fixed` (a base at v0.23.1 or later: nothing to patch, and
# the patch can be deleted), and fails on any other word: anchors Hermes moved, a base already patched, a failed
# write. The adapter is found as Hermes finds it (HERMES_BUNDLED_PLUGINS, else plugins/ beside hermes_cli) by the
# base's own Python; the patch runs under the root interpreter checked above, -I.
COPY --chown=root:root --chmod=0644 box-image/patch_telegram_conflict.py /opt/av-box/patch_telegram_conflict.py
RUN set -eu; \
    adapter="$(/opt/hermes/.venv/bin/python -I -c 'import os, hermes_cli; d = os.environ.get("HERMES_BUNDLED_PLUGINS") or os.path.join(os.path.dirname(os.path.dirname(os.path.realpath(hermes_cli.__file__))), "plugins"); print(os.path.join(d, "platforms", "telegram", "adapter.py"))')"; \
    /usr/bin/python3 -I /opt/av-box/patch_telegram_conflict.py "$adapter"

# The shell_hooks fail-closed patch: under `fail_closed`, a pre_tool_call hook that exits non-zero without a block
# directive blocks the call (upstream lets exit 1, 127 or a signal through as an allow). Without it the overlay's
# approval step refuses to install. The control plane's own script, a byte copy in box-image/vendor/ whose sha256
# is pinned (SHELL_HOOKS_PATCH_SHA256) and checked here before it runs. It takes the Hermes checkout's root (the
# folder holding agent/shell_hooks.py), found as the Telegram step finds it (the folder above hermes_cli), and runs
# under Hermes's own venv Python, as root, the checkout's owner: it patches, compiles, then fires real hooks through
# Hermes's run_once and checks each verdict. It prints `shell_hooks_patch applied <file> sha256=<hex> <probe>` and
# exits 1 on anything else; the build passes only on that line for that file.
COPY --chown=root:root --chmod=0644 box-image/vendor/hermes-shell-hooks-fail-closed.py /opt/av-box/build/hermes-shell-hooks-fail-closed.py
RUN set -eu; \
    /usr/bin/python3 -I /opt/av-box/build/check_pins.py /opt/av-box/pins.env >&2; \
    . /opt/av-box/pins.env; \
    patch=/opt/av-box/build/hermes-shell-hooks-fail-closed.py; \
    [ "$(sha256sum "$patch" | cut -d' ' -f1)" = "$SHELL_HOOKS_PATCH_SHA256" ] || { echo shell_hooks_patch=sha-mismatch; exit 1; }; \
    root="$(/opt/hermes/.venv/bin/python -I -c 'import os, hermes_cli; print(os.path.dirname(os.path.dirname(os.path.realpath(hermes_cli.__file__))))')"; \
    out="$(/opt/hermes/.venv/bin/python -I "$patch" "$root")"; \
    printf '%s\n' "$out" >&2; \
    case "$out" in "shell_hooks_patch applied $root/agent/shell_hooks.py sha256="*) ;; *) echo shell_hooks_patch=not-applied; exit 1;; esac; \
    echo shell_hooks_patch=applied

# The gate hardening patch (box-image/patch_gate_harden.py says what it refuses; all of it behind AV_GATE_HARDEN, which
# the supervisor passes from the host env by its named list, and unset Hermes behaves as upstream): its sha256 is
# pinned (GATE_HARDEN_PATCH_SHA256) and checked here before it runs. It takes the Hermes checkout's root, found as the
# shell_hooks step finds it, and runs under Hermes's own venv Python, -I, as root, the checkout's owner: it patches
# three files, then runs the patched Hermes against a temporary home, hardening on and off, and checks each answer.
# It prints `gate_harden_patch=applied` and exits 0, or another word and exits 1; the build passes only on that line.
COPY --chown=root:root --chmod=0644 box-image/patch_gate_harden.py /opt/av-box/build/patch_gate_harden.py
RUN set -eu; \
    /usr/bin/python3 -I /opt/av-box/build/check_pins.py /opt/av-box/pins.env >&2; \
    . /opt/av-box/pins.env; \
    patch=/opt/av-box/build/patch_gate_harden.py; \
    [ "$(sha256sum "$patch" | cut -d' ' -f1)" = "$GATE_HARDEN_PATCH_SHA256" ] || { echo gate_harden_patch=sha-mismatch; exit 1; }; \
    root="$(/opt/hermes/.venv/bin/python -I -c 'import os, hermes_cli; print(os.path.dirname(os.path.dirname(os.path.realpath(hermes_cli.__file__))))')"; \
    out="$(/opt/hermes/.venv/bin/python -I "$patch" "$root")"; \
    [ "$out" = gate_harden_patch=applied ] || { echo gate_harden_patch=not-applied; exit 1; }; \
    echo gate_harden_patch=checked

# The home mode patch (box-image/patch_home_mode.py): a credential save closed the Hermes home to 0700 whatever
# HERMES_HOME_MODE (above) says; now the home keeps the setting's mode there too. Prints home_mode_patch=<word>; the
# build passes only on `applied`. hermes_constants.py is found as the shell_hooks step finds the checkout.
COPY --chown=root:root --chmod=0644 box-image/patch_home_mode.py /opt/av-box/build/patch_home_mode.py
RUN set -eu; \
    root="$(/opt/hermes/.venv/bin/python -I -c 'import os, hermes_cli; print(os.path.dirname(os.path.dirname(os.path.realpath(hermes_cli.__file__))))')"; \
    /usr/bin/python3 -I /opt/av-box/build/patch_home_mode.py "$root/hermes_constants.py"

# The relay freeze patch (box-image/patch_relay_freeze.py says why): a box the control plane suspended with its relay
# web socket open drops that socket within a second of waking and dials again, instead of waiting 71 to 101 s for the
# keepalive to find it dead. One file, gateway/relay/ws_transport.py, found as the steps above find the checkout; it
# acts only while a relay socket is open. The build passes on `relay_freeze_patch=applied` alone.
COPY --chown=root:root --chmod=0644 box-image/patch_relay_freeze.py /opt/av-box/build/patch_relay_freeze.py
RUN set -eu; \
    root="$(/opt/hermes/.venv/bin/python -I -c 'import os, hermes_cli; print(os.path.dirname(os.path.dirname(os.path.realpath(hermes_cli.__file__))))')"; \
    /usr/bin/python3 -I /opt/av-box/build/patch_relay_freeze.py "$root/gateway/relay/ws_transport.py"

# The late reminder patch (box-image/patch_late_reminder.py says why): a one-time job whose time passed while the box was
# asleep runs at the scheduler's next look, up to 12 hours late and once, and its message says when it was due. Upstream
# throws it away 120 s after its time. Three files of the cron package, found as the steps above find the checkout. The
# build passes on `late_reminder_patch=applied` alone.
COPY --chown=root:root --chmod=0644 box-image/patch_late_reminder.py /opt/av-box/build/patch_late_reminder.py
RUN set -eu; \
    root="$(/opt/hermes/.venv/bin/python -I -c 'import os, hermes_cli; print(os.path.dirname(os.path.dirname(os.path.realpath(hermes_cli.__file__))))')"; \
    /usr/bin/python3 -I /opt/av-box/build/patch_late_reminder.py "$root"

# Bytecode, after the patches, as root: /opt/hermes is root's, so hermes could never write __pycache__ there, and
# uv installs no bytecode (on Railway a cold first start compiled ~2,000 modules and took over two minutes). Two
# passes. The first is the control plane's, as lenient as its checkpoint build: the whole checkout and Hermes's
# venv, node_modules skipped, a file that does not compile (test fixtures, code for another Python) only noted. The
# second is strict: Hermes's own packages (agent, cron, gateway, hermes_cli) and the patched files must compile, or the
# build fails.
RUN set -eu; \
    py=/opt/hermes/.venv/bin/python; \
    root="$($py -I -c 'import os, hermes_cli; print(os.path.dirname(os.path.dirname(os.path.realpath(hermes_cli.__file__))))')"; \
    adapter="$($py -I -c 'import os, hermes_cli; d = os.environ.get("HERMES_BUNDLED_PLUGINS") or os.path.join(os.path.dirname(os.path.dirname(os.path.realpath(hermes_cli.__file__))), "plugins"); print(os.path.join(d, "platforms", "telegram", "adapter.py"))')"; \
    prefix="$($py -I -c 'import sys; print(sys.prefix)')"; \
    $py -I -m compileall -q -j 0 -x '/node_modules/' "$root" "$prefix" >/dev/null 2>&1 \
      || echo "hermes_bytecode: some files outside Hermes's own packages do not compile (as on Railway)" >&2; \
    for pkg in agent cron gateway hermes_cli; do [ -d "$root/$pkg" ] || { echo "hermes_bytecode=no-package $pkg"; exit 1; }; done; \
    $py -I -m compileall -q -j 0 "$root/agent" "$root/cron" "$root/gateway" "$root/hermes_cli" "$root/agent/shell_hooks.py" "$root/hermes_constants.py" "$adapter" \
      || { echo hermes_bytecode=compile-failed; exit 1; }; \
    echo hermes_bytecode=compiled

# What the next steps need from the distribution: curl and ca-certificates for Bun's and Node's downloads (curl stays:
# the approval hook's shim calls it at run time), xz-utils for Node's tarball, and build-essential for approval-md's
# native module (better-sqlite3, compiled from its source). python3, which node-gyp also needs, is the base's own
# /usr/bin/python3 (checked at the first step); it is not named here, so this step never upgrades the supervisor's
# interpreter. The compilers stay in the image: removing them safely needs a built image to prove approval-md still
# runs without them (README, "needs a built image").
RUN set -eu; \
    export DEBIAN_FRONTEND=noninteractive; \
    apt-get update; \
    apt-get install -y --no-install-recommends build-essential xz-utils ca-certificates curl; \
    rm -rf /var/lib/apt/lists/*; \
    for tool in curl sha256sum xz make g++ /usr/bin/python3; do \
      command -v "$tool" >/dev/null || { echo "build_packages=missing $tool"; exit 1; }; \
    done; \
    echo build_packages=installed

# Bun, exactly BUN_VERSION, at /opt/av-box/bin/bun (root's, 0755), outside the home: the control plane's install
# runs `/opt/av-box/bin/bun` from the read-only checkout below. The release's bun-linux-x64.zip from GitHub, the
# URL the control plane's checkpoint build uses, refused unless its sha256 is BUN_SHA256 (nothing the server sends
# is trusted for its own hash), unpacked by the root interpreter's zipfile (no unzip package). x86_64 only.
# And linked at /usr/local/bin/bun, root's: the agent's own commands say `bun` (workspace/AGENTS.md: the first-message
# gates and every skill script), and so do the scheduled jobs' shell shims, which look on PATH and at
# /usr/local/bin/bun. The agent's terminal is a login shell, whose /etc/profile sets PATH to
# /usr/local/bin:/usr/bin:/bin:..., so /opt/av-box/bin is never on it. The step ends by running `bun` by name in that
# shell, as hermes. A base that already has a /usr/local/bin/bun is refused, never replaced.
RUN set -eu; \
    /usr/bin/python3 -I /opt/av-box/build/check_pins.py /opt/av-box/pins.env >&2; \
    . /opt/av-box/pins.env; \
    [ "$(uname -m)" = x86_64 ] || { echo "bun_install=arch-unsupported $(uname -m)"; exit 1; }; \
    d="$(mktemp -d)"; \
    curl -fsSL --retry 3 "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-x64.zip" -o "$d/bun.zip"; \
    [ "$(sha256sum "$d/bun.zip" | cut -d' ' -f1)" = "$BUN_SHA256" ] || { echo bun_install=sha-mismatch; exit 1; }; \
    /usr/bin/python3 -I -c 'import sys, zipfile; open(sys.argv[2], "xb").write(zipfile.ZipFile(sys.argv[1]).read("bun-linux-x64/bun"))' "$d/bun.zip" "$d/bun" \
      || { echo bun_install=unzip-failed; exit 1; }; \
    install -d -o root -g root -m 0755 /opt/av-box/bin; \
    install -o root -g root -m 0755 "$d/bun" /opt/av-box/bin/bun; \
    rm -rf "$d"; \
    got="$(/opt/av-box/bin/bun --version)" || { echo bun_install=not-runnable; exit 1; }; \
    [ "$got" = "$BUN_VERSION" ] || { echo bun_install=version-mismatch; exit 1; }; \
    [ ! -e /usr/local/bin/bun ] && [ ! -L /usr/local/bin/bun ] || { echo bun_install=path-name-taken; exit 1; }; \
    ln -s /opt/av-box/bin/bun /usr/local/bin/bun; \
    got="$(/usr/sbin/runuser -u hermes -- env -i HOME=/home/hermes /bin/bash -lc 'bun --version')" || { echo bun_install=not-on-agent-path; exit 1; }; \
    [ "$got" = "$BUN_VERSION" ] || { echo bun_install=other-bun-on-agent-path; exit 1; }; \
    echo bun_install=installed

# Node for approval-md, as the control plane's checkpoint build installs it (nodeInstallCmd): exactly NODE_VERSION
# from nodejs.org, refused unless the tarball's sha256 is NODE_SHA256, unpacked root-owned into /opt/node (every
# folder above it root's and not group- or other-writable; a base that already has /opt/node is refused), no
# setuid or setgid bit. The image's Node never replaces or repoints a Node the base already has: node, npm and npx
# are linked into /usr/local/bin (where the hook's shim looks for node) only for a name that is not there yet; a
# name the base has is kept untouched and logged, but only if it is safe: the entry and its fully resolved target
# root's, the target a regular file not writable by group or other and not setuid or setgid, every folder on the
# way to it root's and not writable by group or other (the walk the runuser and bash check does); else the build
# fails, `node_install=base-node-unsafe <name>`. approval-md runs on /opt/node/bin/node by absolute path whatever
# PATH says (next step). x86_64 only.
RUN set -eu; \
    umask 022; \
    /usr/bin/python3 -I /opt/av-box/build/check_pins.py /opt/av-box/pins.env >&2; \
    . /opt/av-box/pins.env; \
    [ "$(uname -m)" = x86_64 ] || { echo "node_install=arch-unsupported $(uname -m)"; exit 1; }; \
    d="$(mktemp -d)"; \
    f="node-v${NODE_VERSION}-linux-x64.tar.xz"; \
    curl -fsSL --retry 3 "https://nodejs.org/dist/v${NODE_VERSION}/$f" -o "$d/$f"; \
    [ "$(sha256sum "$d/$f" | cut -d' ' -f1)" = "$NODE_SHA256" ] || { echo node_install=sha-mismatch; exit 1; }; \
    for dir in / /opt; do \
      [ -n "$(find "$dir" -maxdepth 0 -user root ! -perm -0020 ! -perm -0002 -print)" ] || { echo "node_install=unsafe-perms $dir"; exit 1; }; \
    done; \
    [ ! -e /opt/node ] && [ ! -L /opt/node ] || { echo node_install=opt-node-exists; exit 1; }; \
    rm -rf /opt/node.new; \
    mkdir -p /opt/node.new; \
    tar -xJf "$d/$f" -C /opt/node.new --strip-components=1 --no-same-owner --no-same-permissions; \
    mv /opt/node.new /opt/node; \
    chown -R root:root /opt/node; \
    chmod -R go-w,u-s,g-s /opt/node; \
    for b in node npm npx; do \
      if [ -e "/usr/local/bin/$b" ] || [ -L "/usr/local/bin/$b" ]; then \
        echo "node_install: the base's /usr/local/bin/$b is kept" >&2; \
        real="$(readlink -f "/usr/local/bin/$b")" && [ -f "$real" ] \
          && [ "$(stat -c %u "/usr/local/bin/$b")" = 0 ] && [ "$(stat -c %u "$real")" = 0 ] \
          && [ -z "$(find "$real" -maxdepth 0 -perm /6022)" ] \
          || { echo "node_install=base-node-unsafe $b"; exit 1; }; \
        path="$(dirname "$real")"; \
        while :; do \
          [ "$(stat -c %u "$path")" = 0 ] && [ -z "$(find "$path" -maxdepth 0 -perm /022)" ] \
            || { echo "node_install=base-node-unsafe $b"; exit 1; }; \
          [ "$path" = / ] && break; \
          path="$(dirname "$path")"; \
        done; \
      else \
        ln -s "/opt/node/bin/$b" "/usr/local/bin/$b"; \
      fi; \
    done; \
    rm -rf "$d"; \
    got="$(/opt/node/bin/node --version)"; \
    [ "$got" = "v$NODE_VERSION" ] || { echo node_install=version-mismatch; exit 1; }; \
    echo node_install=installed

# approval-md, fetched as the control plane's checkpoint build fetches it (approvalMdInstallCmd) but installed from a
# lockfile, under the image's own Node (review finding S1 of overlay #659): `npm pack` fetches exactly
# APPROVAL_MD_VERSION's registry tarball, refused unless its sha512 equals the written APPROVAL_MD_INTEGRITY. The
# package publishes no shrinkwrap, so `npm install -g` would resolve its dependencies' dependencies by range at build
# time and run their install scripts as root; it is not used. The image carries the lock instead:
# box-image/approval-md/package-lock.json, made from that tarball (box-image/approval-md/README.md), its sha256 pinned
# (APPROVAL_MD_LOCK_SHA256) and checked here, then judged by check_approval_md_lock.py (its root approval-md at
# APPROVAL_MD_VERSION, every other package a registry tarball of its version with a sha512, no install script but
# the native build below). The checked tarball is unpacked root's at /opt/node/lib/node_modules/approval-md (where
# `npm install -g --prefix /opt/node` put it; a path already there is refused), the lock beside its package.json, and
# `npm ci --omit=dev --ignore-scripts` there installs only what the lock names: it refuses a lock that disagrees with
# the package.json and a tarball whose sha512 is not the lock's, and resolves nothing by range. No install script
# runs: npm_config_ignore_scripts=true for every npm call in this step, and the flag on npm ci. The tree it made is
# then held to the lock (the same packages at the same versions, none with an install script or binding.gyp but
# better-sqlite3, read from the installed files). That one native module is built here, explicitly, from its
# published source: node-gyp (the copy inside the checked Node tarball, on /opt/node/bin/node) against the headers
# that tarball carries (--nodedir=/opt/node: no header download), with the base's /usr/bin/python3. Its own install
# script (prebuild-install, then node-gyp) never runs, so no prebuilt binary is fetched; npm_config_build_from_source
# stays set so it would fetch none if it ever did. The module must load once, in memory. npm is /opt/node/bin/npm
# with /opt/node/bin first on PATH for this step only, so node-gyp and its build's `node` are this Node too. No user
# npmrc, and npm's cache goes to a temp folder that is removed. npm's global bin link, /opt/node/bin/approval, is
# made as `npm install -g` made it. Then /usr/local/bin/approval (the approvald loop's PATH and the hook look there)
# is written by write_approval_wrapper.py: a root-owned 0755 sh wrapper that execs /opt/node/bin/node on the
# package's own bin script by absolute path, whatever PATH says (no `env`). The version check and the capability
# check below run through it. Refused: a command the base already has at that path, a CLI of another version, and
# any installed file that is not root's, is group- or other-writable, setuid or setgid, or a link that leads nowhere.
COPY --chown=root:root --chmod=0644 box-image/approval-md/package-lock.json /opt/av-box/build/approval-md-package-lock.json
RUN set -eu; \
    umask 022; \
    /usr/bin/python3 -I /opt/av-box/build/check_pins.py /opt/av-box/pins.env >&2; \
    . /opt/av-box/pins.env; \
    export PATH="/opt/node/bin:$PATH"; \
    export npm_config_update_notifier=false npm_config_fund=false npm_config_audit=false; \
    export npm_config_userconfig=/dev/null npm_config_build_from_source=true npm_config_ignore_scripts=true; \
    lock=/opt/av-box/build/approval-md-package-lock.json; \
    [ "$(sha256sum "$lock" | cut -d' ' -f1)" = "$APPROVAL_MD_LOCK_SHA256" ] || { echo approval_md_install=lock-sha-mismatch; exit 1; }; \
    /usr/bin/python3 -I /opt/av-box/build/check_approval_md_lock.py lock "$lock" "$APPROVAL_MD_VERSION" >&2; \
    d="$(mktemp -d)"; \
    [ -f /opt/node/include/node/node.h ] || { echo approval_md_install=no-headers; exit 1; }; \
    export npm_config_cache="$d/npm-cache" npm_config_nodedir=/opt/node; \
    (cd "$d" && /opt/node/bin/npm pack --silent "approval-md@$APPROVAL_MD_VERSION" >/dev/null); \
    f="$d/approval-md-$APPROVAL_MD_VERSION.tgz"; \
    [ -f "$f" ] || { echo approval_md_install=pack-failed; exit 1; }; \
    got="$(/opt/node/bin/node -e 'const c=require("crypto"),f=require("fs");process.stdout.write("sha512-"+c.createHash("sha512").update(f.readFileSync(process.argv[1])).digest("base64"))' "$f")"; \
    [ "$got" = "$APPROVAL_MD_INTEGRITY" ] || { echo approval_md_install=integrity-mismatch; exit 1; }; \
    for dir in / /opt /opt/node /opt/node/lib /opt/node/lib/node_modules /opt/node/bin; do \
      [ -n "$(find "$dir" -maxdepth 0 -user root ! -perm -0020 ! -perm -0002 -print)" ] || { echo "approval_md_install=unsafe-perms $dir"; exit 1; }; \
    done; \
    p=/opt/node/lib/node_modules/approval-md; \
    for path in "$p" /opt/node/bin/approval; do \
      [ ! -e "$path" ] && [ ! -L "$path" ] || { echo "approval_md_install=exists $path"; exit 1; }; \
    done; \
    mkdir "$p"; \
    tar -xzf "$f" -C "$p" --strip-components=1 --no-same-owner --no-same-permissions; \
    install -m 0644 "$lock" "$p/package-lock.json"; \
    (cd "$p" && /opt/node/bin/npm ci --omit=dev --ignore-scripts) || { echo approval_md_install=ci-failed; exit 1; }; \
    /usr/bin/python3 -I /opt/av-box/build/check_approval_md_lock.py tree "$p" "$lock" >&2; \
    (cd "$p/node_modules/better-sqlite3" && /opt/node/bin/node /opt/node/lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js rebuild --release --nodedir=/opt/node --python=/usr/bin/python3) \
      || { echo approval_md_install=native-build-failed; exit 1; }; \
    [ -f "$p/node_modules/better-sqlite3/build/Release/better_sqlite3.node" ] || { echo approval_md_install=native-not-built; exit 1; }; \
    (cd "$p" && /opt/node/bin/node -e 'const D=require("better-sqlite3"),db=new D(":memory:");db.prepare("select 1").get();db.close()') || { echo approval_md_install=native-not-loaded; exit 1; }; \
    bin="$(/opt/node/bin/node -p 'require(process.argv[1]).bin.approval' "$p/package.json")"; \
    ln -s "../lib/node_modules/approval-md/${bin#./}" /opt/node/bin/approval; \
    chown -R root:root "$p"; \
    chmod -R go-w,u-s,g-s "$p"; \
    /usr/bin/python3 -I /opt/av-box/build/write_approval_wrapper.py /opt/node/lib/node_modules/approval-md /opt/node/bin/node /usr/local/bin/approval >&2; \
    [ -n "$(find /usr/local/bin/approval -maxdepth 0 -type f -user root -group root -perm 0755 -print)" ] || { echo approval_md_install=wrapper-unsafe; exit 1; }; \
    v="$(/usr/local/bin/approval --version)"; \
    [ "$v" = "$APPROVAL_MD_VERSION" ] || { echo approval_md_install=version-mismatch; exit 1; }; \
    w="$(find -L /opt/node /usr/local/bin/approval \( -type l -o ! -user root -o -perm -0020 -o -perm -0002 -o -perm -4000 -o -perm -2000 \) -print -quit)"; \
    [ -z "$w" ] || { echo "approval_md_install=not-root-owned $w"; exit 1; }; \
    rm -rf "$d"; \
    echo approval_md_install=installed

# The approvald system user: uid 10001 exactly (the supervisor's APPROVALD_UID, and the uid the hook checks the
# socket's owner against), its own group, no home, no login shell. Refused: uid 10001 already someone else's (or
# held twice), an approvald user of another uid, group or shell, a group named approvald with other members, and
# hermes holding uid 10001 or approvald's group.
RUN set -eu; \
    if ! id -u approvald >/dev/null 2>&1; then \
      if getent passwd 10001 >/dev/null; then echo "approvald_user=uid-taken $(getent passwd 10001 | cut -d: -f1)"; exit 1; fi; \
      useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin -u 10001 approvald; \
    fi; \
    [ "$(id -u approvald)" = 10001 ] || { echo approvald_user=wrong-uid; exit 1; }; \
    [ "$(cut -d: -f3 /etc/passwd | grep -cx 10001)" = 1 ] || { echo approvald_user=uid-shared; exit 1; }; \
    [ "$(id -u hermes)" != 10001 ] || { echo approvald_user=user-is-hermes; exit 1; }; \
    [ "$(id -gn approvald)" = approvald ] || { echo approvald_user=not-own-group; exit 1; }; \
    [ "$(id -g approvald)" != "$(id -g hermes)" ] || { echo approvald_user=group-is-hermes; exit 1; }; \
    [ -z "$(getent group approvald | cut -d: -f4)" ] || { echo approvald_user=group-has-members; exit 1; }; \
    case "$(getent passwd approvald | cut -d: -f7)" in /usr/sbin/nologin|/sbin/nologin) ;; *) echo approvald_user=login-shell; exit 1;; esac; \
    echo approvald_user=made

# The control plane's launcher (`approval up` and `approval serve` under one process), a byte copy in
# box-image/vendor/ whose sha256 is pinned (APPROVALD_LAUNCHER_SHA256) and checked before it is installed, as the
# checkpoint build installs it (launcherInstallCmd): root:root 0755 at /opt/approvald/bin/approvald (the supervisor's
# APPROVALD_BIN), each missing folder above it made root's 0755, the whole chain root's and not group- or
# other-writable, the script's syntax checked by bash, no setuid bit.
COPY --chown=root:root --chmod=0644 box-image/vendor/approvald-launcher.sh /opt/av-box/build/approvald-launcher.sh
RUN set -eu; \
    umask 022; \
    /usr/bin/python3 -I /opt/av-box/build/check_pins.py /opt/av-box/pins.env >&2; \
    . /opt/av-box/pins.env; \
    src=/opt/av-box/build/approvald-launcher.sh; \
    [ "$(sha256sum "$src" | cut -d' ' -f1)" = "$APPROVALD_LAUNCHER_SHA256" ] || { echo approvald_launcher=sha-mismatch; exit 1; }; \
    for dir in /opt/approvald /opt/approvald/bin; do [ -d "$dir" ] || install -d -m 0755 -o root -g root "$dir"; done; \
    for dir in / /opt /opt/approvald /opt/approvald/bin; do \
      [ -n "$(find "$dir" -maxdepth 0 -user root ! -perm -0020 ! -perm -0002 -print)" ] || { echo "approvald_launcher=unsafe-perms $dir"; exit 1; }; \
    done; \
    /bin/bash -n "$src" || { echo approvald_launcher=syntax; exit 1; }; \
    install -m 0755 -o root -g root "$src" /opt/approvald/bin/approvald; \
    [ -n "$(find /opt/approvald/bin/approvald -maxdepth 0 -type f -user root -group root -perm 0755 -print)" ] || { echo approvald_launcher=unsafe-perms; exit 1; }; \
    echo approvald_launcher=installed

# approval-md offers every flag the launcher passes, and `serve` takes a unix socket (the image's approvald always
# listens on one): `approval up --help` and `approval serve --help` run AS approvald from an empty environment with
# the PATH the supervisor gives approvald, through the /usr/local/bin/approval wrapper (so on /opt/node's Node),
# which also proves that uid can run the CLI (the checkpoint build's
# approvalMdCapabilitiesCmd; check_approval_help.py holds its flag list). Needs no store.
RUN set -eu; \
    d="$(mktemp -d)"; \
    /usr/sbin/runuser -u approvald -- env -i PATH=/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8 HOME=/nonexistent /usr/local/bin/approval up --help > "$d/up.txt"; \
    /usr/sbin/runuser -u approvald -- env -i PATH=/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8 HOME=/nonexistent /usr/local/bin/approval serve --help > "$d/serve.txt"; \
    /usr/bin/python3 -I /opt/av-box/build/check_approval_help.py "$d/up.txt" "$d/serve.txt"; \
    rm -rf "$d"

# The overlay: the build context (the repo root, less .dockerignore's list) at /opt/av-box/overlay, root's and
# read-only for hermes. The control plane runs the install from here, as hermes (`cd /opt/av-box/overlay &&
# /opt/av-box/bin/bun --no-env-file install/install.ts ...`). Its node_modules are installed here, at build, as root,
# exactly as bun.lock pins them: without them Bun would fetch packages from the network on the install's first
# import. OVERLAY_REF is the commit the context was checked out at (required, 40 hex; CI checks it equals the commit
# it built) and goes to /opt/av-box/OVERLAY_REF (root's, 0644, one line), which the supervisor compares with the
# ref the last install recorded on the volume.
ARG OVERLAY_REF
COPY --chown=root:root . /opt/av-box/overlay
RUN set -eu; \
    umask 022; \
    /usr/bin/python3 -I /opt/av-box/build/check_pins.py /opt/av-box/pins.env --overlay-ref "$OVERLAY_REF" >&2; \
    o=/opt/av-box/overlay; \
    for need in package.json bun.lock install/install.ts workspace skills plugins; do \
      [ -e "$o/$need" ] || { echo "overlay=incomplete $need"; exit 1; }; \
    done; \
    for never in .git node_modules; do \
      [ ! -e "$o/$never" ] || { echo "overlay=context-has $never"; exit 1; }; \
    done; \
    d="$(mktemp -d)"; \
    (cd "$o" && BUN_INSTALL_CACHE_DIR="$d" /opt/av-box/bin/bun install --frozen-lockfile --production --ignore-scripts --no-progress); \
    rm -rf "$d"; \
    [ -d "$o/node_modules" ] || { echo overlay=no-node-modules; exit 1; }; \
    chown -R root:root "$o"; \
    chmod -R go-w,u-s,g-s "$o"; \
    printf '%s\n' "$OVERLAY_REF" > /opt/av-box/OVERLAY_REF; \
    chown root:root /opt/av-box/OVERLAY_REF; \
    chmod 0644 /opt/av-box/OVERLAY_REF; \
    echo overlay=installed

# Hygiene, the last step (the checkpoint build's rule, for an image; image_hygiene.py says what each finding means):
# no approvald store, env file or token anywhere; no token-shaped file under /opt/av-box or /opt/approvald; no
# setuid, setgid or file capability the base did not have (against the first step's record); and every tree this
# build installs, the patched Hermes files with them, root's and not writable by group or other, with every folder
# above each. No sudo rule and no privileged group for hermes or approvald. --hermes-patched: the two patched Hermes
# files, found by image_hygiene.py as the patch steps above find them. The image check (box-image/image_check.sh)
# runs this same line again in the finished image, so the two cannot judge different files.
RUN set -eu; \
    /usr/bin/python3 -I /opt/av-box/build/image_hygiene.py check /opt/av-box/build/baseline.json --hermes-patched

# No EXPOSE: the box has no listener. It polls; nothing dials in. approvald listens on a unix socket.
# Fly sends SIGINT first; the supervisor handles SIGINT and SIGTERM alike (spec 4.1).
STOPSIGNAL SIGINT

# The supervisor is the first process, as root; it starts approvald, then `hermes gateway run --external-supervisor`
# as hermes with only the variables named in hermes-env.names, HOME=/home/hermes (hermes's passwd home, whatever the
# runtime set) and that home as its working directory. -I (isolated): no PYTHON* variable, no user site-packages, and
# not the script's folder on sys.path; the supervisor imports only the standard library (box-image/tests/
# test_entrypoint.py).
ENTRYPOINT ["/usr/bin/python3", "-I", "/opt/av-box/supervisor.py"]
