import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { endianness, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import { spawn, spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const root = join(import.meta.dirname, "..");
const reset = Math.floor(Date.now() / 1000) + 4 * 86400;
const scope = createHash("sha256").update("workspace:user").digest("hex");

function fixture(t) {
  const HOME = mkdtempSync(join(tmpdir(), "quota-test-"));
  t.after(() => rmSync(HOME, { recursive: true, force: true }));
  const executable = join(HOME, "codex");
  writeFileSync(executable, `#!/usr/bin/env node
const { appendFileSync, readFileSync, unlinkSync, existsSync } = require("node:fs");
const { HOME } = process.env;
let reading = process.env;
let held;
// Consume one complete message per file, independent of file timestamp resolution.
setInterval(() => {
  const next = HOME + "/next";
  if (existsSync(next)) {
    reading = JSON.parse(readFileSync(next, "utf8"));
    unlinkSync(next);
    console.log(JSON.stringify({method: reading.NOTE || "account/updated"}));
  }
  // A held reply is sent once its release file exists.
  if (held && existsSync(HOME + "/release")) {
    unlinkSync(HOME + "/release");
    console.log(JSON.stringify(held));
    held = undefined;
  }
}, 20).unref();
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  appendFileSync(HOME + "/calls", method + "\\n");
  if (method === "initialized") return;
  let result, after = "";
  if (method === "initialize") result = {};
  else if (method === "account/read" && params.refreshToken === false) {
    const { SWITCH } = reading;
    result = { account: { type: "chatgpt" }, userId: reading.IDENTITY || "user" };
    if (SWITCH > 0) {
      // The switch is announced together with the reply that still names the previous account.
      reading = { ...reading, SWITCH: SWITCH - 1, ACCOUNT: "other", IDENTITY: "other" };
      after = JSON.stringify({method: "account/updated"}) + "\\n";
    }
  }
  else if (method === "account/rateLimits/read" && params.excludeResetCreditDetails === true) {
    const { ACCOUNT, ALLOWED, USED, RESET, CHANGES } = reading;
    // A change is announced before its own reply, so the reader sees the notification first.
    if (CHANGES > 0) {
      reading = { ...reading, CHANGES: CHANGES - 1 };
      console.log(JSON.stringify({method: "account/updated"}));
    }
    result = { accountId: ACCOUNT, ordinaryUsageAllowed: ALLOWED === "" ? null : ALLOWED === "true", rateLimits: { primary: {
      usedPercent: Number(USED), windowDurationMins: 10080, resetsAt: Number(RESET)
    }}};
    // A held reply lets a test observe the collector while it waits.
    if (reading.HOLD > 0) {
      reading = { ...reading, HOLD: reading.HOLD - 1 };
      held = { id, result };
      return;
    }
  } else process.exit(1);
  process.stdout.write(JSON.stringify({ id, result }) + "\\n" + after);
});
`, { mode: 0o700 });
  return { HOME, CODEX_HOME: join(HOME, ".codex"), PATH: HOME + ":" + process.env.PATH, USED: "60", ALLOWED: "true", ACCOUNT: "workspace", RESET: String(reset) };
}

async function connect(t, env) {
  const client = new Client({ name: "test", version: "1" });
  const config = JSON.parse(readFileSync(join(root, ".mcp.json"))).mcpServers["codex-meter"];
  await client.connect(new StdioClientTransport({ ...config, cwd: join(root, config.cwd), env }));
  t.after(() => client.close());
  return client;
}

// Only the fake App Server changes state. Neither hooks nor tool requests carry usage.
async function update(client, env, change) {
  const usage = () => client.callTool({ name: "get_usage" });
  const previous = (await usage()).structuredContent.observedAt;
  const staging = join(env.HOME, "staging");
  writeFileSync(staging, JSON.stringify({ ...env, ...change }));
  renameSync(staging, join(env.HOME, "next"));
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    await wait(35);
    const result = await usage();
    if (result.isError || result.structuredContent.observedAt !== previous) return result;
  }
  assert.fail("App Server notification did not refresh the shared sample");
}

async function hook(env, kind, event = {}) {
  const { hooks } = JSON.parse(readFileSync(join(root, "hooks/hooks.json")));
  const group = kind === "agent" ? hooks.PreToolUse[0] : hooks.UserPromptSubmit[0];
  if (kind === "agent") {
    assert.match("spawn_agent", new RegExp(group.matcher));
    assert.doesNotMatch("mcp__codex-meter__get_budget", new RegExp(group.matcher));
  }
  const child = spawn("sh", ["-c", group.hooks[0].command], { env: { ...env, PLUGIN_ROOT: root } });
  child.stdin.end(JSON.stringify({ prompt: "Do not store me", ...event }));
  let output = "";
  for await (const chunk of child.stdout) output += chunk;
  if (!output) return "";
  const result = JSON.parse(output);
  return result.hookSpecificOutput ?? result;
}

// The status line of a quota status reply, in the language of the command.
function statusLine(reply) {
  return reply.reason.split("\n").find(line => /^(?:Статус|Status) — /.test(line));
}

function publish(env, message) {
  const body = Buffer.from(JSON.stringify(message));
  const size = Buffer.alloc(4);
  size["writeUInt32" + endianness()](body.length);
  const r = spawnSync(process.execPath, [join(root, "native.js")], { input: Buffer.concat([size, body]), env });
  assert.equal(r.status, 0, String(r.stderr));
  assert.equal(r.stdout["readUInt32" + endianness()](0), r.stdout.length - 4);
  return JSON.parse(r.stdout.subarray(4)).ok;
}

test("MCP advertises only reads and shares the same budget with concurrent hooks", async t => {
  const env = fixture(t);
  const client = await connect(t, env);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(t => t.name).sort(), ["get_budget", "get_usage", "get_usage_history"]);
  assert.ok(tools.every(t => t.annotations.readOnlyHint && !t.annotations.destructiveHint));
  const first = (await client.callTool({ name: "get_budget" })).structuredContent;
  assert.equal(first.state, "normal");
  assert.equal(first.allowancePoints, 10);
  const depleted = { ...env, USED: "72" };
  await update(client, env, depleted);
  const [prompt, agent, second] = await Promise.all([
    hook(depleted, "prompt"), hook(depleted, "agent"), connect(t, depleted),
  ]);
  assert.match(prompt.additionalContext, /paused/);
  assert.equal(agent.permissionDecision, "deny");
  assert.equal((await second.callTool({ name: "get_budget" })).structuredContent.spentPoints, 12);
  const { daily } = (await second.callTool({ name: "get_usage_history" })).structuredContent;
  assert.equal(daily[0].weeklyRemainingPercent, 28);
  if (daily[0].date === first.observedAt.slice(0, 10)) assert.equal(daily[0].observedSpentPoints, 12);
  await update(client, env, { ...depleted, RESET: String(reset + 3) });
  assert.equal((await hook(env, "agent")).permissionDecision, "deny");
  await update(client, env, { ...depleted, ACCOUNT: "other" });
  assert.equal(await hook(env, "agent"), "");
  await update(client, env, { ...depleted, RESET: String(reset + 86400) });
  assert.equal(await hook(env, "agent"), "");
  const calls = readFileSync(join(env.HOME, "calls"), "utf8").trim().split("\n");
  assert.equal(calls.filter(method => method === "initialize").length, 1);
  assert.deepEqual(new Set(calls), new Set(["initialize", "initialized", "account/read", "account/rateLimits/read"]));
});

