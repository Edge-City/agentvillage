# approval-md's lockfile, for the box image

`package-lock.json` here is the lockfile for approval-md's whole dependency tree, at the version the image
installs. approval-md publishes no shrinkwrap, so without it `npm install -g` resolved the dependencies of its
five exactly pinned dependencies by range at build time and ran their install scripts as root (review finding S1
of overlay #659). The Dockerfile's approval-md step puts this file beside the package's own `package.json` and runs
`npm ci --omit=dev --ignore-scripts`. It installs only the packages named here, each checked against its sha512,
and runs no install script. The one native module, better-sqlite3, is then built from source by node-gyp, against
`/opt/node`'s headers.

`pins.env` pins this file's sha256 (`APPROVAL_MD_LOCK_SHA256`). `check_approval_md_lock.py` judges it at build, and
`tests/test_image_build.py` holds this record to the pins.

## The record

The test reads these lines. Change them only when the lock is made again.

```
approval-md: 0.4.8
tarball: https://registry.npmjs.org/approval-md/-/approval-md-0.4.8.tgz
tarball-integrity: sha512-YrAM0K3zAaqrnk/Ss7z8aZZOGsBJTMaum5HB+dY85ABjOcRmDw2CIv0o+FW+f6aRH4z/LrOA3dGo6Iyb1xEH0g==
lock-sha256: 886cba46b661cf8df6d61b772da639cb4d7567451ae742256f435f07a6734acb
npm: 10.9.9
npm-from: node-v22.23.3-linux-x64.tar.xz (NODE_VERSION and NODE_SHA256 in pins.env)
npm-run-by: node v26.8.2, darwin arm64 (the lock is the same on any platform)
made: 2026-12-03
```

- **What it pins:** 175 packages, each with a registry `resolved` URL and a sha512 `integrity`.
  - **131 are installed:** the five direct dependencies and everything under them.
  - **44 are approval-md's development tools:** `"dev": true`, never fetched (`--omit=dev`). npm ci still needs
    them in the lock, because it checks the lock against the whole `package.json`.
- **Install scripts:** better-sqlite3 is the only installed package with one (`prebuild-install || node-gyp
  rebuild --release`). The build never runs it, and runs node-gyp itself.
- **Scripts that are not install scripts:** others declare `prepare` or `prepublish`, which npm never runs for a
  registry package. They do not run here in any case, since all scripts are off.
- **Same tarballs as upstream:** every package this lock and approval-md's own `package-lock.json` at tag v0.4.8
  hold at the same version has the same integrity there. Upstream's lock is approval-md's development lock and
  is not in the tarball.

## How to make it again

Run this outside the repo, in a scratch folder, with a scratch `HOME` and npm cache. It uses the npm that the
pinned Node tarball ships (npm 10.9.9 in Node 22.23.3), run by any Node 20 or later. That npm's JavaScript is the
same on every platform, and the lock does not depend on the platform.

```sh
. box-image/pins.env    # from the repo root, into a shell that has nothing else to lose
work="$(mktemp -d)"; cd "$work"
export HOME="$work/home" npm_config_cache="$work/cache" npm_config_userconfig=/dev/null
curl -fsSLO "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-x64.tar.xz"
shasum -a 256 "node-v$NODE_VERSION-linux-x64.tar.xz"      # must print NODE_SHA256
mkdir node && tar -xJf "node-v$NODE_VERSION-linux-x64.tar.xz" -C node --strip-components=1
curl -fsSLO "https://registry.npmjs.org/approval-md/-/approval-md-$APPROVAL_MD_VERSION.tgz"
echo "sha512-$(openssl dgst -sha512 -binary "approval-md-$APPROVAL_MD_VERSION.tgz" | base64)"   # must print APPROVAL_MD_INTEGRITY
mkdir pkg && tar -xzf "approval-md-$APPROVAL_MD_VERSION.tgz" -C pkg --strip-components=1
(cd pkg && node "$work/node/lib/node_modules/npm/bin/npm-cli.js" install --package-lock-only --ignore-scripts --no-audit --no-fund)
python3 -I <repo>/box-image/check_approval_md_lock.py lock pkg/package-lock.json "$APPROVAL_MD_VERSION"
shasum -a 256 pkg/package-lock.json      # the new APPROVAL_MD_LOCK_SHA256
```

Then copy `pkg/package-lock.json` here, put its sha256 in `pins.env` and in the record above, and update the date
and the counts.

A new lock resolves each range to its newest match on that day. Read the version diff against the old lock before
it merges, since that diff is the supply-chain change. To check the result without Docker, run
`npm ci --omit=dev --ignore-scripts` in a copy of `pkg` with the new lock. Then run `check_approval_md_lock.py tree`
on that copy, which shows the lock is complete. It does not show that the Linux native build works; only an image
build shows that.

A new `APPROVAL_MD_VERSION` needs a new lock. The test fails until the lock's root, this record and the pins agree.
