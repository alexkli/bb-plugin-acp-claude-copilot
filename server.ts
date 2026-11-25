import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { ACP_PLUGIN_ID, AGENT_ID, readLegacyEntry, removeLegacyEntry, userEnv, type CustomAgent } from "./legacy-entry.ts";
import { DISPLAY_NAME, PROVIDER_ID, envFileContent, isTakenError, parseExtraEnv, providerDeclaration } from "./provider.ts";
import {
  apiGet,
  copilotApiMain,
  copilotEnv,
  ensure,
  isSignedIn,
  listModels,
  paths,
  prepareHome,
  proxyStatus,
  stop,
  type ProxyStatus,
} from "./bin/copilot-api.mjs";
import {
  acpSettingsSchema,
  appContract,
  claudeSessionIdSchema,
  sessionCreditsTag,
  type AcpSettings,
  type AppStatus,
  type LoginStatus,
  type SessionCredits,
  type SettingsView,
} from "./contract.ts";
import { DASHBOARD_PATHS, SHIM, VIEWER_CSP } from "./dashboard.ts";
import { apiRequest, getConfig, instanceUsage, listInstances, OWN_INSTANCE_ID, sessionUsage, setConfig } from "./usage.ts";

// Claude Code on GitHub Copilot as a bb provider:
// - registers the provider "acp-claude-copilot" itself (provider.ts): bb runs
//   this plugin's bin/claude-copilot-acp through the SDK's ACP bridge, which the
//   plugin's bb.host entry (host.ts) re-exports. The declaration adds bb's
//   permission modes (Accept Edits runs Bash in Claude Code's sandbox, see
//   bin/acp-session.mjs), /compact and forks (side chats);
// - hands the provider over from earlier versions, which registered it as a
//   customAgents entry in bb's ACP agents plugin: removes that entry (keeping
//   the user's own variables), waits until that plugin drops the provider, and
//   registers it. Threads store only the provider id, so they keep working;
//   when registering fails, bb shows the plugin as needing configuration;
// - writes the plugin settings (models, adapter, sandbox, extra variables) and
//   the data folder to an env file the launcher reads on every start;
// - runs GitHub sign-in (copilot-api's device flow) and start/stop of the
//   plugin's own copilot-api for the settings section and `bb acp-claude-copilot`;
//   the agent starts copilot-api itself when a thread needs it;
// - adds `bb acp-claude-copilot status | repair | login | logout | start | stop`;
// - serves each thread's Copilot credits to the app's context segment, and
//   invalidates that read when the thread's usage changes;
// - publishes the Copilot premium-request quota for bb's Provider usage panel.
const PLUGIN_ID = "acp-claude-copilot";
const PACKAGE_NAME = "bb-plugin-acp-claude-copilot";
const LIST_RESOURCES = "provider-usage.v1.listResources";
const GET_RESOURCE = "provider-usage.v1.getResource";
const USAGE_CACHE_KEY = "lastUsage";
const SETTINGS_KEY = "settings";

const DEFAULT_SETTINGS: AcpSettings = {
  defaultModel: "claude-opus-5-5",
  opusModel: "claude-opus-5-5",
  sonnetModel: "claude-sonnet-5-5",
  haikuModel: "claude-haiku-5-5",
  allModels: true,
  adapterCommand: "",
  idleStopMinutes: 30,
  sandbox: true,
  extraEnv: "",
};

/** How often a watched thread's credits are read again (only while a window shows them). */
const CREDITS_POLL_MS = 5000;

const ADAPTER = join("node_modules", "@agentclientprotocol", "claude-agent-acp");

/** The agent's environment for these settings and the plugin's data folder. */
export function agentEnvFor(s: AcpSettings, dataDir: string): Record<string, string | undefined> {
  return {
    // The default model has no field on the settings page any more (bb's
    // model picker chooses per thread), so an ANTHROPIC_MODEL in the extra
    // variables wins over it.
    ANTHROPIC_MODEL: s.defaultModel?.trim(),
    // the user's own variables next, so the settings below win
    ...parseExtraEnv(s.extraEnv),
    CLAUDE_COPILOT_DATA_DIR: dataDir,
    ANTHROPIC_DEFAULT_OPUS_MODEL: s.opusModel?.trim(),
    ANTHROPIC_DEFAULT_SONNET_MODEL: s.sonnetModel?.trim(),
    ANTHROPIC_DEFAULT_HAIKU_MODEL: s.haikuModel?.trim(),
    CLAUDE_COPILOT_ALL_MODELS: s.allModels === false ? "0" : undefined,
    CLAUDE_AGENT_ACP: s.adapterCommand?.trim(),
    // only the opt-out is set
    CLAUDE_COPILOT_SANDBOX: s.sandbox === false ? "0" : undefined,
  };
}