test("Chrome is optional. Only matching validated aggregates reach usage history", async t => {
  const env = fixture(t);
  const client = await connect(t, env);
  const history = async () => (await client.callTool({ name: "get_usage_history" })).structuredContent;
  const initial = await history();
  assert.equal(initial.browser, null);
  assert.equal(initial.daily[0].observedSpentPoints, null);
  const message = {
    type: "usage", scope, observedAt: "2026-01-03T00:00:00.000Z",
    startDate: "2026-01-01", endDate: "2026-01-03",
    days: [{ date: "2026-01-01", tokens: 200 }], models: [{ model: "example", tokens: 200 }],
  };
  assert.equal(publish(env, { ...message, pageUrl: "private" }), false);
  assert.equal(publish(env, { ...message, scope: "f".repeat(64) }), true);
  assert.equal((await history()).browser, null);
  assert.equal(publish(env, message), true);
  assert.equal(publish(env, { ...message, observedAt: "2026-01-02T00:00:00.000Z", models: [] }), true);
  const data = await history();
  assert.deepEqual(data.browser.models, message.models);
  assert.deepEqual(data.browser.days, message.days);
  assert.equal(data.daily[0].weeklyRemainingPercent, 40);
  assert.ok(!JSON.stringify(data).includes(scope));
});

