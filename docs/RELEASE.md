# Release

Publishing runs only in GitHub Actions, over npm trusted publishing (OIDC). The repository has no
npm token. Nobody publishes from a workstation.

## Branches

`main` is the default branch and the only branch that ships. Base work on `main`. Merge back
into `main`.

### Never recreate `master`

The old `master` branch held the abandoned upstream tree (v1.x). It is deleted. The history is at
`legacy-upstream-master` and `origin/legacy-upstream-master`. Do not merge, cherry-pick or copy
from it.

Do not make a new `master`. The Node-RED flow library (the `node-red/flow-library` repo)
rewrites relative links in a package README against a hardcoded `master`
branch. GitHub now redirects `master` to `main`, so those links reach current content. A new
`master` branch removes the redirect. It breaks every relative README link on
flows.nodered.org. You cannot see this from a local checkout, from GitHub, or from npmjs.com.

Two results of this behavior:

- A README fix is not visible on flows.nodered.org until the next publish.
- The rewrite maps `.md` links to `blob/master/` and all other links to `raw/master/`. Raw
  cannot show a directory. Do not link to a directory with a relative path. Link to a file, or use
  an absolute URL such as `https://github.com/pauldeng/node-red-contrib-redis/tree/main/examples`.

### Upstream

This package is a fork of `chameleonbr/node-red-contrib-redis`. That project still uses `master`.
Track it with an `upstream` remote:

```bash
git remote add upstream https://github.com/chameleonbr/node-red-contrib-redis.git
git fetch upstream
git log --oneline upstream/master ^legacy-upstream-master
```

The local branch `legacy-upstream-master` follows `upstream/master` for fetch. Its push remote is
`origin`. `origin/legacy-upstream-master` is frozen at `5865f2d`. It is protected and needs an
approving review, so it cannot move forward. Read upstream changes through the `upstream` remote
and port them by hand. Never merge `upstream/master` into `main`. The trees are very different.

An `upstream` remote changes the base repository that `gh` uses. Run
`gh repo set-default pauldeng/node-red-contrib-redis`, or pass
`--repo pauldeng/node-red-contrib-redis` to each command.

## One-time setup

On npmjs.com (package, Settings, Trusted publishers, GitHub Actions):

| Field             | Value                    |
| ----------------- | ------------------------ |
| Organization/user | `pauldeng`               |
| Repository        | `node-red-contrib-redis` |
| Workflow filename | `release.yml`            |
| Environment       | `release`                |

If you rename `.github/workflows/release.yml`, update npmjs.com in the same change.

A trusted publisher with an empty environment (the 3.x setup) must be deleted and replaced with
the one above when the next release is ready. A new trusted publisher expires after two days
without a publish. Add it only when the release is ready. Turn on "Allow npm publish" for it. A
new trusted publisher allows only `npm stage publish` by default.

On GitHub, do this before the first release. If the environment `release` does not exist, the
first run creates it without a reviewer. Then nothing stops the publish.

- Create the environment `release` (Settings, Environments). Set the owner as required reviewer.
  Do not turn on "Prevent self-review" when the owner is the only reviewer. Turn off "Allow
  administrators to bypass configured protection rules". Set deployment branches and tags to
  "Selected branches and tags" with a **Tag** rule for `v*`.
- Create a tag ruleset for `v*`. Restrict creation, update and deletion (bypass: repository
  admin). Set enforcement to **Active**, because a new ruleset is Disabled. A collaborator with
  write access can still publish a GitHub Release from an existing tag. The approval of the
  environment `release` is the control on the npm publish.
- Keep **Enable release immutability** off (Settings, General, Releases). The `assets` job
  attaches files to the release after it is published.

## Release steps

1. Set `version` in `package.json`. Move the unreleased `CHANGELOG.md` entries under it.
2. Run `npm run profile` against a local Redis. Fix every flag. See
   [Release profile check](TESTING.md#release-profile-check). Never run it in CI. Put the numbers
   in the CHANGELOG entry.
3. Merge to `main`.
4. Publish a GitHub Release tagged `v<version>`. The tag must be a stable `vX.Y.Z`. Its commit
   must be on `main`. It must equal the `package.json` version. Otherwise the workflow stops
   before it publishes.

## Release workflow

`release.yml` has three jobs.

1. `pack` runs the full gate: Prettier, `npm audit --omit=dev`, `npm test` and the Playwright
   editor tests. It packs one tarball and checks the package files against the allowlist. It
   writes `SHA256SUMS`. It installs the tarball into a clean Node-RED 5 and loads all six node
   types. It uploads the tarball and `SHA256SUMS` as a workflow artifact.
2. `publish` waits for the owner to approve the environment `release`. Approve it only when
   `pack` is green. It downloads the artifact and checks `SHA256SUMS` and the version. It
   publishes that tarball with provenance. If npm already has this version with the same
   tarball, it skips the publish. If npm has this version with a different tarball, it fails.
3. `assets` attaches the tarball and `SHA256SUMS` to the GitHub Release.

If `publish` or `assets` fails, use **Re-run failed jobs**. The re-run uses the artifact of the
first `pack`, so npm and the release get the same file. If `pack` fails, or you re-run all jobs,
`pack` makes a new artifact. Then `publish` skips a version that npm already has only when the
new tarball is byte-identical. Otherwise it fails.

## Verify a release

- Run `npm view @pauldeng/node-red-contrib-redis@<version> dist`. A CI publish has an
  `attestations` field. A workstation publish does not.
- To check a downloaded release asset, run `sha256sum -c SHA256SUMS` in its folder.