/** Last time copilot-api started or recorded a request: the newest mtime of its pid file and usage database; 0 if none. */
export function copilotApiActivityAt(dataDir: string): number {
  const p = paths(dataDir);
  const db = join(p.home, "copilot-api.sqlite");
  let latest = 0;
  for (const file of [p.pid, db, `${db}-wal`]) {
    try {
      latest = Math.max(latest, statSync(file).mtimeMs);
    } catch {
      // not there (yet)
    }
  }
  return latest;
}

const HANDOVER_ATTEMPTS = 40;
const HANDOVER_DELAY_MS = 250;

/**
 * Registers the provider. While provider-acp still holds the id for the old
 * customAgents entry, removes that entry once and retries until provider-acp
 * has dropped the provider (it re-registers its agents on a settings change).
 */
export async function registerWithHandover(deps: {
  register: () => { dispose(): void };
  removeLegacyEntry: () => Promise<boolean>;
  sleep: (ms: number) => Promise<void>;
  attempts?: number;
}): Promise<{ registration: { dispose(): void }; handedOver: boolean }> {
  const attempts = deps.attempts ?? HANDOVER_ATTEMPTS;
  let removed = false;
  for (let attempt = 0; ; attempt++) {
    try {
      return { registration: deps.register(), handedOver: removed };
    } catch (error) {
      if (!isTakenError(error)) throw error;
      if (!removed) removed = await deps.removeLegacyEntry();
      if (attempt + 1 >= attempts) {
        throw new Error(
          removed
            ? `${ACP_PLUGIN_ID} still holds the provider ${PROVIDER_ID} after its entry was removed`
            : `the provider ${PROVIDER_ID} is registered by another plugin (see: bb provider list)`,
        );
      }
      await deps.sleep(HANDOVER_DELAY_MS);
    }
  }
}

