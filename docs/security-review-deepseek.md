# Multica Security Review — Telemetry, Exfiltration, and Broader Posture

Review date: 2026-12-10
Revision: `a0f19877db6c2af8be60d0c3f8fe25326277646f` (main)
Scope: current working tree of the Multica monorepo (server, daemon/CLI, web, desktop, mobile, collab, docs, build/release scripts).
Method: static review of code paths, outbound HTTP clients, dependency inventory, auth/session/CSRF/CORS/CSP, SSRF surfaces, Electron hardening, and documented privacy claims. No live traffic capture; the receiver at `telemetry.multica.ai` is not part of this repository, so the sender contract was verified, not the receiver's logging.

---

## 1. Verdict

For a **default self-hosted deployment**, there is **no code path that exfiltrates agent conversations, prompts, transcripts, or issue content** to Multica or any other hardcoded remote. Agent output flows daemon → your API → your Postgres. The only always-on outbound payload is a small daily count snapshot.

The phone-home surface for a default self-hosted deployment:

| Channel | Endpoint | Default | Payload | Disable |
|---|---|---|---|---|
| First-party deployment snapshot | `https://telemetry.multica.ai/v1/telemetry/events` | **ON** | version + bucketed counts; no content/PII | `DO_NOT_TRACK=1` |
| CLI daemon self-update | GitHub Releases API | **OFF** for self-host (ON for `api.multica.ai` daemons) | version tags only | `MULTICA_DAEMON_AUTO_UPDATE=false` |
| Desktop app update | GitHub Releases (`electron-builder` `provider: github`) | ON | update manifest only | user/OS-level |
| Theme store browse | `raw.githubusercontent.com/multica-ai/multica-themes/...` | on demand | theme index (GET only) | `MULTICA_THEME_REGISTRY_URL` |
| PostHog product analytics | `POSTHOG_HOST` (default `us.i.posthog.com`) | **OFF** (`POSTHOG_API_KEY` empty) | browser exceptions/IDs; server events are metrics-only | `ANALYTICS_DISABLED=1` / empty key |
| Google Analytics 4 | `googletagmanager.com` | **OFF** | page views via allowlisted URL | unset `GOOGLE_ANALYTICS_ID` |
| AI-crawler visit reporting | PostHog, only on `multica.ai`/`www.multica.ai` | inactive off-official-host | UA/path/status | `ANALYTICS_DISABLED`/empty key |
| Assist LLM (auto-title, quick actions) | `MULTICA_LLM_BASE_URL` (default OpenAI) | **OFF** | **chat content** — see §3 | unset `MULTICA_LLM_API_KEY` + `MULTICA_LLM_BASE_URL` |

Evidence: `server/internal/selfhosttelemetry/client.go:11`, `server/internal/selfhosttelemetry/config.go:12`, `server/internal/selfhosttelemetry/event.go:23-44`, `server/internal/selfhosttelemetry/collector.go:11-70`; `.env.example:841-863`; `SELF_HOSTING.md:16-24`; `server/internal/daemon/config.go:686-692`; `CLI_AND_DAEMON.md:33-44`; `server/internal/themestore/store.go:37-40`; `server/internal/analytics/events.go:44-95`; `apps/desktop/electron-builder.yml:136-140`.

---

## 2. What the first-party snapshot actually contains

Closed wire schema (`server/internal/selfhosttelemetry/event.go:23-44`):

- `event_name`, `schema_version`, `instance_id` (random UUID created in Postgres), `occurred_at`
- `server_version`
- Bucketed counts: workspaces, distinct human members, active agents, 24h active daemons
- Aggregate 24h counts: runs started/completed/failed/cancelled
- Bucketed 1/7/28-day counts of members who opened the signed-in web/desktop app and of members who personally started an agent run

The collection query is only `count(*)` / `count(DISTINCT ...)` over `workspace`, `member`, `agent`, `agent_runtime`, `agent_task_queue`, `client_usage_daily`, and `member_delegation_day` (`server/internal/selfhosttelemetry/collector.go:11-70`). A golden test pins the exact JSON and key count (`server/internal/selfhosttelemetry/event_test.go:88-140`).

No prompts, outputs, names, emails, domains, IPs, repo names, hostnames, device details, model/plugin data, or free text are in the payload.

Hardening in the sender:

