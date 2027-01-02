# box-image

The container image of a Village box, for hosts that take an image (Fly, Maritime). It is the first piece
of v3 sleep/wake hosting (hosting spec 3.1). **Nothing uses it yet**: Railway boxes are a checkpoint plus
the overlay install, and no build job or installer reads this folder.

| File | What it is |
|---|---|
| `Dockerfile` | The image (below): a pinned Hermes image, the user `hermes` with its home at `/home/hermes`, both Hermes patches and its bytecode, Bun, Node and approval-md, the `approvald` user and launcher, the overlay tree at the commit being built, a hygiene check last, and the supervisor as the entrypoint, run by `/usr/bin/python3 -I` (an absolute path, isolated: no PATH lookup, no PYTHON* variable, nothing imported from the script's folder; the build checks that interpreter is root's). No `EXPOSE`. |
| `pins.env` | Every version and checksum the build downloads or copies, one reviewed line each (below). |
| `check_pins.py` | The pins check the build runs before each step that reads the pins, and the tests run on the same file. |
| `image_hygiene.py` | The build's first step (a record of the base's setuid, setgid and capability files) and its last (the hygiene check). |
| `image_check.sh` | The check of a built image, run by CI after the build and by a person the same way ("CI", below). Not in the image. |
| `check_approval_help.py` | The build's check that approval-md offers every flag the launcher passes, and a unix socket. |
| `write_approval_wrapper.py` | Writes `/usr/local/bin/approval`, the wrapper that runs approval-md on the image's own Node by absolute path. |
| `approval-md/` | `package-lock.json`, the lockfile for approval-md's whole dependency tree that the build installs from with `npm ci` (its sha256 pinned): the tree the release was tested with, from approval-md's own lock at its tag. `README.md` is the record of how it was made and how to make it again. |
| `check_approval_md_lock.py` | The build's check of that lock before `npm ci` reads it, and of the tree `npm ci` installed from it. |
| `vendor/` | Byte copies of two control plane scripts, each pinned by sha256: `approvald-launcher.sh` (approvald's launcher) and `hermes-shell-hooks-fail-closed.py` (the shell_hooks patch). |
| `supervisor.py` | The root first process. Checks the box is ready to run (else HOLD), starts approvald, waits for its endpoint, then starts `hermes gateway run --external-supervisor` as the user `hermes` with only the named variables; stops both, gateway first, on SIGINT and SIGTERM. Standard library only. |
| `fly_proxy.py` | The suspend-only proxy for Fly's machine socket: the supervisor's third child, as root. It passes one request, this machine's suspend, and refuses every other (below). Standard library only. |
| `hermes-env.names` | The named list: the only variables Hermes may see (box agent design 2.1). |
| `patch_telegram_conflict.py` | The Telegram conflict patch (upstream's v0.23.1 fix, carried early), applied to the base's Hermes by the build, as root (below). |
| `patch_home_mode.py` | The home mode patch: a credential save keeps the mode `HERMES_HOME_MODE` gives the Hermes home. Applied to the base's Hermes by the build, as root (Home, below). |
| `agent_home_check.py` | What approvald makes of the agent's own files, checked in the finished image by `image_check.sh`. Not in the image. |
| `patch_gate_harden.py` | The gate hardening patch, behind `AV_GATE_HARDEN`, applied to the base's Hermes by the build, as root, sha256 pinned (below). |
| `patch_relay_freeze.py` | The relay freeze patch (a suspended box dials the relay again at once on waking), applied to the base's Hermes by the build, as root (below). |
| `patch_late_reminder.py` | The late reminder patch (a one-time job the box slept through still runs, up to 12 hours late, and says when it was due), applied to the base's Hermes by the build, as root (below). |

## The image

**No image has been built from this Dockerfile yet**, and nothing on a host reads it: Railway boxes are a
checkpoint. CI builds it and checks the result, and pushes it nowhere (the box-image workflow, "CI" below). **An
image built from this change stays in
HOLD with `install-ref-missing`** at every start, even after the control plane's install: the install's lock,
attempt record and receipt (`~/.hermes/av-events/installed-overlay-ref`) are another change, and the image leaves
HOLD only once that change is in the overlay commit the image is built from. Build it from the repo root, on the
host's own builder, for linux/amd64 only, from a clean checkout of the commit to build. The base and the overlay's
commit both come from the checkout, never typed by hand (this is the command CI runs, less its tag):

```
python3 -I box-image/check_pins.py box-image/pins.env &&
test -z "$(git status --porcelain)" &&
docker build -f box-image/Dockerfile \
  --build-arg HERMES_IMAGE="$(sed -n 's/^HERMES_IMAGE_REPO=//p' box-image/pins.env)@$(sed -n 's/^HERMES_IMAGE_DIGEST=//p' box-image/pins.env)" \
  --build-arg OVERLAY_REF="$(git rev-parse HEAD)" \
  -t av-box:local .
```

`HERMES_IMAGE` stays a build argument (a `FROM` cannot read a file), but the build's first step refuses any value
that is not exactly `HERMES_IMAGE_REPO@HERMES_IMAGE_DIGEST` from `pins.env`, so the base is a function of the commit
like every other pin, and another base is a one-line reviewed change there. A dirty tree is refused above because
`OVERLAY_REF` would then name a commit whose files are not the ones in the image.

The build context is the repo root, and **it is an allowlist**: `.dockerignore` starts with `*` (everything out)
and then lets back in only what the image reads. The overlay step copies the whole context into
`/opt/av-box/overlay`, a tree any user in the image can read, so a file nobody named (a stray credentials file, a
local notes folder, a top-level folder added later) never gets in. What is let in:

- `install/`, `skills/`, `plugins/`, `workspace/`: the installer, run from `/opt/av-box/overlay`, reads
  `../workspace`, `../skills` and `../plugins` beside itself (`install/install.ts`), and the skills and plugins it
  copies into the home read only their own folders and each other's.
- `package.json` and `bun.lock`: the build's `bun install --frozen-lockfile` installs `node_modules` from them.
- `LICENSE`: read by nothing at run time; it travels with the code.
- From `box-image/`, only the files the Dockerfile copies by name (the pins, the build scripts, the supervisor, the
  named list, the Telegram patch and the two vendored files): not its tests, README or Dockerfile.

Inside those, `node_modules`, Python and test caches, `.env*` files and session files stay out (the last lines of
`.dockerignore`, which win over the lines before them). Everything else at the top level stays out: `.git`,
`.github`, `docs/`, `mini-apps/` (the installer delivers mini-apps from `skills/`), `release/`, `scripts/`,
`tests/`, `README.md`, `pytest.ini` and the dotfiles. **A new top-level folder gets into the image by one reviewed
line in `.dockerignore` and one in `CONTEXT_TOP_LEVEL` in `tests/test_image_build.py`**; a test fails until every
tracked top-level name is classified as let in or kept out.

What the image holds, all built as root and outside `/home/hermes` (the box's volume mounts there and hides
whatever the image put there):

| Piece | Where | How it is pinned |
|---|---|---|
| Hermes | the base image | `HERMES_IMAGE_REPO` and `HERMES_IMAGE_DIGEST` (the image index that the release tag `v2026.9.24` named on Docker Hub when it was read, 3 Dec 2026; a tag can move, the digest cannot); passed as the build argument `HERMES_IMAGE`, with no default, which the build refuses unless it is exactly those two joined by `@` |
| Two Hermes patches | the base's Hermes checkout (`/opt/hermes`), root's | the Telegram conflict patch (`patch_telegram_conflict.py`, build passes on `applied` or `upstream-fixed`) and the shell_hooks fail-closed patch (`vendor/hermes-shell-hooks-fail-closed.py`, sha256 pinned, build passes only on its `shell_hooks_patch applied` line) |
| The home mode patch | `hermes_constants.py` in the same checkout | `patch_home_mode.py`, build passes only on `home_mode_patch=applied` |
| The late reminder patch | `cron/jobs.py`, `cron/scheduler_prompt.py` and `cron/scheduler.py` in the same checkout | `patch_late_reminder.py`, build passes only on `late_reminder_patch=applied` |
| Bytecode | the same checkout and Hermes's venv | `compileall` at build, after both patches; `hermes` cannot write `__pycache__` there |
| Bun | `/opt/av-box/bin/bun`; linked as `/usr/local/bin/bun`, where the agent's own commands (`bun skills/...`) and the scheduled jobs' shims find it: the agent's terminal is a login shell, whose PATH is `/etc/profile`'s | `BUN_VERSION`, `BUN_SHA256` (the x64 zip) |
| The overlay | `/opt/av-box/overlay`, read-only for `hermes`, with its `node_modules` from `bun.lock` | the commit being built, recorded in `/opt/av-box/OVERLAY_REF`; an image is built from a release tag |
| Node | `/opt/node`; linked as `/usr/local/bin/node`, `npm`, `npx` only for a name the base does not have (a Node the base ships is never replaced or repointed) | `NODE_VERSION`, `NODE_SHA256` (the x64 tarball) |
| approval-md | `/opt/node/lib/node_modules/approval-md` (where `npm install -g --prefix /opt/node` put it), its dependencies in its own `node_modules` from the lock, by `npm ci` with no install script; better-sqlite3 built by the build's own node-gyp call; CLI `/usr/local/bin/approval`, a root-owned wrapper that runs `/opt/node/bin/node` on the package's bin script by absolute path, whatever PATH says (and npm's link `/opt/node/bin/approval`, as before) | `APPROVAL_MD_VERSION`, `APPROVAL_MD_INTEGRITY` (the tarball's sha512), `APPROVAL_MD_LOCK_SHA256` (the lock's sha256; every package in the lock has a sha512) |
| approvald | user `approvald`, uid 10001, its own group, no home, nologin; launcher `/opt/approvald/bin/approvald` | the control plane's launcher, `vendor/approvald-launcher.sh`, sha256 pinned (`APPROVALD_LAUNCHER_SHA256`, from `CP_COMMIT`) |
| Build tools | the distribution's `build-essential`, `curl`, `ca-certificates`, `xz-utils` | the base's package sources; `curl` is needed at run time (the approval hook's shim calls it) |
| Hygiene check | the last build step | no store, no token, no new setuid, setgid or capability, installed trees root's |

The control plane's commands on an image box use `/opt/av-box/overlay` as the checkout and
`/opt/av-box/bin/bun` as Bun (not `~/.hermes/edge-src` and `~/.bun/bin`).

### The pins

`pins.env` holds every pin, `NAME=value`, with a comment above each saying where the value comes from. **A pin
changes by one reviewed line in that file**: the Dockerfile repeats no value of it (a test holds that). Before
any step reads the file, the build runs `check_pins.py`, which refuses a missing, empty or misshapen value, the
literal `PENDING` (a pin someone has yet to fill), an unknown name, and any line that is not a plain
assignment, so the file can be sourced in `sh` safely. The tests run the same script on the real file (which
must pass) and on bad copies. The vendored files' sha256s are pinned beside the control plane commit they were
copied from; a test recomputes each and the build checks each before it is used. The same holds for approval-md's
lock, `approval-md/package-lock.json` (`APPROVAL_MD_LOCK_SHA256`). The lock is seeded from approval-md's own lock at
the release's tag, so the image installs the tree that release was tested with. A test also holds the lock's root
to `APPROVAL_MD_VERSION`, and its record (`approval-md/README.md`) to `APPROVAL_MD_INTEGRITY` and to the tag
`v<APPROVAL_MD_VERSION>`. A new approval-md version therefore needs a new lock, made as that record says.

The Hermes base is pinned in the same file: `HERMES_IMAGE_REPO` (`nousresearch/hermes-agent`, pulled from Docker
Hub with no login) and `HERMES_IMAGE_DIGEST`, the digest of the image index the release tag named on the day it
was read. `check_pins.py --image` (the build's first step) refuses a `HERMES_IMAGE` that is not by digest
(`image-not-by-digest`, a tag alone included), names another digest (`image-digest-mismatch`), or names another
repository or carries a tag beside the digest (`image-repo-mismatch`).

`HERMES_VERSION` is a label: the build does not compare it with the base (nothing inside the base that a build
step can read cheaply is known to give its release tag). CI can compare it with the base image's own version
label from outside. Both patches are checked against the base's real files instead.

### Each build step

Each step prints one `<step>=<word>` line (the shell_hooks patch's own report goes to stderr) and fails the
build on anything unexpected. In order:

1. `/opt/av-box` made root's; the supervisor's interpreter checked; the pins checked, and `HERMES_IMAGE` held to
   them (exactly the pinned repository and digest); the base's setuid, setgid and file-capability files recorded
   (`image_hygiene.py baseline`).
2. `hermes_managed_scope`: no Hermes managed scope. Hermes reads `/etc/hermes` as its managed scope whenever that
   directory exists (`hermes_cli/managed_scope.py` `get_managed_dir`), and in managed scope the approval gate's
   live self-check refuses the install (`hermes-managed-scope`). The pinned base ships `/etc/hermes` holding only
   its provenance record, `image-provenance.json`: the build refuses anything else there, moves that file to
   `/opt/av-box/hermes-image-provenance.json` (root's, 0444), removes the directory, and passes only when Hermes's
   own `get_managed_dir()` answers None (`absent` for a base without it). Hermes reads the record only to refuse an
   in-place `hermes update`, which it still refuses without it (the base's `/opt/hermes/.install_method` says
   `docker`). The image check asks again as `hermes`: `hermes_not_managed`.
3. The user `hermes` and its home, as B1 made them.
4. `exec_programs`: `/usr/sbin/runuser`, `/bin/bash` (the control plane's host exec runs `runuser -u hermes --
   bash`) and `/bin/sh` (approvald's loop) are on the base, and each resolved file and every folder above it is
   root's and not writable by group or other.
5. `telegram_conflict_patch`, then `shell_hooks_patch`, then `gate_harden_patch`, then `relay_freeze_patch`, then
   `late_reminder_patch`, all as root, against the checkout
   Hermes's own Python finds (the folder above `hermes_cli`).
6. `hermes_bytecode`: a lenient pass over the whole checkout and venv (as the control plane's checkpoint build,
   which ignores files that do not compile, such as test fixtures), then a strict pass: Hermes's `agent`,
   `cron`, `gateway` and `hermes_cli` packages and the patched files must compile.
7. `build_packages`: the distribution packages above.
8. `bun_install`, `node_install`, `approval_md_install`, as the checkpoint build installs each: checksum before
   use, root-owned trees, versions read back. x86_64 only (`arch-unsupported` otherwise). Unlike the checkpoint
   build, the image's Node never replaces the base's: a base with `/opt/node` is refused, and a
   `/usr/local/bin/node`, `npm` or `npx` the base has is kept (`node_install: the base's /usr/local/bin/<name> is
   kept` on stderr), but only if it is safe: the entry and its fully resolved target (`readlink -f`) root's, the
   target a regular file not writable by group or other and not setuid or setgid, and every folder on the way to it
   root's and not writable by group or other. Otherwise the build fails, `node_install=base-node-unsafe <name>`. The
   hygiene step judges the three names again, whoever put them there (present: judged; absent: fine).
   approval-md is installed from its lock, never by `npm install`.
   - **Lock check:** the lock's sha256 must equal its pin, and `check_approval_md_lock.py lock` judges it: the root
     is approval-md at the pinned version, every other entry is a registry tarball of its version with a sha512,
     and no entry has an install script except better-sqlite3.
   - **Unpack:** the checked tarball is unpacked at `/opt/node/lib/node_modules/approval-md`, and the lock is put
     beside its `package.json`.
   - **Install:** `/opt/node/bin/npm ci --omit=dev --ignore-scripts` runs there, with `npm_config_ignore_scripts=true`
     for every npm call in the step. npm installs only what the lock names, checks each tarball's sha512 against
     it, and refuses a lock that disagrees with the package.
   - **Tree check:** `check_approval_md_lock.py tree` holds the installed tree to the lock, with the same packages at
     the same versions. It reads each installed `package.json` and finds no install script or `binding.gyp`
     except better-sqlite3's.
   - **Native build:** better-sqlite3 is built by the step itself. It runs node-gyp from the checked Node tarball
     with `--nodedir=/opt/node` (no header download), `--python=/usr/bin/python3` and `/opt/node/bin` first on
     PATH, then loads the module once. better-sqlite3's own install script never runs, so prebuild-install
     downloads no binary.
   - **Wrapper:** `/usr/local/bin/approval` is
   written as a wrapper (`#!/bin/sh`, then `exec /opt/node/bin/node <the bin script> "$@"`): no PATH lookup, no
   `env node`. The build refuses an `approval` command the base already has.
9. `approvald_user`: uid 10001 exactly; refused if that uid is someone else's, if `hermes` holds it, or if an
   existing `approvald` has another uid, group or shell.
10. `approvald_launcher`, then `approval_md_capabilities`: `approval up --help` and `serve --help`, run as
    `approvald` from an empty environment, name every flag the launcher passes, and `serve` takes `unix:<path>`.
11. `overlay`: the context at `/opt/av-box/overlay`, `bun install --frozen-lockfile --production` there as root,
    the tree made root's and not writable by group or other, `OVERLAY_REF` (required, 40 hex) written to
    `/opt/av-box/OVERLAY_REF` (root's, 0644, one line).
12. `image_hygiene`: last (`image_hygiene.py` lists each finding): `check /opt/av-box/build/baseline.json
    --hermes-patched`, where `--hermes-patched` has the script ask Hermes's own interpreter for the two patched
    files, as the patch steps find them. The image check runs the same line in the finished image.

## What the supervisor does

**The approvald user.** The supervisor needs the `approvald` user (uid 10001), which the image now makes. An
image built from an earlier Dockerfile, without it, exits 78 at every start, before anything starts, with one
line on stderr naming the missing user (`refused to start: no such user: approvald (approvald-user)`). That is
on purpose: the B2 checks are never skipped to make such an image run.

It owns two children, started in this order: **approvald** (the approval daemon, through the control plane's
launcher) and the **Hermes gateway**. In order, at each start:

1. **One-time checks** (exit 78 on any refusal, nothing started): the named list, the user, the stop settings,
   the community record, the job policy, the home. They run once; a SIGUSR1 never runs them again.
2. **Is the box ready to run?** As root, through open descriptors (each path below the agent's home opened
   from the directory above it without following a link, and judged by `fstat`, so the agent cannot swap a link
   in). In this order, the first that fails gives the HOLD word:
   - `approvald` user missing, or its uid is not 10001: **exit 78**, not a hold (see "The approvald user").
   - `store-missing`, `store-not-dir` (a link counts), `store-owner`, `store-mode`: the store
     `/home/hermes/.approvald` must be a real directory owned by uid 10001, mode exactly 0700.
   - `env-missing`, `env-owner`, `env-mode`: its env file `/home/hermes/.approvald/env` must be a regular
     file owned by uid 10001, mode exactly 0600. The supervisor looks at it and never reads it.
   - The image's overlay ref `/opt/av-box/OVERLAY_REF` unreadable or empty: **exit 78**, a fault of the image.
   - `install-ref-missing`, `install-ref-mismatch`: `~/.hermes/av-events/installed-overlay-ref` (one line,
     written by the overlay install on success) must equal the image's ref. A new image on an old volume lands
     here until the install has run again. The agent can write this file; faking it skips only an install of
     files it can already edit.
3. **HOLD** (not ready): nothing starts. One line `av-box: hold reason=<word>` on stderr, again only when the
   word changes. The supervisor stays up and reaps orphans. It checks again **only on SIGUSR1** (no timer): the
   control plane provisions by host exec (approvald's root step, then the install as `hermes`), then sends
   SIGUSR1 as root. SIGINT or SIGTERM in HOLD exits at once (128 + the signal). Nothing in HOLD ever creates,
   chowns or initialises the store: a store the agent moved aside or replaced with its own folder stays HOLD
   (`store-owner`), and only the control plane repairs it.
4. **The store's pin.** The store sits in the agent's home, and the agent owns the home: once the store has
   been checked, the agent could rename `/home/hermes/.approvald` aside and put a folder of its own (with an env
   file of its own) at that path, and approvald, running as uid 10001, would then source the agent's file. So no
   path through the home is trusted after the check. The supervisor keeps the descriptor it checked the store
   on, and, as root, bind-mounts that directory (by `/proc/self/fd/<fd>`, not by path) onto
   `/run/av-approvald-store`, a folder it makes root's, 0755, under the root-owned `/run`. It then checks through
   the pin, by descriptor, that it is the same directory (device and inode), still approvald's and 0700, with
   its env file approvald's, regular and 0600. Any failure: `av-box: refuse reason=store-pin` (with the errno
   name when the mount itself failed), anything mounted is detached, **exit 78**. This is not a HOLD: the control
   plane cannot repair it. A pin left from an earlier start is detached first. The pin is made once, after the
   last ready check that passes and before approvald's first start; a gateway restart never makes it again; it
   is detached (best effort, a failure only logged) on every way out. From then on approvald sees only the pin.
   The mount is libc's `mount(2)` through `ctypes`, run by nothing on PATH.
5. **Ready:** `/run/av-approvald` is made fresh, as root: made if missing, owned by uid 10001, mode 0755, and
   any `serve.sock` left in it removed. It refuses (78) a link, a non-directory, or a folder that neither root
   nor approvald owns. Because it is emptied first, an endpoint there can only come from the approvald
   started next; a leftover never counts as ready.
6. **approvald** starts as uid 10001 (its passwd groups), in its own session, stdin `/dev/null`, its working
   directory the pin, with exactly three variables: `HOME` (the pin), `TMPDIR` (the pin's `run`) and
   `PATH=/usr/local/bin:/usr/bin:/bin`. Nothing from the host env. The command is the control plane's own loop
   form: `/bin/sh -c 'set -a; . "$1"; set +a; exec "$2"' av-approvald /run/av-approvald-store/env
   /opt/approvald/bin/approvald`. The paths in the env file itself (`APPROVAL_STORE`, `APPROVAL_RUN_DIR`) must
   name the pin too, not the home's path (the control plane writes them).
   The env file's values reach approvald only through that shell; the supervisor never parses, logs or passes
   them, and they never reach the gateway.
7. **Wait for ready:** every 0.2 s, for at most `AV_BOX_APPROVALD_READY_S` (default 30 s, at most 120),
   until `/run/av-approvald/serve.sock` exists, is a unix-domain endpoint (by `lstat`) and uid 10001 owns it
   (the env file's `APPROVAL_SERVE_LISTEN` must name it). A look at the file only: the supervisor makes no
   connection, and an approvald that has bound but not yet begun to accept is covered by the hook, which fails
   closed. approvald exits first, or the bound passes: its process group is stopped, `av-box: approvald not
   ready`, **exit 69**, and the gateway never starts.
8. **The gateway** starts as before (named list, `HOME`, working directory, user), with the command
   `hermes gateway run --external-supervisor`: Hermes's own restart (an in-chat `/restart` or an update) then
   exits back to the supervisor with status 75 instead of spawning a gateway the supervisor did not start.
   approvald must still be alive at that moment (a reap just before); if it has exited, the gateway is not
   started: `av-box: approvald exited`, **exit 69**.

**While both run** (one wait loop reaps every child, orphans included):
- approvald exits, with any status, 0 included: `av-box: approvald exited`, the gateway is stopped (SIGTERM,
  its grace, then SIGKILL of its group), **exit 69**. approvald is never restarted: with the host's restart
  policy "no" the box stays down until the control plane wakes it, and the hook fails closed meanwhile.
- The gateway exits with 75: it is started again (same environment); approvald stays up with the same pid. A
  restart is a start after an exit 75 (the first start is not one). The supervisor keeps the restarts' times on
  a monotonic clock and drops those more than 600 s old; if 5 remain, it does not restart: `av-box: gateway
  restart limit`, approvald is stopped, **exit 69**. So the sixth restart inside any 600 s is refused.
- The gateway exits with anything else: approvald is stopped, and the supervisor exits with the gateway's code.
- approvald's rule wins: if both are found exited in one pass, or approvald exits between an exit 75 and the
  restart, the gateway is not started again and the exit is 69. A stop signal beats a restart.
- After any gateway exit, its process group is killed: nothing it started outlives it.
- SIGUSR1 outside HOLD is ignored. Any number of SIGUSR1 start at most one pair of children; one that arrives
  after a stop signal starts nothing.

 Hermes gets a fresh environment holding the names in `hermes-env.names` that the host
  env sets, and nothing else but the supervisor's constants (`GATEWAY_CONSTANTS`:
  `HERMES_GATEWAY_EXTERNAL_SUPERVISOR=1`, so the home stays the one the supervisor gives and a profile pointer file
  in it is not followed; and `HERMES_HOME_MODE=0701`, see Home). It is `env -i` plus the list, done through exec's own environment, so no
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
  `HERMES_HOME` is on the list, but in the image the supervisor sets it itself (see Home).
- **Home** (lead ruling on ov#647 review N1). The agent's home is `/home/hermes` on every host, as on
  Railway. The Dockerfile makes it `hermes`'s passwd home: the pinned Hermes base has the user (uid 10000)
  with the home `/opt/data`, and that is replaced with `usermod -d` (nothing is moved; `/opt/data` stays as
  the base left it, holding only the skeleton dotfiles, and is no one's home). Hermes's `HOME` is always that
  passwd home, whatever the host env says (a container runtime gives root's `/root`), and its working
  directory is that home. With `AV_BOX_USER` empty (a run outside the image, not as root) Hermes gets no
  `HOME`.
  - **Hermes's data folder is `<home>/.hermes`**, so `/home/hermes/.hermes`, on the volume. The supervisor gives
    Hermes that `HERMES_HOME` whatever the host env says, and the Dockerfile sets the same value as the image's
    `ENV` for the processes the supervisor does not start (the control plane's host exec). The pinned base's
    image config has `HERMES_HOME=/opt/data`, a folder off the volume: passed on as it came, Hermes would read
    `/opt/data/.env` and never the `$HOME/.hermes/.env` the control plane's setEnv writes, and a stop would lose
    its state. A host value that differs is logged by name and not used. With `AV_BOX_USER` empty, `HERMES_HOME`
    is passed on as the host sets it.
  - The control plane mounts the box's volume directly at `/home/hermes`, so at start it may be a fresh,
    root-owned mount hiding the image's directory. Before Hermes starts, as root, the supervisor makes sure
    the home is a real directory `hermes` owns: missing, it is made (0700); owned by root, its top directory
    is set to 0700 and given to `hermes` (a fresh volume's top is root's 0755, which would leave the home open
    to every user; nothing inside is touched, no recursion); owned by `hermes`, it is left as it is, its mode
    too.
  - **approvald may pass through the home, and nothing more** (`open_home`, right after that, at every start, on a
    fresh volume and on one that was already the agent's). approvald judges where a write lands, and from
    approval-md 0.4.12 its launcher names the agent's home (`APPROVAL_AGENT_HOME`), so the agent's own notes and
    skill scripts are not "another user's home". It does that only for a path it can look up: search (x) on every
    folder on the way. So the home's group becomes approvald's, with exactly x (0710): approvald's user and no one
    else; no listing, no write, no ownership. `.hermes` is 0701 (`HERMES_HOME_MODE`, Hermes's own setting for "pass
    through, no listing", a constant in the gateway's environment and the image's `ENV` for host execs); "others"
    there are only those the home lets in. Hermes set that folder back to 0700 at every save of `auth.json`;
    `patch_home_mode.py` makes that save keep the setting. approvald's own `HOME`, store and settings stay outside
    this home.
  - What that opens: a folder the agent makes with the usual umask (0755) can also be listed, and a file it makes
    0644 read, by approvald. `.env`, `auth.json` and the approval token are 0600 and stay closed.
  - What stays guarded: any path through a folder approvald cannot pass (`~/.ssh`, and every 0700 folder: the
    ones the control plane or a memory restore makes 0700 too), `~/.bashrc` and the other start-up files, a link
    that leads out of the home, another user's home. The agent can close its home or `.hermes` again; every write
    in it then asks, until the next start.
  - It refuses to start (exit 78) when the home is a link, is not a directory, is owned by anyone else, or is
    reached through a directory that someone other than root could change. Every directory from `/` down is
    opened from the one above without following a link, and the home is checked and changed through one
    open descriptor, so the agent cannot point root's chmod or chown at anything else.
- **User.** `AV_BOX_USER` (default `hermes`). It refuses to start (exit 78) when that user is missing, is
  root, or when `AV_BOX_USER` is empty while the supervisor is root.
- **Limits** (O.196). The gateway starts under `RLIMIT_NPROC` 512, soft and hard (`GATEWAY_NPROC`), and nice
  +10 (`GATEWAY_NICE`), set in its child after the switch to `hermes` and before exec, so its whole tree
  inherits both. Linux counts every process and thread of the user, so once `hermes` has 512 the gateway's
  tree cannot start another, and a busy agent still leaves the CPU to root: a starved box still runs the
  control plane's root exec, which applies a stricter approval choice. approvald, the supervisor and root's
  exec are not limited. Outside the image, with no switch of user, the gateway keeps its own limits.
  While the gateway runs, the supervisor counts `hermes`'s tasks, threads included, from `/proc` at most once a
  minute. When the count passes 80 percent of the cap: one line `av-box: gateway-nproc-high tasks=<n> cap=512`,
  not repeated while it stays there, written again only after it has fallen back.
- **Stop.** On SIGINT or SIGTERM, in any state after the start: the same signal to the gateway only. When the
  gateway has exited, or its grace has passed, its whole process group is killed (its children too). Then
  SIGTERM to approvald, its own grace, and its whole process group is killed. So approvald outlives the gateway
  and its ledger flushes last. Then the supervisor exits 128 + the signal. A second stop signal during the stop
  changes nothing. A stop during the wait for ready stops approvald the same way; a stop in HOLD, during the
  wait for ready, or between an exit 75 and the restart leaves no child alive. Each step has its own monotonic
  deadline (no timer signal). Four settings, from the host env, none passed to either child:

  | Setting | Default | Most | What |
  |---|---|---|---|
  | `AV_BOX_STOP_GRACE_S` | 15 s (B1 had 4 s) | 300 | the gateway's grace |
  | `AV_BOX_APPROVALD_STOP_GRACE_S` | 12 s | 60 | approvald's grace, after the gateway's |
  | `AV_BOX_APPROVALD_READY_S` | 30 s | 120 | the bound on approvald's readiness |
  | `AV_BOX_STOP_TIMEOUT_S` | 30 s | 300 | the host's stop timeout, as the control plane sets it at create |

  A value that is not a number of seconds in (0, most] is a refusal (exit 78; the line names the setting, never
  its value). The two graces run one after the other, and the supervisor cannot see the host's timeout, so it
  refuses (78) unless gateway grace + approvald grace + 2 s (the kills and the reaping) is at most
  `AV_BOX_STOP_TIMEOUT_S`. The defaults give 15 + 12 + 2 = 29 s, under the control plane's 30 s. A host that
  raises its stop timeout raises `AV_BOX_STOP_TIMEOUT_S` with it. The graces are proposals until the flush time
  is measured (B3 of the plan).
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
- **Job policy** (v3 O4). The control plane sets `AV_COMMUNITY_JOBS` in the host env: the post-village jobs
  that are on for this box's community, as a comma list of the overlay's policy keys with no spaces
  (`daily_digest`, `opportunity_midday`, `opportunity_evening`, `negotiation_summary`, `pending_alert`,
  `zzz_pairs`, `zzz_event_autonomy`, `zzz_owner_repeating`, `welcome_seed`). Before Hermes starts, the
  supervisor writes it to `/opt/av-box/post-village-policy.json` (root's, mode 0644, replaced whole, beside the
  community record) as `{"version": 1, "enabled": [<keys>]}`, the keys in that order. That is the overlay's own
  policy shape: its parser (`parsePostVillagePolicy`, `skills/index-network/scripts/post-village-policy.ts`)
  takes it, and a test holds the nine keys equal to its `POST_VILLAGE_KEYS`. The policy file the overlay reads
  today is in the agent's home, so the agent can open its own gate; this one it cannot write. `AV_COMMUNITY_JOBS`
  is not on the named list, so Hermes never sees it.
  - A list is malformed when an item is not one of the nine keys (an empty item, so a leading, trailing or
    doubled comma; a space; a capital; any other character) or names a key twice.
  - What the supervisor does turns on `AV_SLEEP_MODE`, read from the host env exactly as the overlay's switch
    reads it (`install/sleep_switch.ts` `sleepModeOn`: `1`, `true`, `yes` or `on`, in any case, with whitespace
    trimmed; anything else is off), and never from the agent's `.env`:

    | `AV_SLEEP_MODE` | `AV_COMMUNITY_JOBS` | The supervisor |
    |---|---|---|
    | on | a valid list | writes the file, with those keys enabled |
    | on | unset or empty | writes the file with an empty `enabled` list: every covered job is refused |
    | on | malformed | refuses to start (exit 78) and writes nothing; the line names the variable, never its value |
    | off | unset or empty | writes no file and touches nothing: the box as it was before this change |
    | off | malformed | ignores it and writes no file; one line names the variable, never its value; the box starts |
    | off | a valid list | writes the file (the list is the control plane's word either way) |

  - The root filesystem is fresh after every stop, so the file is written at every start. A refusal leaves a
    file from an earlier start as it was. The reader of this path in the overlay is a separate change; Railway
    boxes have no `/opt/av-box`, and nothing changes for them.
- **Pidfile.** `/run/av-supervisor.pid` (root's, mode 0644 whatever the umask, in the root-owned `/run`) holds the
  supervisor's pid in decimal and one newline. It is what the host's go signal (SIGUSR1) is sent by: on a host that
  runs its own init the image's entry point is not pid 1, so the control plane reads the pid here instead of
  assuming 1. The file is a pointer, not a proof: a reader must still verify the process (its argv, its executable,
  uid 0) before it signals. The supervisor writes it as root, right after its signal handlers are installed (so
  the file's presence means SIGUSR1 is handled) and before the one-time checks, as a fresh temp file renamed over
  the name (a file left from an earlier start, or a link, is replaced, never followed). A failed write does not
  stop the box: one line, `pidfile /run/av-supervisor.pid: not written (<errno name>)`, any file at the name
  removed, and the control plane falls back to its process match. It is removed on every way out of the
  supervisor (a refusal, a stop, an exception), only by the process that wrote it and only while it still holds
  that pid. A supervisor killed by SIGKILL leaves it, which is why the reader verifies the process.
- **Exit codes.** The host's restart policy decides what happens after any of them.

  | What happened | Exit |
  |---|---|
  | A refusal: the named list, the user, a malformed setting or graces over the stop timeout, the community record, a malformed job list with sleep mode on, the home, no `approvald` user or the wrong uid, no image ref, a bad run folder, the store's pin (`av-box: refuse reason=store-pin`) | 78 |
  | approvald not ready in time, or it exits before ready | 69 |
  | approvald exits while running, with any status, 0 included (or just before the gateway's start) | 69 |
  | The gateway's restart limit | 69 |
  | approvald cannot be started | 127 (the gateway is never started) |
  | The gateway cannot be started | approvald is stopped, then 127 |
  | A stop signal, in any state | 128 + the signal |
  | The gateway exits by itself, not 75 | its own code, after approvald is stopped |

  Hermes's own codes pass through as they are (its 78 is a fatal configuration of the gateway, not a refusal
  of the supervisor's; the stderr lines tell them apart).
- **No listener.** It opens no port and imports no network code. Its one socket is the Fly proxy's unix-domain
  listener (below), made for that child. approvald listens on a unix-domain endpoint under `/run/av-approvald`, not
  a port, so nothing listens on the network.
- **No PATH lookup as root.** What the supervisor itself runs as root it names by absolute path (`/bin/sh`).

## The Fly machine socket (v3 O1b)

**What.** Stock Hermes suspends its own machine with one HTTP request on the unix socket `/.fly/api`:
`POST /v1/apps/<FLY_APP_NAME>/machines/<FLY_MACHINE_ID>/suspend HTTP/1.1`, with `Host: flaps`, `Content-Length: 0`,
`Connection: close` and no body. Fly mounts that socket root's, so the user `hermes` cannot open it. On Fly the
supervisor puts a socket of its own at that path, and a small proxy, `fly_proxy.py`, passes that one request to Fly's
socket and refuses every other. Hermes is not patched. Hermes arms its own suspend only when both `FLY_` names
are in its environment and `/.fly/api` exists, so the named list must carry the two names; this change does not
touch the list.

**Why not a grant.** Handing Fly's socket to the agent's group would give the agent's shell the whole Machines API:
stop, destroy, exec, a config update that opens a service, calls on other machines and volumes. So root keeps the
real socket, and root's code decides what passes. The agent can suspend its own machine at will, which is the point;
a suspended box wakes on the next message.

**The three paths.**

| Path | What it is |
|---|---|
| `/.fly/api` | What Hermes dials. After the setup it is the proxy's socket, bind-mounted over Fly's. |
| `/run/av-fly/real.sock` | Fly's own socket, bind-mounted here. `/run/av-fly` is root's and 0700, so only root reaches it. |
| `/run/av-fly/proxy.sock` | The proxy's listening socket: owner root, group the gateway user's primary group, mode 0660. |

**The setup**, as root, once, after the home and before HOLD (so before any child, at every start; the root
filesystem is fresh after every stop). Each step is checked before the next:

1. `FLY_APP_NAME` and `FLY_MACHINE_ID` from the host env. Either unset, or nothing at `/.fly/api`: not on Fly.
   Nothing is made, no line is written, the box starts.
2. Their shapes (app `[a-z0-9][a-z0-9-]{0,62}`, machine `[a-z0-9]{1,32}`), and `/.fly/api` a unix socket by `lstat`,
   reached through directories only root can change (opened one by one from `/`, no link followed). A link there is
   a failure.
3. `/run/av-fly` made fresh, root's, 0700: a mount left at `real.sock` and a folder left from an earlier start are
   detached and removed first.
4. `/.fly/api` bind-mounted onto `/run/av-fly/real.sock` (a fresh empty file as the target; libc's `mount(2)`, as the
   store's pin is), and checked through the mount: a socket, the device and inode step 2 saw.
5. The supervisor binds `/run/av-fly/proxy.sock` itself, gives it to root and the group, mode 0660, and listens
   (backlog 8).
6. `proxy.sock` bind-mounted over `/.fly/api`, checked through `/.fly/api`: a socket, `proxy.sock`'s device and inode,
   its group and mode.
7. The proxy child: `/usr/bin/python3 -I /opt/av-box/fly_proxy.py`, as root, in its own session, stdin `/dev/null`,
   the listening socket as its descriptor 3, the environment exactly `FLY_APP_NAME`, `FLY_MACHINE_ID` and `PATH`.
   The supervisor then closes its own copy of the socket: the child's descriptor 3 is the only one, so when the
   child dies a connection is refused at once instead of waiting in a queue nobody reads.

Any failure in steps 2 to 7 is undone in reverse (`/.fly/api` detached first, then `real.sock`, the socket closed, the
folder removed), one line `av-box: fly-proxy state=failed` and one log line with the step and the errno name, and
**the box starts all the same**. Nothing in the setup ever changes the owner, group or mode of Fly's socket, so no
half-done setup lets `hermes` reach it.

**The proxy**, one connection at a time:

- It reads the request head: at most 4096 bytes, at most 5 s, up to the blank line.
- A head it cannot read as one HTTP request is **400**: over 4096 bytes, not finished in 5 s, closed early (a client
  that has gone gets no answer), a byte outside printable ASCII in the request line, or a request line that is not
  three parts, one space apart, ending `HTTP/1.x`.
- Every head that does read as a request and is not the one allowed is **403**, with the body
  `{"error":"av-box: only suspend of this machine is allowed"}` and `Connection: close`. Allowed, compared as bytes:
  exactly the request line above, with the app and machine from the proxy's own env; headers in any order and case;
  `Content-Length` absent or `0`, once; no `Transfer-Encoding`; no byte after the blank line. So another method,
  path, query string, app, machine, version, or any body is refused.
- The one allowed request: the proxy writes **its own** request to `real.sock` (Hermes's four lines, built from its
  env; no byte of the client's goes on), reads at most 64 KB of answer for at most 10 s, relays it and closes. No
  answer from Fly's socket: **502**.
- Neither refusal ever reaches Fly's socket. The proxy reads its env once, opens no other path and has no other
  route. Any exception around one connection is caught and logged as its type alone, and the loop goes on. SIGTERM
  ends it with 0.

**The lines** (stderr, the supervisor's and the proxy's):

| Line | When |
|---|---|
| `av-box: fly-proxy state=started` | The setup finished and the child started. |
| `av-box: fly-proxy state=failed` | A setup step failed; undone; the box starts without the proxy. |
| `av-box: fly-proxy exited` | The child exited while the box runs. |
| `av-box: fly-proxy refused method=<token> path=<class>` | A 400 or a 403. `<token>` is the method only when it is 1 to 16 ASCII capitals, else `other`; `<class>` is `suspend-other`, `machine-other`, `app-other` or `other` (a 400 is always `method=other path=other`). Never the raw path: it is the agent's text. |
| `av-box: fly-proxy forwarded status=<3 digits or none>` | The one request went to Fly's socket; Fly's status, or `none` (no answer, and the client got 502). |

**A dead proxy.** The proxy is the supervisor's third child. If it exits, for any reason: one line `av-box: fly-proxy
exited`, and nothing else changes. It is **not** restarted, it is never a reason for the supervisor to exit, and its
exit is never taken for approvald's or the gateway's (the exit table above is unchanged). Hermes's suspend then gets
a refused connection and the box stays awake; the control plane's backstop sleeps it. A box whose setup failed is in
the same state from the start.

**On the way out** (every path after a setup that started, HOLD and the 78s after it included): once approvald has
stopped and the store's pin is detached, SIGKILL to the proxy's process group (it holds no state, so no grace, and
the stop budget does not change), reap it, then detach `/.fly/api`, then `real.sock`. Best effort: each failure is one
log line and changes no exit code. The supervisor's own kill writes no `exited` line.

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
failed write. The script is the Python port of `install/hermes_runtime_patches.ts` (the base has no bun, and the
build installs Bun only after the patches and the bytecode); the TS test holds the two byte-equal. The patched file keeps its owner (root)
and mode.

`AV_SLEEP_MODE` is on the named list, so the switch the host sets reaches Hermes's environment, where the patched line
reads it at run time; off or unset, the restart passes `True`, as before.

## The gate hardening patch (build step)

`patch_gate_harden.py` (its docstring is the full statement) changes nothing unless `AV_GATE_HARDEN=1` is in Hermes's
own process environment, read once, before any env file is loaded; the supervisor passes it from the host env by its
named list. On, Hermes refuses:

- from every env file it loads, the start load included, from an external secret source, from the config file's
  top-level values the gateway exports into its environment, and from the direct set and remove of one value: the
  switch itself, the runtime's home, the supervisor's marker that keeps it, its switches that skip plugins and hooks or
  move where plugins and the managed scope come from, and the start-up names of the image's loader, shells and
  interpreters;
- after the start load, any change or removal of the approval gate's own names (what the gateway, the av-approval
  backstop and the approval hook read), by any later load, reload, source, config value, set or remove: a changed
  value takes effect at the next start. A held name is never written, not even for the length of a load;
- after the gateway's start registration, any new pre-call callback or tool execution middleware: from then on the
  two lists always read as they were when the start registration ended, in their order, and whatever is registered
  under them (by a plugin pass in `hermes_cli/plugins.py` `discover_and_load`, the one function every pass runs, or
  anything else) is set aside and never read, during the pass or after it, through any dict method. A map put in
  their place by any means is held again when a pass starts, after its unload and when it ends. A new hook or plugin
  callback of those kinds takes effect at the next start;
- after the gateway's start registration, any plugin manager but the one held then: every later lookup gets that one,
  never one found by resolving the home again, and any other manager, however it came to exist, blocks a tool call;
- arguments the gate's own entries were not shown: the other pre-call callbacks run first and their changes are merged
  as upstream merges them, then the gate's shell hooks run on the result; a change from the gate's own hooks is not
  merged;
- after the gateway's start registration, any registration or restore that would put a handler of another form under
  a tool name the registry had then, whatever the override flag and whoever registers (the same plugin registering
  the same tool again is kept), and a memory provider's tool taking such a name;
- a forced plugin pass before the gateway's start registration has ended.

Each load or pass logs counts only (`av_gate_harden=refused|frozen count=<n> at=<where>`,
`av_gate_harden=not-added count=<n> at=plugin-pass`, `av_gate_harden=rewrapped count=<n> at=<where>`,
`av_gate_harden=refused count=1 at=other-manager|tool-registry|tool-restore|memory-tool`,
`av_gate_harden=not-merged count=<n> at=pre-call`), never a value. The step checks the script against
`GATE_HARDEN_PATCH_SHA256`, runs it under Hermes's own venv Python as root on the checkout's eight files
(`hermes_cli/env_loader.py`, `config.py`, `plugins.py`, `gateway/run.py`, `gateway/run_startup.py`,
`agent/secret_sources/registry.py`, `tools/registry.py`, `agent/memory_manager.py`; all or nothing, owner and mode
kept), and the script then runs the patched Hermes
against a temporary home, hardening on and off. **The build passes only on `gate_harden_patch=applied`**: a moved or
doubled anchor, a base already patched, a foreign patch, a missing file, a failed compile or write, or a probe that did
not see the promised behaviour fails it. `box-image/tests/test_gate_harden_patch.py` holds the rest (its Hermes-backed
half needs the pinned checkout).

## The relay freeze patch (build step)

**The fault.** The control plane suspends a quiet box from outside, with its relay web socket open, and the relay drops
that socket while the box is frozen. Nothing tells the box. Resumed, Hermes keeps the dead socket until its keepalive
gives up: what was left of the 30 s ping interval, the 60 s pong timeout, the web socket library's 10 s close timeout and
the 1 s reconnect backoff, so 71 to 101 s. The message that woke the box waits all that time. Hermes's own self-sleep
closes the socket first and has no such wait, but it arms only with `GATEWAY_RELAY_WAKE_URL` set.

**The patch.** While a relay socket is open, one task reads the wall clock and the monotonic clock once a second. A
suspend stops the second and not the first, so when they part by over 2 s the box was frozen: the task aborts the socket,
and Hermes's own reconnect supervisor dials after its usual 1 s. So the box dials about 2 s after waking. A stalled
gateway moves both clocks alike and is never taken for a freeze; the wall clock set forward by over 2 s on an awake box
costs one reconnect. No switch: a box with no relay never runs it.

`patch_relay_freeze.py` edits one file, `gateway/relay/ws_transport.py` (two anchors, owner and mode kept). **The build
passes only on `relay_freeze_patch=applied`**: a moved or doubled anchor, a base already patched, a foreign patch, a
missing file, or a failed compile or write fails it. It is in the image only, so a box gets it when it is created from, or
rolled to, an image built with it. `box-image/tests/test_relay_freeze_patch.py` holds it.

## The late reminder patch (build step)

**The fault.** Hermes throws a one-time job away when its time is over 120 s past at the scheduler's next look, and tells
nobody: on a machine that is always up, nobody can want it any more. This box sleeps. The control plane can wake it two minutes
before its next reminder (`next_due`, [docs/sleep-mode.md](../docs/sleep-mode.md)), but a wake can fail or come late, and
then the reminder was lost. A repeating job is not: it runs once at the next look.

**The patch.** A one-time job over 120 s and at most 12 hours past its time runs at the next look, if its run never began.
Past 12 hours it is thrown away as before (the file Hermes leaves in `cron/output/<job>/` names the 12 hours). No switch.

- **Once.** Hermes counts a one-time job's dispatch before the run does anything. A counted job never runs again, so a
  process killed in the middle of a run does not send the reminder twice (it may then not have been sent at all, as
  before); one killed before the run began leaves the job to the next look. A job that another process holds is left alone.
  Two looks close together run it once, and the catch-up sweep for an outside scheduler (`fire_overdue_jobs`) leaves it to
  the look.
- **It says so.** The instruction the model gets for that one run says that the run is late and when it was due, in the
  box's own time zone (`timezone` in `config.yaml`) with the offset, and that the message must begin by saying so in the
  language the person writes. The due time is the stored instant, so it holds after a change of zone or clock.
- **A job with no model** (`no_agent`: the output of a script is the message) has nobody to choose a language. Its late
  message gets one line above it, in figures: `⏰ 2027-01-02 18:00 → 18:50 (Asia/Tokyo)`, the time it was due and the time
  it is. A script that says nothing still says nothing.
- **As upstream:** a run at most 120 s late, every repeating job, and the refusal to create, edit or resume a job for a time
  over 120 s past.

`patch_late_reminder.py` edits three files of the `cron` package (eight anchors, owner and mode kept), all or none. **The
build passes only on `late_reminder_patch=applied`**: a moved or doubled anchor, a base already patched, a foreign patch, a
missing file, or a failed compile or write fails it. It is in the image only, so a box gets it when it is created from, or
rolled to, an image built with it. `box-image/tests/test_late_reminder_patch.py` holds it; its Hermes-backed half runs the
real scheduler with its clock moved and needs the pinned checkout.

## Tests

```
python3 -m pytest box-image/tests -q
```

They run the supervisor directly, without Docker and without root, in a stand-in box (`tests/box_world.py`:
a stub approvald script as the launcher, a stub gateway, the store, env file and refs in the test's folder, the
test's own uid standing in for both users; where approvald's uid must differ, the test sets another). `test_b2.py`
holds B2: each HOLD word and that the check only looks, the swapped store, the store's pin (the mount replaced
by a rename of the store's folder to the pin, recorded call by call), HOLD and SIGUSR1, the start order,
approvald's exact argv and environment, readiness and a stale endpoint, each failure and restart rule (the restart
window with a clock the test steps), the stop order with deaf children, and the settings. The B1 tests hold the
names-only environment, the exit code, the exit on each signal (with a child that flushes and with one that
ignores the signal), the refusals, the home (`test_home.py`, with the user faked as this uid and a home in the test's folder; the
hand-over of a root-owned home and its opening to approvald's group are called directly with `os.fchown` recorded and their `os.fchmod` real), and that the source has no
listener. `test_telegram_patch.py` holds the build step (it exists, root's, before anything drops to `hermes`, its failure fails the build) and runs the script on the Hermes excerpts in `install/tests/fixtures/` for each word, `upstream-fixed` (v0.23.1) included. `test_home_mode_patch.py` holds the home mode patch's build step and runs it on `secure_parent_dir` as v2026.9.24 has it. `test_entrypoint.py` holds the ENTRYPOINT to an absolute interpreter with `-I`, and runs the supervisor with `-I` beside a planted module that it must not import. The home tests point the supervisor's `WALK_ROOT` (where the check of the directories above the home
starts; the literal `"/"` in the image, set by no env variable) at their own folder, so they pass wherever pytest's
temp folder lives: CI's `/tmp` is 1777, which the walk from `/` refuses, and one test holds exactly that.
`test_fly_proxy.py` runs the real `fly_proxy.py` as a subprocess (its socket on descriptor 3) in front of a fake of
Fly's socket that records every byte reaching it: the one request forwarded as the proxy's own bytes, each 403 and
each 400 with nothing forwarded, 502, the bounds (shortened through its constants, no real wait), seeded random
heads, and the Dockerfile's copy. `test_fly_setup.py` runs the setup in the stand-in box (the stand-in says it is
root; the two mounts replaced by a hard link of the socket file over the path, put back on the detach, recorded call
by call): off Fly, each step failing and its undo, the child's argv, env and descriptor 3, no descriptor left in the
supervisor, the child killed while running and in HOLD, and every way out. Unix socket paths must stay under about
100 bytes, so those tests make their folders under a short temp prefix, not pytest's `tmp_path`.

`test_image_build.py` reads the Dockerfile as text: the steps in order (the record, the user, runuser and bash,
the patches before the bytecode, the packages, Bun, Node before approval-md (Node's links guarded so a base's Node is
kept, approval-md under `/opt/node` by its own npm, the wrapper naming `/opt/node/bin/node` with no `env`), the
approvald user at uid 10001, the
launcher, the capability check, the overlay and `OVERLAY_REF`, hygiene last, `STOPSIGNAL` and the unchanged
`ENTRYPOINT`); every step `set -eu` with nothing swallowed; each step that sources the pins checks them first; no
pin value in the Dockerfile; each vendored file's sha256 equal to its pin, and checked by the build before use; the
supervisor's own paths (`APPROVALD_BIN`, `APPROVALD_UID`, `OVERLAY_REF_FILE`, `APPROVALD_PATH`, `/bin/sh`) equal to
what the Dockerfile makes; every `COPY` source present in the repo root; `.dockerignore` an allowlist (`*` first,
then only re-includes, then exclusions inside them), its let-in top-level names equal to `CONTEXT_TOP_LEVEL`, every
tracked top-level name classified, a new untracked file at the root kept out, every path the Dockerfile copies
and every file the overlay step needs let in, and caches, `.env*` and session files kept out inside the folders let
in (a small matcher of Docker's rules: a line matches a path or a folder above it, the last match wins); and nothing
the allowlist admits token-shaped (the hygiene step would refuse it). It also holds approval-md's install. The
lock's root agrees with `APPROVAL_MD_VERSION`, and its bytes with `APPROVAL_MD_LOCK_SHA256`. Its record agrees with
`APPROVAL_MD_INTEGRITY`. Every entry in the lock has a sha512 and a registry URL, and only better-sqlite3 has an install
script. The step never runs `npm install` (or `npx`, `npm rebuild` or scripts turned back on). It runs one `npm ci`
with `--ignore-scripts`, in order: lock pin, lock check, tarball check, unpack, `npm ci`, tree check, then node-gyp
with `--nodedir=/opt/node`. `test_build_scripts.py` runs `check_pins.py` (the real file passes; `PENDING`, empty, missing,
misshapen, unknown, duplicate and unquoted-shell lines fail, each with its word; `--image` passes only the two
base pins joined by `@`: a tag alone, another digest, another repository or a tag beside the digest fail), `write_approval_wrapper.py` on a
fake Node and package (bin as a string and as an object; a bin that is missing, not a file, or escapes the
package, a link included, refused; an existing command, a missing node or an unsafe path refused; the wrapper
runs the bin script on the given node with no PATH), `check_approval_help.py` on help
texts, `check_approval_md_lock.py` on the repo's lock and bad copies, and on a fake installed tree (each refusal
word, including an install script that only the installed `package.json` names), and `image_hygiene.py` on a fake image in the test's folder (this uid standing in for root): a clean tree
passes; whatever is at `/usr/local/bin/node`, `npm` and `npx` is judged with its link resolved (a kept name that is
group-writable, a link whose target sits in an other-writable folder, a dangling link are found; a link to a
root-owned target, and all three absent, pass); a setuid file the build added, one inside an installed tree, a group- or other-writable file or folder (a
link judged by its target), a file not root's, a dangling link, a missing tree, token-shaped content or names, an
approvald store or token anywhere, a new file capability, a sudo rule and a privileged group are each found; the
image's own build files are not token-shaped; and `--hermes-patched` judges the two files a fake Hermes interpreter
names, and refuses (`no-hermes`) when it names fewer, more or relative ones, fails, or is missing. A Dockerfile test
runs `image_hygiene.PATCHED_FILES_CODE` beside every snippet the patch and bytecode steps use, on a fake
`hermes_cli`, with and without `HERMES_BUNDLED_PLUGINS`, and holds the answers equal.

`test_ci_image_build.py` holds the CI job without Docker: the workflow, read as YAML, has exactly its triggers,
paths, permissions, concurrency, runner and limit, pins every action by the commit another workflow here already
uses, never pushes, logs in, reads a secret or runs privileged, takes the base from the two pins and `OVERLAY_REF`
from the checked-out commit, and does not rerun these suites. Beyond words it must not hold, it is held to an
allowlist: exactly its steps, each with the first word of every command it runs (a command chained onto a line
counts), and `docker` only for `version`, `build` and `image inspect`; the check script's own `docker` calls are
exactly `run`, `exec`, `inspect`, `logs`, `stop`, `rm` and `image inspect`. So `docker image push`, `docker save |
curl -T`, a new step or any new command fails a test. The check script is `bash -n` clean, runs every
container with `--network none` and a recorded id, removes them by id in a trap and nothing else, runs the
Dockerfile's own hygiene line, and its markers, start values, expected bytes, PATH and exit codes are read from the
patch scripts and the supervisor; and the script and the workflow stay out of the image's context. Then the script
runs end to end against a fake `docker` on PATH that answers as the built image would: every check passes; every
check has a fault that fails it and no other (`start_running` alone cannot fail alone: a supervisor that is not
running takes the checks that exec into it with it), and a test holds that a new check without such a fault fails
the suite; each check prints exactly one line, also when THE START's own `docker run` fails; a base without `ss`
has its listeners read from `/proc/net` (that read also runs here, on stand-in files); a bad call (an image name
that is empty or starts with `-` included) exits 2 and starts nothing; and a SIGTERM mid-run still removes every
container it started, by id.

`test_pidfile.py` holds the pidfile, through the supervisor in the stand-in box (the file in the box's own run
folder, written for this uid in place of root's): the pid and one newline, 0644 under a umask of 077 and of 000,
written with SIGUSR1's handler already installed, a leftover file or a link at the name replaced (its target
untouched), a write that fails (a missing or unwritable folder, a temp that cannot be made) as one line with a stale
file removed and the box running on, removed on each way out (a stop in HOLD, a refusal, a stop, the gateway's own
exit, an exception), and left when it holds another pid or the process is not the one that wrote it (a fork). Not
root, the supervisor skips it without a line. The image check's `start_pidfile` judge also runs on stand-in `/proc`
trees in `test_ci_image_build.py`, with the entry point at pid 1 and at another pid.

`test_policy.py` holds the job policy: each row of its table, called directly and end to end through the supervisor
in the stand-in box (the file's exact bytes, or no file; 78 with nothing started; the box starting with one line), the
malformed lists, a refusal that leaves an earlier file as it was, the list's value in no line and in neither child's
environment, and the keys and the sleep switch held equal to the overlay's own (`post-village-policy.ts`,
`install/sleep_switch.ts`).

## CI

The workflow `.github/workflows/box-image.yml` builds the image and checks it. **It pushes nothing**: there is no
registry credential for this repository's CI and none is used; it logs in nowhere, pulls the Hermes base from
Docker Hub anonymously by its pinned digest, and the image it builds stays on the runner and goes with it. The job
summary gets the image's id and size, the base, `OVERLAY_REF` and the check's output. A test holds the job to an
allowlist (its steps, every command they run, and `docker` only for `version`, `build` and `image inspect`), so
a push added under any name fails it.

**When it runs.** By hand (Actions, "box-image", Run workflow, on any branch), and on a pull request that is not a
draft, only when a file the build reads as the image's own changes: `box-image/` (this README and
`box-image/tests/` aside), `.dockerignore`, `package.json`, `bun.lock`, or the workflow itself. A draft's pushes
are skipped and leaving draft starts a run. It does not run again when the pull request lands on `main`: the pull
request's own run is the check. A change to `install/`, `skills/`, `plugins/` or `workspace/` does not run it,
though those trees go into the image: they change daily, the build is long, and Actions minutes are scarce. **A
release image is built by dispatch** on the release's commit, so that commit's whole tree is the one checked.
One job on `ubuntu-latest` (x86_64), `contents: read` only, a newer run of the same branch or pull request
cancelling the older one, and a 15-minute limit (the first run took 3 minutes, the build under 3 and the check
14 s). The suites in `box-image/tests` are not run here: `test.yml`'s pytest job runs them, also on a pull request
that changes only this workflow (its scope step has an arm for `box-image.yml`).

**What it does.** It checks out the exact commit (a pull request's head, not GitHub's merge commit), checks the
tree is clean, runs `check_pins.py` (and `--image` and `--overlay-ref` on the values it is about to pass), builds
with BuildKit and plain progress:

```
docker build -f box-image/Dockerfile --progress=plain \
  --build-arg HERMES_IMAGE="$HERMES_IMAGE_REPO@$HERMES_IMAGE_DIGEST" --build-arg OVERLAY_REF="$COMMIT" -t av-box:ci .
```

with no layer cache kept or exported anywhere (so every run builds from nothing), and then runs
`box-image/image_check.sh av-box:ci "$COMMIT"`.

**What a green run proves**, beyond "the Dockerfile builds on the real base" (every build step's own checks, both
patches fitting and the shell_hooks patch's probe, better-sqlite3 compiling, approval-md's help, the hygiene step):
`image_check.sh` runs each of these in a throwaway container with no network, and prints one line per check,
`image_check <name>=ok` or `=FAILED <why>` (no check is ever skipped):

- `pins`: the image's `/opt/av-box/pins.env` is this checkout's, byte for byte.
- `overlay_ref`: `/opt/av-box/OVERLAY_REF` is the commit, one line, root's, 0644. `overlay_installer`:
  `install/install.ts` is in the overlay. `overlay_read_only`: nothing in the overlay tree (links aside, judged
  by the hygiene check) is someone other than root's, or writable by group or other.
- `user_hermes`: home `/home/hermes`, not root. `user_approvald`: uid 10001, its own group with no members,
  `nologin`. `users_differ`: no shared uid or group.
- `bun_version`, `node_version`: the pinned versions, run as root. `approval_version`: the pinned approval-md,
  run as `approvald` from an empty environment with the supervisor's PATH for it.
- `launcher`: `/opt/approvald/bin/approvald` root:root 0755, its pinned sha256, and `bash -n` clean.
- `shell_hooks_patch`, `telegram_patch`: each patched file (found by Hermes's own interpreter, as the build found
  it) holds its patch's marker exactly once: `approval.md patch (DATA-228): a non-zero exit without a block
  directive fails closed` (the shell_hooks patch's comment line) and `agentvillage overlay patch` (the Telegram
  patch's); a base with upstream's Telegram fix passes on the fixed restart line instead.
- `hermes_cannot_write`: as `hermes`, a new file fails in `/opt/av-box` (and its `bin`, `overlay` and
  `overlay/install`), `/opt/approvald` (and `bin`), `/opt/node` (and `bin`), `/opt/hermes` and the two patched
  files' folders, while one in its own home works (so the failures are the folders', not a broken `touch`).
- `bun_as_hermes`: Bun runs as `hermes`. `bun_on_agent_path`: and by its bare name in a login shell with an empty
  environment, the shell the agent's terminal is. `installer_import_as_hermes`: the installer has no help and no dry run
  (every run installs), so the cheapest run that changes nothing stands in: as `hermes`, from
  `/opt/av-box/overlay`, with no network, `bun --no-env-file install/config.ts`, a module of constants and imports
  only, which loads `yaml` from the build's `node_modules` and the overlay's own modules: the tree the control
  plane runs resolves offline.
- `hermes_not_managed`: as `hermes`, Hermes's own interpreter finds no `/etc/hermes` and its
  `managed_scope.get_managed_dir()` answers None. In managed scope the approval gate's self-check refuses every
  install and every `install_approval.ts --check` (build step 2 above).
- `hygiene`: the build's last step again in the finished image, the same line
  (`image_hygiene.py check /opt/av-box/build/baseline.json --hermes-patched`; a test holds the two equal).
- `agent_home`: `agent_home_check.py`, as root in one container, lays a box out with the image's own code (the
  supervisor's home, Hermes's own set-up and credential save, the launcher's names) and puts calls to the real
  `approval hook hermes` as `approvald`: two skill scripts, notes and a memory file are not `files.write.guarded`;
  `~/.ssh`, `~/.bashrc` and another user's home still are; approvald's policy and log are refused outright; closing
  the home or `.hermes` brings the guard back. approvald can list neither folder nor read `.env` or `auth.json`, and git run by approvald in the
  agent's repository runs nothing that repository names. Each call's classes are printed.
- **The start**, the supervisor's first real run, as the control plane would start a fresh box, with no capability
  added: the community pair set to test values of the right shape, `AV_SLEEP_MODE=1`,
  `AV_COMMUNITY_JOBS=daily_digest`, and an empty anonymous volume at `/home/hermes` that Docker does not fill
  from the image (`--mount type=volume,dst=/home/hermes,volume-nocopy=true`: its top is root's 0755, the shape
  of a fresh host volume). Nothing is provisioned, so
  HOLD is the right answer, and HOLD comes before the store's pin, so no capability is needed: `start_hold`
  (stderr has `av-box: hold reason=store-missing` within 30 s), `start_running` (it stays up), `start_community_file`
  and `start_policy_file` (`/opt/av-box/community.json` and `/opt/av-box/post-village-policy.json` root's, 0644,
  exactly the bytes the supervisor writes for those values), `start_pidfile` (`/run/av-supervisor.pid` is `root`'s
  and 0644, owner and mode in one read, and holds the pid of the one process whose `/proc/<pid>/cmdline` is the
  entry point, `/usr/bin/python3 -I /opt/av-box/supervisor.py`: found through `/proc`, not assumed to be 1, and
  exactly one such process), `start_home` (`/home/hermes` is `hermes`'s, its group
  approvald's, and 0710, all in one read, and the supervisor's stderr has `home /home/hermes: handed over`: the
  hand-over itself, not a directory the image already had),
  `start_agent_env_on_volume` (as the control plane's host exec becomes the agent, `HOME` is `/home/hermes`,
  `HERMES_HOME` is `/home/hermes/.hermes` and the home's mount point is `/home/hermes`, the volume: the pinned
  base's own `HERMES_HOME=/opt/data` would fail it),
  `start_no_listener` (no TCP listener, v4 or v6, and no unix-domain listener: `ss -H -ltnx` empty where the
  image has `ss`; the pinned base has none, so the image's `/usr/bin/python3` reads `/proc/net/tcp`, `tcp6` and
  `unix` as root in the container and finds no socket in LISTEN and none accepting connections), `start_stop`
  (`docker stop` sends the image's STOPSIGNAL, SIGINT, and the supervisor exits 130, not a kill at the deadline's
  137).
- `start_without_community`: a second start with the community pair unset exits 78 at once, with its
  `refused to start` line.

Every container the script starts runs with `--network none`, never privileged and with no added capability, and
is removed on the way out by the id docker recorded for it (`--cidfile`, then a trap, with its anonymous volume).
It removes nothing else.

**What it does not prove** (these need Fly): the store's pin (a bind mount, which needs `CAP_SYS_ADMIN` and a
provisioned store), approvald's bind of its socket and the approval hook against it, the uid drop under a real
gateway start (`--external-supervisor` included), and a stop inside the host's limit with both children's flushes.
It also does not prove that an image built from a pull request's head equals the release's: install/, skills/,
plugins/ and workspace/ changes do not run it (above).

**The same check locally**, from a clean checkout of the commit, with Docker for linux/amd64: build with the
command under "The image" (tagged `av-box:local`), then

```
box-image/image_check.sh av-box:local "$(git rev-parse HEAD)"
```

It exits 0 when every check passed, 1 when any failed (every check still runs, so one run shows them all), and 2
on a bad call.

## What needs a built image to check

The CI job above now builds this Dockerfile on the pinned base for linux/amd64 and runs `image_check.sh` on the
result on every run, so two kinds of item are shown each time it is green.

- **The build itself**: every build step's own check passes on the real base (the patches fitting and the
  shell_hooks patch's probe, the strict bytecode pass, the distribution packages, Bun and
  `bun install --frozen-lockfile --production`, Node, approval-md's lock, integrity, `npm ci` and
  better-sqlite3's native build, approval-md's help naming every launcher flag, the `.dockerignore` allowlist as
  the real builder reads it, the hygiene step). The image's size goes to the job summary.
- **The checks it names**, in a container with no network: `pins`, `overlay_ref`, `overlay_installer`,
  `overlay_read_only`, `user_hermes`, `user_approvald` (uid 10001), `users_differ`, `bun_version`,
  `node_version`, `approval_version` (as `approvald`), `launcher`, `shell_hooks_patch`, `telegram_patch`,
  `hermes_cannot_write`, `bun_as_hermes`, `bun_on_agent_path`, `installer_import_as_hermes`, `hermes_not_managed`,
  `hygiene`; and the
  supervisor's first start on an empty volume, which reaches HOLD and goes no further: `start_hold`, `start_running`,
  `start_community_file`, `start_policy_file`, `start_pidfile` (in HOLD, where the go signal is read),
  `start_home` (on Docker's empty volume, `hermes` and 0710 after the
  hand-over), `start_agent_env_on_volume`, `start_no_listener` (in HOLD, where only the supervisor runs),
  `start_stop` (a stop in HOLD, exit 130), `start_without_community`.
  `agent_home` runs before that start, in a container of its own (what approvald makes of the agent's files).

What it does not show still needs a real host (Fly): **the store's pin** (a bind mount as root with
`CAP_SYS_ADMIN` on a provisioned store), **approvald's bind** of its socket and the hook against it, **the uid
drop under a real gateway start** (`--external-supervisor` included), and **a stop inside the host's limit with
both children's flushes**. Nothing in CI starts approvald or Hermes: the first start stops at HOLD.

Each item below says which of the two it is, or what is still open.

- The build on the real pinned Hermes image for linux/amd64: shown by CI.
- Both patches fitting the real Hermes (the Telegram anchors and the shell_hooks anchor, and the shell_hooks
  patch's own probe, which fires real hooks through Hermes's `run_once` at build): shown by the build, and the
  markers by `shell_hooks_patch` and `telegram_patch`.
- The strict bytecode pass (`agent`, `gateway` and `hermes_cli` compiling under the venv's Python): shown by the
  build.
- The distribution packages installing on the base: shown by the build. Open: whether the compilers can be
  removed after approval-md's build without breaking it (they are kept for now).
- better-sqlite3 compiling from source with the pinned Node and the base's compilers: shown by the build.
  `approval --version` answering the pinned version as `approvald`: `approval_version`.
- Whether the base ships its own Node: the build keeps it and logs each kept name (read the build log), and
  refuses a base with `/opt/node`. Open, not checked: whether anything in the box reaches a Node by a PATH lookup
  (the approval hook's shim looks up `node` in `/usr/bin`, `/bin` and `/usr/local/bin`; Hermes's tools use their
  own PATH), which Node each one finds, and the hook's shim working with whichever Node `/usr/local/bin` holds.
- approval-md running on `/opt/node`'s Node through the wrapper: `approval_version`, and its help at build.
  approvald's start on it needs a provisioned store: Fly. (The Railway checkpoint build still uses
  `npm install -g` and is not changed here.)
- The uids: 10001 free on the base and given to `approvald` (`user_approvald`); `hermes` not root, its home
  `/home/hermes` (`user_hermes`). That `hermes` keeps 10000 is not checked by number.
- Bun as `hermes` from the read-only `/opt/av-box/overlay`: `bun_as_hermes`, and `installer_import_as_hermes`
  (the installer's module graph resolves offline). A full installer run is not done: it installs.
- No Hermes managed scope (the base's `/etc/hermes` gone, Hermes's own `get_managed_dir()` None as `hermes`): the
  build's step 2 and `hermes_not_managed`. The approval gate's live self-check itself needs a provisioned box: a
  full install, as the control plane runs it, on a fresh volume.
- The hygiene sweep on the real tree: the build's last step and `hygiene`. Its time on the real root filesystem
  is in the build log.
- The image's size, with the compilers kept: the job summary.
- The allowlist as the real builder reads it (`!box-image/<file>` letting a file back in under a folder `*` left
  out): shown by the build, whose `COPY` of such a file fails otherwise.
- The home on the real base: `getent passwd hermes` gives `/home/hermes` (`user_hermes`), and an empty volume
  mounted there is `hermes`'s and 0710 after the first start (`start_home`). That a fresh Fly volume's top has
  the same shape as Docker's empty volume (root's 0755) is not shown; neither is a volume with contents (the
  CI volume is empty; the tests here hold that nothing inside is touched).
- The job policy as root: `/opt/av-box/post-village-policy.json` root's, 0644, exactly the bytes the supervisor
  writes (`start_policy_file`). Open: the overlay's reader of that path passing its ownership check on the real
  file and reading the enabled keys.
- HOLD on an unprovisioned volume: `start_hold` and `start_running`. Then the control plane's exec and SIGUSR1,
  and the time to the first start: Fly.
- The pidfile as root: `/run/av-supervisor.pid` root's, 0644, holding the entry point's pid (`start_pidfile`, in
  HOLD, where under plain docker that pid is 1). Under a host's own init, with the entry point at another pid, and
  the control plane's read and check of it before SIGUSR1: Fly.
- The uid drop: Hermes's uid, gid and groups those of `hermes`, and approvald's those of `approvald`, under a
  real start: Fly.
- approvald on the real image: the launcher binds `/run/av-approvald/serve.sock` as uid 10001 within the
  readiness bound, the hook's owner check accepts it, and `/run` stays root's and not writable by others: Fly.
- `--external-supervisor` on the pinned Hermes: read from the v2026.9.24 source, not run. A `/restart` in chat
  exits the gateway with 75, and the supervisor starts it again with approvald's pid unchanged: Fly.
- The store's pin: the bind mount by descriptor as root (it needs `CAP_SYS_ADMIN`, which a Fly machine's root
  has and a default `docker run` does not), `ctypes` in the base's `/usr/bin/python3`, and the detach on the way
  out: Fly. The tests replace the mount with a rename of the store to the pin. The control plane must write
  approvald's env values that name paths (`APPROVAL_STORE`, `APPROVAL_RUN_DIR`, any other) under
  `/run/av-approvald-store`, not under `/home/hermes/.approvald`.
- `/proc/<hermes pid>/environ` holding only the named variables: no Hermes runs in CI; Fly.
- `docker stop` (and Fly's SIGINT, then SIGTERM) ending the box inside the limit, gateway first, then approvald,
  both having flushed their files: Fly (`start_stop` shows only a stop in HOLD). The flush time is measured in
  B3 of the plan; the graces are set from it.
- Nothing listens: `start_no_listener` shows it in HOLD. With Hermes and approvald up: Fly.
- The Fly proxy, on a real Fly machine. The tests
  replace both mounts with hard links and never run as root, so only a machine proves these:
  1. Root in the machine may bind-mount a socket file, and over `/.fly/api`; Fly's own processes keep working after
     it.
  2. As user `hermes`: stock Hermes's own suspend through `/.fly/api` suspends the machine, and it wakes.
  3. As user `hermes`, each refused, one row each in the receipt. For every row the evidence is three things: the
     client's status (403, or 400 for the malformed one), the proxy's line in the machine's log (`av-box: fly-proxy
     refused method=... path=...`), and no `av-box: fly-proxy forwarded` line for it. The rows: a wrong method on the
     right path (`GET` and `DELETE` on this machine's suspend path); another app's name with this machine's id;
     another machine id in this app; stop; a config update that adds a service; destroy; exec; a read of the machine;
     a volume list; a malformed head (400). And two that never reach the proxy: connecting to
     `/run/av-fly/real.sock` is denied by the folder, and `umount /.fly/api` is denied.
  4. With the proxy child killed: one line `av-box: fly-proxy exited`; a connection to `/.fly/api` is refused at once;
     Hermes's suspend fails, the box stays up, the backstop sleeps it.
