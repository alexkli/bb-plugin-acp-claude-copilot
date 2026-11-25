import assert from "node:assert/strict";
import { existsSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { extractPsEnvTail, parseCopilotApiProcess, parsePsPidLines, snapshotDatabase } from "../instances.ts";

const DEFAULT_HOME = "/Users/alex/.local/share/copilot-api";

test("parses command args and COPILOT_API_HOME from macOS ps -E env tail", () => {
  const args = "/Applications/bb.app/Contents/MacOS/bb /path/copilot-api/dist/main.js start --host 127.0.0.1 --port 63495";
  const env = "ELECTRON_RUN_AS_NODE=1 PATH=/usr/bin COPILOT_API_HOME=/Users/alex/.bb/plugins/acp-claude-copilot/host-data/copilot-api";
  assert.deepEqual(parseCopilotApiProcess(args, env, DEFAULT_HOME), {
    home: "/Users/alex/.bb/plugins/acp-claude-copilot/host-data/copilot-api",
    port: 63495,
  });
});

test("handles paths with spaces in COPILOT_API_HOME and Linux NUL-delimited environ", () => {
  const args = "node /opt/homebrew/bin/copilot-api start -p 4242";
  assert.deepEqual(parseCopilotApiProcess(args, "FOO=1 COPILOT_API_HOME=/Users/alex/Application Support/copilot-api BAR=2", DEFAULT_HOME), {
    home: "/Users/alex/Application Support/copilot-api",
    port: 4242,
  });
  assert.deepEqual(parseCopilotApiProcess(args, "FOO=1\0COPILOT_API_HOME=/var/lib/copilot api\0BAR=2\0", DEFAULT_HOME), {
    home: "/var/lib/copilot api",
    port: 4242,
  });
});

test("falls back to defaultHome and port 4141 when omitted", () => {
  assert.deepEqual(parseCopilotApiProcess("node /opt/homebrew/bin/copilot-api start", "", DEFAULT_HOME), { home: DEFAULT_HOME, port: 4141 });
});

test("ignores env vars when matching copilot-api, start, or --port/-p", () => {
  // a non-copilot-api process whose env happens to contain copilot-api start
  assert.equal(parseCopilotApiProcess("bash -l", "LAST_CMD=copilot-api start --port 4141", DEFAULT_HOME), null);
  // a real copilot-api start without --port, whose env contains -p 9999
  assert.deepEqual(parseCopilotApiProcess("node /opt/homebrew/bin/copilot-api start", "OPTS=-p 9999 FOO=bar", DEFAULT_HOME), {
    home: DEFAULT_HOME,
    port: 4141,
  });
});

test("splits ps -o pid=,command= and strips the args prefix from ps -E lines", () => {
  const cmdLine = "node /opt/homebrew/bin/copilot-api start --port 4141";
  const envTail = "HOME=/Users/alex COPILOT_API_HOME=/tmp/custom-home";
  const byPid = parsePsPidLines(`  37808 ${cmdLine}\n  999 bash\n`);
  assert.equal(byPid.get(37808), cmdLine);
  assert.equal(extractPsEnvTail(cmdLine, `${cmdLine} ${envTail}`), envTail);
  assert.equal(extractPsEnvTail(cmdLine, cmdLine), "");
  assert.equal(extractPsEnvTail(cmdLine, "different-process FOO=1"), "");
});

test("snapshotDatabase creates a snapshot, reuses fresh ones, and removes stale -wal/-shm files on refresh", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snapshot-"));
  const source = join(dir, "source.sqlite");
  const target = join(dir, "snapshots", "inst.sqlite");
  const src = new DatabaseSync(source);
  src.exec("CREATE TABLE items (v INTEGER); INSERT INTO items VALUES (1);");
  src.close();
  const readCount = (file) => {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return db.prepare("SELECT COUNT(*) AS n FROM items").get().n;
    } finally {
      db.close();
    }
  };

  assert.equal(await snapshotDatabase(source, target, 30_000), target);
  assert.equal(readCount(target), 1);

  // a fresh snapshot is reused within maxAgeMs
  const src2 = new DatabaseSync(source);
  src2.exec("INSERT INTO items VALUES (2);");
  src2.close();
  assert.equal(await snapshotDatabase(source, target, 30_000), target);
  assert.equal(readCount(target), 1);

  // leftover -wal/-shm from an earlier reader, and an expired snapshot
  writeFileSync(`${target}-wal`, "stale-wal-bytes");
  writeFileSync(`${target}-shm`, "stale-shm-bytes");
  const oldTime = new Date(Date.now() - 60_000);
  utimesSync(target, oldTime, oldTime);
  assert.equal(await snapshotDatabase(source, target, 30_000), target);
  assert.equal(existsSync(`${target}-wal`), false);
  assert.equal(existsSync(`${target}-shm`), false);
  assert.equal(readCount(target), 2);
});
