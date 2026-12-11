/**
 * Fork contract: no workflow may run on push, pull_request, or a schedule.
 *
 * Upstream workflows arrive with automatic triggers; the fork rebases its
 * trigger patch onto every release, and this test fails when a new or edited
 * workflow reintroduces one. `workflow_call` is allowed because release.yml
 * invokes promote-release.yml only from its own manual dispatch.
 */

import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { test } from "node:test";
import { parse } from "yaml";

const workflowDir = fileURLToPath(new URL("../.github/workflows/", import.meta.url));
const allowed = new Set(["workflow_dispatch", "workflow_call"]);

function events(source) {
  const workflow = parse(source);
  const on = workflow?.on;
  assert.ok(on, "workflow has no `on:` block");
  if (typeof on === "string") return [on];
  assert.equal(typeof on, "object", "`on:` must be a string or mapping");
  return Object.keys(on);
}

test("every workflow is manual-dispatch only", () => {
  const names = readdirSync(workflowDir).filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"));
  assert.ok(names.length > 0, "no workflows found");
  for (const name of names) {
    const found = events(readFileSync(`${workflowDir}${name}`, "utf8"));
    for (const event of found) {
      assert.ok(
        allowed.has(event),
        `${name}: automatic trigger "${event}" is disabled in this fork; use workflow_dispatch`,
      );
    }
  }
});

test("promote-release stays callable from the manual release workflow", () => {
  const found = events(readFileSync(`${workflowDir}promote-release.yml`, "utf8"));
  assert.ok(found.includes("workflow_call"), "release.yml invokes promote-release.yml through workflow_call");
});
