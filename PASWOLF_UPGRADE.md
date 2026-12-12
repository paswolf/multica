# Upgrading this fork to a new upstream release

`local/stable` is the only branch built from. It carries every fork change as
ordinary commits stacked on the newest upstream **release tag**, so a build is
reproducible and a moving `upstream/main` never leaks into a release. Upstream
files are edited only where fork behaviour requires it (the GitHub Actions
triggers); everything else is a new file.

Companion files: `CHANGELOG_PASWOLF.md` (what changes per fork tag) and this
runbook (how to move the stack). Upstream's own release runbook
(`.github/RELEASING.md`) describes upstream CI; this fork builds locally and
runs workflows only by hand.

## What lives where

| ref | what it is |
| --- | --- |
| `upstream/main` | upstream branch; `just sync` refreshes it |
| `main` | pristine upstream mirror. Never commit here; `just reset-main` resets it |
| `local/stable` | **the stack**: every fork patch in order on the newest upstream release tag. Fork default branch and the only build source |
| `backup/pre-<release>` | free rollback ref; create one before every upgrade |
| fork tags | `v<upstream-release>-paswolf.<n>` on the stack tip |
| `../multica-patches` | generated `git format-patch` series. Never hand-edit |

The base is the newest tag reachable from `upstream/main`
(`git describe --tags --abbrev=0 upstream/main`), not `main`. When upstream has
unreleased fixes you need, cherry-pick them as a named local commit and note it
in the changelog instead of moving the base.

## Version scheme and updates

Fork tags look like `v0.15.0-paswolf.1` (base release + fork revision). The
suffix avoids colliding with fetched upstream tags. It also keeps the fork
isolated from upstream update feeds:

- The daemon's automatic self-update treats only `vX.Y.Z` as a release
  version, so a `-paswolf.N` build never self-updates.
- The CLI installs and updates from this fork's releases only: the app's
  install command, `scripts/install.sh` and `scripts/install.ps1` fetch the
  scripts from `local/stable` and the binary from the fork's Latest release,
  and `multica update` and server-triggered updates read
  `releaseRepo` in `server/internal/cli/update.go`. Upstream's Homebrew tap is
  never used. Installer changes go live on `just push`; the app's command
  changes with the next web image.
- `install.sh --with-server` and the PowerShell self-host modes still
  provision upstream's server and images; the fork's self-host route is the
  compose overlay below.
- Electron is semver-aware; do not distribute a Desktop build until its update
  feed is pointed at this fork or updates are disabled (`electron-builder.yml`
  and `apps/desktop/src/main/cli-bootstrap.ts` still name upstream).
- Releases are created with `make_latest: false` semantics; promote explicitly
  after verifying every artifact. Promotion is also what the installers and
  `multica update` pick up.

## The justfile

`just` with no arguments lists them. `<tag>` defaults to the newest
`*-paswolf.*` tag.

| recipe | what it does |
| --- | --- |
| `status` | branch, newest upstream release tag, stack size, tags, dirty flag |
| `bootstrap` | adds the `upstream` remote on a fresh clone |
| `sync` | `bootstrap` + fetch upstream with tags |
| `rebase` | rebase the stack onto the newest upstream release tag (refuses a dirty tree) |
| `test` | frontend typecheck/lint/tests + `pnpm test:scripts` |
| `test-full` | `make check` (Go tests, Playwright, needs the dev DB) |
| `audit` | dependency gate: no critical anywhere, no high in runtime deps, `govulncheck` |
| `tag` | create `v<upstream>-paswolf.<n>` on the stack tip |
| `export-series` | regenerate the series into `../multica-patches` |
| `verify` | apply the series to the release tag and assert the tree equals the stack |
| `upgrade` | `sync → rebase → test → tag → export-series → verify` |
| `push` | force-with-lease `main` + `local/stable` and tags to the fork |
| `publish` | commit + push the regenerated series repo |
| `build-cli` / `release-cli` | GoReleaser archives, then create/update the fork release |
| `build-images` / `push-images` | Docker images locally / multi-arch to `ghcr.io/paswolf` |
| `package-chart` / `push-chart` | chart with fork version + appVersion, pushed to `oci://ghcr.io/paswolf/charts` |
| `release` | CLI + GitHub release + multi-arch images + chart |

## Applying a new upstream release

### 0. Pre-flight

```bash
cd ~/Projects/multica
git switch local/stable
git status -sb                 # clean tree — `just rebase` refuses otherwise
git branch backup/pre-<new>    # free rollback ref
just verify                    # the series currently matches the stack
```

### 1. Fetch and size up the change

```bash
just sync
just status
git log --oneline "$(git describe --tags --abbrev=0 upstream/main)^".."$(git describe --tags --abbrev=0 upstream/main)"
```

### 2. Rebase

```bash
just rebase
```

