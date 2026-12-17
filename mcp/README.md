# Codex Meter for agents

Codex Meter reads quota with Chrome closed. The local MCP service reports measurements. Trusted hooks handle commands and enforce confirmed limits. The optional `$codex-quota` skill explains usage only when explicitly requested.

## macOS installation and updates

Use Node.js 24 or later and the Codex CLI signed in with ChatGPT. From the repository root, use a terminal with the desired `CODEX_HOME` and working proxy settings.

```sh
npm ci --prefix mcp --omit=dev --ignore-scripts
codex plugin marketplace add "$PWD"
codex plugin add codex-meter@codex-meter-local
node mcp/install.js
```

For an update, skip the marketplace registration and repeat the other steps from the updated checkout. The installer copies the runtime into `~/.codex-meter/service`, registers a per-user LaunchAgent and checks the local MCP handshake before changing the Codex connection. The agent starts at login and launchd restarts it after a crash. It continues reading while the user is logged in, including when all Codex clients are closed. No manual restart is needed at login.

The plugin supplies hooks and the explicit skill. One connection in the selected profile's `config.toml` points all clients at the same local [Streamable HTTP](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) endpoint. Installation replaces the old Meter stdio entry in the profile and removes the matching checkout override. It preserves the checkout's plugin switch and never enables hook trust. Restart pre-upgrade clients once to release old stdio processes. Review the hooks in `/hooks` and verify the single connection in `/mcp`. Other clients must be able to reach the Mac's loopback interface and supply the same authorization header.

The installer records the absolute Node and Codex paths, profile and HTTP(S), ALL and NO proxy variables (both cases). Keep `127.0.0.1` in the client's proxy exclusions. Rerun the installer when paths or proxy settings change. The service binds only to `127.0.0.1` on a port chosen once. It checks Host, Origin and a random bearer token. Private files `service.json` and `headers.json` have mode 0600. The latter is read with Codex's `http_headers_helper`. Never publish those files. One macOS service serves one explicitly selected profile. Installing over a different profile is refused.

Check the service with `launchctl print gui/$(id -u)/io.github.axisrow.codex-meter`. To stop it and prevent future logins from starting it, boot it out with `launchctl bootout gui/$(id -u)/io.github.axisrow.codex-meter`, move its plist out of `~/Library/LaunchAgents` and remove the Meter connection from the profile. The history is separate from the service.

### Standalone stdio

For a standalone client on another platform run `node /absolute/path/to/mcp/server.js` with the same profile and proxy environment. The plugin does not auto-register stdio. Configure a single standalone client per profile. If using Codex, forward `CODEX_HOME` and proxy variables via `env_vars` in the MCP entry. A profile managed by the Mac service rejects an additional stdio launch.

## Shared quota readings

A single collector owns one [Codex App Server](https://learn.chatgpt.com/docs/app-server) connection. It reads on startup, about once a minute, at budget boundaries and on quota or account notifications. HTTP clients share the same in-flight read and the same SQLite history. No client elects a collector or renews a lease. Closing a client leaves the service running.

A read is bounded to 25 seconds. A failed or hung child is closed. Automatic retries wait 5, 15, 30 and then 60 seconds after failures. A successful read resets the delay. Only explicit MCP calls may wait for a read already in flight. Hooks never wait for the network. On macOS, the plugin passes hook input to the running Meter through private Unix sockets in the service directory, using the system `nc -U`. The process handles that input in memory. It never writes prompts to disk or forwards them over HTTP. With no matching service or on other platforms the hook runs locally with Node and reads SQLite directly.

On failure, the budget reports `state: "unknown"`, `canProceed: null`, a sanitized reason (for example `account_timeout` or `quota_timeout`), `lastReadingAgeSeconds` and `retryAt` in UTC when available. Check the CLI path, sign-in or proxy settings according to the reason. The status command can display the previous reading with its age across failures and restarts. A change of account withdraws the previous snapshot. Old numbers never decide a new budget. A sample is stale at 90 seconds, after the end of a quota window or at a budget boundary.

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
- `unknown` applies when fresh weekly data cannot be verified or Codex has not confirmed usage permission. Warn and continue without a budget check. This is not a confirmed account block.

`UserPromptSubmit` adds guidance without blocking questions. `PreToolUse` denies new agent launches and follow-ups when `canProceed` is false. Active work can still consume quota. Hooks cannot interrupt every model request, reserve spending for concurrent agents or enforce a service-wide cap. They require a client with trusted hooks.

## Daily quota control

Send one standalone message in the chat you want to check or change. Commands are case-insensitive.

| English | Русский | Effect |
| --- | --- | --- |
| `quota on` | `квота вкл` | Enforce the local daily budget (default). Works offline. |
| `quota off` | `квота выкл` | Allow daily overrun for this account and session until re-enabled. Requires a fresh reading. |
| `quota status` | `квота статус` | Show the current setting, weekly balance, daily budget, spend, remainder, decision and next budget period in local time. No changes. |

The trusted prompt hook consumes commands locally. Codex may label the response “Blocked by hook” because the command does not start a model turn. These commands do not change Fast Mode, account limits or billing. Ordinary messages and quoted examples leave the setting unchanged. Resuming the same chat preserves its setting. The previous priority commands are retired.

`priority: true` means daily quota control is **off**. A confirmed account limit still pauses work. Only a fresh account reading can bind a new exception to a session. If the account is unavailable, the switch stays unchanged and the outage itself does not block work.

Call `get_budget` without arguments. Only the Codex `sessionId` request metadata selects the session. MCP cannot change it. With no session ID, `priority` is null. For a confirmed spent budget with no session ID, follow the current prompt hook or respect the budget by default. For `unknown`, the hook warns without denying delegation. A `canProceed` value of null never means that Codex confirmed available usage.

## Optional Chrome history

1. Load `codex-meter-extension` from the same branch as an unpacked extension. Copy its ID from the browser's extensions page.
2. On macOS or Linux, register the local helper with `node mcp/register-native.js EXTENSION_ID` for Google Chrome. Append `chromium` for Chromium. Use the same OS user and keep this checkout at its current path. The installer creates a launcher and host manifest in the browser's user-level [NativeMessagingHosts directory](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging#native-messaging-host-location). It refuses to overwrite existing files.
3. Enable **Codex Meter MCP** in the extension and grant the optional Native Messaging permission. It sends the latest snapshot on connection and updates the local copy when a new report is saved. Turn it off to stop sharing.

The Chrome report contains daily token totals and separate model totals over the report range. Its end date is exclusive. Check `browser.observedAt` for freshness. If Chrome is closed the last matching report may be old. With no matching report, `browser` is null. A missing model breakdown is an empty array. The budget always uses fresh Codex readings, independent of Chrome.

## Data boundary

The only [Codex App Server](https://learn.chatgpt.com/docs/app-server) requests after initialization are `account/read` with proactive refresh disabled and `account/rateLimits/read`. No quota reset, purchase, or settings commands are exposed. A local SQLite database at `~/.codex-meter/usage.sqlite` stores the latest reading and refresh status per hashed profile, weekly percentage observations, the times of blocked or unverified observations, session priority toggles and the latest optional browser totals per hashed account and user pair. It uses write-ahead logging, so `usage.sqlite-wal` and `usage.sqlite-shm` sit beside it and hold the same data between checkpoints. Disabling the bridge does not delete prior measurements. The server does not read conversation files. Prompts, credentials and raw account identifiers stay out of MCP results and the database.

## Verify locally

Run `npm ci --prefix mcp --ignore-scripts` and `npm test --prefix mcp`. Tests use simulated quota responses and isolated temporary profiles. They do not use a real account.