test("expired data never authorizes delegation, even after a successful read", async t => {
  const env = fixture(t);
  const current = await connect(t, env);
  assert.equal((await current.callTool({ name: "get_usage" })).structuredContent.windows.length, 1);
  const expired = { ...env, RESET: "1" };
  await update(current, env, expired);
  const result = await current.callTool({ name: "get_budget" });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.state, "unknown");
  assert.equal((await hook(expired, "agent")).permissionDecision, "deny");
  assert.match((await hook(expired, "prompt")).additionalContext, /unknown/);
});

test("two account changes during one read are re-read on the same connection", async t => {
  const env = fixture(t);
  const client = await connect(t, { ...env, CHANGES: "2" });
  assert.equal((await client.callTool({ name: "get_usage" })).structuredContent.allowed, true);
  assert.equal(await hook(env, "agent"), "");
  const calls = readFileSync(join(env.HOME, "calls"), "utf8").trim().split("\n");
  assert.equal(calls.filter(method => method === "initialize").length, 1);
  assert.equal(calls.filter(method => method === "account/rateLimits/read").length, 3);
});

test("an account switch announced with the identity reply is read under the new account", async t => {
  const env = fixture(t);
  const client = await connect(t, { ...env, SWITCH: "1" });
  await client.callTool({ name: "get_usage" });
  const db = new DatabaseSync(join(env.HOME, ".codex-meter", "usage.sqlite"), { readOnly: true });
  t.after(() => db.close());
  const { snapshot } = db.prepare("SELECT snapshot FROM live_quota").get();
  assert.equal(JSON.parse(snapshot).scope, createHash("sha256").update("other:other").digest("hex"));
  const calls = readFileSync(join(env.HOME, "calls"), "utf8").trim().split("\n");
  assert.equal(calls.filter(method => method === "account/read").length, 2);
});

test("a quota update re-reads in the background and keeps the last reading available", async t => {
  const env = fixture(t);
  const client = await connect(t, env);
  const usage = async () => (await client.callTool({ name: "get_usage" })).structuredContent;
  const first = await usage();
  const reads = () => readFileSync(join(env.HOME, "calls"), "utf8").split("account/rateLimits/read").length - 1;
  const staging = join(env.HOME, "staging");
  writeFileSync(staging, JSON.stringify({ ...env, NOTE: "account/rateLimits/updated", HOLD: "1" }));
  renameSync(staging, join(env.HOME, "next"));
  const deadline = Date.now() + 8000;
  while (reads() < 2) {
    assert.ok(Date.now() < deadline, "App Server did not receive the background read");
    await wait(10);
  }
  // The collector is waiting for the App Server. The previous reading still decides.
  assert.equal(await hook(env, "agent"), "");
  writeFileSync(join(env.HOME, "release"), "");
  while ((await usage()).observedAt === first.observedAt) {
    assert.ok(Date.now() < deadline, "Background read did not land");
    await wait(35);
  }
});

test("delegation resumes only after the backend grants permission again", async t => {
  const env = fixture(t);
  const client = await connect(t, env);
  const decision = async ALLOWED => {
    await update(client, env, { ALLOWED });
    return (await hook(env, "agent")).permissionDecision;
  };
  assert.equal(await decision("false"), "deny");
  assert.equal(await decision(""), "deny");
  assert.match((await hook({ ...env, ALLOWED: "" }, "prompt")).additionalContext, /permission_unverified/);
  await update(client, env, { ALLOWED: "true" });
  assert.equal(await hook(env, "agent"), "");
});