const isExecutable = (path: string) => {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/** The bundled adapter's version, or null when it isn't installed. */
function bundledAdapterVersion(pluginDir: string): string | null {
  try {
    const manifest: unknown = JSON.parse(readFileSync(join(pluginDir, ADAPTER, "package.json"), "utf8"));
    const version = (manifest as { version?: unknown }).version;
    return typeof version === "string" ? version : null;
  } catch {
    return null;
  }
}

/** Resolves after `ms`, or as soon as `signal` aborts. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
  });
}

type CliResult = { exitCode: number; stdout?: string; stderr?: string };

// -- Provider usage contract (bb's provider-usage plugin discovers it) -------------

const usageWindow = z.object({
  kind: z.enum(["five-hour", "daily", "weekly", "custom"]),
  id: z.string().min(1),
  label: z.string().min(1),
  usedPercent: z.number().nonnegative(),
  resetsAt: z.string().nullable(),
  model: z.string().nullable(),
  cost: z.object({ usedUsdCents: z.number().nonnegative(), limitUsdCents: z.number().positive() }).nullable(),
});
const usageCommon = { plan: z.null(), accountEmail: z.string().nullable(), planLabel: z.string().nullable() };
const usageState = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), ...usageCommon, windows: z.array(usageWindow) }),
  z.object({ status: z.literal("error"), ...usageCommon, message: z.string() }),
]);
type UsageResult = { accountKey: string | null; observedAt: number | null; usage: z.infer<typeof usageState> };

export const usageRpcContract = defineRpcContract({
  [LIST_RESOURCES]: {
    input: z.object({}),
    output: z.object({
      resources: z.array(
        z.object({
          accountKey: z.string().min(1).nullable(),
          id: z.string().min(1),
          providerId: z.string().min(1),
          label: z.string().min(1),
          scope: z.object({ kind: z.literal("host"), hostId: z.string().min(1), hostName: z.string().min(1) }),
        }),
      ),
    }),
  },
  [GET_RESOURCE]: {
    input: z.object({ resourceId: z.string().min(1), refresh: z.boolean() }),
    output: z.object({
      accountKey: z.string().min(1).nullable(),
      observedAt: z.number().int().nonnegative().nullable(),
      usage: usageState,
    }),
  },
});

const copilotUsageSchema = z.object({
  login: z.string().optional(),
  copilot_plan: z.string().optional(),
  quota_reset_date_utc: z.string().optional(),
  quota_snapshots: z
    .record(
      z.string(),
      z.object({
        unlimited: z.boolean().optional(),
        percent_remaining: z.number().optional(),
        entitlement: z.number().optional(),
        remaining: z.number().optional(),
        credits_used: z.number().optional(),
        token_based_billing: z.boolean().optional(),
      }),
    )
    .optional(),
});
type CopilotUsage = z.infer<typeof copilotUsageSchema>;
type CachedUsage = { observedAt: number; usage: CopilotUsage };

function capitalized(value: string): string {
  return `${value[0]?.toUpperCase() ?? ""}${value.slice(1)}`;
}

/**
 * USD cents per unit of the premium quota. With token-based billing the quota
 * is in AI credits of $0.01; request-based quotas use the list price of a
 * premium request ($0.04).
 */
function centsPerUnit(tokenBased: boolean | undefined): number {
  return tokenBased ? 1 : 4;
}

export function usageWindows(usage: CopilotUsage): z.infer<typeof usageWindow>[] {
  const premium = usage.quota_snapshots?.premium_interactions;
  if (!premium || premium.unlimited || premium.percent_remaining === undefined) return [];
  const used = Math.max(0, 100 - premium.percent_remaining);
  const { entitlement, remaining } = premium;
  // bb's usage card shows amounts only as USD, so the quota is shown in dollars
  const usedUnits = premium.credits_used ?? (entitlement !== undefined && remaining !== undefined ? entitlement - remaining : undefined);
  const cents = centsPerUnit(premium.token_based_billing);
  const cost =
    entitlement !== undefined && entitlement > 0 && usedUnits !== undefined
      ? { usedUsdCents: Math.max(0, usedUnits) * cents, limitUsdCents: entitlement * cents }
      : null;
  return [
    {
      kind: "custom",
      id: "premium",
      label: "Premium",
      usedPercent: Math.round(used * 10) / 10,
      resetsAt: usage.quota_reset_date_utc ?? null,
      model: null,
      cost,
    },
  ];
}

// -- Local paths -------------------------------------------------------------------

/** This plugin's root: the nearest folder up from the bundle with our package.json. */
function findPluginDir(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    const manifest = join(dir, "package.json");
    if (existsSync(manifest) && readFileSync(manifest, "utf8").includes(`"${PACKAGE_NAME}"`)) return dir;
    dir = dirname(dir);
  }
  throw new Error(`${PACKAGE_NAME}: could not find the plugin folder from ${fileURLToPath(import.meta.url)}`);
}

/**
 * The node that runs copilot-api when the server starts it: the one on PATH,
 * as the agent's launcher uses, else the runtime bb runs this plugin in
 * (copilotEnv sets ELECTRON_RUN_AS_NODE for bb's Electron binary).
 */
