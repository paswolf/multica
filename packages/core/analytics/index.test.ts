import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

// Mock posthog-js before importing the module under test so the module's
// top-level `import posthog from "posthog-js"` resolves to the mock.
vi.mock("posthog-js", () => {
  const mock = {
    init: vi.fn(),
    register: vi.fn(),
    reset: vi.fn(),
    identify: vi.fn(),
    capture: vi.fn(),
    captureException: vi.fn(),
  };
  return { default: mock };
});

// Re-import per test so module-level `initialized` / cached super-props
// don't leak between cases.
async function loadModule() {
  vi.resetModules();
  const analytics = await import("./index");
  const posthog = (await import("posthog-js")).default as unknown as {
    init: Mock;
    register: Mock;
    reset: Mock;
    identify: Mock;
    captureException: Mock;
  };
  posthog.init.mockClear();
  posthog.register.mockClear();
  posthog.reset.mockClear();
  posthog.identify.mockClear();
  posthog.captureException.mockClear();
  return { analytics, posthog };
}

beforeEach(() => {
  vi.stubGlobal("window", {});
  vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0" });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("initAnalytics super-properties", () => {
  it("registers client_type and app_version after posthog.init", async () => {
    const { analytics, posthog } = await loadModule();
    analytics.initAnalytics({ key: "k", host: "", appVersion: "1.2.3" });
    expect(posthog.register).toHaveBeenCalledWith({
      client_type: "web",
      app_version: "1.2.3",
      environment: "dev",
      event_schema_version: 2,
      is_demo: false,
    });
  });

  it("omits app_version when not provided", async () => {
    const { analytics, posthog } = await loadModule();
    analytics.initAnalytics({ key: "k", host: "" });
    expect(posthog.register).toHaveBeenCalledWith({
      client_type: "web",
      environment: "dev",
      event_schema_version: 2,
      is_demo: false,
    });
  });

  it("detects desktop when window.electron is present", async () => {
    vi.stubGlobal("window", { electron: {} });
    const { analytics, posthog } = await loadModule();
    analytics.initAnalytics({ key: "k", host: "" });
    expect(posthog.register).toHaveBeenCalledWith({
      client_type: "desktop",
      environment: "dev",
      event_schema_version: 2,
      is_demo: false,
    });
  });
});

describe("identify", () => {
  it("merges only the latest user ID whether auth or config resolves first", async () => {
    const { analytics, posthog } = await loadModule();
    analytics.identify("first");
    analytics.identify("second");
    analytics.initAnalytics({ key: "k", host: "" });
    analytics.identify("third");
    expect(posthog.identify.mock.calls).toEqual([["second"], ["third"]]);
  });

  it("forgets a buffered identity on logout", async () => {
    const { analytics, posthog } = await loadModule();
    analytics.identify("previous");
    analytics.resetAnalytics();
    analytics.initAnalytics({ key: "k", host: "" });
    expect(posthog.identify).not.toHaveBeenCalled();
  });
});

describe("resetAnalytics", () => {
  it("re-registers super-properties after reset so subsequent events keep client_type", async () => {
    const { analytics, posthog } = await loadModule();
    analytics.initAnalytics({ key: "k", host: "", appVersion: "1.2.3" });
    posthog.register.mockClear();

    analytics.resetAnalytics();

    // reset() wipes persisted super-props; we re-register the cached set so
    // the next session's events keep client_type + app_version.
    expect(posthog.reset).toHaveBeenCalledTimes(1);
    expect(posthog.register).toHaveBeenCalledWith({
      client_type: "web",
      app_version: "1.2.3",
      environment: "dev",
      event_schema_version: 2,
      is_demo: false,
    });
  });

  it("is a no-op when analytics was never initialized", async () => {
    const { analytics, posthog } = await loadModule();
    analytics.resetAnalytics();
    expect(posthog.reset).not.toHaveBeenCalled();
    expect(posthog.register).not.toHaveBeenCalled();
  });
});

describe("captureException", () => {
  it("buffers a pre-init exception and flushes it on init", async () => {
    const { analytics, posthog } = await loadModule();
    const err = new Error("boom");

    // Before init: buffered, nothing sent yet.
    analytics.captureException(err, { source: "global-error" });
    expect(posthog.captureException).not.toHaveBeenCalled();

    // Init flushes the buffer in order.
    analytics.initAnalytics({ key: "k", host: "" });
    expect(posthog.captureException).toHaveBeenCalledTimes(1);
    expect(posthog.captureException).toHaveBeenCalledWith(
      err,
      expect.objectContaining({ source: "global-error" }),
    );
  });

  it("sends immediately once initialized", async () => {
    const { analytics, posthog } = await loadModule();
    analytics.initAnalytics({ key: "k", host: "" });
    posthog.captureException.mockClear();

    const err = new Error("later");
    analytics.captureException(err);
    expect(posthog.captureException).toHaveBeenCalledTimes(1);
    expect(posthog.captureException).toHaveBeenCalledWith(err, expect.any(Object));
  });
});

