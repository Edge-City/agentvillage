# approval-md's lockfile, for the box image

`package-lock.json` here is the lockfile for approval-md's whole dependency tree, at the version the image
installs. approval-md publishes no shrinkwrap. Without this file, `npm install -g` resolved the dependencies of its
five exactly pinned dependencies by range at build time, and ran their install scripts as root (review finding S1
of overlay #659).

**The tree is the one that approval-md's release was tested with.** The lock starts from approval-md's own
`package-lock.json` at the release's tag, the lock its CI ran with. npm only rewrote the root entry from the
published `package.json`. No package moved, and each one's version, URL and integrity are as the tag has them.

The Dockerfile's approval-md step puts this file beside the package's own `package.json`. It then runs
`npm ci --omit=dev --ignore-scripts`, which installs only the packages named here, checks each against its sha512,
and runs no install script. The one native module, better-sqlite3, is then built from source by node-gyp, against
`/opt/node`'s headers.

`pins.env` pins this file's sha256 (`APPROVAL_MD_LOCK_SHA256`). `check_approval_md_lock.py` judges the lock at build,
and `tests/test_image_build.py` holds this record to the pins.

## The record

The test reads these lines. Change them only when the lock is made again.

```
approval-md: 0.4.12
tarball: https://registry.npmjs.org/approval-md/-/approval-md-0.4.12.tgz
tarball-integrity: sha512-U2Vt14DP7SsdTLjNMqSynuwh7j0Li//7V9aal6Ildjiy+qiutlaFLH/aurPLPii0Aa/7Bu94S+piqumErVQcJw==
seed-repo: https://github.com/approval-md/approval.md
seed-tag: v0.4.12
seed-commit: afdc8461af0990a1b7bfdfdcf5e11fe7f70d0a81
seed-lock-sha256: 0674491cbb32647bb8f9742117a4f183bdf58b99bb172b389465a23321df7cf2
lock-sha256: 4818ee80164c85d56d8e74d5a9fa3af8e26985e92e80a4bc08fe4a8ee6687a9b
npm: 10.9.9
npm-from: node-v22.23.3-linux-x64.tar.xz (NODE_VERSION and NODE_SHA256 in pins.env)
npm-run-by: node v26.8.2, darwin arm64 (the lock is the same on any platform)
made: 2026-12-22
```

- **The seed:**
  - `seed-commit` is the tag's commit. It equals the `gitHead` in the published tarball's `package.json`.
  - `seed-lock-sha256` is the sha256 of `package-lock.json` at that commit, as `git show v0.4.12:package-lock.json`
    prints it.
- **Every entry checked against the registry, on the day the lock was made:** the version exists, its
  `dist.integrity` equals the lock's, its `dist.tarball` equals the lock's `resolved`, and the tarball answers 200.
- **What differs from the seed:** only the root entry's `license`. The tag's repo `package.json` says MIT; the
  published one says Apache-2.0, and npm takes the published one.
- **What it pins:** 173 packages, each with a registry `resolved` URL and a sha512 `integrity`.
  - **129 are installed:** the five direct dependencies and everything under them.
  - **44 are approval-md's development tools:** `"dev": true`, never fetched (`--omit=dev`). npm ci still needs
    them in the lock, because it checks the lock against the whole `package.json`.
- **Install scripts:** better-sqlite3 is the only installed package with one (`prebuild-install || node-gyp
  rebuild --release`). The build never runs it, and runs node-gyp itself.
- **Scripts that are not install scripts:** others declare `prepare` or `prepublish`, which npm never runs for a
  registry package. They do not run here in any case, since all scripts are off.

## How to make it again

Run this outside the repo, in a scratch folder, with a scratch `HOME` and npm cache. It uses the npm that the
pinned Node tarball ships (npm 10.9.9 in Node 22.23.3), run by any Node 20 or later. That npm's JavaScript is the
same on every platform, and the lock does not depend on the platform. It needs a clone of approval-md with its
tags.

```sh
. box-image/pins.env    # from the repo root, into a shell that has nothing else to lose
seed=<a clone of https://github.com/approval-md/approval.md, with its tags>
work="$(mktemp -d)"; cd "$work"
export HOME="$work/home" npm_config_cache="$work/cache" npm_config_userconfig=/dev/null
curl -fsSLO "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-x64.tar.xz"
shasum -a 256 "node-v$NODE_VERSION-linux-x64.tar.xz"      # must print NODE_SHA256
mkdir node && tar -xJf "node-v$NODE_VERSION-linux-x64.tar.xz" -C node --strip-components=1
curl -fsSLO "https://registry.npmjs.org/approval-md/-/approval-md-$APPROVAL_MD_VERSION.tgz"
echo "sha512-$(openssl dgst -sha512 -binary "approval-md-$APPROVAL_MD_VERSION.tgz" | base64)"   # must print APPROVAL_MD_INTEGRITY
mkdir pkg && tar -xzf "approval-md-$APPROVAL_MD_VERSION.tgz" -C pkg --strip-components=1
git -C "$seed" rev-parse "v$APPROVAL_MD_VERSION^{commit}"   # must equal pkg/package.json's gitHead
git -C "$seed" show "v$APPROVAL_MD_VERSION:package-lock.json" > pkg/package-lock.json
shasum -a 256 pkg/package-lock.json      # the seed-lock-sha256
(cd pkg && node "$work/node/lib/node_modules/npm/bin/npm-cli.js" install --package-lock-only --ignore-scripts --no-audit --no-fund)
python3 -I <repo>/box-image/check_approval_md_lock.py lock pkg/package-lock.json "$APPROVAL_MD_VERSION"
shasum -a 256 pkg/package-lock.json      # the new APPROVAL_MD_LOCK_SHA256
```

After the npm step, compare `pkg/package-lock.json` with the seed. Every package entry must be unchanged; only the
root entry may differ. If npm moved a package, stop: the tag's lock no longer matches what it was tested with.

Check every entry against the registry: the version exists, the integrity and tarball URL are the registry's, and
the tarball can be fetched. If an entry is missing or differs, stop on it. Do not move it.

Then copy `pkg/package-lock.json` here, put its sha256 in `pins.env` and in the record above, and update the seed
lines, the date and the counts.

To check the result without Docker, run `npm ci --omit=dev --ignore-scripts` in a copy of `pkg` with the new lock.
Then run `check_approval_md_lock.py tree` on that copy, which shows the lock is complete. It does not show that
the Linux native build works; only an image build shows that.

A new `APPROVAL_MD_VERSION` needs a new lock, seeded from that release's tag. The test fails until the lock's root,
this record and the pins agree.