function findNode(): string {
  const dirs = [...(process.env.PATH ?? "").split(delimiter), join(homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
  for (const dir of new Set(dirs)) {
    if (!dir) continue;
    const candidate = join(dir, process.platform === "win32" ? "node.exe" : "node");
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // next
    }
  }
  return process.execPath;
}

export default function plugin(bb: BbPluginApi) {
  // Settings live in the plugin's own storage and are edited in its settings
  // section (app.tsx), not bb's declarative form, so the page can show the
  // GitHub sign-in first and model dropdowns from Copilot's live model list.
  async function getSettings(): Promise<AcpSettings> {
    const stored = acpSettingsSchema.partial().safeParse((await bb.storage.kv.get(SETTINGS_KEY)) ?? {});
    return { ...DEFAULT_SETTINGS, ...(stored.success ? stored.data : {}) };
  }
  async function setSettings(patch: Partial<AcpSettings>): Promise<AcpSettings> {
    const next = acpSettingsSchema.parse({ ...(await getSettings()), ...patch });
    parseExtraEnv(next.extraEnv); // throws on anything but NAME=value pairs
    await bb.storage.kv.set(SETTINGS_KEY, next);
    void sync().catch(() => {});
    return next;
  }

  const pluginDir = findPluginDir();
  const launcher = join(pluginDir, "bin", "claude-copilot-acp");
  const node = findNode();

  async function dataDir(): Promise<string> {
    let root = process.env.BB_DATA_DIR ?? join(homedir(), ".bb");
    try {
      const config = await bb.sdk.system.config();
      if (config.dataDir.length > 0) root = config.dataDir;
    } catch {
      // keep the default
    }
    return join(root, "plugins", PLUGIN_ID, "host-data");
  }

  // -- Provider ---------------------------------------------------------------

  const envFilePath = async () => join(await dataDir(), "agent.env");

  /** Writes the env file from the settings; the launcher reads it on every start. */
  async function writeAgentFiles(): Promise<void> {
    const dir = await dataDir();
    const envFile = await envFilePath();
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(envFile, envFileContent(agentEnvFor(await getSettings(), dir)), { mode: 0o600 });
    await chmod(envFile, 0o600);
  }

  /** Carries the user's own variables from an earlier version's entry over to the Extra environment variables setting. */
  async function carryOverUserEnv(entry: CustomAgent | undefined): Promise<void> {
    const extra = userEnv(entry);
    if (Object.keys(extra).length === 0) return;
    const s = await getSettings();
    const merged = { ...extra, ...parseExtraEnv(s.extraEnv) };
    await bb.storage.kv.set(SETTINGS_KEY, { ...s, extraEnv: Object.entries(merged).map(([k, v]) => `${k}=${v}`).join(" ") });
    bb.log.info(`Carried over ${Object.keys(extra).join(", ")} from the old agent entry to Extra environment variables`);
  }

  let registration: { dispose(): void } | null = null;

  /** Writes the agent's env file, registers the provider (handing it over from an old entry) and removes a leftover entry; true when anything changed. */
  async function setUp(): Promise<boolean> {
    if (!isExecutable(launcher)) throw new Error(`the launcher ${launcher} is missing or not executable; reinstall the plugin`);
    const legacy = await readLegacyEntry(bb);
    if (legacy?.entry !== undefined) await carryOverUserEnv(legacy.entry);
    await writeAgentFiles();
    let changed = false;
    if (registration === null) {
      const declaration = providerDeclaration(launcher, await envFilePath());
      const result = await registerWithHandover({
        register: () => bb.providers.register(declaration),
        removeLegacyEntry: () => removeLegacyEntry(bb),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      });
      registration = result.registration;
      changed = true;
      bb.log.info(`Registered the ${DISPLAY_NAME} provider ${PROVIDER_ID}${result.handedOver ? ` (handed over from ${ACP_PLUGIN_ID})` : ""}`);
    }
    // registered first (e.g. this plugin loaded before the ACP agents plugin): the old entry is only in the way
    if (legacy?.entry !== undefined && (await removeLegacyEntry(bb))) changed = true;
    return changed;
  }

  // one setup at a time; a failure marks the plugin as needing configuration
  let settingUp: Promise<unknown> = Promise.resolve();
  const sync = () => {
    const run = settingUp.then(setUp);
    settingUp = run.catch((error: unknown) => {
      const message = `Could not register the ${DISPLAY_NAME} provider: ${error instanceof Error ? error.message : String(error)}`;
      bb.log.error(message);
      bb.status.needsConfiguration(`${message}. Fix it, then run: bb ${PLUGIN_ID} repair`);
    });
    return run;
  };

  // after the factory, so the handover doesn't hold up loading
  bb.background.service("provider", {
    async start() {
      await sync().catch(() => {});
    },
  });

  // -- copilot-api --------------------------------------------------------------

  const start = async (): Promise<ProxyStatus> => ensure({ dataDir: await dataDir(), pluginDir, node });

  /** copilot-api's /usage, when it runs (or, with `startIt`, after starting it). */
  async function readCopilotUsage(startIt: boolean): Promise<CachedUsage | null> {
    const status = startIt ? await start() : await proxyStatus(await dataDir());
    if (!status.running) return null;
    const parsed = copilotUsageSchema.safeParse(await apiGet(status, "/usage"));
    if (!parsed.success) throw new Error("Unexpected /usage response from copilot-api.");
    const cached = { observedAt: Date.now(), usage: parsed.data };
    await bb.storage.kv.set(USAGE_CACHE_KEY, cached);
    return cached;
  }

  // GitHub sign-in: copilot-api's own device flow
  let login: LoginStatus = { state: "idle", userCode: null, url: null, message: null };
  let loginProc: ChildProcess | null = null;

  async function startLogin(): Promise<LoginStatus> {
    if (loginProc && loginProc.exitCode === null && login.userCode) return login;
    const { home } = await prepareHome(await dataDir());
    login = { state: "waiting", userCode: null, url: null, message: null };
    const proc = spawn(node, [copilotApiMain(pluginDir), "auth", "login", "--provider=copilot"], {
      env: copilotEnv(home),
      stdio: ["ignore", "pipe", "pipe"],
    });
    loginProc = proc;
    let output = "";
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      const match = /enter the code "([^"]+)" in (\S+)/.exec(output);
      if (match && !login.userCode) login = { ...login, userCode: match[1] ?? null, url: match[2] ?? null };
    };
    proc.stdout?.on("data", onData);
    proc.stderr?.on("data", onData);
    proc.on("error", (error) => {
      login = { state: "failed", userCode: null, url: null, message: String(error) };
    });
    proc.on("exit", (code) => {
      if (loginProc === proc) loginProc = null;
      login =
        code === 0 && isSignedIn(home)
          ? { state: "succeeded", userCode: null, url: null, message: "Signed in to GitHub Copilot." }
          : { state: "failed", userCode: null, url: null, message: output.trim().split("\n").slice(-5).join("\n") || `exit ${code}` };
    });
    for (let i = 0; i < 40 && !login.userCode && proc.exitCode === null; i++) {
      await new Promise((r) => setTimeout(r, 250));
    }
    return login;
  }

  async function signOut(): Promise<boolean> {
    const dir = await dataDir();
    await stop(dir);
    loginProc?.kill("SIGTERM");
    const token = join(paths(dir).home, "github_token");
    const existed = existsSync(token);
    await rm(token, { force: true });
    await bb.storage.kv.delete(USAGE_CACHE_KEY);
    login = { state: "idle", userCode: null, url: null, message: null };
    return existed;
  }

  async function appStatus(): Promise<AppStatus> {
    const dir = await dataDir();
    try {
      const status = await proxyStatus(dir);
      const cached = (await bb.storage.kv.get<CachedUsage>(USAGE_CACHE_KEY)) ?? null;
      const usage = status.running ? ((await readCopilotUsage(false).catch(() => null)) ?? cached) : cached;
      const models = status.running ? await listModels(dir, status).catch(() => []) : [];
      return {
        running: status.running,
        signedIn: status.signedIn,
        port: status.port,
        home: status.home,
        log: paths(dir).log,
        account: status.signedIn ? (usage?.usage.login ?? null) : null,
        plan: status.signedIn && usage?.usage.copilot_plan ? `Copilot ${capitalized(usage.usage.copilot_plan)}` : null,
        models: models.length,
        login,
        error: status.error,
      };
    } catch (cause) {
      return {
        running: false,
        signedIn: false,
        port: null,
        home: null,
        log: null,
        account: null,
        plan: null,
        models: 0,
        login,
        error: cause instanceof Error ? cause.message : String(cause),
      };
    }
  }

  bb.rpc.register(appContract, {
    status: () => appStatus(),
    startLogin: async () => {
      await startLogin();
      return appStatus();
    },
    signOut: async () => {
      await signOut();
      return appStatus();
    },
    start: async () => {
      const status = await start();
      const result = await appStatus();
      return status.error && !status.running ? { ...result, error: status.error } : result;
    },
    stop: async () => {
      await stop(await dataDir());
      await new Promise((r) => setTimeout(r, 300));
      return appStatus();
    },
    restart: async () => {
      await stop(await dataDir());
      await new Promise((r) => setTimeout(r, 500));
      const status = await start();
      const result = await appStatus();
      return status.error && !status.running ? { ...result, error: status.error } : result;
    },
    getSettings: () => settingsView(),
    setSettings: async (patch) => {
      await setSettings(patch);
      return settingsView();
    },
    getConfig: async () => ({ json: await getConfig(await dataDir()) }),
    setConfig: async ({ json }) => setConfig(await dataDir(), json),
    listInstances: async () => ({ instances: await listInstances(await dataDir()) }),
    sessionCredits: ({ threadId }) => sessionCredits(threadId),
  });

  /** Credits a thread's Claude Code session used, from copilot-api's usage log. */
  async function sessionCredits(threadId: string): Promise<SessionCredits> {
    try {
      const thread = await bb.sdk.threads.get({ threadId });
      if (thread.providerId !== PROVIDER_ID) return { status: "unsupported" };
      // Identity events only: no prompts, messages or tool output.
      const events = await bb.sdk.threads.events.list({ threadId, types: ["thread/identity"], order: "desc", limit: "1" });
      const identity = events.find((e) => e.type === "thread/identity");
      const parsed = claudeSessionIdSchema.safeParse(identity?.data.providerThreadId);
      if (!parsed.success) return { status: "pending" };
      return { status: "ok", sessionId: parsed.data, usage: await sessionUsage(await dataDir(), parsed.data) };
    } catch (cause) {
      return { status: "error", message: cause instanceof Error ? cause.message : String(cause) };
    }
  }

  // While a window shows a thread's credits, read them again every few seconds
  // and refresh the app's read when they change; stop for other providers'
  // threads (a thread's provider never changes).
  bb.rpc.experimental_whileWatched("sessionCredits", async (read, signal) => {
    if (!("input" in read)) return;
    const threadId = (read.input as { threadId?: unknown } | null)?.threadId;
    if (typeof threadId !== "string") return;
    let last = "";
    while (!signal.aborted) {
      const credits = await sessionCredits(threadId);
      if (credits.status === "unsupported") return;
      const json = JSON.stringify(credits);
      if (last !== "" && json !== last) bb.rpc.experimental_invalidate([sessionCreditsTag(threadId)]);
      last = json;
      await sleep(CREDITS_POLL_MS, signal);
    }
  });

  async function settingsView(): Promise<SettingsView> {
    const dir = await dataDir();
    // a stopped copilot-api answers nothing; listModels then returns the cached list
    const status = await proxyStatus(dir).catch(() => null);
    const models = status ? await listModels(dir, status).catch(() => []) : [];
    return { settings: await getSettings(), models };
  }

  // -- Usage dashboard -------------------------------------------------------------

  bb.http.route("GET", "/viewer", async (c) => {
    const status = await start();
    if (!status.running) {
      return c.text(
        status.signedIn
          ? "copilot-api did not start; see the Claude Copilot ACP plugin settings."
          : "Sign in to GitHub Copilot in the Claude Copilot ACP plugin settings first.",
        503,
      );
    }
    const res = await apiRequest(await dataDir(), "/usage-viewer");
    const html = res.body.replace(/<head(\s[^>]*)?>/i, (m) => `${m}${SHIM}`);
    c.header("content-security-policy", VIEWER_CSP);
    return c.html(html, res.status === 200 ? 200 : 502);
  });

  bb.http.route("GET", "/proxy", async (c) => {
    const target = c.req.query("path") ?? "";
    const instance = c.req.query("instance") ?? OWN_INSTANCE_ID;
    const [path = "", query = ""] = target.split("?", 2);
    if (!DASHBOARD_PATHS.test(path)) return c.text("Path not allowed", 400);
    const full = query ? `${path}?${query}` : path;
    const dir = await dataDir();
    // Token usage is per copilot-api home; account-level data (quota, models)
    // always comes from this plugin's own copilot-api.
    const res =
      instance !== OWN_INSTANCE_ID && path.startsWith("/token-usage")
        ? await instanceUsage({ dataDir: dir, pluginDir, node, instanceId: instance, path: full })
        : await apiRequest(dir, full);
    return new Response(res.body, { status: res.status, headers: { "content-type": res.contentType } });
  });

  // -- Idle stop ------------------------------------------------------------------
  // copilot-api stops when no Claude Code (Copilot ACP) thread has been running
  // for the configured minutes; the proxy starts it again with the next prompt.
  // Besides running threads, copilot-api's own files count as activity: its pid
  // file (a start by the proxy) and its usage database (each request), so a
  // quick turn between two checks, or a start right after an idle stop, does
  // not get copilot-api stopped at the next check.

  bb.background.service("idle-stop", {
    async start(signal) {
      let lastActive = Date.now();
      while (!signal.aborted) {
        await sleep(60_000, signal);
        if (signal.aborted) break;
        try {
          const { idleStopMinutes } = await getSettings();
          lastActive = Math.max(lastActive, copilotApiActivityAt(await dataDir()));
          const running = await bb.sdk.threads.listRunning();
          let active = false;
          if (running.length > 0) {
            const list = (await bb.sdk.threads.list({ threadIds: running.map((t) => t.id).slice(0, 200) })) as unknown;
            const threads = (Array.isArray(list) ? list : ((list as { threads?: unknown[] }).threads ?? [])) as {
              providerId?: string;
            }[];
            active = threads.some((t) => t.providerId === PROVIDER_ID);
          }
          if (active) lastActive = Date.now();
          if (idleStopMinutes <= 0 || Date.now() - lastActive < idleStopMinutes * 60_000) continue;
          const dir = await dataDir();
          if ((await proxyStatus(dir)).running && (await stop(dir))) {
            lastActive = Date.now();
            bb.log.info(`stopped copilot-api after ${idleStopMinutes} idle minutes`);
          }
        } catch (error) {
          bb.log.warn(`idle check failed: ${String(error)}`);
        }
      }
    },
  });

  // -- Provider usage entry ----------------------------------------------------------

  bb.rpc.register(
    usageRpcContract,
    {
      [LIST_RESOURCES]: async () => {
        // copilot-api runs on this machine: publish it for the bb server's own host
        const [hosts, config] = await Promise.all([bb.sdk.hosts.list(), bb.sdk.system.config().catch(() => null)]);
        const connected = hosts.filter((host) => host.status === "connected");
        const host = connected.find((h) => h.id === config?.primaryHostId) ?? connected[0];
        return {
          resources:
            host === undefined
              ? []
              : [
                  {
                    accountKey: null,
                    id: host.id,
                    providerId: PROVIDER_ID,
                    label: DISPLAY_NAME,
                    scope: { kind: "host" as const, hostId: host.id, hostName: host.name },
                  },
                ],
        };
      },
      [GET_RESOURCE]: async ({ refresh }): Promise<UsageResult> => {
        const meta = { plan: null, accountEmail: null };
        let fresh: CachedUsage | null = null;
        let error: string | null = null;
        try {
          // a refresh (user action) may start copilot-api; background polls never do
          fresh = await readCopilotUsage(refresh);
        } catch (cause) {
          error = cause instanceof Error ? cause.message : String(cause);
        }
        const cached = fresh ?? (await bb.storage.kv.get<CachedUsage>(USAGE_CACHE_KEY)) ?? null;
        if (!cached) {
          return {
            accountKey: null,
            observedAt: null,
            usage: { status: "error", ...meta, planLabel: null, message: error ?? "copilot-api is not running. Refresh to start it." },
          };
        }
        return {
          accountKey: cached.usage.login ?? null,
          observedAt: cached.observedAt,
          usage: {
            status: "ok",
            ...meta,
            planLabel: cached.usage.copilot_plan ? capitalized(cached.usage.copilot_plan) : null,
            windows: usageWindows(cached.usage),
          },
        };
      },
    },
    {
      experimental_discoverable: true,
      experimental_description: `Publishes the GitHub Copilot premium-request quota for ${DISPLAY_NAME}.`,
    },
  );

  // -- CLI -----------------------------------------------------------------------------

  const copilotLines = (s: AppStatus) => [
    `copilot-api: ${s.running ? `running on 127.0.0.1:${s.port}` : "stopped (starts with the next message)"}`,
    `GitHub: ${s.signedIn ? `signed in${s.account ? ` as ${s.account}` : ""}${s.plan ? ` (${s.plan})` : ""}` : `NOT signed in (run: bb ${PLUGIN_ID} login)`}`,
    ...(s.running ? [`Copilot models: ${s.models}`] : []),
    `copilot-api home: ${s.home ?? "unknown"}`,
    `copilot-api log: ${s.log ?? "unknown"}`,
    ...(s.error ? [`copilot-api error: ${s.error}`] : []),
  ];
  const show = (s: AppStatus) => `${copilotLines(s).join("\n")}\n`;

  /** Launcher, adapter, provider registration, agent settings file, sandbox and copilot-api; non-zero exit when something needs attention. */
  async function status(): Promise<CliResult> {
    const s = await getSettings();
    const lines: string[] = [];
    let ok = true;
    const launcherOk = isExecutable(launcher);
    ok &&= launcherOk;
    lines.push(`Launcher: ${launcher}${launcherOk ? "" : " (MISSING or not executable)"}`);
    const bundled = bundledAdapterVersion(pluginDir);
    const adapter = s.adapterCommand?.trim();
    lines.push(
      adapter
        ? `ACP adapter: ${adapter} (ACP adapter command setting)`
        : bundled
          ? `ACP adapter: bundled @agentclientprotocol/claude-agent-acp ${bundled}`
          : "ACP adapter: NOT BUNDLED (run npm install in the plugin folder); falls back to claude-agent-acp on PATH",
    );
    let provider: { pluginId?: string; capabilities?: { supportsFork?: boolean } } | undefined;
    try {
      provider = (await bb.sdk.providers.list()).find((p) => p.id === PROVIDER_ID) as typeof provider;
    } catch {
      // reported as not registered
    }
    const ours = provider?.pluginId === PLUGIN_ID;
    ok &&= ours;
    lines.push(
      `bb provider ${PROVIDER_ID}: ${
        provider === undefined
          ? `NOT registered (run: bb ${PLUGIN_ID} repair)`
          : ours
            ? `registered by this plugin${provider.capabilities?.supportsFork ? ", side chats on" : ""}`
            : `registered by ${provider.pluginId ?? "another plugin"} (run: bb ${PLUGIN_ID} repair)`
      }`,
    );
    const legacy = await readLegacyEntry(bb);
    if (legacy?.entry !== undefined) {
      ok = false;
      lines.push(`Old ${ACP_PLUGIN_ID} customAgents entry "${AGENT_ID}": LEFTOVER (run: bb ${PLUGIN_ID} repair)`);
    }
    const envFile = await envFilePath();
    const envOk = existsSync(envFile);
    ok &&= envOk;
    lines.push(`Agent settings file: ${envFile}${envOk ? "" : ` (MISSING; run: bb ${PLUGIN_ID} repair)`}`);
    lines.push(`Bash sandbox in Accept Edits: ${s.sandbox === false ? "off" : "on"}`);
    const copilot = await appStatus();
    ok &&= copilot.signedIn;
    lines.push(...copilotLines(copilot));
    return { exitCode: ok ? 0 : 1, stdout: `${lines.join("\n")}\n` };
  }

  const fail = (error: unknown): CliResult => ({ exitCode: 1, stderr: `${error instanceof Error ? error.message : String(error)}\n` });

  const commands: Record<string, { summary: string; run: () => Promise<CliResult> }> = {
    status: { summary: "Check the launcher, adapter, provider registration, agent settings and copilot-api", run: status },
    repair: {
      summary: "Rewrite the agent's settings and register the provider again",
      async run() {
        try {
          const changed = await sync();
          return { exitCode: 0, stdout: `${PLUGIN_ID}: ${changed ? "repaired" : "already up to date"}\n` };
        } catch (error) {
          return fail(error);
        }
      },
    },
    login: {
      summary: "Sign in to GitHub Copilot (device code)",
      async run() {
        const state = await startLogin();
        if (state.userCode && state.url) {
          return { exitCode: 0, stdout: `Open ${state.url} and enter the code ${state.userCode}\nThen run: bb ${PLUGIN_ID} status\n` };
        }
        return { exitCode: 1, stderr: `${state.message ?? "Could not start the GitHub sign-in."}\n` };
      },
    },
    logout: {
      summary: "Sign out of GitHub Copilot",
      run: async () => ({ exitCode: 0, stdout: (await signOut()) ? "Signed out.\n" : "Was not signed in.\n" }),
    },
    start: {
      summary: "Start copilot-api",
      async run() {
        const started = await start();
        return { exitCode: started.running ? 0 : 1, stdout: show({ ...(await appStatus()), error: started.error }) };
      },
    },
    stop: {
      summary: "Stop copilot-api",
      run: async () => ({ exitCode: 0, stdout: (await stop(await dataDir())) ? "Stopped.\n" : "Not running.\n" }),
    },
  };

  bb.cli.register({
    name: PLUGIN_ID,
    summary: `Check or repair the ${DISPLAY_NAME} provider, and manage its copilot-api.`,
    commands: Object.entries(commands).map(([name, { summary }]) => ({ name, summary, usage: `${PLUGIN_ID} ${name}` })),
    async run(argv) {
      const name = argv[0] ?? "status";
      const command = Object.hasOwn(commands, name) ? commands[name] : undefined;
      if (command) return command.run();
      return { exitCode: 2, stderr: `Unknown subcommand "${name}". Use: bb ${PLUGIN_ID} ${Object.keys(commands).join(" | ")}\n` };
    },
  });
}