- Endpoint is compiled in and cannot be configured (`client.go:11`).
- Redirects are refused (`client.go:45-47`).
- Payload is capped at 16 KiB.
- Disabled mode constructs no store, collector, or HTTP client (`worker.go:41-53`; test at `event_test.go:65-86`).
- Worker logs failures without errors, bodies, or identity (`worker.go:186-196`).
- `DO_NOT_TRACK=1`/`true` disables delivery (`config.go:12-20`).

Caveats:

- The snapshot is **default-on**.
- The receiving edge inevitably observes the source IP as TLS/network metadata; the payload itself does not contain it.
- `instance_id` persists in `instance_telemetry_state`, so snapshots are linkable over time. This is documented.
- Ingestion is unauthenticated; the `instance_id` is client-supplied and spoofable. This is a receiver-side data-integrity concern, not a risk to the deployment.

---

## 3. Agent conversation data flow

Traced every outbound `http.Client` / `fetch` in the server, daemon, desktop, web, mobile, and collab packages.

### 3.1 Normal path — stays in your infrastructure

1. Daemon claims a task from the configured `MULTICA_SERVER_URL`.
2. Agent CLI runs locally under its own credentials (`server/internal/daemon`, `server/pkg/agent`).
3. Output/events go to your API over the configured URL.
4. Chat messages, task messages, and run journals are stored in your Postgres and broadcast over your WebSocket hub.

No server code references `api.multica.ai`; the only Multica Cloud URL is an env-driven `MULTICA_CLOUD_URL` used for billing/entitlement policy when explicitly configured (`server/internal/handler/handler.go:127-133`, `server/cmd/server/router.go:538-549`).

### 3.2 Server-side PostHog is retired

Every server-side event is listed in `metricsOnlyEvents` (`server/internal/analytics/events.go:44-95`). `metrics.RecordEvent` skips `Capture` for all of them and only increments Prometheus (`server/internal/metrics/business_events.go:276-279`). Therefore server-side prompts/chat content never reach PostHog.

### 3.3 The assist LLM layer is real, opt-in, and documented

When `MULTICA_LLM_API_KEY` / `MULTICA_LLM_BASE_URL` are set, the API process calls an OpenAI-compatible endpoint (`server/pkg/llm/client.go`):

- **Chat auto-titling**: the first user message of a new chat session, verbatim and uncapped. Attachments are never included. (`server/internal/handler/chat_title.go:92-165`)
- **Chat follow-up questions**: the tail of the conversation — up to 6 messages, latest reply capped at 3000 chars (2000 head + 1000 tail), older messages at 800. (`server/internal/service/chat_quick_actions_generate.go:40-47,343-470`)

With both variables empty, the client is disabled and makes zero upstream requests. This is enforced by `Enabled()` checks (`chat_title.go:96`, `chat_quick_actions_generate.go:184,255`, `server/pkg/llm/client.go:333+`) and asserted by tests. The exact data sent is documented in `.env.example:143-166` and `apps/docs/content/docs/environment-variables.mdx`.

### 3.4 Explicit egress channels (user/operator configured)

These can carry task or chat content, but only after configuration:

- Slack / Lark / WeCom / DingTalk / Telegram integrations
- HTTP plugin hooks (`server/internal/handler/plugin_*`)
- Outbound webhooks
- Remote MCP servers / broker (`server/internal/daemon/remote_mcp_broker.go`)
- GitHub/VCS sync (PR metadata)
- Connected apps (Composio/Qoder) when enabled
- Email delivery (verification/login emails via Resend or SMTP), not conversation content

None of these are hidden or hardcoded to Multica.

---

## 4. Findings

### F1 — PostHog receives full page URLs, including credential-bearing query strings (Medium)

`initAnalytics` disables autocapture/pageviews and redacts `$exception` messages, but it does **not** set `property_denylist` or a URL sanitizer (`packages/core/analytics/index.ts:108-161`). posthog-js attaches `$current_url`, `$pathname`, `$host`, and `$referrer` to every event by default (PostHog docs: default event properties; `property_denylist` defaults to `[]`).

The app carries live secrets in URLs:

- `/login?cli_state=…&cli_callback=…` (`apps/web/app/(auth)/login/page.tsx:78-79`)
- `/auth/callback?code=…&state=…` (`apps/web/app/auth/callback/page.tsx:132-136`)

