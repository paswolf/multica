# Security review: telemetry and data exfiltration

- **Revision:** `a0f19877db6c2af8be60d0c3f8fe25326277646f` (main)
- **Date:** 2026-12-10
- **Reviewer:** Claude (Opus 5.5), static code review only

> **Handling note:** this file describes weaknesses that are not fixed yet. The repository is public. Don't commit this file as-is. Report the actionable items privately as [SECURITY.md](../SECURITY.md) describes, and track them by `MUL-` key.

## 1. Scope and method

**Question:** What data leaves each part of Multica, where does it go, and can operators and users switch it off? Also: where could an attacker, or a prompt-injected agent, pull data out?

**Components covered:**

| Area | Paths |
|---|---|
| Self-host telemetry | `server/internal/selfhosttelemetry` |
| Server analytics | `server/internal/analytics`, `server/internal/metrics` |
| Server outbound HTTP | integrations, theme store, Cloud client, SSRF guards |
| Browser analytics | `packages/core/analytics`, `packages/core/ai-traffic`, `apps/web` Google Analytics and proxy |
| Desktop | Electron main, preload, renderer, updater |
| Mobile | `apps/mobile` |
| Local daemon and CLI | `server/internal/daemon`, `server/cmd/multica`, `server/pkg/agent` |

**Method:**
- I read the code. Two parallel sub-reviews covered the daemon/CLI and the desktop/mobile apps. I re-checked every Medium-or-higher claim from those reviews against the source. One claim turned out overstated and is corrected in F8.
- Nothing was executed. No traffic was captured.
- `node_modules` is not installed in this checkout, so I could not read the vendored `posthog-js` (locked at `1.369.3`) or `@electron-toolkit/preload`. Statements about their default behaviour are marked as **likely**.

**Evidence labels:**
- **Verified:** I read the cited lines.
- **Reported:** a sub-review read the lines and I spot-checked them.

## 2. Bottom line

- **No hidden telemetry.** No SDK phones home behind the operator's back. Every vendor-bound channel is either:
  - documented and default-on (the self-host daily snapshot), or
  - driven by server configuration (PostHog, Google Analytics).

  The mobile app has no analytics, crash reporting or push SDKs. The CLI and daemon have no analytics either.
- **Self-host telemetry is well built.** The design is careful: typed schema, bucketed counts, fixed endpoint, redirects refused, 16 KiB cap, and an opt-out that disables collection itself.
- **The weakest privacy point is browser PostHog.** It runs only when the server returns a PostHog key, which in practice means Multica Cloud, the default target of desktop and CLI builds. It sends:
  - each user's full **email and name**, and
  - **unsanitized page URLs**. These can contain share-link codes, account-binding tokens, workspace slugs and issue identifiers, and on desktop the Windows username.

  The repo's own Google Analytics module already solves this problem. PostHog doesn't reuse that code.
- **The biggest exfiltration risk is in the product's design.** Coding agents run with the daemon's full environment, and their instructions come from issue and comment text. Their transcripts stream to the server before redaction, which is regex-only.
- **Update trust is weak.** A workspace admin can push any published CLI release, including older ones, to another member's daemon. This ignores the daemon's auto-update opt-out. Integrity is checked only against a checksum published alongside the binary.

## 3. What leaves the system, by default

### 3a. Self-hosted (`docker-compose.selfhost.yml` defaults)

| Channel | Destination | Data | Default | Opt-out |
|---|---|---|---|---|
| Daily deployment snapshot | `telemetry.multica.ai` (fixed) | Version; bucketed counts of workspaces, members, agents and daemons; 24h task counts; bucketed 1/7/28-day active-member counts; random instance UUID | **On** | `DO_NOT_TRACK=1` or `true` on the API server |
| Theme registry index | `raw.githubusercontent.com` | Plain GET, no user data | On when the theme store is used | `MULTICA_THEME_REGISTRY_URL` (point it at a mirror) |
| Browser: star count, latest release | `api.github.com` | Viewer IP and user agent | On | None |
| Browser: integration logos | `logos.composio.dev` | Viewer IP and user agent | On | None |
| Desktop auto-update | GitHub Releases | IP, app version, platform | On | Settings toggle (per user) |
| Daemon release polling | `api.github.com` | IP | **Off** on self-host (on for Cloud) | `MULTICA_DAEMON_AUTO_UPDATE` |
| Embedded images in issues and comments | Any host an author chooses | Viewer IP and user agent | On | None |
| PostHog (server or browser) | None unless `POSTHOG_API_KEY` is set | — | Off | — |
| Google Analytics | None unless `GOOGLE_ANALYTICS_ID` is set | — | Off | — |

