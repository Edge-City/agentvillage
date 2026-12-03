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

# The non-root user Hermes runs as. A base image that already has it keeps its uid.
RUN id -u hermes >/dev/null 2>&1 || useradd --create-home --shell /bin/bash hermes

# Root-owned and not writable by hermes: the agent cannot edit its own supervisor or the named list, nor the
# community record the supervisor writes here at each start (community.json; the plugins insist on root's file).
RUN install -d -o root -g root -m 0755 /opt/av-box
COPY --chown=root:root --chmod=0755 supervisor.py /opt/av-box/supervisor.py
COPY --chown=root:root --chmod=0644 hermes-env.names /opt/av-box/hermes-env.names

# No EXPOSE: the box has no listener. It polls; nothing dials in.
# Fly sends SIGINT first; the supervisor handles SIGINT and SIGTERM alike (spec 4.1).
STOPSIGNAL SIGINT

# The supervisor is the first process, as root; it starts `hermes gateway run` as hermes with only
# the variables named in hermes-env.names.
ENTRYPOINT ["python3", "/opt/av-box/supervisor.py"]
