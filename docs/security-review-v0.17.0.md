# Multica (paswolf fork) Security Review — v0.17.0 Upgrade Delta

Review date: 2026-12-19
Revision: `3c8d3653952f3a0fed4acdf571e2fb887cb8d364` (`local/stable`, tag `v0.17.0-paswolf.1`)
Previous release: `v0.15.0-paswolf.3` (`06a5343c6`)
Scope: tree delta from `v0.15.0-paswolf.3` to `HEAD`: 319 upstream commits (`v0.15.0` → `v0.17.0`) plus 19 fork commits on `v0.17.0` (2,183 files changed, ~148k insertions).
Method: static review of changed code paths, outbound clients, auth/access-control changes, SSRF surfaces, Electron/IPC changes, installer/update/release tooling, CI/workflow changes, dependency overrides, and prior findings. Receiver services (e.g. PostHog, `telemetry.multica.ai`) are not in this repository.

---

## 1. Verdict

The **fork's default self-hosted deployment** (compose overlay or packaged Helm chart) remains privacy-safe: first-party telemetry is off, client-usage and member-delegation collection are off, PostHog is disabled server- and browser-side, VCS integration and theme store are off, and Next.js build telemetry is disabled.

The **upstream v0.17.0 code included in this stack** contains several well-implemented security improvements (VCS SSRF guard, API rate limiter, remote-login PKCE flow, skill visibility checks, Lark proxy allowlists, GitHub token scoping). No new high-severity code-execution or data-exfiltration issue was found in the application runtime.

The main risks in this release are in the **fork's release/install/update channel**, not the app runtime:

- The fork's CLI update path still routes Homebrew-prefix installs to **upstream's** `multica-ai/tap/multica`.
- Unix and Windows installers do not fail closed on missing checksums, and the updater verifies against an unsigned checksum file in the same release.
- The fork's `install.sh --with-server` / PowerShell local mode still deploy **upstream** images and `.env` defaults, bypassing the fork's compose-overlay privacy defaults.
- Docker `:latest` tags are pushed by `push-images` before the runbook's manual promotion/smoke-test step.

All previous findings except F4 and F8 remain unchanged.

---

For a default self-hosted deployment:

| Channel | Endpoint | Default in fork stack | Payload | Disable |
|---|---|---|---|---|
| First-party deployment snapshot | `https://telemetry.multica.ai/v1/telemetry/events` | **OFF** in fork compose default and packaged chart; upstream default is ON | version + bucketed counts, no content | `DO_NOT_TRACK=1` (`server/internal/selfhosttelemetry/config.go:18`) |
| Client usage rows | local DB only (`/api/client-usage`) | **OFF** in fork (`DisableClientUsage: !telemetryConfig.Enabled`) | none when disabled; endpoint returns 204 | `DO_NOT_TRACK=1` (`server/cmd/server/main.go:770`, `server/cmd/server/router.go:2078`) |
| Member delegation rows | local DB only | **OFF** without telemetry | none | `DO_NOT_TRACK=1` (`server/cmd/server/main.go:774`) |
| CLI daemon self-update | GitHub Releases | **OFF** for `-paswolf.N` tags (`IsReleaseVersion` only accepts `X.Y.Z`); fork repo configured for non-brew downloads | version tags/artifacts | not auto-updated for fork tags |
| CLI `multica update` via Homebrew | `multica-ai/tap/multica` | **BUG:** still routes Homebrew-prefix binaries to upstream tap | upstream binary | see N1 |
| Desktop app update | GitHub Releases `multica-ai/multica` | unchanged (runbook says don't distribute Desktop yet) | update manifest | do not distribute until repointed |
| Theme store browse | `raw.githubusercontent.com/multica-ai/multica-themes/...` | **OFF** in fork compose/chart (`MULTICA_THEME_REGISTRY_URL=off`) | theme index | `off` (`values-paswolf.yaml:44`, `docker-compose.paswolf.yml:36`) |
| PostHog product analytics | `POSTHOG_HOST` (`us.i.posthog.com`) | **OFF** unless `POSTHOG_API_KEY` set; fork overlays force `ANALYTICS_DISABLED=true` | browser events (`$exception`, billing funnel events, manual events); server billing funnel events | `ANALYTICS_DISABLED=1` / empty key (`server/internal/analytics/client.go:65-75`, `server/internal/handler/config.go:177`) |
| Google Analytics 4 | `googletagmanager.com` | **OFF** unless `GOOGLE_ANALYTICS_ID` set | allowlisted URL pageviews | unset `/` config |
| Assist LLM | `MULTICA_LLM_BASE_URL` (default OpenAI) | **OFF** unless key/base URL set | chat title / quick-action content | unset `MULTICA_LLM_API_KEY` + `MULTICA_LLM_BASE_URL` |
| Lark/Feishu CLI tool | `open.feishu.cn` / `open.larksuite.com` only via server proxy | **OFF** unless enabled and connected by user | user-authorized OpenAPI requests; real token stays on server | don't connect app |

Evidence for fork defaults: `deploy/helm/multica/values-paswolf.yaml:25-44`, `docker-compose.paswolf.yml:17-36`, `Dockerfile.web:57,79`, `server/cmd/server/main.go:770-774`.

---

## 2. Findings

### N1 — Fork CLI update path still sends Homebrew installs to upstream tap (Medium)

The fork switched `FetchLatestRelease` / tag fetch to `releaseRepo = "paswolf/multica"` (`server/internal/cli/update.go:36-39,262,288`), but the update executor still chooses Homebrew whenever the running binary lives under a Homebrew prefix:

- `server/cmd/multica/cmd_update.go:48-51`: `if cli.IsBrewInstall() { cli.UpdateViaBrew() }`
- `server/internal/cli/update.go:354-361`: `exec.Command("brew", "upgrade", "multica-ai/tap/multica")`
- `server/internal/cli/stable_exe.go:76-82`: `brewInstallForPath` returns true for any path under the Homebrew prefix (`/opt/homebrew`, `/usr/local`, etc.), not just a tap-managed keg.
- `server/internal/daemon/daemon.go:5883-5893`: daemon/server-triggered updates share the same `UpdateViaBrew()` branch.

Consequences:

- A fork binary installed under a Homebrew prefix (or any user who installed the advertised Homebrew package) will be replaced by the **upstream** CLI on `multica update` or a server-triggered update.
- The fork landing page still advertises `brew install multica-ai/tap/multica` (`apps/web/features/landing/site/cli-page.tsx:65`), the docs in all locales still point at upstream raw scripts and tap (`apps/docs/content/docs/cli.mdx:17,23,32`), and `scripts/selfhost-wait.sh:122` prints the upstream brew command. `scripts/install.sh` even contains dead upstream-brew install/upgrade functions (`scripts/install.sh:234-259,380-388`) and explicitly rejects an existing upstream tap only in one upgrade branch (`scripts/install.sh:418-420`).
- This contradicts `PASWOLF_UPGRADE.md` ("Upstream's Homebrew tap is never used. ... `multica update` ... read `releaseRepo`").

Recommendation: remove or disable the `IsBrewInstall` → `UpdateViaBrew` branch in both `cmd_update.go` and `daemon.go` when `releaseRepo` is the fork (either fail with an explicit "reinstall from fork release" message or always use `UpdateViaDownload`), and remove upstream Homebrew/tap/scripts from fork UI, docs, and install scripts.

### N2 — Installer/updater verification is missing or fail-open (Medium)

The fork now publishes its own CLI artifacts and directs installers at `paswolf/multica`, so this becomes the trust anchor for fork users. Current behavior:

- **Unix installer has no checksum verification at all.** `scripts/install.sh:271-282` downloads `multica-cli-...tar.gz` with `curl -fsSL`, extracts `multica` with `tar`, and installs it. No `checksums.txt` fetch or SHA-256 check.
- **Windows installer fails open.** `scripts/install.ps1:394-425` verifies SHA-256 only if `checksums.txt` downloads and contains a matching entry. If the manifest is missing/unreachable or the entry is absent, it prints a warning ("skipping verification") and proceeds to `Expand-Archive`/install at line 427.
- **CLI updater verifies only an unsigned in-release checksum.** `server/internal/cli/update.go:416-454` downloads `checksums.txt` and the archive from the same GitHub release and compares SHA-256. This catches corruption/CDN mismatch but gives no protection if the GitHub release/account/asset set is compromised. There is no signature (minisign/cosign/Sigstore) verification.
- `install.sh` also still has an unused `install_cli_brew` path that would install the upstream tap if wired back in (`scripts/install.sh:234-259`).

Recommendation: make checksum fetch/entry mandatory (fail closed) in `install.sh` and `install.ps1`; sign `checksums.txt` (or release archives) and verify a pinned public key in the updater and installers. For fork releases, at minimum hash-pin `checksums.txt` in the release workflow or sign it separately.

### N3 — Self-host installer bypasses fork privacy defaults (Low–Medium)

The fork's privacy defaults live only in the compose overlay and Helm overlay. The bootstrap installers still provision upstream artifacts:

- `scripts/install.sh:17-25,492-520`: clones `https://github.com/multica-ai/multica.git`, copies upstream `.env.example`, then runs `docker compose -f docker-compose.selfhost.yml up -d` without `docker-compose.paswolf.yml` or fork images.
- `scripts/install.ps1:15-18,550-578`: same (`$RepoUrl = multica-ai/multica.git`, copies `.env.example`, runs `docker-compose.selfhost.yml`).
- Upstream `.env.example` leaves `DO_NOT_TRACK=`, `ANALYTICS_DISABLED=`, `MULTICA_VCS_INTEGRATION_ENABLED=`, and `MULTICA_THEME_REGISTRY_URL=` unset/empty (`.env.example:710,717,879-894`), and `docker-compose.selfhost.yml:132` passes `DO_NOT_TRACK:` empty, `:228` defaults VCS integration to `true`, `:233` leaves theme registry empty.

Result: a user who self-hosts through `install.sh --with-server` or PowerShell local mode gets **upstream defaults (first-party telemetry ON, VCS integration ON by default, theme store configurable)** rather than the fork's privacy defaults, even though the fork's runbook/chart/compose claim privacy defaults. This is documented as upstream behavior in the runbook, but it remains a risky mismatch for users following the fork's own installer.

Recommendation: when `CLI_REPO_WEB_URL` is the fork (or always), have `--with-server` fetch/use `docker-compose.paswolf.yml` and fork images, or at minimum inject `DO_NOT_TRACK=1`, `ANALYTICS_DISABLED=true`, `MULTICA_VCS_INTEGRATION_ENABLED=false`, `MULTICA_THEME_REGISTRY_URL=off` into the generated `.env`; alternatively remove the self-host mode from the fork installer and point to the fork compose overlay.

### N4 — Docker `:latest` tags are pushed before verification (Low)

`PASWOLF_UPGRADE.md` states releases use `make_latest: false` semantics and promotion happens explicitly after verifying every artifact. But `just push-images` tags and pushes every fork image as `:latest` in the same command as the version tag:

- `justfile:224,227,229`: `-t ghcr.io/paswolf/multica-*:$tag -t ghcr.io/paswolf/multica-*:latest`
- `justfile` `release` runs `push-images` before the manual smoke test/promotion step (`justfile:267-283`).

Anyone pulling `:latest` gets an unverified build before promotion. The fork compose/chart pin exact tags, so default fork consumers are protected, but the published `:latest` alias is not gated.

Recommendation: push only the immutable version tag in `push-images`; publish `:latest` only in an explicit post-verification/promotion recipe.

### N5 — Workflows use movable action tags despite `actions.lock` (Low)

Upstream commit `ab7c17f17` added `.github/workflows/actions.lock` and `persist-credentials: false` / read-only permissions, which is an improvement. However, workflow `uses:` entries still reference version tags, not commit SHAs:

- `.github/workflows/ci.yml:39,44,57,78,83,116,121,124` (`actions/checkout@v6.1.0`, `dorny/paths-filter@v3.0.4`, etc.)
- `.github/workflows/release.yml:27,54,93,99,111,141,147,155,158,166,187,202` (including `goreleaser/goreleaser-action@v6.4.0`, `docker/*` actions)

The lockfile is advisory unless GitHub's workflow-dependency enforcement is configured outside the repo; a moved tag still resolves to whatever that tag points at when a workflow runs. Fork workflows are manual-only (verified by `scripts/paswolf-workflow-triggers.test.mjs`), which limits exposure, but release/manual runs still have write scopes and `GITHUB_TOKEN`.

Recommendation: pin `uses:` to the SHA recorded in `actions.lock` (or enable/enforce the lockfile in repository settings) and keep workflow tokens scoped per job.

### N6 — Upstream billing funnel events are intentionally PostHog-eligible (Low / privacy documentation)

The new commercialization funnel events are explicitly excluded from `metricsOnlyEvents` and shipped to both PostHog and Prometheus (`server/internal/analytics/events.go:32-37`; test asserts `IsMetricsOnly` is false). They include `workspace_id`, user IDs/distinct IDs, plan, interval, seat/pack counts, currency, amount, and trigger source (`server/internal/analytics/events.go:806-960`, `server/internal/handler/cloud_billing_analytics.go:131-335`). Frontend events also send `workspace_id` (`packages/core/billing/analytics.ts`).

Fork compose/chart set `ANALYTICS_DISABLED=true`, so this is off on the documented fork deployment path; it becomes active whenever an operator sets `POSTHOG_API_KEY` (and `ANALYTICS_DISABLED` is not true). The prior review's PostHog findings (F1/F3) still apply to the browser client, and now operators enabling PostHog also get billing funnel metadata from server events.

Recommendation: document in `.env.example` / self-host docs that `POSTHOG_API_KEY` enables browser exception telemetry plus billing funnel events with workspace/user identifiers, and consider dropping or hashing `workspace_id`/user IDs if not needed in analytics.

---

## 3. Carry-over findings from the 2026-12-10 review

Status against this revision:

| Prior finding | Status | Evidence |
|---|---|---|
| F1 — PostHog receives full URLs including credential query strings | **Unchanged / open** | `packages/core/analytics/index.ts:113-161` has no `property_denylist` or URL sanitizer; GA allowlist remains separate |
| F2 — Web freeze telemetry sends raw paths | **Unchanged / open** | `packages/core/diagnostics/freeze-watchdog.ts:83-86` still falls back to `location.pathname` |
| F3 — PostHog `identify` sends email + name | **Unchanged / open** | `packages/core/platform/auth-initializer.tsx:253` still calls `identifyAnalytics(user.id, { email, name })` |
| F4 — `DO_NOT_TRACK` stops delivery but not collection | **Fixed in fork** | `server/cmd/server/main.go:770,774`; `server/cmd/server/router.go:2078-2087`; returns 204 when disabled |
| F5 — Electron `webSecurity: false` | **Unchanged / accepted risk** | `apps/desktop/src/main/renderer-web-preferences.ts:30-58` |
| F6 — session `Secure` flag depends on `FRONTEND_ORIGIN` | **Unchanged / open** | `server/internal/auth/cookie.go:173-181` |
| F7 — compose DB password defaults to `multica` | **Unchanged / open** | `docker-compose.selfhost.yml:43`, `docker-compose.yml:9` |
| F8 — Next.js build telemetry | **Fixed in fork** | `Dockerfile.web:57,79` sets `NEXT_TELEMETRY_DISABLED=1` |
| F9 — telemetry ingestion unauthenticated | **Unchanged / info** | receiver-side issue only |

---

## 4. Controls verified as solid in the v0.15.0 → v0.17.0 delta

- **VCS SSRF fix (`321198559`)**: `ValidateInstanceURL` rejects non-http(s), userinfo, forbidden hostnames, loopback/link-local/metadata, multicast/unspecified, zoned IPv6, and IPv6 transition ranges; validates resolved addresses; re-checks at dial time and on redirects (`server/internal/integrations/vcs/instance_url.go:34-271`). RFC1918/ULA remain allowed intentionally for self-hosted Git; a workspace admin can still reach private LAN Git endpoints (`instance_url.go:16-20,162-171`), an accepted functional tradeoff.
- **API rate limiter (`a21a96676`)**: route walker test enforces every Auth/plugin-bridge route has `AuthFailures` and `Middleware` (`server/cmd/server/api_ratelimit_router_test.go`); bucket key uses verified credential, workspace bucket checks membership and excludes guests from cache, client IP extraction trusts `X-Forwarded-For` only from configured proxies (`server/internal/middleware/ratelimit.go:201-245`), limits default to 0/unlimited, Redis failure fails open with 100 ms budget.
- **CORS preflight caching (`9a9445667`)**: only raises `Max-Age` to 7200; actual responses still enforce allowlist; no wildcard or credential widening.
- **Remote CLI login (`MUL-11130`)**: PKCE S256, 160-bit code, SHA-256 stored, atomic single-use `DELETE ... RETURNING`, 5-minute TTL, per-IP auth rate limit, 4 KiB body cap, human-only (`requireSessionMintingUser`), email allowlist rechecked, `Cache-Control: no-store`, no code/verifier logging (`server/internal/handler/cli_login_code.go`; routes `server/cmd/server/router.go:1808,2071`).
- **Skill member visibility (`MUL-6205`)**: central `loadSkillForUser` calls `requireSkillVisible`; list filtering; agent-run principals resolved with server-stamped task headers; realtime broadcasts for restricted skills carry id only; member removal prunes `visible_to`; archive/import paths resolve access (tests in `server/internal/handler/skill_access_test.go`).
- **Lark/Feishu CLI sidecar and proxy (`MUL-11014`)**: loopback-only sidecar, task-ephemeral CA/leaf for the four allowlisted hosts, placeholder bearer token only; server proxy verifies task token, rechecks task status/principals/email allowlist, allowlists exact brand origin/path, blocks `/open-apis/auth/`, traversal/encoding tricks, MCP calls, and restricts methods/body size (`server/internal/connectedapps/lark.go:1568-1740`, `lark_classify.go:31-132`); lark-cli download uses embedded SHA-256 manifest, 64 MiB archive / 128 MiB binary caps (`server/internal/daemon/lark_cli_installer.go`, `lark_cli_manifest.json`).
- **GitHub star prompt relay (`MUL-11437`)**: hardcoded repository/host, no caller-supplied repo/flags; human-only server routes; only owner's online local runtime with active workspace membership and matching PAT binding; `gh` runs non-interactively with timeouts and no telemetry (`server/internal/daemon/github_star.go`, `apps/desktop/src/main/github-star.ts`, `server/internal/handler/github_star_relay.go`).
- **Redaction improvements (`887620323`)**: credential assignments preserve variable names, only exact emitted markers are preserved across repeated redaction passes, marker-like values still masked; Go/TypeScript parity tests.
- **Preview sandboxing**: HTML block iframe uses `sandbox="allow-scripts"` without `allow-same-origin` (`packages/views/editor/code-block-iframe.tsx:58`); Mermaid previews use `sandbox=""` (`mermaid-diagram.tsx:594`, `mermaid-viewer.tsx:282`); binary preview responses use `application/octet-stream`, `nosniff`, and preview security headers (`server/internal/handler/file.go:1607-1613`).
- **Workflow trigger contract**: `scripts/paswolf-workflow-triggers.test.mjs` verifies all workflows are `workflow_dispatch` only, with `workflow_call` only on `promote-release.yml`; checkouts set `persist-credentials: false` in most jobs and top-level `permissions: contents: read`.
- **Fork release artifacts/config**: `just package-chart` verifies packaged chart contains fork images and privacy defaults (`justfile:240-260`); `docker-compose.paswolf.yml` requires explicit `PASWOLF_IMAGE_TAG`; chart appVersion/image tag alignment is enforced by packaging checks.

---

## 5. Recommended fixes, in order

1. **Cut the Homebrew/upstream path from the fork** (N1): make `multica update`, daemon/server-triggered updates, landing page, docs, and `selfhost-wait.sh` never reference `multica-ai/tap/multica`; remove dead brew functions from `install.sh`.
2. **Make installer/updater verification fail closed and sign releases** (N2): require checksums in both installers, verify a signature on `checksums.txt` in installers and `update.go`.
3. **Apply fork privacy defaults in installer self-host mode or remove that mode** (N3): use the fork compose overlay/images or write the privacy env defaults into `.env`.
4. **Stop pushing `:latest` before promotion** (N4): push version tags only until the explicit promotion step.
5. **Pin workflow actions to SHAs / enforce `actions.lock`** (N5).
6. **Document PostHog billing-event scope** (N6) and carry over the pre-existing PostHog URL/identity sanitization work from the previous review (F1–F3).

---

## 6. Limitations

- Static review only; no live traffic capture and no runtime test execution.
- The receiver side of `telemetry.multica.ai` and PostHog is not in the repository; only sender contracts and configuration were verified.
- The delta is 319 upstream commits across ~2,183 files; review prioritized security-relevant code paths and commit messages, not every line of UI/docs changes.
- GitHub repository settings (ruleset enforcement of `actions.lock`, required review, branch protection) are outside the tree and were not audited.