### 3b. Multica Cloud (the default target of desktop, CLI and mobile builds)

Everything a self-host deployment sends goes to the vendor. On top of that, browser PostHog is active. Its data is listed in F1 and F2.

## 4. Findings

Severities are for this threat model: privacy toward the vendor and third parties, plus attacker-driven exfiltration.

| ID | Severity | Title |
|---|---|---|
| F1 | Medium | PostHog person profiles receive raw email and full name |
| F2 | Medium | PostHog events carry unsanitized page URLs |
| F3 | Medium | Agents inherit the daemon's whole environment while taking instructions from shared content |
| F4 | Medium | Server-pushed CLI updates bypass the opt-out, allow downgrades, and are checksum-only |
| F5 | Medium | Desktop renderer has little containment if script injection happens |
| F6 | Low–Medium | Unauthenticated localhost daemon endpoints |
| F7 | Low | Transcript text and tool output leave the machine unredacted |
| F8 | Low | Early issue-window crash and freeze reports carry the raw slug and issue ID |
| F9 | Low | `multica login --token` silently falls back to Multica Cloud |
| F10 | Low | Daemon identity leaks hostname and username despite the device-name override |
| F11 | Low | User's Codex config is copied world-readable into per-task homes |
| F12 | Low | VCS connect makes unguarded server-side requests to admin-supplied URLs |
| F13 | Low | Remote images in content leak viewer IP and user agent |
| F14 | Info | Self-host telemetry opt-out accepts only `1` and `true` |
| F15 | Info | Third-party requests that can't be switched off |
| F16 | Info | Latent PII field in the server `Signup` event; stale analytics comments |

### F1. PostHog person profiles receive raw email and full name (Medium, Verified)

**Evidence:**
- `packages/core/platform/auth-initializer.tsx:253` and `packages/core/auth/store.ts:91,103,113` call `identify(user.id, { email: user.email, name: user.name })`. This runs on every login and session resume.
- `packages/core/analytics/index.ts:219` (and the buffered path at `:184`) forwards those properties to `posthog.identify`.

**Why it matters:**
- The server side deliberately avoids sending PII. `server/internal/analytics/client.go:34-36` says *"Never put raw PII like full emails here — use email_domain"*, and every server event, including `signup`, is metrics-only (`events.go:54-83`). The browser re-creates exactly the PII the server avoids.
- The default host is `us.i.posthog.com`, a US-hosted third party. That is a cross-border transfer of identifiers for every Cloud user.
- End users have no client-side opt-out. Only the server operator can turn it off.

**Applies to:** Multica Cloud, and any self-host that sets `POSTHOG_API_KEY`.

**Recommendation:**
- Call `identify(user.id)` with no properties.
- If segmentation needs it, send `email_domain` only, the same way the server does.
- Consider a per-user analytics opt-out.

### F2. PostHog events carry unsanitized page URLs (Medium, Verified for the configuration; posthog-js default behaviour is *likely*)

**Evidence:**
- `packages/core/analytics/index.ts:113-162` configures PostHog with no `property_denylist`, no `mask_personal_data_properties`, and no URL rewriting.
- `before_send` only redacts `$exception` message text (`redact-exception.ts`). Stack frames are deliberately left as-is (`redact-exception.ts:34-37`).
- By default, posthog-js attaches `$current_url`, `$pathname` and `$referrer` to every event. That includes `$identify`/`$set` on login, `$exception`, `client_unresponsive` and `client_crash`.

**What URLs expose on the web:**

| Page | Exposed value | Source |
|---|---|---|
| `/join?code=…` | Workspace share-link code | `apps/web/app/join/page.tsx:20` |
| `/{slack,telegram,lark,dingtalk,wecom}/bind?token=…` | Account-binding token | `apps/web/app/*/bind/page.tsx` |
| `/auth/callback?code=…&state=…` | OAuth code and state, already redeemed by the time `identify` runs | `apps/web/app/auth/callback/page.tsx` |
| Workspace pages | Workspace slugs and issue identifiers in the path | — |

