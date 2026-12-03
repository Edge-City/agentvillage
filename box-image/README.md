# box-image

The container image of a Village box, for hosts that take an image (Fly, Maritime). It is the first piece
of v3 sleep/wake hosting (hosting spec 3.1). **Nothing uses it yet**: Railway boxes are a checkpoint plus
the overlay install, and no build job or installer reads this folder.

| File | What it is |
|---|---|
| `Dockerfile` | A pinned Hermes image, the user `hermes` with its home at `/home/hermes`, and the supervisor as the entrypoint, run by `/usr/bin/python3 -I` (an absolute path, isolated: no PATH lookup, no PYTHON* variable, nothing imported from the script's folder; the build checks that interpreter is root's). No `EXPOSE`. |
| `supervisor.py` | The root first process. Starts `hermes gateway run` as the user `hermes` with only the named variables; exits on SIGINT and SIGTERM. Standard library only. |
| `hermes-env.names` | The named list: the only variables Hermes may see (box agent design 2.1). |
| `patch_telegram_conflict.py` | The Telegram conflict patch (upstream's v0.23.1 fix, carried early), applied to the base's Hermes by the build, as root (below). |

## What the supervisor does

- **Environment.** Hermes gets a fresh environment holding the names in `hermes-env.names` that the host
  env sets, and nothing else. It is `env -i` plus the list, done through exec's own environment, so no
  value is written into a command line. `PATH` gets a default when the host sets none. `HOME` is not on
  the list (see Home). `AV_COMMUNITY_TIMEZONE` and `AV_SLEEP_MODE` are on the list beside 25 of the design note's 26 names (all
  but `HOME`): the community's zone is harmless and is read from the environment or `$HERMES_HOME/.env`, and the
  sleep-mode switch must be in Hermes's own environment for the Telegram conflict patch (below) to act. The relay
  connector's names (`GATEWAY_RELAY_URL`, `_ID`, `_SECRET`, `_PLATFORMS`, `_BOT_IDS`, `_WAKE_URL`) and
  `HERMES_SCALE_TO_ZERO` are on it too (spec v8 3.1): Hermes reads each from its own environment. So are Fly's
  `FLY_APP_NAME` and `FLY_MACHINE_ID` (ids, not credentials; the lead's ruling of 3 Dec): Hermes's self-suspend arms
  only with both. `FLY_API_TOKEN` is not on the list. **Listing the names does not make self-suspend work**
  (ov#652 review S2): Hermes suspends through the `/.fly/api` socket, which Fly mounts `root:root 0755`, and
  this image does not grant it to `hermes` the way Hermes's own image hook does (`docker/stage2-hook.sh`). With
  `HERMES_SCALE_TO_ZERO` on, every suspend fails `EACCES`, Hermes abandons it and re-dials: fail-awake, nothing
  lost, the control plane's backstop the only sleep. The grant is the B2 image's, after each socket verb is
  measured. Until then the control plane leaves `HERMES_SCALE_TO_ZERO` unset; nothing in this repo sets it.
  `HERMES_HOME` is passed on as the host sets it; the supervisor does not invent it.
- **Home** (lead ruling on ov#647 review N1). The agent's home is `/home/hermes` on every host, as on
  Railway. The Dockerfile makes it `hermes`'s passwd home: the pinned Hermes base has the user (uid 10000)
  with the home `/opt/data`, and that is replaced with `usermod -d` (nothing is moved; `/opt/data` stays as
  the base left it, holding only the skeleton dotfiles, and is no one's home). Hermes's `HOME` is always that
  passwd home, whatever the host env says (a container runtime gives root's `/root`), and its working
  directory is that home. With `AV_BOX_USER` empty (a run outside the image, not as root) Hermes gets no
  `HOME`.
  - The control plane mounts the box's volume directly at `/home/hermes`, so at start it may be a fresh,
    root-owned mount hiding the image's directory. Before Hermes starts, as root, the supervisor makes sure
    the home is a real directory `hermes` owns: missing, it is made (0700); owned by root, its top directory
    is given to `hermes` (its mode is kept; nothing inside is touched, no recursion); owned by `hermes`, it is
    left as it is.
  - It refuses to start (exit 78) when the home is a link, is not a directory, is owned by anyone else, or is
    reached through a directory that someone other than root could change. Every directory from `/` down is
    opened from the one above without following a link, and the home is checked and changed through one
    open descriptor, so the agent cannot point root's chown at anything else.
- **User.** `AV_BOX_USER` (default `hermes`). It refuses to start (exit 78) when that user is missing, is
  root, or when `AV_BOX_USER` is empty while the supervisor is root.
- **Stop.** On SIGINT or SIGTERM it passes the same signal to Hermes and exits when Hermes does. After
  the grace period it kills Hermes's process group (its children too). The grace is 4 s by default, so it is
  gone inside the 5 s Fly leaves between its two signals (hosting spec 4.1); a host that raises
  `kill_timeout` sets `AV_BOX_STOP_GRACE_S` to match (seconds, at most 300; it is not passed to Hermes).
- **Community record** (v3 O2a). The control plane sets `AV_COMMUNITY_AUDIENCE_ID` (for example
  `agentvillage/mox2026`) and `AV_COMMUNITY_SHARE_LABEL` (the words it tags a shared profile line with) in
  the host env. Before Hermes starts, the supervisor writes the pair to `/opt/av-box/community.json`
  (root's, mode 0644, in the root-owned `/opt/av-box`). village-memory, av-events' USER.md gate and the
  Index readers read the file, never `.env`, so the agent cannot relabel its resident's shared lines. The
  two names are not on the named list, so Hermes never sees them.
  - Neither set: the supervisor refuses to start (exit 78), and Hermes never starts. The readers take a
    missing file for Edge City India 2026 (the Railway path, which never runs this image), so a machine
    whose env lost the pair must not run as India. The control plane sets India's pair explicitly for an
    India box on Fly or Maritime. A file left from an earlier start stays as it was (not removed: no file
    reads as India).
  - Half set, the Private id or label, or a misshapen value: the supervisor refuses to start (exit 78), and
    writes nothing.
- **Exit.** When Hermes exits by itself the supervisor exits with the same code and the host's restart
  policy takes over. It does not restart Hermes itself.
- **No listener.** It opens no port.

## The Telegram conflict patch (build step)

Upstream's own fix, carried early: NousResearch/hermes-agent PR #150983 (issue #143871, merge commit
`369e7d66e9a4d99979efbc4519bc48ee24921526`), **first released in v0.23.1**. Hermes before it restarts polling after a
Telegram 409 with `drop_pending_updates=True`, which discards every update Telegram holds; the fix passes `False`.
Here the restart passes `False` under `AV_SLEEP_MODE` at run time and `True` otherwise, as the pinned Hermes does
(docs/sleep-mode.md, "The Telegram conflict patch"). **Moving the base to v0.23.1 or later makes the patch
unnecessary:** the build then answers `upstream-fixed`, and the step and the script can be deleted.

The base's `/opt/hermes` is root's and read-only for `hermes`, and the overlay install runs as `hermes`, so the build
patches `plugins/platforms/telegram/adapter.py` as root: `/usr/bin/python3 -I /opt/av-box/patch_telegram_conflict.py`
on the path the base's own Python gives (`HERMES_BUNDLED_PLUGINS`, else `plugins/` beside `hermes_cli`). It prints
`telegram_conflict_patch=<word>`. **The build passes on `applied` or `upstream-fixed` and fails on any other word**:
anchors a Hermes upgrade moved (`anchor-missing`, `anchor-twice`), a base already patched (`already-applied`, or
overlay #650's earlier form, `rewritten`), a foreign patch, a missing file, a patched text that does not compile, or a
failed write. The script is the Python port of `install/hermes_runtime_patches.ts` (the base has no bun, and this
build's context is this folder alone); the TS test holds the two byte-equal. The patched file keeps its owner (root)
and mode.

`AV_SLEEP_MODE` is on the named list, so the switch the host sets reaches Hermes's environment, where the patched line
reads it at run time; off or unset, the restart passes `True`, as before.

## Tests

```
python3 -m pytest box-image/tests -q
```

They run the supervisor directly, without Docker and without root: the names-only environment, the exit
code, the exit on each signal (with a child that flushes and with one that ignores the signal), the
refusals, the home (`test_home.py`, with the user faked as this uid and a home in the test's folder; the
hand-over of a root-owned home is called directly with `os.fchown` recorded), and that the source has no
listener. `test_telegram_patch.py` holds the build step (it exists, root's, before anything drops to `hermes`, its failure fails the build) and runs the script on the Hermes excerpts in `install/tests/fixtures/` for each word, `upstream-fixed` (v0.23.1) included. `test_entrypoint.py` holds the ENTRYPOINT to an absolute interpreter with `-I`, and runs the supervisor with `-I` beside a planted module that it must not import. The home tests point the supervisor's `WALK_ROOT` (where the check of the directories above the home
starts; the literal `"/"` in the image, set by no env variable) at their own folder, so they pass wherever pytest's
temp folder lives: CI's `/tmp` is 1777, which the walk from `/` refuses, and one test holds exactly that.

## What needs a built image to check

- The build itself, on a real pinned Hermes image (`HERMES_IMAGE`).
- The uid drop: as root in the container, Hermes's uid, gid and groups are those of `hermes`.
- The home on the real base: `getent passwd hermes` gives `/home/hermes` with uid 10000, and a fresh volume
  mounted there is `hermes`'s after the first start, its contents untouched. A stand-in for both (a
  `python:3.11-slim` user given the home `/opt/data`, then the Dockerfile's step) was run for ov#647; the
  real image was not.
- `/proc/<hermes pid>/environ` in the container holds only the named variables.
- `docker stop` (and Fly's SIGINT, then SIGTERM) ends the container inside the limit, and Hermes has
  flushed its files. The flush time is measured in B3 of the plan.
- Nothing listens: `ss -ltn` in the container is empty.