test("quota commands are standalone, local and scoped to the sending session", async t => {
  const env = fixture(t);
  const client = await connect(t, env);
  const priority = async sessionId =>
    (await client.callTool({ name: "get_budget", _meta: { sessionId } })).structuredContent.priority;
  const send = (prompt, extra = {}) => hook(env, "prompt", {
    session_id: "A", hook_event_name: "UserPromptSubmit", prompt, ...extra,
  });
  assert.equal(await priority("A"), false);
  const initial = await send("квота статус");
  assert.equal(initial.decision, "block");
  assert.match(initial.reason, /Контроль дневной квоты — ВКЛ/);
  assert.match(initial.reason, /Остаток на неделю — 40%/);
  assert.match(initial.reason, /Дневной бюджет — 10 п. п./);
  assert.match(initial.reason, /Потрачено — 0 п. п./);
  assert.match(initial.reason, /Остаток бюджета — 10 п. п./);
  assert.match(initial.reason, /Следующий период — /);
  assert.equal(statusLine(initial), "Статус — Работа разрешена");
  assert.deepEqual(await send("  QUOTA  OFF "), { decision: "block", reason: "Daily quota control is off for this session." });
  const status = await send("quota status");
  assert.equal(status.decision, "block");
  assert.match(status.reason, /Daily quota control — OFF/);
  assert.match(status.reason, /Weekly remaining — 40%/);
  assert.match(status.reason, /Daily budget — 10 pp/);
  assert.match(status.reason, /Spent — 0 pp/);
  assert.match(status.reason, /Budget remaining — 10 pp/);
  assert.match(status.reason, /Next budget period — /);
  assert.equal(statusLine(status), "Status — Work allowed");
  assert.match((await send("quota status", { session_id: "B" })).reason, /control — ON/);
  for (const prompt of ["explain quota on", "quota on please", "quota вкл", "квота status",
    "priority on", "priority off", "приоритет вкл", "приоритет выкл"]) {
    assert.equal((await send(prompt)).hookEventName, "UserPromptSubmit");
  }
  await send("quota on", { agent_id: "subagent" });
  assert.equal(await priority("A"), true);
  assert.equal(await priority("B"), false);
  assert.match((await send("продолжай")).additionalContext, /Daily quota control is off for this session\. Usage still counts\./);
  await send("квота вкл");
  assert.equal(await priority("A"), false);
  await send("квота выкл");
  // Without a session no command acts. The reply names the problem and the stored rows stay as they were.
  const stored = () => {
    const db = new DatabaseSync(join(env.HOME, ".codex-meter", "usage.sqlite"), { readOnly: true });
    try { return db.prepare("SELECT session, scope FROM session_priority ORDER BY session").all(); }
    finally { db.close(); }
  };
  const rows = stored();
  assert.deepEqual(rows.map(row => row.session), ["A"]);
  for (const [prompt, reason] of [
    ["квота выкл", "Не удалось определить сессию."], ["квота вкл", "Не удалось определить сессию."],
    ["квота статус", "Не удалось определить сессию."], ["quota status", "Could not identify the session."],
    ["quota on", "Could not identify the session."], ["quota off", "Could not identify the session."],
  ]) {
    assert.deepEqual(await send(prompt, { session_id: "" }), { decision: "block", reason });
    assert.deepEqual(await send(prompt, { session_id: undefined }), { decision: "block", reason });
  }
  assert.deepEqual(stored(), rows);
  assert.equal(await priority("A"), true);
  assert.equal(await priority("B"), false);
  assert.deepEqual(await send("quota on"), { decision: "block", reason: "Daily quota control is on for this session." });
  assert.equal(await priority("A"), false);
  assert.deepEqual(await send("квота выкл", { session_id: "" }), { decision: "block", reason: "Не удалось определить сессию." });
  assert.deepEqual(stored(), []);

  // An older reading with more left is what makes the pace visible.
  const db = new DatabaseSync(join(env.HOME, ".codex-meter", "usage.sqlite"));
  t.after(() => db.close());
  db.exec("PRAGMA busy_timeout=2000");
  const { scope: account, until } = db.prepare("SELECT scope, until FROM samples ORDER BY at LIMIT 1").get();
  db.prepare("INSERT INTO samples VALUES (?, ?, ?, ?)").run(account, Date.now() - 7_200_000, until, 40);
  // Every status state is named in the language of its command.
  for (const [change, ru, en] of [
    [{ ALLOWED: "" }, "Доступность квоты не подтверждена", "Quota availability unconfirmed"],
    [{ USED: "65" }, "Расход опережает план", "Ahead of pace"],
    [{ USED: "100" }, "Пауза по лимиту аккаунта", "Paused by account limit"],
    [{ ALLOWED: "false" }, "Пауза по лимиту аккаунта", "Paused by account limit"],
    [{ USED: "75" }, "Пауза по дневному бюджету", "Paused by daily budget"],
  ]) {
    await update(client, env, change);
    assert.equal(statusLine(await send("квота статус")), "Статус — " + ru);
    assert.equal(statusLine(await send("quota status")), "Status — " + en);
  }
  await send("квота выкл");
  assert.equal(statusLine(await send("квота статус")), "Статус — Бюджет исчерпан, перерасход разрешён");
  assert.equal(statusLine(await send("quota status")), "Status — Budget spent, overrun allowed");
  assert.match((await send("продолжай")).additionalContext, /Warn the user about the daily overrun\. Daily quota control is off for this session\. Usage still counts\./);
});

