# box-image

The container image of a Village box, for hosts that take an image (Fly, Maritime). It is the first piece
of v3 sleep/wake hosting (hosting spec 3.1). **Nothing uses it yet**: Railway boxes are a checkpoint plus
the overlay install, and no build job or installer reads this folder.

| File | What it is |
|---|---|
| `Dockerfile` | A pinned Hermes image, the user `hermes` with its home at `/home/hermes`, and the supervisor as the entrypoint, run by `/usr/bin/python3 -I` (an absolute path, isolated: no PATH lookup, no PYTHON* variable, nothing imported from the script's folder; the build checks that interpreter is root's). No `EXPOSE`. |
| `supervisor.py` | The root first process. Checks the box is ready to run (else HOLD), starts approvald, waits for its endpoint, then starts `hermes gateway run --external-supervisor` as the user `hermes` with only the named variables; stops both, gateway first, on SIGINT and SIGTERM. Standard library only. |
| `fly_proxy.py` | The suspend-only proxy for Fly's machine socket: the supervisor's third child, as root. It passes one request, this machine's suspend, and refuses every other (below). Standard library only. |
| `hermes-env.names` | The named list: the only variables Hermes may see (box agent design 2.1). |
| `patch_telegram_conflict.py` | The Telegram conflict patch (upstream's v0.23.1 fix, carried early), applied to the base's Hermes by the build, as root (below). |

## What the supervisor does

**Not runnable yet (staged).** The supervisor below needs the `approvald` user (uid 10001), which the image
gets in the next change to the Dockerfile. Until that lands, an image built from this Dockerfile with this
supervisor builds, but exits 78 at every start, before anything starts, with one line on stderr naming the
missing user (`refused to start: no such user: approvald (approvald-user)`). That is on purpose: the B2 checks
are never skipped to make such an image run. Nothing uses the image yet; Railway boxes never run it.

It owns two children, started in this order: **approvald** (the approval daemon, through the control plane's
launcher) and the **Hermes gateway**. In order, at each start:

1. **One-time checks** (exit 78 on any refusal, nothing started): the named list, the user, the stop settings,
   the community record, the home. They run once; a SIGUSR1 never runs them again.
2. **Is the box ready to run?** As root, through open descriptors (each path below the agent's home opened
   from the directory above it without following a link, and judged by `fstat`, so the agent cannot swap a link
   in). In this order, the first that fails gives the HOLD word:
   - `approvald` user missing, or its uid is not 10001: **exit 78**, not a hold (see "Not runnable yet").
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
- **Exit codes.** The host's restart policy decides what happens after any of them.

  | What happened | Exit |
  |---|---|
  | A refusal: the named list, the user, a malformed setting or graces over the stop timeout, the community record, the home, no `approvald` user or the wrong uid, no image ref, a bad run folder, the store's pin (`av-box: refuse reason=store-pin`) | 78 |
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
failed write. The script is the Python port of `install/hermes_runtime_patches.ts` (the base has no bun, and this
build's context is this folder alone); the TS test holds the two byte-equal. The patched file keeps its owner (root)
and mode.

`AV_SLEEP_MODE` is on the named list, so the switch the host sets reaches Hermes's environment, where the patched line
reads it at run time; off or unset, the restart passes `True`, as before.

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
hand-over of a root-owned home is called directly with `os.fchown` recorded), and that the source has no
listener. `test_telegram_patch.py` holds the build step (it exists, root's, before anything drops to `hermes`, its failure fails the build) and runs the script on the Hermes excerpts in `install/tests/fixtures/` for each word, `upstream-fixed` (v0.23.1) included. `test_entrypoint.py` holds the ENTRYPOINT to an absolute interpreter with `-I`, and runs the supervisor with `-I` beside a planted module that it must not import. The home tests point the supervisor's `WALK_ROOT` (where the check of the directories above the home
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

## What needs a built image to check

- The build itself, on a real pinned Hermes image (`HERMES_IMAGE`).
- The uid drop: as root in the container, Hermes's uid, gid and groups are those of `hermes`, and approvald's
  those of `approvald` (uid 10001).
- approvald on the real image: the launcher binds `/run/av-approvald/serve.sock` as uid 10001 within the
  readiness bound, and the hook's owner check accepts it; `/run` survives as root's, not writable by others.
- `--external-supervisor` on the pinned Hermes: the flag is read from the v2026.9.24 source, not run here. A
  `/restart` in chat exits the gateway with 75, and the supervisor starts it again with approvald's pid unchanged.
- HOLD, then the control plane's exec and SIGUSR1 on Fly, and the time to the first start.
- The store's pin: the bind mount by descriptor as root on Fly (it needs root with `CAP_SYS_ADMIN`, which a
  Fly machine's root has and a default `docker run` does not), `ctypes` in the base's `/usr/bin/python3`, and the
  detach on the way out. The tests replace the mount with a rename of the store to the pin, so only a real root
  run proves the bind itself. The control plane must write approvald's env values that name paths
  (`APPROVAL_STORE`, `APPROVAL_RUN_DIR`, any other) under `/run/av-approvald-store`, not under
  `/home/hermes/.approvald`.
- The home on the real base: `getent passwd hermes` gives `/home/hermes` with uid 10000, and a fresh volume
  mounted there is `hermes`'s after the first start, its contents untouched. A stand-in for both (a
  `python:3.11-slim` user given the home `/opt/data`, then the Dockerfile's step) was run for ov#647; the
  real image was not.
- `/proc/<hermes pid>/environ` in the container holds only the named variables.
- `docker stop` (and Fly's SIGINT, then SIGTERM) ends the container inside the limit, gateway first, then
  approvald, and both have flushed their files. The flush time is measured in B3 of the plan; the graces are
  set from it.
- Nothing listens: `ss -ltn` in the container is empty.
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