**Desktop:**
- The renderer is loaded from a file (`apps/desktop/src/main/index.ts:506`), so `$current_url` is a `file://` path to the install directory.
- electron-builder's default per-user Windows (NSIS) install puts the app under the user profile, so the Windows username ends up in that path. It also appears in exception stack-frame filenames.

**Contrast with Google Analytics:** `apps/web/config/google-analytics.ts` treats any non-UTM query parameter as sensitive and stops reporting, redacts `/invite/[id]`, and pins `page_title` so issue titles never leak. PostHog has none of these safeguards.

**Recommendation:**
- In `before_send`, rewrite `$current_url`, `$pathname`, `$referrer` and `$initial_*` on **all** events. Reuse `sanitizeAnalyticsUrl` / `bucketDiagnosticPath`.
- On desktop, replace `file://` URLs with the route template.
- Reduce stack-frame filenames to app-relative paths.

### F3. Agents inherit the daemon's whole environment while taking instructions from shared content (Medium, Verified; design risk)

**Evidence:**
- `server/pkg/agent/claude.go:1712-1714`: `buildEnv` is `mergeEnv(os.Environ(), extra)`. Only `MULTICA_*` and a few Claude-internal markers are filtered out.
- The daemon adds a task-scoped `MULTICA_TOKEN`, the server URL and IDs, and `GH_TOKEN` when the server issues one (Reported: `internal/daemon/daemon.go:188-202, 9712`).

**Why it matters:**
- Agent instructions come from issues, comments, chat, autopilots and chat-platform integrations. Other workspace members and agents can write all of these.
- An agent that follows injected instructions can read cloud credentials, API keys and anything else in the daemon's environment or home directory, such as `~/.ssh`, `~/.aws` or `gh` auth.
- From there, the data can leave through the transcript (see F7) or any network call the agent can make.
- No environment allowlist or denylist exists, and there is no opt-out.

**Recommendation:**
- Add an operator-controlled environment allowlist (or at least a denylist) for agent processes.
- Document running the daemon under a dedicated user with a minimal environment.
- Surface in the UI which runtimes can be triggered by which members.

### F4. Server-pushed CLI updates bypass the opt-out, allow downgrades, and are checksum-only (Medium, Verified)

**Evidence:**
- `server/internal/daemon/daemon.go:5032` dispatches `handleUpdate` from the heartbeat response.
- `handleUpdate` (`daemon.go:5476-5514`) never checks `AutoUpdateEnabled`. `MULTICA_DAEMON_AUTO_UPDATE=false` and `--no-auto-update` only stop the GitHub poller (`config.go:238-241, 691-693`). Desktop-launched daemons do refuse (`daemon.go:5481`).
- `server/internal/handler/runtime_update.go:376-420` lets **runtime owners and workspace admins** start an update. `target_version` is not validated, and nothing prevents a downgrade.
- The daemon downloads that tag from `multica-ai/multica` releases. The tag is path-escaped (`internal/cli/update.go:60,257`), so the URL can't be redirected to another repository.
- Integrity rests only on `checksums.txt` from the **same** release (`update.go:212-250`). There is no signature check. `MULTICA_RELEASE_*` can point downloads at a mirror (`update.go:38-60`).
- Desktop Windows and Linux builds are unsigned (`.github/workflows/release.yml:572-576`). electron-updater downloads automatically and installs on quit (`apps/desktop/src/main/updater.ts:21-22`). macOS builds are signed and notarized.

**Why it matters:**
- A workspace admin can force another member's machine to run an older CLI with known vulnerabilities, even if that member opted out of updates.
- If the release pipeline or the GitHub account is compromised, every auto-updating daemon and Windows/Linux desktop installs attacker code.

**Recommendation:**
- Honour the opt-out for server-pushed updates, or require local confirmation.
- Reject downgrades and anything that isn't a release version (`IsReleaseVersion` already exists).
- Limit cross-user pushes to the runtime owner.
- Sign release artifacts (cosign/minisign, or Authenticode on Windows) and verify the signature before installing.

### F5. Desktop renderer has little containment if script injection happens (Medium, Verified; one item *likely*)