test("priority is an explicit per-session switch that survives ordinary turns", async t => {
  const env = fixture(t);
  // Codex CLI 0.178.0 builds tools/call metadata in codex-rs/core/src/mcp_tool_call.rs:
  // build_mcp_tool_call_request_meta adds callId, with_mcp_tool_call_ids_meta adds threadId and sessionId.
  const meta = sessionId => ({ _meta: { callId: "call-1", threadId: "thread-A", ...(sessionId && { sessionId }) } });
  const a = { session_id: "A" };
  const b = { session_id: "B" };
  const request = { ...a, hook_event_name: "UserPromptSubmit", prompt: "квота выкл" };
  const spent = { ...env, USED: "75" };
  const client = await connect(t, env);
  const check = async (params, args) =>
    (await client.callTool({ name: "get_budget", arguments: args, ...params })).structuredContent;
  await check(meta("A"));
  assert.deepEqual(await hook(env, "prompt", request), { decision: "block", reason: "Контроль дневной квоты выключен для этой сессии." });
  await update(client, env, spent);
  const active = await check(meta("A"));
  assert.equal(active.priority, true);
  assert.equal(active.canProceed, true);
  assert.equal(active.overBudget, true);
  assert.equal(active.reason, "daily_budget");
  assert.equal(active.remainingPoints, 0);
  const status = (session, prompt = "квота статус") => hook(env, "prompt", { ...request, ...session, prompt });
  assert.match((await status(a)).reason, /Бюджет исчерпан, перерасход разрешён/);
  assert.match((await status(b)).reason, /Пауза по дневному бюджету/);
  // The collector takes the first observation, shared by every session.
  const shared = await check(meta());
  assert.equal(shared.spentPoints, 15);
  assert.equal(shared.state, "paused");
  // The tool cannot decide the daily budget for a session the client did not name. The hook decides.
  assert.equal(shared.canProceed, null);
  assert.equal(shared.priority, null);
  // Only sessionId selects the session. Arguments and threadId cannot.
  assert.equal((await check(meta("A"), { session_id: "B", priority: true })).canProceed, true);
  assert.equal((await check(meta("B"), { session_id: "A" })).canProceed, false);
  assert.equal((await check(meta(), { session_id: "A" })).priority, null);
  assert.equal((await check({ _meta: { callId: "call-1", threadId: "A" } })).priority, null);

  // Only the user's own message switches priority. A subagent cannot enable it for its session.
  await hook(spent, "prompt", { ...request, ...b, agent_id: "subagent" });
  assert.equal((await check(meta("B"))).priority, false);
  const next = await hook(spent, "prompt", { ...request, turn_id: "two", prompt: "продолжай" });
  assert.match(next.additionalContext, /daily overrun/);
  assert.equal(await hook(spent, "agent", a), "");
  assert.equal((await hook(spent, "agent", b)).permissionDecision, "deny");
  // Session priority never overrides an exhausted account, a spent day or an unconfirmed permission.
  for (const [change, ru, en] of [
    [{ USED: "100" }, "Пауза по лимиту аккаунта", "Paused by account limit"],
    [{ ALLOWED: "false" }, "Пауза по лимиту аккаунта", "Paused by account limit"],
    [{ ALLOWED: "" }, "Пауза по дневному бюджету", "Paused by daily budget"],
  ]) {
    await update(client, env, { ...spent, ...change });
    assert.equal((await hook(env, "agent", a)).permissionDecision, "deny");
    assert.equal(statusLine(await status(a)), "Статус — " + ru);
    assert.equal(statusLine(await status(a, "quota status")), "Status — " + en);
  }
  await update(client, env, { ...spent, ACCOUNT: "other" });
  assert.equal((await check(meta("A"))).priority, false);
  await update(client, env, spent);
  await hook(spent, "prompt", { ...request, prompt: "объясни квота вкл" });
  assert.equal((await check(meta("A"))).priority, true);
  await update(client, env, { RESET: "1" });
  assert.equal((await hook(env, "agent", a)).permissionDecision, "deny");
  assert.deepEqual(await status(a), { decision: "block", reason: "Нет свежих данных о квоте." });
  const off = await hook({ ...spent, RESET: "1" }, "prompt", { ...request, prompt: "КВОТА ВКЛ" });
  assert.equal(off.reason, "Контроль дневной квоты включён для этой сессии.");
  assert.equal((await hook(env, "prompt", { ...request, prompt: "quota status" })).reason, "No fresh quota data available.");
  assert.deepEqual(await hook(env, "prompt", { ...request, prompt: "quota off" }), { decision: "block", reason: "Could not change quota control. Check your Codex connection and local storage." });
  await client.close();
  writeFileSync(join(env.HOME, "next"), JSON.stringify(spent));
  const resumed = await connect(t, env);
  const after = await resumed.callTool({ name: "get_budget", ...meta("A") });
  assert.equal(after.structuredContent.priority, false);
  assert.equal(after.structuredContent.canProceed, false);
  await hook(spent, "prompt", { ...request, prompt: "[приоритет] finish" });
  assert.equal((await resumed.callTool({ name: "get_budget", ...meta("A") })).structuredContent.priority, false);
});