describe("before_send privacy and exception pipeline", () => {
  // before_send is registered inside posthog.init's config; pull it back out of
  // the mock and drive it directly. Dedupe needs a working sessionStorage.
  function makeMemoryStorage() {
    const data = new Map<string, string>();
    return {
      getItem: (k: string) => (data.has(k) ? data.get(k)! : null),
      setItem: (k: string, v: string) => void data.set(k, v),
      removeItem: (k: string) => void data.delete(k),
      clear: () => data.clear(),
      key: (i: number) => Array.from(data.keys())[i] ?? null,
      get length() {
        return data.size;
      },
    };
  }

  type BeforeSend = (
    e: { event: string; properties: Record<string, unknown> } | null,
  ) => unknown;

  function getBeforeSend(posthog: { init: Mock }): BeforeSend {
    const config = posthog.init.mock.calls[0]?.[1] as { before_send: BeforeSend };
    return config.before_send;
  }

  function excEvent() {
    return {
      event: "$exception",
      properties: {
        $exception_list: [
          {
            type: "TypeError",
            value: "Bad email bob@corp.com",
            stacktrace: {
              frames: [{ filename: "a.tsx", function: "f", lineno: 1, colno: 2 }],
            },
          },
        ],
      },
    };
  }

  beforeEach(() => {
    vi.stubGlobal("sessionStorage", makeMemoryStorage());
  });

  it("redacts the message, then drops repeats past the per-fingerprint limit", async () => {
    const { analytics, posthog } = await loadModule();
    analytics.initAnalytics({ key: "k", host: "" });
    const beforeSend = getBeforeSend(posthog);

    const first = beforeSend(excEvent()) as { properties: { $exception_list: Array<{ value: string }> } };
    // Redaction still runs before the fuse.
    expect(first.properties.$exception_list[0]!.value).toBe("Bad email [redacted]");

    expect(beforeSend(excEvent())).not.toBeNull();
    expect(beforeSend(excEvent())).not.toBeNull();
    // 4th identical exception is dropped.
    expect(beforeSend(excEvent())).toBeNull();
  });

  it.each(["$identify", "$pageview", "pricing_viewed", "client_unresponsive", "$exception"])(
    "removes SDK locations and personal fields from every %s payload",
    async (event) => {
      const { analytics, posthog } = await loadModule();
      analytics.initAnalytics({ key: "k", host: "" });
      const login = "https://example.test/login?cli_state=private#token";
      const callback = "https://example.test/auth/callback?code=private&state=secret";
      const path = "/acme/issues/PRIV-12";
      const person = {
        $initial_current_url: login,
        $initial_pathname: path,
        $initial_referrer: callback,
        $initial_referring_domain: "example.test",
        email: "alice@example.test",
        name: "Alice",
        role: "admin",
      };
      const payload = {
        event,
        properties: {
          $current_url: callback,
          $pathname: path,
          $referrer: login,
          $referring_domain: "example.test",
          $session_entry_url: login,
          $session_entry_pathname: path,
          $session_entry_referrer: callback,
          $prev_pageview_pathname: path,
          title: "Private issue",
          $set: { ...person },
          $set_once: { ...person },
          workspace_id: "ws-1",
        },
        $set: { ...person },
        $set_once: { ...person, $current_url: login, $pathname: path },
      };
      const safe = { role: "admin" };
      expect(getBeforeSend(posthog)(payload)).toEqual({
        event,
        properties: { $set: safe, $set_once: safe, workspace_id: "ws-1" },
        $set: safe,
        $set_once: safe,
      });
    },
  );

  it("scrubs URLs in exception messages and inline frames before deduplication", async () => {
    const { analytics, posthog } = await loadModule();
    analytics.initAnalytics({ key: "k", host: "" });
    const event = excEvent();
    const entry = event.properties.$exception_list[0]!;
    entry.value = "failed: /acme/issues/PRIV-12";
    entry.stacktrace.frames[0]!.filename = "https://example.test/auth/callback?code=private";
    entry.stacktrace.frames.push({
      filename: "https://example.test/_next/static/chunks/app.js?token=private",
      function: "main",
      lineno: 5,
      colno: 1,
    });
    const sent = getBeforeSend(posthog)(event);
    expect(sent).not.toBeNull();
    expect(JSON.stringify(sent)).not.toMatch(/acme|PRIV-12|callback|private/);
    expect(entry.stacktrace.frames[1]!.filename).toBe("https://example.test/_next/static/chunks/app.js");
  });
});