**Evidence:**
- `webSecurity: false` (`apps/desktop/src/main/renderer-web-preferences.ts`). The comment documents this as intentional until the app moves to a custom protocol.
- There is no Content-Security-Policy, neither in `src/renderer/index.html` nor set from the main process.
- `apps/desktop/src/preload/index.ts:635` exposes `@electron-toolkit/preload`'s `electronAPI` as `window.electron`. That gives page script raw `ipcRenderer` access to **any** channel.
- **Likely:** per upstream source, `electronAPI` also exposes `process.env`, which would hand the main process's full environment to page script. Unconfirmed because the package isn't installed here.
- The main process never checks which frame sent an IPC message (`senderFrame`), and no `setPermissionRequestHandler` is set (Reported).

**Mitigations already in place:** `sandbox: true`, context isolation, a navigation guard, http(s)-only `openExternal`, markdown sanitization, and theme CSS that rejects remote `url()`.

**Why it matters:** issue and comment content comes from other users and agents. If any script injection gets through (a sanitizer bypass or a compromised dependency), nothing limits where the session token, other IPC capabilities or (likely) environment secrets can be sent.

**Recommendation:**
- Add a strict CSP with a `connect-src` limited to the configured server.
- Stop exposing the generic `electronAPI`; expose only named capabilities.
- Check `senderFrame` in IPC handlers.
- Deny permission requests by default.
- Keep the custom-protocol migration on the roadmap so `webSecurity` can be turned back on.

### F6. Unauthenticated localhost daemon endpoints (Low–Medium, Verified)

**Evidence:**
- The daemon listens on `127.0.0.1:19514` (`internal/daemon/health.go:289-296`).
- These routes need no authentication and check neither Origin nor Host (`health.go:691-695`):

  | Route | Behaviour |
  |---|---|
  | `GET /health` | Returns server URL, device name, workspace IDs, and active and recent tasks with **issue titles**, identifiers and workspace slugs (`health.go:103-117`) |
  | `POST /shutdown` | Stops the daemon |
  | `POST /gc` | Runs garbage collection |
  | `GET /disk-usage` | Returns disk usage |
  | `POST /storage/clean` | Cleans storage. JSON is decoded regardless of Content-Type (`storage_api.go`) |

- The sensitive routes are protected correctly: `/repo/checkout`, `/repo/git-credential` and `/environments/*` require a per-task bearer token. `/environments/focus` also rejects any request with an Origin header (`environments.go:575-585`).

**Why it matters:**
- Any local process, including other OS users on a shared host, can read issue titles and workspace identifiers.
- A web page may be able to fire the POST routes cross-origin, or read `/health` through DNS rebinding, since the Host header isn't checked. Browser Local/Private Network Access protections block this in some browsers but not all.

**Recommendation:**
- Apply the `/environments/focus` rule (no Origin, JSON only) to every state-changing route.
- Validate `Host` against `127.0.0.1:<port>` / `localhost:<port>`.
- Consider a per-boot token for `/health`.

### F7. Transcript text and tool output leave the machine unredacted (Low, Verified)

**Evidence:**
- On the daemon, only tool **inputs** are redacted (`internal/daemon/daemon.go:11230`, `redact.InputMap`).
- Assistant text, thinking and tool output (up to 8 KB per result) go out raw. They are redacted only when the server receives them (`internal/handler/daemon.go:6352-6354`).
- Redaction is regex-only (`server/pkg/redact/redact.go`). The sub-review noted gaps: unlabelled AWS secret keys, `hf_`/`npm_`/SAS tokens, `*_KEY=` names beyond `API_KEY`/`SECRET_KEY`, and bare high-entropy strings.

**Why it matters:**
- `cat .env` or `env` output reaches the server operator (the vendor, on Cloud) in clear text before scrubbing.
- Whatever the regexes miss is stored and broadcast to every workspace member who can see the issue.
- The daemon's own comment at `daemon.go:11222-11229` argues the daemon "has to be safe on its own", but that reasoning was applied only to inputs.

**Recommendation:**
- Run `redact.Text` on content and output on the daemon side as well.
- Extend the patterns and add an entropy-based fallback.

### F8. Early issue-window crash and freeze reports carry the raw slug and issue ID (Low, Verified)

**Evidence:**
- `apps/desktop/src/main/index.ts:805-811` seeds an issue window's crash context with the raw `/<slug>/issues/<ID>?search#hash` path (`shared/issue-window.ts:95`).
- `sanitizeRendererRouteContext` (`shared/renderer-route-context.ts:22-41`) trims the path but does not reduce it to a template.

