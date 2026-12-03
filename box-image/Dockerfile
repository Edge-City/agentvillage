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
COPY --chown=root:root --chmod=0644 hermes-env.names /opt/av-box/hermes-env.names

# No EXPOSE: the box has no listener. It polls; nothing dials in.
# Fly sends SIGINT first; the supervisor handles SIGINT and SIGTERM alike (spec 4.1).
STOPSIGNAL SIGINT

# The supervisor is the first process, as root; it starts `hermes gateway run` as hermes with only
# the variables named in hermes-env.names, HOME=/home/hermes (hermes's passwd home, whatever the runtime set)
# and that home as its working directory.
ENTRYPOINT ["python3", "/opt/av-box/supervisor.py"]
