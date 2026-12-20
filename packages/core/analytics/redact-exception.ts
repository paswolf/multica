// PII scrubbing for `$exception` events before they leave the client.
//
// Exception autocapture (`capture_exceptions: true`) sends the error message
// and stack. A message can interpolate user input, and even a stack frame
// can point to the current document (inline scripts), including its URL.
// We keep the diagnostic shape (type + frames + the
// non-sensitive part of the message) and redact the patterns that carry user
// data. Wired as posthog-js `before_send`; see initAnalytics.

const REDACTED = "[redacted]";

const PATTERNS: Array<[RegExp, string]> = [
  // Absolute URLs and root-relative routes can carry credentials, workspace
  // slugs or invitation IDs even when there's no query string.
  [/(?:(?:https?|file|multica):)?\/\S+/gi, REDACTED],
  // Emails.
  [/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi, REDACTED],
  // Long opaque tokens: JWTs, API keys, UUIDs, session ids (24+ chars).
  [/\b[A-Za-z0-9_-]{24,}\b/g, REDACTED],
];

/** Redact PII-ish substrings from a free-text string. */
export function redactText(input: unknown): unknown {
  if (typeof input !== "string" || input.length === 0) return input;
  let out = input;
  for (const [pattern, replacement] of PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/**
 * Redact the user-facing strings on a `$exception` event's properties in
 * place: the top-level message and every entry's `value` in `$exception_list`.
 * Preserve bundle locations for source maps, not document URLs.
 * Returns the same properties object for chaining.
 */
export function redactExceptionProperties(
  properties: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!properties || typeof properties !== "object") return properties;

  if ("$exception_message" in properties) {
    properties.$exception_message = redactText(properties.$exception_message);
  }

  const list = properties.$exception_list;
  if (Array.isArray(list)) {
    for (const entry of list) {
      if (!entry || typeof entry !== "object") continue;
      if ("value" in entry) entry.value = redactText(entry.value);
      const frames = entry.stacktrace?.frames;
      if (!Array.isArray(frames)) continue;
      for (const frame of frames) {
        if (typeof frame?.filename !== "string") continue;
        const filename = frame.filename.replace(/[?#].*$/, "");
        frame.filename = /^(?:https?:\/\/[^/]+)?\/_next\/static\//i.test(filename)
          ? filename
          : redactText(filename);
      }
    }
  }

  return properties;
}
