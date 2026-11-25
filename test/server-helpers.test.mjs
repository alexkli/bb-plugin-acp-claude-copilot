import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { copilotApiActivityAt } from "../server.ts";

test("copilot-api activity: newest of its pid file and usage database, 0 without them", () => {
  const dir = mkdtempSync(join(tmpdir(), "idle-stop-"));
  assert.equal(copilotApiActivityAt(dir), 0);
  const at = (file, ms) => {
    writeFileSync(file, "x");
    utimesSync(file, new Date(ms), new Date(ms));
  };
  at(join(dir, "copilot-api.pid"), 1_000_000);
  assert.equal(copilotApiActivityAt(dir), 1_000_000);
  mkdirSync(join(dir, "copilot-api"));
  at(join(dir, "copilot-api", "copilot-api.sqlite"), 2_000_000);
  at(join(dir, "copilot-api", "copilot-api.sqlite-wal"), 3_000_000);
  assert.equal(copilotApiActivityAt(dir), 3_000_000);
});

test("agent env: the model settings and the data folder", async () => {
  const { agentEnvFor } = await import("../server.ts");
  const env = agentEnvFor(
    { defaultModel: "claude-opus-5-5", opusModel: "o", sonnetModel: "s", haikuModel: "h", allModels: true, idleStopMinutes: 30 },
    "/data",
  );
  assert.deepEqual(env, {
    CLAUDE_COPILOT_DATA_DIR: "/data",
    ANTHROPIC_MODEL: "claude-opus-5-5",
    ANTHROPIC_DEFAULT_OPUS_MODEL: "o",
    ANTHROPIC_DEFAULT_SONNET_MODEL: "s",
    ANTHROPIC_DEFAULT_HAIKU_MODEL: "h",
    CLAUDE_COPILOT_ALL_MODELS: undefined,
  });
});
