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

test("agent env: an ANTHROPIC_MODEL in the extra variables wins over the (hidden) default model, the other settings win over extra variables", async () => {
  const { agentEnvFor } = await import("../server.ts");
  const base = {
    defaultModel: "claude-opus-5-5",
    opusModel: "claude-opus-5-5",
    sonnetModel: "claude-sonnet-5-5",
    haikuModel: "claude-haiku-5-5",
    allModels: true,
    adapterCommand: "",
    idleStopMinutes: 30,
    sandbox: true,
    extraEnv: "ANTHROPIC_MODEL=gpt-5 ANTHROPIC_DEFAULT_OPUS_MODEL=x CLAUDE_COPILOT_DATA_DIR=/x",
  };
  const env = agentEnvFor(base, "/data");
  assert.equal(env.ANTHROPIC_MODEL, "gpt-5");
  assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, "claude-opus-5-5");
  assert.equal(env.CLAUDE_COPILOT_DATA_DIR, "/data");
  assert.equal(agentEnvFor({ ...base, extraEnv: "" }, "/data").ANTHROPIC_MODEL, "claude-opus-5-5");
});