`identifyAnalytics(user.id, { email, name })` fires immediately after auth succeeds (`packages/core/platform/auth-initializer.tsx:253`) while those query params are still in the URL. Any `$exception` or `client_unresponsive` event on those pages also carries the full URL, because `before_send` only rewrites the exception message and `$exception_list[].value` (`packages/core/analytics/redact-exception.ts:31-57`).

The GA path already solves this with a route/query allowlist (`apps/web/config/google-analytics.ts:28-45`, `apps/web/lib/google-analytics.ts`); PostHog needs the same.

Impact: dormant on stock self-host (empty key); active on Cloud and on any self-host that sets `POSTHOG_API_KEY`. OAuth codes are single-use/short-lived; `cli_state` is replayable within its window.

Fix: use `property_denylist: ["$current_url", "$pathname", "$referrer", "$referring_domain"]`, or rewrite these in `before_send` using the same allowlist as GA.

### F2 — Web freeze telemetry sends raw workspace path (Low)

The desktop route reporter buckets paths (`apps/desktop/src/renderer/src/platform/diagnostic-route-reporter.tsx:24-35`), but the shared watchdog falls back to raw `location.pathname` on web (`packages/core/diagnostics/freeze-watchdog.ts:83-86`). A freeze on `/{workspace-slug}/issues/{uuid}` sends the slug and issue UUID to PostHog.

Fix: apply `bucketDiagnosticPath(location.pathname)` in the web fallback.

### F3 — PostHog person profile receives email + name (Low / privacy)

`identify(user.id, { email: user.email, name: user.name })` (`packages/core/platform/auth-initializer.tsx:253`) sends PII as person properties. The self-host docs' "telemetry never includes email" refers to the first-party snapshot; this is the separate PostHog path. An operator enabling a PostHog key may not expect PII.

Fix: drop or hash `email`/`name`; document that `POSTHOG_API_KEY` enables browser-side telemetry, not just aggregate server events.

### F4 — `DO_NOT_TRACK` stops delivery but not all collection (Low; docs mismatch)

`DO_NOT_TRACK=1` makes `selfhosttelemetry.New` return nil and gates `RecordMemberActivity` (`server/cmd/server/main.go:727-728`), but the `POST /api/client-usage` route is always mounted (`server/cmd/server/router.go:2005`) and still writes `client_usage_daily` rows (user ID, install ID, client type/version/OS, optional workspace ID, desktop runtime probe) via `server/internal/handler/client_usage.go:49-160`.

`client_usage_daily` is consumed only by the telemetry collector (`server/internal/selfhosttelemetry/collector.go:52-70`; account-deletion cleanup aside). So `SELF_HOSTING.md:22`'s "stop both collection and network delivery" is inaccurate for visiting activity.

Fix: gate `UpsertClientUsage` (or the client reporter) on the same telemetry config; alternatively correct the docs to say delivery and delegation-ledger collection are stopped.

### F5 — Electron renderer runs with `webSecurity: false` (Medium; accepted risk)