**Correction to the sub-review:** once mounted, the renderer replaces the seed with a bucketed template (`renderer/src/platform/issue-window-navigation.tsx:96-108`). So the raw value only reaches PostHog's `client_crash` / `client_unresponsive` events when an issue window crashes or hangs **before** that first effect runs.

**Also:** `freeze-flush.ts:98-100` claims the path is "already bucketed to a template", which isn't true for that early window.

**Recommendation:** run `bucketDiagnosticPath` in the main process at seed time.

### F9. `multica login --token` silently falls back to Multica Cloud (Low, Verified)

**Evidence:** `server/cmd/multica/cmd_agent.go:361-366` returns `https://api.multica.ai` when no server is configured. The token is then validated against the Cloud `/api/me` and that URL is saved (Reported: `cmd_auth.go:460-482`).

**Why it matters:** a self-host personal access token pasted on a fresh machine is sent to the vendor.

**Recommendation:** require `--server` (or an interactive choice) when no server is configured, or at least print a warning before sending.

### F10. Daemon identity leaks hostname and username despite the device-name override (Low, Verified for the code path; payload use Reported)

**Evidence:**
- `MULTICA_DAEMON_DEVICE_NAME` changes only the display name.
- `LegacyDaemonIDs(hostname, profile)` (`internal/daemon/identity.go:152-182`) builds `legacy_daemon_ids` from the raw hostname, and these are sent on every registration.
- Task completion reports include the absolute `work_dir`, which contains the OS username (Reported: `internal/daemon/client.go:699-719`).

**Recommendation:** hash the legacy IDs, or stop sending them once migration is done. Send `work_dir` relative to the workspaces root.

### F11. User's Codex config is copied world-readable into per-task homes (Low, Verified)

**Evidence:**
- `internal/daemon/execenv/codex_home.go:26-29` copies `~/.codex/config.toml`, which may hold MCP server tokens.
- `copyFile` creates the copy with mode `0644` (`codex_home.go:1417`). The sub-review reports it is tightened to 0600 only when Multica writes its own MCP block.

**Recommendation:** create copies with `0600`, or with the source file's mode.

### F12. VCS connect makes unguarded server-side requests to admin-supplied URLs (Low, Verified)

**Evidence:**
- `server/internal/handler/vcs.go:185-197` sends a request with the supplied token to a workspace admin's `instance_url`.
- The shared client is a plain `http.Client` (`internal/integrations/vcs/forgejo.go:230`) with no private-address guard.
- Mitigations: errors returned to the caller are generic (`vcs.go:261-279`). The feature is opt-in (`MULTICA_VCS_INTEGRATION_ENABLED=true`) and limited to human owners and admins.
- By contrast, plugin hooks only reach hosts declared in the manifest, check for a public address at dial time, and sign their requests (`internal/service/plugin_hook.go:25-33`).

**Why it matters:** where workspace admins are less trusted than the operator, this is a blind SSRF into the server's network.

**Recommendation:** add an operator allowlist of VCS hosts. Without one, apply the plugin-hook dial guard.

### F13. Remote images in content leak viewer IP and user agent (Low, Reported)

**Evidence:** the web, desktop and mobile apps render any http(s) image in issue and comment markdown (`packages/ui/markdown/sanitize.ts:59`, `apps/mobile/lib/markdown/preprocess.ts:200`).

**Why it matters:** a member, or an agent following injected text, can embed tracking pixels that reveal who opened an issue, and when.

**Recommendation:** optionally proxy external images through the server, or offer an "ask before loading external images" setting.

### F14. Self-host telemetry opt-out accepts only `1` and `true` (Info, Verified)

**Evidence:** `server/internal/selfhosttelemetry/config.go:18-23`. Values such as `yes` or `on` silently leave telemetry on. The startup log line does show the resulting state, and the behaviour matches the Console Do Not Track convention.

### F15. Third-party requests that can't be switched off (Info, Verified or Reported)

**Hosts contacted:**
- `api.github.com`, for star count and latest release (`packages/core/github/stars.ts:14`, `packages/views/runtimes/components/update-section.tsx:17`).
- `logos.composio.dev`.
- The theme registry on `raw.githubusercontent.com`. It is "always on" (`server/cmd/server/router.go:3333-3345`); `MULTICA_THEME_REGISTRY_URL` can redirect it but not disable it.
- `cli-bootstrap.ts`, which downloads the `latest` CLI from GitHub (same-release checksum).

