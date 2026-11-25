# bb-plugin-acp-claude-copilot

Claude Code on your **GitHub Copilot** subscription as an ACP agent in
[bb](https://getbb.app), shown as **Claude Code (Copilot ACP)** in the provider
picker. Claude Code runs through its own copy of
[copilot-api](https://github.com/caozhiyuan/copilot-api), which turns Copilot
into an Anthropic Messages API. Besides Claude, you can pick Copilot's GPT,
Gemini, Grok and other chat models per thread.

It is the ACP variant of the Claude Copilot provider plugin
(`bb-plugin-claude-copilot`). The two are independent: neither needs the
other, and both can be installed at the same time without getting in each
other's way. Each has its own provider, GitHub sign-in, copilot-api, port and
key.

It has these parts:

- `bin/claude-copilot-acp`: the launcher. It runs Claude Code over ACP with
  [`@agentclientprotocol/claude-agent-acp`](https://www.npmjs.com/package/@agentclientprotocol/claude-agent-acp).
- `bin/claude-copilot-acp-proxy.mjs`: a small ACP proxy started by the
  launcher. It starts copilot-api when it isn't running, points Claude Code at
  it, puts every Copilot model in the model picker, runs Bash in Claude Code's
  sandbox in Accept Edits (see
  [Permission modes and the sandbox](#permission-modes-and-the-sandbox)), hides
  the subagent picker option, removes Claude Code's cost estimate, and makes
  plan mode ask before it implements (see [Plan mode](#plan-mode)).
- `bin/copilot-api.mjs`: copilot-api's state, start and stop, used by the proxy
  and the plugin.
- The bb plugin. It registers the provider `acp-claude-copilot` itself, which
  bb runs through the plugin SDK's ACP bridge, with bb's permission modes,
  `/compact`, forks and side chats, and passes the plugin settings to the
  agent. It gives the
  provider the Claude mark and the Copilot glyph as its icon, monochrome to
  tell it apart from the colored icon of the Claude Copilot provider plugin.
  It has the same settings page and **Copilot usage** page as the Claude
  Copilot provider plugin, shows each thread's Copilot credits under the
  prompt (see [In bb](#in-bb)),
  and adds the Copilot premium-request quota to bb's Provider usage panel. It
  uses only the public plugin SDK.

## Screenshots

**Claude Code (Copilot ACP)** in the model picker, with Copilot's GPT and
Gemini models next to the Claude models:

![New thread with the Claude Code (Copilot ACP) provider selected and its model list open, showing Claude, Gemini and GPT models](docs/overview.png)

Settings: GitHub sign-in and copilot-api state first, then the agent's Bash
sandbox, adapter and extra environment variables, then the model mapping.

![Claude Copilot ACP provider settings with GitHub account, copilot-api status, model dropdowns, idle stop, Bash sandbox in Accept Edits, ACP adapter command and extra environment variables](docs/settings.png)

The **Copilot usage** page: copilot-api's token usage dashboard inside bb.

![Copilot usage page with token totals and a tab for another local copilot-api instance](docs/usage.png)

## In bb

- **Settings → Claude Copilot ACP provider**: owned by the plugin (not bb's
  declarative form) so it can be ordered and use live data, grouped into
  three boxes like bb's own Claude Code provider screen: **GitHub Copilot**
  (device-code sign-in, account and copilot-api start / stop / restart, plus
  a collapsed-by-default `copilot-api config.json` editor; saving reloads it,
  and the plugin-managed gateway keys are hidden and preserved); **Claude
  Code** (Bash sandbox in Accept Edits, ACP adapter command, extra environment
  variables); and **Models** (Opus / Sonnet / Haiku alias dropdowns from
  Copilot's live model list, all Copilot models in the picker). The settings
  are kept in the plugin's storage and written to the agent's settings file.
- **Copilot usage** page and sidebar-footer button: copilot-api's usage
  dashboard in a sandboxed iframe whose data requests go through the plugin
  (`/viewer`, `/proxy` routes), so it works from bb on a phone too. Tabs at
  the top switch between local copilot-api instances: this plugin's (default)
  and any other copilot-api home with a usage database, except other bb
  plugins' own (found from running copilot-api processes and the default
  `~/.local/share/copilot-api`); a stopped one is labeled "(stopped)". Each
  tab has its own virtual endpoint (`/__acp_claude_copilot/<instance>/usage`).
  Other instances are read from a read-only snapshot (`VACUUM INTO`, with
  stale `-wal`/`-shm` files removed and refreshes serialized per instance)
  with copilot-api's own query code (`usage-reader.mjs`).
- **Copilot credits under the prompt**: the Copilot AI credits the thread's
  Claude Code session has used so far, as copilot-api recorded them (keyed by
  the session id, which the ACP adapter uses as Claude Code's session id),
  next to bb's context-window control. Only on Claude Code (Copilot ACP)
  threads. Click it for the breakdown: requests, tokens in and out, and credits per
  model. While a window shows it, the plugin checks the session's usage every
  5 seconds and updates the value when it changes; the window itself doesn't
  poll. bb has no plugin slot in that row yet, so the plugin moves its own
  element there and depends on bb's composer layout: if a bb update changes
  that layout, the credits show in the composer's action row instead (before
  the voice and send buttons). On phones and narrow panes they show in a line
  above the composer. The plugin removes its element and observer when the
  composer goes away.

## Requirements

- bb 0.49 or later, on macOS or Linux (tested on macOS). The provider runs on
  the machine bb runs on.
- A GitHub Copilot subscription. Model availability and premium-request use
  follow your Copilot plan.
- Node.js and [Claude Code](https://claude.com/claude-code) (`claude` on PATH).

## Setup

1. Install the plugin. From a clone:

   ```sh
   git clone https://github.com/alexkli/bb-plugin-acp-claude-copilot.git
   cd bb-plugin-acp-claude-copilot
   npm install
   bb plugin build
   bb plugin install .
   ```

   On load, the plugin registers the provider **Claude Code (Copilot ACP)**.
   If that fails, bb shows the plugin as needing configuration, with the
   reason. Updating from 0.1.x: see [Updating from 0.1](#updating-from-01).

2. Sign in to GitHub: Settings → Plugins → **Claude Copilot ACP provider** →
   **Sign in with GitHub** (at the top), then enter the code on github.com. Or run
   `bb acp-claude-copilot login`. Check the setup with
   `bb acp-claude-copilot status`.

3. The ACP adapter ships with the plugin as a dependency, pinned to an exact
   version (`@agentclientprotocol/claude-agent-acp`, installed by
   `npm install`), so there is nothing to install. To use a different one,
   point **ACP adapter command** at it, e.g.
   `node /path/to/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js`.

4. Pick **Claude Code (Copilot ACP)** in a new thread.

## copilot-api

The plugin runs its own copilot-api, pinned in `package.json`, with its own
home (`~/.bb/plugins/acp-claude-copilot/host-data/copilot-api`), a random
port and a generated gateway key. A machine-wide copilot-api, its
`~/.local/share/copilot-api` and port 4141 are not used, and neither is the
Claude Copilot provider plugin's copilot-api.

When a thread starts, and again before each message, the proxy starts
copilot-api if it isn't running. A lock file makes sure that threads starting
at the same time start only one. copilot-api runs detached and serves all
threads. The plugin stops it after 30 idle minutes: no Claude Code (Copilot
ACP) thread running, no copilot-api start and no request recorded in its
usage database. The next message starts it again on the same port.

The proxy only starts copilot-api after a GitHub sign-in. When copilot-api
can't serve a message (not signed in, or it didn't start), bb gets the message
back as an error that says why and where to look, and the adapter never sees
it.

```sh
bb acp-claude-copilot login    # sign in to GitHub Copilot (device code)
bb acp-claude-copilot logout   # sign out of GitHub Copilot
bb acp-claude-copilot start    # start copilot-api
bb acp-claude-copilot stop     # stop copilot-api
```

See also [Commands](#commands). copilot-api's log: `~/.bb/plugins/acp-claude-copilot/host-data/copilot-api.log`.

## Models

The model picker lists **every Copilot chat model**, named as Copilot names
them (e.g. "GPT-5 (OpenAI, 400K)"). They use copilot-api's Claude Code
convention: Claude models keep their ids (`claude-sonnet-5-5`), other models
get a `my-claude-` prefix (`my-claude-gpt-5`), and models with a 1M window a
`[1m]` suffix.

How: the proxy reads Copilot's model list from copilot-api and passes it to
the ACP adapter as an `availableModels` allowlist in `CLAUDE_MODEL_CONFIG`. The
adapter lists an allowlisted model that Claude Code doesn't know as a picker
row of its own and accepts it when bb sets the model. Simply adding rows to
the picker in the proxy would not work: the adapter checks a picked model
against its own list and rejects anything else ("Invalid value for config
option model").
Tested with claude-agent-acp 0.107.3, the version the plugin bundles. When Claude Code switches to a model, it
sends the model a one-token request first; with Copilot that is one small
request per switch.

Turn **All Copilot models in the picker** off to get only Claude Code's own
picker (Default, Opus, Sonnet, Haiku). If you set `CLAUDE_MODEL_CONFIG` in the
agent's `env` yourself, the proxy leaves it alone.

The model of the "Default" row is `claude-opus-5-5` (`ANTHROPIC_MODEL`); set
`ANTHROPIC_MODEL` in **Extra environment variables** to change it.
**Opus / Sonnet / Haiku model** set the Copilot models behind Claude Code's
aliases (`ANTHROPIC_DEFAULT_*_MODEL`). Claude Code also uses those for
subagents and background tasks.

### Settings and launcher variables

The plugin writes its settings (from its settings page) as environment
variables to a file only your user can read
(`~/.bb/plugins/acp-claude-copilot/host-data/agent.env`), which the launcher
reads on every start. A change applies when a thread's agent next starts. To
pass other variables to the agent, add them to **Extra environment
variables** as `NAME=value` pairs separated by spaces, e.g.
`CLAUDE_COPILOT_ASK_PLAN_APPROVAL=0`; the settings in the table win over them,
except the default model.

| Setting | Variable | Default |
| --- | --- | --- |
| (default model; extra variables win) | `ANTHROPIC_MODEL` | `claude-opus-5-5` |
| Opus model | `ANTHROPIC_DEFAULT_OPUS_MODEL` | `claude-opus-5-5` |
| Sonnet model | `ANTHROPIC_DEFAULT_SONNET_MODEL` | `claude-sonnet-5-5` |
| Haiku model | `ANTHROPIC_DEFAULT_HAIKU_MODEL` | `claude-haiku-5-5` |
| All Copilot models in the picker | `CLAUDE_COPILOT_ALL_MODELS` (`0` when off) | on |
| Bash sandbox in Accept Edits | `CLAUDE_COPILOT_SANDBOX` (`0` turns it off) | on (unset) |
| ACP adapter command | `CLAUDE_AGENT_ACP` | the plugin's bundled adapter, else `claude-agent-acp` on PATH |
| (data folder) | `CLAUDE_COPILOT_DATA_DIR` | the plugin's `host-data` folder |

Launcher-only variables: `CLAUDE_CODE_EXECUTABLE` (default `claude` on PATH),
`CLAUDE_COPILOT_ACP_HIDE_OPTIONS` (default `agent`, comma-separated ACP config
options to hide) and `CLAUDE_COPILOT_ASK_PLAN_APPROVAL` (see below). The
launcher also sets what the Claude Copilot provider plugin sets for Claude
Code on Copilot: `CLAUDE_CODE_AUTO_MODE_SERVER=0`,
`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, the `DISABLE_*` flags,
`CLAUDE_CODE_ATTRIBUTION_HEADER=0` and `CLAUDE_COPILOT_SESSION=1`. Each launch
appends one line (time, data folder, model, adapter; no keys) to
`~/.local/state/claude-copilot-acp/launcher.log`.

## Permission modes and the sandbox

bb offers ACP agents two permission modes, **Accept Edits** and **Full
Access**. The plugin declares both for its provider (`permissionCli`): bb
starts the launcher with `--bb-permission-mode=accept-edits` or
`--bb-permission-mode=full`, and restarts the agent with the new value when a
thread's mode changes. The proxy takes that argument off the adapter's command
line.

In **Accept Edits** the proxy runs Claude Code's Bash commands in its OS
sandbox, with the same settings bb's own Claude Code provider uses: writes stay
inside the workspace and the thread's extra folders (such as its storage
folder), sandboxed commands run without a prompt, local servers can listen, and
Claude asks before it runs a command outside the sandbox. bb shows that request
as an approval. Claude may still edit files inside the workspace from Bash (bb
shows no diff for those); when Bash can't write somewhere, it switches to its
Edit and Write tools, which bb shows as file changes with diffs. In **Full
Access** there is no sandbox, as in bb's Claude Code provider. The sandbox
applies only to Bash commands; Claude Code's own requests to copilot-api aren't
affected.

Turn the sandbox off with **Bash sandbox in Accept Edits** in the settings. A
change applies when a thread's agent next starts. The proxy adds the sandbox
to `_meta.claudeCode.options` of every session start; a sandbox the client
sets itself wins. Claude Code's own permission mode (Auto, Default, ...) is a
separate session option of the adapter and isn't changed.

`/compact` is available in the composer (`supportsManualCompaction`): the
adapter runs Claude Code's own compaction. Forks and side chats work too
(`fork: "tip"`): the adapter forks the Claude Code session.

The proxy also turns Claude Code's prompt suggestions off on every session
start (`promptSuggestions: false`). The ACP adapter turns them on for every
client, so each turn would end with one more model request, with the whole
conversation as input, that predicts your next prompt; bb never shows it.

## Plan mode

In plan mode, Claude ends planning with "Ready to code?", which the ACP
adapter sends to bb as a permission request. In Full Access, bb answers every
permission request itself, so the plan would be approved without asking you
and Claude would go straight to implementing. The proxy holds that request
and instead:

- adds a link to the plan to Claude's message ("Plan ready for review"),
  which bb opens in the side panel: the file Claude wrote under
  `~/.claude/plans/`, or a copy of the plan text in the thread's storage
  folder;
- asks you a question, which bb shows in every permission mode, with
  Claude's options, such as "Yes, and use auto mode", "Yes, manually approve
  edits" and "No, keep planning" (at most four; bb can't show more).

Your answer goes back to Claude as the permission decision. To change the
plan, pick "No, keep planning": Claude stays in plan mode and the turn ends,
so send your feedback as a message and Claude revises the plan. Dismissing
the question also keeps Claude in plan mode. Add
`CLAUDE_COPILOT_ASK_PLAN_APPROVAL=0` to **Extra environment variables** to
leave the request to bb instead.

## Usage

The plugin adds the Copilot **premium-request quota** to bb's Provider usage
panel and footer: percent used and the reset date; the expanded row shows the
used and entitled amount in dollars (an AI credit is $0.01, a premium request
$0.04). Background polls never start copilot-api and show the last value; a
refresh starts it.

Threads show no cost from Claude Code: it estimates cost at Anthropic list
prices, which says nothing about Copilot billing, so the proxy removes it.
Token counts and the context meter stay, and the credits under the prompt
show what the session used in Copilot AI credits.

bb lists the entry under the raw provider id: the Provider usage panel takes
the name only from providers that declare the usage capability, and this one
doesn't.

## Commands

```sh
bb acp-claude-copilot status   # launcher, adapter, provider, agent settings file, sign-in, copilot-api
bb acp-claude-copilot repair   # rewrite the agent settings file and register the provider again
```

`status` exits non-zero when something needs attention (including a missing
GitHub sign-in; a stopped copilot-api is normal) and never prints keys.

Before removing the plugin, run `bb acp-claude-copilot logout`: it stops
copilot-api and deletes the GitHub token. `bb plugin remove
acp-claude-copilot` then removes the provider and the plugin's settings, but
bb leaves the plugin's data folder (`~/.bb/plugins/acp-claude-copilot/host-data`:
copilot-api's home with its usage database and gateway keys, and the agent
settings file); delete it to remove everything. The launcher's log stays in
`${XDG_STATE_HOME:-~/.local/state}/claude-copilot-acp`.

## Updating from 0.1

Versions 0.1.x added the agent as a custom agent (`claude-copilot`) to bb's
ACP agents plugin, which registered the provider for it. From 0.2 the plugin
registers the same provider itself, which gives it forks and side chats; bb
turns those off for custom agents.

The first load of 0.2 hands the provider over: it removes the
`claude-copilot` entry this plugin added from the ACP agents plugin's settings
(other custom agents and the setting's formatting are left alone), waits until
that plugin drops the provider, and registers it. The provider id stays
`acp-claude-copilot`, so existing threads continue with their Claude Code
sessions. Variables you had added to the entry's `env` move to **Extra
environment variables**. There is nothing to do before updating, and the
`unregister` command of 0.1 is gone.

Going back to 0.1.x: remove 0.2 first, then install the older version, which
adds its entry again. Both can't hold the provider id at the same time.

## Development

`npm run build` (`bb plugin build .`) compiles the plugin into `dist/`, and
`bb plugin reload acp-claude-copilot` reloads it. `npm run typecheck`
type-checks it. `npm test` runs the tests: the proxy and launcher end to end
against a fake adapter and a fake copilot-api (permission modes and the
sandbox, models, plan approval; none of your own Claude Code, Copilot or bb
environment reaches them), copilot-api's state handling, start and stop, the
provider declaration, the handover from 0.1, and the plugin itself on the
SDK's fake host (registration, handover, settings, setup errors, commands, the
credits watch). A conformance test runs bb's provider bridge suite (sessions,
turns, resume, fork, interrupt) against the provider as bb runs it: the SDK's
ACP bridge, the launcher and the proxy, with a fake adapter. CI runs the
typecheck, the tests and `bb plugin build` on every push and pull request. The plugin's agent skill is in
`skills/claude-copilot-acp/SKILL.md`; bb gives it to agents in every thread.

## License

MIT
