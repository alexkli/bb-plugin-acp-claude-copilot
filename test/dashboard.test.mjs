import assert from "node:assert/strict";
import { test } from "node:test";
import { DASHBOARD_PATHS, parseVirtualPath, virtualEndpoint } from "../dashboard.ts";

test("gives each instance a distinct virtual endpoint URL", () => {
  assert.equal(virtualEndpoint("http://127.0.0.1:38886", "plugin"), "http://127.0.0.1:38886/__acp_claude_copilot/plugin/usage");
  assert.equal(
    virtualEndpoint("http://127.0.0.1:38886", "1fd3236a0707"),
    "http://127.0.0.1:38886/__acp_claude_copilot/1fd3236a0707/usage",
  );
});

test("extracts the instance id and upstream API path from instance-prefixed paths", () => {
  assert.deepEqual(parseVirtualPath("/plugin/token-usage?period=this_month", "other"), {
    instance: "plugin",
    path: "/token-usage?period=this_month",
  });
  assert.deepEqual(parseVirtualPath("/1fd3236a0707/token-usage/daily?period=this_month", "plugin"), {
    instance: "1fd3236a0707",
    path: "/token-usage/daily?period=this_month",
  });
  assert.deepEqual(parseVirtualPath("/1fd3236a0707/usage/copilot", "plugin"), { instance: "1fd3236a0707", path: "/usage/copilot" });
  assert.deepEqual(parseVirtualPath("/1fd3236a0707/models", "plugin"), { instance: "1fd3236a0707", path: "/models" });
});

test("falls back to the selected instance for legacy unprefixed paths", () => {
  assert.deepEqual(parseVirtualPath("/token-usage?period=this_month", "1fd3236a0707"), {
    instance: "1fd3236a0707",
    path: "/token-usage?period=this_month",
  });
  assert.deepEqual(parseVirtualPath("/usage", "plugin"), { instance: "plugin", path: "/usage" });
});

test("does not unwrap disallowed or traversal paths", () => {
  const bad = parseVirtualPath("/plugin/admin/config", "plugin");
  assert.equal(DASHBOARD_PATHS.test(bad.path.split("?")[0] ?? ""), false);
  const traversal = parseVirtualPath("/plugin/../usage", "plugin");
  assert.equal(DASHBOARD_PATHS.test(traversal.path.split("?")[0] ?? ""), false);
});