**Why it matters:** air-gapped or no-egress deployments need a single "offline" switch.

### F16. Latent PII field in the server `Signup` event; stale analytics comments (Info, Verified)

- `server/internal/analytics/events.go:145-158` puts the raw email into `$set_once`. The event is metrics-only today, so nothing ships. But if someone removes the metrics-only flag, the full email goes to PostHog. Drop the field.
- The header comment in `packages/core/analytics/index.ts:1-13` still says funnel events are "emitted server-side" to PostHog. They no longer are (MUL-4127).

## 5. Controls that are working well

- **Self-host telemetry** (`server/internal/selfhosttelemetry`):
  - Strongly typed payload; bucketed counts; no IDs, names or content.
  - Compiled-in endpoint; redirects refused (`client.go:45-49`); response body never read; failures logged without data.
  - `DO_NOT_TRACK` stops construction of the collector and HTTP client.
  - Deployment-wide leader lock.
  - Fully documented in `SELF_HOSTING.md:16-24`.
- **Server PostHog** is a no-op without `POSTHOG_API_KEY`, and every server event is metrics-only. The self-host compose file never sets the key. The browser gets the key at runtime from `/api/config` (`handler/config.go:174-183`), not baked into the build, so self-host images can't leak the vendor's project key.
- **Browser PostHog**: autocapture, heatmaps, dead-click capture, session recording, surveys and automatic `$pageview` are all off. Exception messages are redacted and deduplicated.
- **Google Analytics** is opt-in, with strong URL and title sanitization (`apps/web/lib/google-analytics.ts`).
- **AI-crawler logging** runs only on the official marketing host, with no IP and GeoIP disabled (`packages/core/ai-traffic`).
- **Observability endpoints**: the Prometheus listener is off by default and warns if bound beyond loopback. pprof is loopback-only (`internal/profiling/server.go:9`). The request logger records only the path, never the query string, and redacts webhook paths.
- **Daemon**:
  - Secrets are kept out of argv (0600 files, sanitized logged command lines).
  - The git-credential, checkout and environment endpoints need a per-task bearer token.
  - Disk-usage reports stay on the machine.
  - Desktop-launched daemons refuse server-pushed updates.
- **Mobile**: no analytics, crash or push SDKs. The token lives in `expo-secure-store`.
- **Desktop**: no Electron `crashReporter` and no Sentry. Main-window diagnostic routes are bucketed. Voice models are sha256-pinned and transcribed locally. The auto-updater has a user-facing toggle.
- **Invitations**: emails are bound to the invitee's address (`handler/invitation.go:533`), so an invitation ID is not a bearer secret.

## 6. Egress checklist for self-hosters (current code)

| Goal | Setting |
|---|---|
| No vendor telemetry | `DO_NOT_TRACK=1` on the API server, then recreate the backend |
| No PostHog | Leave `POSTHOG_API_KEY` empty, or set `ANALYTICS_DISABLED=true` |
| No Google Analytics | Leave `GOOGLE_ANALYTICS_ID` empty |
| No GitHub theme fetch | Set `MULTICA_THEME_REGISTRY_URL` to an internal mirror |
| Metrics not exposed | Keep `METRICS_ADDR` unset or on loopback |
| Desktop updates | Each user turns off automatic updates in Settings |
| Daemon updates | `MULTICA_DAEMON_AUTO_UPDATE=false`. Server-pushed updates still apply (F4) |
| Limit agent secret exposure | Run the daemon as a dedicated user with a minimal environment (F3) |
| Avoid token leaks to Cloud | Always pass `--server` to `multica login` / `multica setup self-host` (F9) |

Not controllable today: browser calls to GitHub and Composio, and embedded remote images.

## 7. Not covered and limitations

**Not covered:**
- The `packages/ee` and `server/ee` code paths beyond the Cloud-client wiring.
- Composio and connected-apps token handling.
- Chat-platform integrations (Slack, Lark, WeCom and others) beyond their outbound clients.
- Multi-tenant authorization (cross-workspace reads).
- The docs site (`apps/docs`).

**Limitations:**
- Third-party library defaults (posthog-js, `@electron-toolkit/preload`) are inferred from upstream behaviour, not from vendored source.
- No dynamic verification was done (proxying the apps, inspecting PostHog payloads). Capturing one desktop and one web session through a proxy would confirm F2 and F5 cheaply.
