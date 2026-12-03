# The Village box image for hosts that take an image (Fly, Maritime): v3 hosting spec 3.1.
# Railway boxes are a checkpoint, not an image, and never use this file.
#
# This is B1 of the v3 plan: Hermes under the root supervisor, and nothing else. The overlay at a pinned
# tag, approvald and the box agent come in B2.
#
# Build from the repo root, on the host's own builder (a push of the 3 GB image from a laptop failed, spec 3.1):
#   docker build -f box-image/Dockerfile --build-arg HERMES_IMAGE=<a Hermes image, pinned by digest> box-image
#
# HERMES_IMAGE has no default on purpose: the base is a pinned Hermes image that has `hermes` and python3
# on PATH, and a build without one fails here rather than pull something unpinned.
ARG HERMES_IMAGE
FROM ${HERMES_IMAGE}

USER root

# The non-root user Hermes runs as, and its home: /home/hermes on every host, as on Railway (lead ruling on ov#647
# review N1). A base image that already has the user keeps its uid. The pinned Hermes base has
# `hermes:x:10000:10000::/opt/data:/bin/sh`: its home was /opt/data, the base's HERMES_HOME volume, which the build
# leaves holding only the skeleton dotfiles. That home is replaced: `usermod -d` without `-m`, so nothing is moved
# or copied from /opt/data, which stays as the base left it and is no one's home. /home/hermes is hermes's and 0700,
# what useradd -m makes on Debian trixie (HOME_MODE 0700), the base's distribution and, by the control plane's
# notes, Railway's. On Fly the control plane mounts the box's volume directly at /home/hermes, hiding this
# directory; the supervisor hands a fresh, root-owned mount's top directory to hermes at each start (ensure_home).
RUN set -eu; \
    id -u hermes >/dev/null 2>&1 || useradd --create-home --home-dir /home/hermes --shell /bin/bash hermes; \
    [ "$(getent passwd hermes | cut -d: -f6)" = /home/hermes ] || usermod -d /home/hermes hermes; \
    install -d -o hermes -g "$(id -g hermes)" -m 0700 /home/hermes; \
    test "$(getent passwd hermes | cut -d: -f6)" = /home/hermes

# Root-owned and not writable by hermes: the agent cannot edit its own supervisor or the named list, nor the
# community record the supervisor writes here at each start (community.json; the plugins insist on root's file).
RUN install -d -o root -g root -m 0755 /opt/av-box
COPY --chown=root:root --chmod=0755 supervisor.py /opt/av-box/supervisor.py
COPY --chown=root:root --chmod=0755 fly_proxy.py /opt/av-box/fly_proxy.py
COPY --chown=root:root --chmod=0644 hermes-env.names /opt/av-box/hermes-env.names

# The supervisor's interpreter, by absolute path (push security review on main d8c57c4b, item 2): never a PATH lookup.
# The base's PATH lists /opt/data/.local/bin, a folder the agent can write, after /opt/hermes/bin and
# /opt/hermes/.venv/bin; a bare `python3` resolves there to /opt/hermes/.venv/bin/python3, a link to Debian's
# /usr/bin/python3 (python3.13), root's. Read by docker create and export (never started) of F-37's cached image,
# whose base label is nousresearch/hermes-agent:v2026.9.21; the pin's own digest is not in this repo. /usr/bin/python3
# is that interpreter without the venv's site-packages: the supervisor is standard library only. The build fails
# unless it resolves to a file root owns, in root's directories, none writable by group or other, and runs with -I.
RUN set -eu; \
    real="$(readlink -f /usr/bin/python3)"; \
    for path in "$real" "$(dirname "$real")" /usr/bin /usr /; do \
      [ "$(stat -c %u "$path")" = 0 ] && [ -z "$(find "$path" -maxdepth 0 -perm /022)" ] \
        || { echo "not root's alone: $path" >&2; exit 1; }; \
    done; \
    /usr/bin/python3 -I -c 'import sys; assert sys.flags.isolated'

# The Telegram conflict patch (docs/sleep-mode.md): upstream's fix carried early (NousResearch/hermes-agent PR #150983,
# first in v0.23.1). Under AV_SLEEP_MODE, Hermes's 409 restart keeps the updates Telegram holds instead of discarding
# them. Applied here, as root, because /opt/hermes is root's and read-only for hermes (the base copies it
# --chmod=a+rX,go-w), so the overlay install, run as hermes, cannot write it. patch_telegram_conflict.py is the Python
# port of install/hermes_runtime_patches.ts (the base has no bun, and this build's context is box-image/ alone). The
# build passes on `applied`, or `upstream-fixed` (a base at v0.23.1 or later: nothing to patch, and the patch can be
# deleted), and fails on any other word: anchors Hermes moved, a base already patched, a failed write. The adapter is
# found as Hermes finds it (HERMES_BUNDLED_PLUGINS, else plugins/ beside hermes_cli) by the base's own Python; the patch
# runs under the root interpreter checked above, -I.
COPY --chown=root:root --chmod=0644 patch_telegram_conflict.py /opt/av-box/patch_telegram_conflict.py
RUN set -eu; \
    adapter="$(/opt/hermes/.venv/bin/python -I -c 'import os, hermes_cli; d = os.environ.get("HERMES_BUNDLED_PLUGINS") or os.path.join(os.path.dirname(os.path.dirname(os.path.realpath(hermes_cli.__file__))), "plugins"); print(os.path.join(d, "platforms", "telegram", "adapter.py"))')"; \
    /usr/bin/python3 -I /opt/av-box/patch_telegram_conflict.py "$adapter"

# No EXPOSE: the box has no listener. It polls; nothing dials in.
# Fly sends SIGINT first; the supervisor handles SIGINT and SIGTERM alike (spec 4.1).
STOPSIGNAL SIGINT

# The supervisor is the first process, as root; it starts `hermes gateway run` as hermes with only
# the variables named in hermes-env.names, HOME=/home/hermes (hermes's passwd home, whatever the runtime set)
# and that home as its working directory. -I (isolated): no PYTHON* variable, no user site-packages, and not the
# script's folder on sys.path; the supervisor imports only the standard library (box-image/tests/test_entrypoint.py).
ENTRYPOINT ["/usr/bin/python3", "-I", "/opt/av-box/supervisor.py"]