`apps/desktop/src/main/renderer-web-preferences.ts:30-58` keeps `webSecurity: false` and `plugins: true`, with sandbox on and `contextIsolation`/`nodeIntegration` at secure defaults. The code documents why (file:// origin → privileged custom protocol migration) and that only signed PDF URLs reach the plugin iframe. Still, any renderer XSS gains cross-origin read access.

Mitigations present: strict `will-navigate` guard (`apps/desktop/src/main/navigation-guard.ts`), http/https-only `openExternal`/`downloadURL` wrappers (`apps/desktop/src/main/external-url.ts`), markdown sanitization with `rehype-sanitize` (`packages/ui/markdown/Markdown.tsx`, `sanitize.ts`).

Recommendation: complete the custom-protocol migration and restore `webSecurity: true`; until then treat as the top desktop hardening debt.

### F6 — Session `Secure` flag depends on `FRONTEND_ORIGIN` (Low)

`isSecureCookie()` returns false when `FRONTEND_ORIGIN` is unset (`server/internal/auth/cookie.go:169-181`), while the self-host compose defaults it to `http://localhost:3000` (`docker-compose.selfhost.yml:84`). Behind HTTPS without that variable, the auth cookie is `HttpOnly` + `SameSite=Strict` but not `Secure`.

CSRF is covered by the session-bound HMAC double-submit (`server/internal/auth/cookie.go:362-388`); the residual is cookie transmission over plaintext if both schemes are reachable.

Fix: derive the flag from the request/trusted proxy, or require `FRONTEND_ORIGIN` with an https scheme in production.

### F7 — Compose DB password defaults to `multica` (Low)

`docker-compose.selfhost.yml:43` and `docker-compose.yml:9`. The installer generates a random password (`scripts/install.sh:496-507`), but a raw `docker compose up` keeps the default. Postgres appears internal-only; still, require the variable or document the exposure.

### F8 — Build-time Next.js telemetry (Info)

`Dockerfile.web` runs `next build` with no `NEXT_TELEMETRY_DISABLED`; CI sets it only for the frontend job (`.github/workflows/ci.yml:336`). Next's build telemetry is anonymous build/machine info with no project data, and affects only source/Docker builds, not operators using prebuilt images. Add `ENV NEXT_TELEMETRY_DISABLED=1` to the builder stage. `next/font/google` also fetches fonts at build time only (`apps/web/app/layout.tsx:3`).

### F9 — Telemetry ingestion is unauthenticated (Info)

The snapshot POST carries no sender authentication; `instance_id` is client-supplied. Anyone can forge snapshots. Receiver-side integrity concern only.

---

## 5. Controls verified as solid

- **JWT secret**: boot fails in production on the known dev default (`server/internal/auth/jwt.go:14,44-55`; `server/cmd/server/main.go:340-350`); compose requires a strong value (`docker-compose.selfhost.yml:81`).
- **Sessions**: HttpOnly + `SameSite=Strict`; session-bound CSRF HMAC with legacy double-submit compatibility (`server/internal/auth/cookie.go:248-388`); 30-day sliding TTL (`cookie.go:47`).
- **Auth abuse limits**: 5/min auth, 20/min verify (`server/cmd/server/router.go:1756-1757`); 5-attempt code cap and 15m email lockout (`server/internal/handler/auth.go:502-520`).
- **CORS**: explicit allowlist, no wildcard, localhost-only defaults, credentials allowed only for listed origins (`server/cmd/server/router.go:65-69,1648-1657`).
- **CSP**: `default-src 'self'; script-src 'self'; object-src 'none'; frame-ancestors 'none'` (`server/internal/middleware/csp.go:7-25`).
- **SSRF guards**: attachment proxy refuses loopback/private/link-local hosts (`server/internal/handler/file.go:1067-1092`); Qoder catalog restricts to public regional APIs; plugin surface origin is isolated; cloud/entitlement clients refuse redirects.
- **Secret handling**: exception redaction for emails/tokens/URL query strings (`packages/core/analytics/redact-exception.ts`); webhook path token redaction in logs (`server/internal/middleware/request_logger.go`); plugin/prompt secrets never logged; client-supplied actor headers stripped (`server/internal/middleware/auth.go:100-130`).
- **Telemetry privacy engineering**: fixed endpoint, redirects disabled, 16 KiB cap, closed schema, no error/body logging, disabled mode constructs no HTTP client (`server/internal/selfhosttelemetry/client.go`, `worker.go`).
- **GA**: opt-in, URL sanitizer, route-only page titles, and stop-on-sensitive-URL logic (`apps/web/config/google-analytics.ts`, `apps/web/lib/google-analytics.ts`).

---

## 6. Recommended fixes, in order

1. Sanitize PostHog URL properties (`property_denylist` or `before_send` rewrite with the GA allowlist). Closes F1/F2.
2. Bucket the web freeze path with `bucketDiagnosticPath`. Closes F2.
3. Drop or hash `email`/`name` from `identify`; document that `POSTHOG_API_KEY` enables browser telemetry. Closes F3.
4. Honor `DO_NOT_TRACK` in `UpsertClientUsage` (and/or client reporter), then align `SELF_HOSTING.md`. Closes F4.
5. Restore `webSecurity: true` via the privileged custom-protocol migration. Closes F5.
6. Require `FRONTEND_ORIGIN` (https) or derive `Secure` from the request/trusted proxy; tighten the compose DB default. Closes F6/F7.
7. Add `NEXT_TELEMETRY_DISABLED=1` to the web builder stage. Closes F8.

---

## 7. Limitations

- Static review only; no runtime network capture.
- The `telemetry.multica.ai` receiver is not in this repository, so receiver-side logging/retention was not auditable.
- This is not a full penetration test: authorization matrices, business-logic flaws, and the entire plugin/integration surface were reviewed only at the points relevant to telemetry, egress, and the controls above.
