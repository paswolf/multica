# paswolf changelog

Changes this fork carries on top of upstream. Sections are named after the fork
tags (`v<upstream-release>-paswolf.<n>`) and describe observable behaviour, not
the implementation. Upstream's release notes remain upstream's; this file never
replaces them.

## Unreleased

### Added

- `docs/PRODUCTION_EKS.md` and `docs/PRODUCTION_ECS.md`: production deployment
  designs for AWS, one on EKS with this fork's Helm chart, one on ECS with
  Fargate behind Zscaler Private Access. Diagrams in `docs/assets/production/`.

### Changed

- Both production designs turn on the Slack integration: AWS Network Firewall
  in one Availability Zone passes HTTPS to `slack.com` and its subdomains and
  nothing else, AWS traffic stays on the VPC endpoints, and
  `MULTICA_SLACK_SECRET_KEY` joins the app secret. Baselines rise to about
  $1,157 (EKS) and $1,142 (ECS, which reuses an App Connector NAT gateway) a
  month. The diagrams do not show the firewall yet.
- Both production designs describe a lean variant and recommend it as the
  starting point: one backend replica without Valkey, a Single-AZ
  db.t4g.medium, two zones, and AWS and Slack traffic through a NAT gateway,
  filtered by name with Route 53 Resolver DNS Firewall instead of VPC endpoints
  and Network Firewall. About $245 a month on EKS and $465 on ECS ($337 of it
  ZPA), with the parts to add back priced one by one.

## v0.15.0-paswolf.3 — base `v0.15.0`

### Changed

- The published Helm chart carries the fork's images and privacy defaults
  itself: `just package-chart` merges `values-paswolf.yaml` into the packaged
  `values.yaml`, so installs need no `-f`. The recipe renders the package and
  refuses to publish one that lacks a privacy default or a fork image.
  `values.yaml` in Git stays identical to upstream.
- The CLI install commands in the app (onboarding, Runtimes, download page)
  point at this fork's installers, and `install.sh` / `install.ps1` install the
  CLI from this fork's Latest release. `install.sh` no longer installs from
  upstream's Homebrew tap and stops, with the uninstall command, when it finds
  a CLI installed from that tap.
- The Runtimes page checks this fork's releases for the latest CLI version.

### Fixed

- `multica update` downloaded upstream's Latest release, replacing a fork
  build with upstream's. It now updates from this fork's releases.

## v0.15.0-paswolf.2 — base `v0.15.0`

### Changed

- Fork deploy settings live only in the overlays (`values-paswolf.yaml`,
  `docker-compose.paswolf.yml`); upstream `values.yaml` and
  `docker-compose.selfhost.yml` are unchanged again. The Helm chart must be
  installed with `values-paswolf.yaml`: without it, the chart requests
  upstream image names with the fork tag, which do not exist, so the install
  fails instead of running without the privacy defaults.
- The compose overlay requires `PASWOLF_IMAGE_TAG` for all three images and
  never falls back to `:latest`. The Helm overlay leaves image tags to the
  packaged chart's appVersion, so the chart version pins every image.

### Security

- Both overlays disable self-host telemetry (`DO_NOT_TRACK=1`), the VCS
  integration surface, PostHog (`ANALYTICS_DISABLED=true`), and the community
  theme store (`MULTICA_THEME_REGISTRY_URL=off`). Each can be turned back on by
  overriding its value.
- The chart's configmap gains an `analyticsDisabled` value
  (`ANALYTICS_DISABLED`).
- `MULTICA_THEME_REGISTRY_URL=off` turns the theme store off with an info log
  line; upstream turns it off only via an invalid URL, logged as an error.

### Fork workflow

- Corrects the paswolf.1 note on upstream edits. Upstream files are edited
  only where a change cannot live in a new file: workflow trigger blocks,
  dependency manifests and lockfiles, the `DO_NOT_TRACK` client-usage gate and
  the theme store `off` value (`server/cmd/server`), Dockerfile `ENV` and OCI
  labels, the chart's `Chart.yaml` annotation, and its `analyticsDisabled`
  configmap line.

## v0.15.0-paswolf.1 — base `v0.15.0`

### Added

- Fork build and sync tooling: `justfile`, `PASWOLF_UPGRADE.md`, and the
  generated patch series in `paswolf/multica-patches`.
- `scripts/paswolf-workflow-triggers.test.mjs`: fails when any workflow regains
  a `push`, `pull_request`, or `schedule` trigger.
- `docker-compose.paswolf.yml`: override that points the self-hosted stack at
  `ghcr.io/paswolf/multica-{backend,web,collab}`.
- `deploy/helm/multica/values-paswolf.yaml`: Helm overlay for the same images.
- `docs/security-review-claudi.md` and `docs/security-review-deepseek.md`:
  static reviews of telemetry, exfiltration surfaces, and broader posture.

### Changed

- Every GitHub Actions workflow is manual dispatch only. `promote-release.yml`
  keeps `workflow_call` because the manual `release.yml` invokes it. No push,
  PR-branch synchronize, tag, or scheduled event starts a run.
- Releases are built locally (`just release`); upstream release artifacts and
  upstream CI/CD are never consumed.

### Security

- Dependency gate: `just audit` requires zero critical vulnerabilities and zero
  high runtime vulnerabilities, plus a clean `govulncheck`.
- Closed the four critical npm advisories with `pnpm` overrides:
  `cross-spawn` 7.1.0, `shell-quote` 1.11.0, `proxy-addr` 2.0.8, `tar` 7.5.19.
- Closed every high-severity npm advisory. Family bumps include `react-router`
  7.18.5, `vite` 8.1.6, `undici` 7.30.1, `hono` 4.12.25, `zod` 4.6.7,
  `query-string` 9.5.1, `tar` 8.0.2, and `electron-builder` 26.18.0.
- Bumped `github.com/go-chi/chi/v5` to 5.4.0; `govulncheck` reports no
  reachable vulnerabilities.
- Helm defaults disable self-host telemetry (`DO_NOT_TRACK=1`) and the VCS
  integration surface. `DO_NOT_TRACK` now also stops `client_usage_daily`
  writes instead of only stopping snapshot delivery.
- Web image builds set `NEXT_TELEMETRY_DISABLED=1`, so `pnpm build` no longer
  sends Next.js build telemetry.
- Baseline inherited from upstream at this tag: 286 open Dependabot alerts
  (4 critical, 105 high, 143 medium, 34 low) — 285 npm, 1 Go (`chi`). Critical
  fixes are tracked as local commits, not folded into unrelated changes.

### Fork workflow

- New fork documentation lives in new files (`PASWOLF_UPGRADE.md`,
  `CHANGELOG_PASWOLF.md`); upstream files are not used as a scratchpad.
- The only upstream files edited are the workflow trigger blocks required to
  disable automatic runs.
- Fork tags use `-paswolf.<n>` so they never collide with upstream tags, and
  CLI self-update intentionally ignores them.