test("ten MCP sessions share one App Server and take over after the owner exits", async t => {
  const env = fixture(t);
  const event = { session_id: "A" };
  assert.match((await hook(env, "prompt", event)).additionalContext, /unknown/);
  assert.equal((await hook(env, "agent", event)).permissionDecision, "deny");
  // Priority needs a shared reading. An attempt without one stores nothing.
  const enable = { ...event, hook_event_name: "UserPromptSubmit", prompt: "квота выкл" };
  assert.deepEqual(await hook(env, "prompt", enable), { decision: "block", reason: "Не удалось изменить контроль квоты. Проверьте подключение к Codex и локальное хранилище." });
  const owner = await connect(t, env);
  const read = async client => (await client.callTool({ name: "get_usage" })).structuredContent;
  const first = await read(owner);
  assert.ok(first.observedAt);
  assert.equal((await owner.callTool({ name: "get_budget", _meta: { sessionId: "A" } })).structuredContent.priority, false);
  const clients = await Promise.all(Array.from({ length: 9 }, () => connect(t, env)));
  const snapshots = await Promise.all(clients.map(read));
  assert.ok(snapshots.every(row => row.observedAt === first.observedAt));
  assert.equal(await hook(env, "agent", event), "");
  const calls = () => readFileSync(join(env.HOME, "calls"), "utf8").trim().split("\n");
  assert.deepEqual(calls(), ["initialize", "initialized", "account/read", "account/rateLimits/read"]);
  await owner.close();
  const next = await read(clients[0]);
  assert.ok(next.observedAt > first.observedAt);
  assert.equal(calls().filter(method => method === "initialize").length, 2);
});
