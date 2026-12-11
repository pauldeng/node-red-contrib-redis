# Release

GitHub Actions is the only place that publishes the package. It uses npm trusted publishing (OIDC). The repository has no npm token. Do not publish from a workstation.

## Branches

`main` is the default branch and the only branch that ships. Base work on `main`. Merge it back into `main` only through a pull request. The ruleset "Protect main" blocks a direct push, a force push and a deletion. It also needs all CI checks to pass on a branch that is up to date with `main`. No one can bypass it.

### Never recreate `master`

The old `master` branch held the abandoned upstream tree (v1.x). It is deleted. The history is at `legacy-upstream-master` and `origin/legacy-upstream-master`. Do not merge, cherry-pick or copy from it.

Do not make a new `master`. The Node-RED flow library (the `node-red/flow-library` repo) rewrites the relative links in the README of a package against a hardcoded `master` branch. GitHub now redirects `master` to `main`, so those links reach current content. A new `master` branch removes the redirect. It breaks each relative README link on flows.nodered.org. You cannot see this from a local checkout, from GitHub or from npmjs.com.

This behavior has two results:

- A README fix is not visible on flows.nodered.org until the next publish.
- The rewrite maps `.md` links to `blob/master/` and all other links to `raw/master/`. A raw link cannot show a directory. Do not link to a directory with a relative path. Link to a file, or use an absolute URL, for example `https://github.com/pauldeng/node-red-contrib-redis/tree/main/examples`.

### Upstream

This package is a fork of `chameleonbr/node-red-contrib-redis`. That project uses `master`. To track it, add an `upstream` remote:

```bash
git remote add upstream https://github.com/chameleonbr/node-red-contrib-redis.git
git fetch upstream
git log --oneline upstream/master ^legacy-upstream-master
```

The local branch `legacy-upstream-master` follows `upstream/master` for fetch. Its push remote is `origin`. `origin/legacy-upstream-master` is frozen at `5865f2d`.

The branch is protected and needs a review approval, so it cannot move forward. Read the upstream changes through the `upstream` remote. Then port them by hand.

Never merge `upstream/master` into `main`. The trees are very different.

An `upstream` remote changes the base repository that `gh` uses. Run `gh repo set-default pauldeng/node-red-contrib-redis`, or add `--repo pauldeng/node-red-contrib-redis` to each command.

## One-time setup

On npmjs.com (package, Settings, Trusted publishers, GitHub Actions), set these fields:

| Field             | Value                    |
| ----------------- | ------------------------ |
| Organization/user | `pauldeng`               |
| Repository        | `node-red-contrib-redis` |
| Workflow filename | `release.yml`            |
| Environment       | `release`                |

If you rename `.github/workflows/release.yml`, update npmjs.com in the same change.

Delete a trusted publisher that has an empty environment (the 3.x setup). When the next release is ready, replace it with the publisher above. A new trusted publisher expires after two days without a publish. When the release is ready, add the new trusted publisher. Enable "Allow npm publish" for it. By default, a new trusted publisher allows only `npm stage publish`.

On GitHub, do these tasks before the first release. If the environment `release` does not exist, the first run creates it without a reviewer. Then no control stops the publish.

- Create the environment `release` (Settings, Environments). Set the owner as the required reviewer. If the owner is the only reviewer, do not enable "Prevent self-review". Enable "Allow administrators to bypass configured protection rules", as in node-red-contrib-aws. Set deployment branches and tags to "Selected branches and tags" with a **Tag** rule for `v*`.
- Create the branch ruleset "Protect main" for the default branch. Restrict deletion and force push. Require a pull request and the CI checks. Set enforcement to **Active**. Require status checks to pass on a branch that is up to date with `main`, and require conversation resolution. Do not add a bypass actor.
- Create a tag ruleset for `v*`. Restrict creation, update and deletion. Allow repository admins to bypass the rule. Set enforcement to **Active**, because a new ruleset is Disabled. A collaborator with write access can publish a GitHub Release from a current tag. The approval of the environment `release` is the control on the npm publish.
- Keep **Enable release immutability** disabled (Settings, General, Releases). The `assets` job attaches files to the release after the release is published.

## Release steps

1. Set `version` in `package.json`. Move the unreleased `CHANGELOG.md` entries under it.
2. Run `npm run profile` against a local Redis. Fix each flag. See [Release profile check](TESTING.md#release-profile-check). Do not run it in CI. Put the numbers in the CHANGELOG entry.
3. Open a pull request to `main`. When CI passes, merge it.
4. Publish a GitHub Release with the tag `v<version>` on the newest commit of `main`, not on a commit of the pull request branch. The tag must be a stable `vX.Y.Z`. Its commit must be on the first-parent history of `main`. It must be equal to the `package.json` version. If it is not, the workflow stops before it publishes.

## Local release rehearsal

Before you publish, run the `pack` job of `release.yml` on your computer. This rehearsal does not publish.

1. Run `npm pack --ignore-scripts --json --pack-destination <dir1>`. Then run `node .github/scripts/check-pack.cjs` on the JSON output.
2. Run `sha256sum` on the tarball. Pack again with `--pack-destination <dir2>`. Compare the two tarballs. They must be byte-identical.
3. In an empty folder, install `node-red@5` and the tarball. In that folder, run `node <checkout>/.github/scripts/smoke.cjs . @pauldeng/node-red-contrib-redis`, with the absolute path of your checkout. It must load all six node types.

CI runs `actionlint` on the workflows. Its configuration is in `.github/actionlint.yaml`.

## Release workflow

`release.yml` has three jobs.

1. `pack` runs the full gate: Prettier, `npm audit --omit=dev`, `npm test` and the Playwright editor tests. It packs one tarball and checks the package files against the allowlist. It writes `SHA256SUMS`. It installs the tarball into a clean Node-RED 5 and loads all six node types. It makes `release-notes.md` from the `CHANGELOG.md` entry. It uploads the tarball, `SHA256SUMS` and `release-notes.md` as a workflow artifact.
2. `publish` waits for the owner to approve the environment `release`. A repository admin can bypass the approval. When `pack` passes, approve the environment. The job downloads the artifact and checks `SHA256SUMS` and the version. It publishes that tarball with provenance. If npm has this version with the same tarball, the job skips the publish. If npm has this version with a different tarball, the job fails.
3. `assets` attaches the tarball and `SHA256SUMS` to the GitHub Release. It writes the release notes. `pack` makes them from the `CHANGELOG.md` entry of the version (`scripts/release-notes.js`) before the publish. If the entry is missing, `pack` fails and the npm publish does not start. Complete the `CHANGELOG.md` entry before you tag. **Re-run failed jobs** uses the notes of the last `pack` that passed. A full re-run makes them again. To correct the notes of a published release, edit the release page after the last re-run. Each run of `assets` replaces the release notes.

If `publish` or `assets` fails, use **Re-run failed jobs**. The re-run uses the artifact of the last `pack` that passed, so npm and the release get the same file. If `pack` fails, or if you re-run all jobs, `pack` makes a new artifact. Then `publish` skips a version that npm has only if the new tarball is byte-identical. If the tarball is not byte-identical, it fails.

## Verify a release

- Run `npm view @pauldeng/node-red-contrib-redis@<version> dist`. A CI publish has an `attestations` field. A workstation publish does not.
- To check a downloaded release asset, run `sha256sum -c SHA256SUMS` in its folder.
