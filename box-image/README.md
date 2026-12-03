# box-image

The container image of a Village box, for hosts that take an image (Fly, Maritime). It is the first piece
of v3 sleep/wake hosting (hosting spec 3.1). **Nothing uses it yet**: Railway boxes are a checkpoint plus
the overlay install, and no build job or installer reads this folder.

| File | What it is |
|---|---|
| `Dockerfile` | A pinned Hermes image plus the supervisor as the entrypoint. No `EXPOSE`. |
| `supervisor.py` | The root first process. Starts `hermes gateway run` as the user `hermes` with only the named variables; exits on SIGINT and SIGTERM. Standard library only. |
| `hermes-env.names` | The named list: the only variables Hermes may see (box agent design 2.1). |

## What the supervisor does

- **Environment.** Hermes gets a fresh environment holding the names in `hermes-env.names` that the host
  env sets, and nothing else. It is `env -i` plus the list, done through exec's own environment, so no
  value is written into a command line. `PATH` gets a default when the host sets none, and `HOME` the
  user's own home directory. `AV_COMMUNITY_TIMEZONE` is on the list beside the design note's 26 names: the
  community's zone is harmless and is read from the environment or `$HERMES_HOME/.env`.
- **User.** `AV_BOX_USER` (default `hermes`). It refuses to start (exit 78) when that user is missing, is
  root, or when `AV_BOX_USER` is empty while the supervisor is root.
- **Stop.** On SIGINT or SIGTERM it passes the same signal to Hermes and exits when Hermes does. After
  the grace period it kills Hermes's process group (its children too). The grace is 4 s by default, so it is
  gone inside the 5 s Fly leaves between its two signals (hosting spec 4.1); a host that raises
  `kill_timeout` sets `AV_BOX_STOP_GRACE_S` to match (seconds, at most 300; it is not passed to Hermes).
- **Exit.** When Hermes exits by itself the supervisor exits with the same code and the host's restart
  policy takes over. It does not restart Hermes itself.
- **No listener.** It opens no port.

## Tests

```
python3 -m pytest box-image/tests -q
```

They run the supervisor directly, without Docker and without root: the names-only environment, the exit
code, the exit on each signal (with a child that flushes and with one that ignores the signal), the
refusals, and that the source has no listener.

## What needs a built image to check

- The build itself, on a real pinned Hermes image (`HERMES_IMAGE`).
- The uid drop: as root in the container, Hermes's uid, gid and groups are those of `hermes`.
- `/proc/<hermes pid>/environ` in the container holds only the named variables.
- `docker stop` (and Fly's SIGINT, then SIGTERM) ends the container inside the limit, and Hermes has
  flushed its files. The flush time is measured in B3 of the plan.
- Nothing listens: `ss -ltn` in the container is empty.
