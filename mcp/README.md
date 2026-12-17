# Codex Meter for agents

The local MCP server reads your current Codex quota with Chrome closed. The optional Chrome bridge adds per-day and per-model token totals. The skill and two [Codex hooks](https://learn.chatgpt.com/docs/hooks) help pace expensive tasks across sessions.

## Install the Codex plugin

Use Node.js 24 or later and a current Codex CLI signed in with ChatGPT. Run these commands from the repository root of a local checkout. Install the dependencies before adding the plugin so the local copy includes them.

```sh
npm ci --prefix mcp --omit=dev --ignore-scripts
codex plugin marketplace add "$PWD"
codex plugin add codex-meter@codex-meter-local
```

Open a new Codex session. Review and trust the hook definitions in `/hooks` before relying on them. Check `/mcp` for `codex-meter`, then ask “Use $codex-quota to check today's budget before starting work.” Some clients display the skill as `$codex-meter:codex-quota`. The plugin does not change your account or start a model request to check usage.

For an MCP client without plugin support, run `node /absolute/path/to/mcp/server.js` over stdio. For the tools alone in Codex, run `codex mcp add codex-meter -- node "$PWD/mcp/server.js"` after installing the dependencies. Unlike `.mcp.json`, this entry does not forward the profile directory, and Codex passes no `CODEX_HOME` to a stdio server by default. With separate work and personal profiles the server would then read the default account. Add `env_vars = ["CODEX_HOME"]` to `[mcp_servers.codex-meter]` in that profile's `config.toml`, or register one fixed profile with `codex mcp add codex-meter --env CODEX_HOME=/path/to/profile -- node "$PWD/mcp/server.js"`. Use one installation method to avoid duplicate registrations. Standalone MCP clients need their own policy for acting on the budget.

## Shared quota readings

The first connected MCP server for each Codex profile starts a single local Codex App Server. It reads the quota on startup, about once a minute while connected and on account or quota changes. Other sessions share the readings through SQLite. The collector renews its 15-second lease every five seconds. Another connected server can take over after a disconnect or an expired lease. Closing the last connection stops the collector.

Both hooks read the local snapshot. They never start Codex or make network requests. At startup, a hook can report `unknown` before the first reading. Call `get_budget` to wait for the collector before starting expensive work. A tool call can wait up to 26 seconds on a cold profile. Check `observedAt` for the measurement time. A quota update is read in the background while the last reading stays available; an account change or a lost connection withdraws it until the next reading. Hooks need a collector from this version: after upgrading from a version without one, they report `unknown` until a new MCP server has started.

A failed refresh, an account change, an expired lease, a quota or budget boundary, or a reading at least 90 seconds old prevents new delegations until a fresh decision is available. When available, `lastReadingAgeSeconds` reports the age of the last reading after a failed refresh. Stale data never grants permission. Use the same `CODEX_HOME` for the MCP server and hooks.

## Tools and decisions

| Read-only tool | Result |
| --- | --- |
| `get_usage` | Latest observed Codex windows, remaining percentages, observation and reset times in UTC |
| `get_usage_history` | Weekly balance and observed spend per UTC day and quota window for up to 45 days, plus the latest matching Chrome report if available |
| `get_budget` | Shared daily allowance, consumption and remainder in percentage points, recent pace and estimated early exhaustion |

The first reading anchors 24-hour periods. At the first check in each period, allocate the remaining weekly percentage in proportion to the time left in this period versus the time left in the week. With 40% left and four days to go, the allowance is 10 percentage points. At 32% remaining the same day, 2 points remain. The next period uses the actual remaining balance, including any unspent quota. All sessions on this machine using the same account and OS user share that measurement history. A reading processed after a newer one keeps the lowest balance either observed, so it cannot reopen a spent allowance, and it never authorizes work over a newer observation of an exhausted account or unverified permission.

Daily spend covers the interval between the first and last observation that day. A single observation or an increase in the remaining balance yields a null value. The forecast uses readings from the same weekly window over the last 24 hours, with at least one hour between readings. A missing pace means there is insufficient data. A missing exhaustion time with a known pace means the forecast does not predict early exhaustion. Reported percentages may be delayed or rounded. The scheduled reset is only a time boundary. Only a fresh reading can establish a new window.

- `normal` keeps work within the measured allowance.
- `caution` asks the agent to prioritize and cut optional parallel work.
- `paused` applies when the daily allowance is spent, a real quota window is exhausted or Codex reports a block.
- `unknown` applies when fresh weekly data cannot be verified or Codex has not confirmed usage permission. Check sign-in, connectivity and storage.

`UserPromptSubmit` adds guidance without blocking questions. `PreToolUse` denies new agent launches and follow-ups when `canProceed` is false. Active work can still consume quota. Hooks cannot interrupt every model request, reserve spending for concurrent agents or enforce a service-wide cap. They require a client with trusted hooks.

## Session priority

Send one standalone message in the chat you want to change.

| Message | Effect |
| --- | --- |
| `priority on` or `приоритет вкл` | Enable priority for this account and session until switched off |
| `priority off` or `приоритет выкл` | Disable priority for this session, even when offline |

The trusted prompt hook handles the command locally and shows the result without sending it to the model. Enabling priority requires a fresh shared reading for the active account. Ordinary messages, quoted examples, completed turns and interruptions leave the toggle unchanged. Resuming the same chat preserves it. New sessions start with priority off. Old per-turn exceptions are ignored.

`get_budget` reports `priority`, `overBudget` and `canProceed`. Call it without arguments. Codex CLI sends the calling session as `sessionId` in each tool call's request metadata, and tool arguments cannot select another session. A client that sends no session metadata gets `priority: null`, and a spent daily allowance stays undecided (`canProceed: null`): the current turn's hook decision applies, or the allowance itself where there is no hook. MCP cannot change priority. Only the session ID and hashed account scope are stored for the toggle. The collector records the shared baseline independently of priority. Priority permits exceeding just the local daily budget. The shared counter still records all spending. Missing permission, stale data and exhausted account limits still block heavy work and delegation.

## Optional Chrome history

1. Load `codex-meter-extension` from the same branch as an unpacked extension. Copy its ID from the browser's extensions page.
2. On macOS or Linux, register the local helper with `node mcp/register-native.js EXTENSION_ID` for Google Chrome. Append `chromium` for Chromium. Use the same OS user and keep this checkout at its current path. The installer creates a launcher and host manifest in the browser's user-level [NativeMessagingHosts directory](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging#native-messaging-host-location). It refuses to overwrite existing files.
3. Enable **Codex Meter MCP** in the extension and grant the optional Native Messaging permission. It sends the latest snapshot on connection and updates the local copy when a new report is saved. Turn it off to stop sharing.

The Chrome report contains daily token totals and separate model totals over the report range. Its end date is exclusive. Check `browser.observedAt` for freshness. If Chrome is closed the last matching report may be old. With no matching report, `browser` is null. A missing model breakdown is an empty array. The budget always uses fresh Codex readings, independent of Chrome.

## Data boundary

The only [Codex App Server](https://learn.chatgpt.com/docs/app-server) requests after initialization are `account/read` with proactive refresh disabled and `account/rateLimits/read`. No quota reset, purchase, or settings commands are exposed. A local SQLite database at `~/.codex-meter/usage.sqlite` stores a short-lived collector lease and the latest reading per hashed profile, weekly percentage observations, the times of blocked or unverified observations, session priority toggles and the latest optional browser totals per hashed account and user pair. It uses write-ahead logging, so `usage.sqlite-wal` and `usage.sqlite-shm` sit beside it and hold the same data between checkpoints. Disabling the bridge does not delete prior measurements. The server does not read conversation files. Prompts, credentials and raw account identifiers stay out of MCP results and the database.

## Verify locally

Run `npm ci --prefix mcp --ignore-scripts` and `npm test --prefix mcp`. Tests use simulated quota responses and isolated temporary profiles. They do not use a real account.