Conflicts are the normal mechanism: resolve, `git add`, `git rebase --continue`;
`git rebase --abort` returns to the pre-rebase state. After the rebase, confirm
nothing vanished:

```bash
git log --oneline <new-tag>..local/stable
just status
```

Conflict hotspots:

| File / area | Why it conflicts |
| --- | --- |
| `.github/workflows/*.yml` | the fork removes every automatic trigger; upstream edits the same `on:` blocks |
| `pnpm-lock.yaml` | dependency fixes; never hand-merge — take upstream's file, re-apply the manifest edits, then `pnpm install --lockfile-only` |
| `server/go.mod`, `server/go.sum` | Go dependency bumps; regenerate with `go mod tidy` |
| future telemetry / update patches | code changes on upstream-owned files; keep one concern per commit |
| `docs/security-review-*.md`, `docs/PRODUCTION_*.md`, `docs/assets/production/` | fork-only files; no upstream counterpart, normally conflict-free |

A new upstream workflow file is the dangerous case: it arrives with automatic
triggers. `scripts/paswolf-workflow-triggers.test.mjs` fails on it, so update
the trigger patch before pushing.

### 3. Test, tag, export

```bash
just test
just audit
just tag                       # v<new>-paswolf.<n>
just export-series
just verify
```

Do not publish unless `just verify` prints `series == stack: OK`.

### 4. Build and release locally

```bash
just build-cli                 # dist/paswolf/cli
just release-cli               # fork GitHub release + CLI assets, not Latest
just push-images               # ghcr.io/paswolf/multica-{backend,web,collab}
just package-chart
just push-chart
# after smoke-testing the artifacts:
gh release edit v<new>-paswolf.<n> --repo paswolf/multica --latest
```

Or `just release` for the whole artifact step. `goreleaser` publishes nothing
but the archives (`--skip=publish`), so upstream's Homebrew tap is never
touched.

Docker images require `docker login ghcr.io` with a token that can write
packages. GoReleaser and Helm need no upstream credentials.

### 5. Push and publish

```bash
just push                      # main + stack + tags, force-with-lease
just publish                   # ../multica-patches
```

The fork's default branch is `local/stable`. `main` is only a mirror; pushing
it is forced because it is reset to `upstream/main`.

## Dependency and security policy

The gate is `just audit`:

- **0 critical** in any dependency.
- **0 high** in runtime (`--prod`) dependencies.
- Go vulnerabilities fail `govulncheck`.

Dev-only highs and mediums are accepted explicitly in
`CHANGELOG_PASWOLF.md` with the reason and the next review point. Prefer the
smallest patch-level bumps; use `pnpm.overrides` only for transitive packages
that no direct dependency can move. Regenerate lockfiles, never hand-edit them.

Baseline at the first fork tag: 286 open Dependabot alerts (4 critical, 105
high, 143 medium, 34 low); 285 npm, 1 Go (`chi`).

## Docker and Helm consumers

Self-host with the fork images. `PASWOLF_IMAGE_TAG` is required (put it in
`.env`); changing it is the only version switch:

```bash
PASWOLF_IMAGE_TAG=v<fork-tag> \
  docker compose -f docker-compose.selfhost.yml -f docker-compose.paswolf.yml up -d
```

Kubernetes, from the packaged OCI chart (`just release` publishes it). Its
appVersion is the fork tag and every image tag follows it, so only a new chart
version changes images. `just package-chart` merges `values-paswolf.yaml` into
the packaged chart's `values.yaml`, so the published chart carries the fork
images and privacy defaults itself; the recipe renders the package and fails if
they are missing. Don't install from `deploy/helm/multica` directly: its
`Chart.yaml` carries appVersion `latest` and its `values.yaml` is upstream's.

```bash
helm upgrade --install multica oci://ghcr.io/paswolf/charts/multica \
  --version <fork-tag without the leading v>
```

Both overlays also set the fork's privacy defaults: `DO_NOT_TRACK=1`, VCS
integration off, `ANALYTICS_DISABLED=true`, and the community theme store off
(`MULTICA_THEME_REGISTRY_URL=off`). To enable the store, set the registry URL
to the official index (or a mirror's) in `.env` or the Helm values.

`docker-compose.paswolf.yml`, `values-paswolf.yaml` and
`scripts/paswolf-chart-values.py` (needs Python's `ruamel.yaml`) are fork-only
new files; they never conflict with upstream. The chart's
`templates/configmap.yaml` carries one fork line (`ANALYTICS_DISABLED`), since
the chart has no generic env hook.

## Rollback

```bash
git switch local/stable
git reset --hard backup/pre-<release>
git tag -d v<bad-tag>
# republish the series after confirming the old stack:
just export-series && just verify && just publish
```

Rebase and reset rewrite history; `just push` uses `--force-with-lease`.
