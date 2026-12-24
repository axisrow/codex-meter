import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { endianness, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { connect as openSocket, createServer } from "node:net";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { createCodexClient, normalizeUsage, READ_TIMEOUT } from "../codex.js";
import { startCollector } from "../collector.js";
import { handleHook, listenHook } from "../hook.js";
import { open, profileKey, query, record } from "../store.js";

const root = join(import.meta.dirname, "..");
const scope = createHash("sha256").update("workspace:user").digest("hex");

function fixture(t) {
  const reset = Math.floor(Date.now() / 1000) + 4 * 86400;
  const HOME = mkdtempSync(join(tmpdir(), "quota-test-"));
  t.after(() => rmSync(HOME, { recursive: true, force: true }));
  const executable = join(HOME, "codex");
  writeFileSync(executable, `#!/usr/bin/env node
const { appendFileSync, readFileSync, unlinkSync, existsSync } = require("node:fs");
const HOME = ${JSON.stringify(HOME)};
let reading = existsSync(HOME + "/current") ? JSON.parse(readFileSync(HOME + "/current", "utf8")) : process.env;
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
    if (reading.OFFLINE) {
      console.log(JSON.stringify({id, error:{code:-32603, message:"Timed out hidden-account-value"}}));
      return;
    }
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
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["server.js"], cwd: root, env }));
  t.after(() => client.close());
  return client;
}

// The service files of a profile and a launcher for its daemon. settings and auth replace
// service.json and headers.json.
async function serviceFiles(env, { settings, auth } = {}) {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  probe.close();
  const url = new URL("http://127.0.0.1:" + port + "/mcp");
  const headers = { Authorization: "Bearer " + randomBytes(32).toString("hex") };
  const dir = join(env.HOME, ".codex-meter", "service");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "profile"), env.CODEX_HOME + "\n");
  writeFileSync(join(dir, "service.json"), JSON.stringify(settings ?? { port, codex: join(env.HOME, "codex"), env }));
  writeFileSync(join(dir, "headers.json"), JSON.stringify(auth ?? headers));
  const launch = () => spawn(process.execPath, [join(root, "server.js"), "--http"], {
    env: { HOME: env.HOME }, stdio: ["ignore", "ignore", "pipe"],
  });
  return { dir, headers, launch, url };
}

// A running local service. prepare runs after its files are written and before it starts.
async function service(t, env, overrides = {}, prepare) {
  const files = await serviceFiles(env, overrides);
  await prepare?.(files);
  const daemon = files.launch();
  t.after(async () => { if (daemon.kill()) await once(daemon, "exit"); });
  const deadline = Date.now() + 20_000;
  while (!await fetch(files.url).catch(() => null)) {
    assert.ok(Date.now() < deadline && daemon.exitCode === null, "Meter did not start");
    await wait(20);
  }
  async function connectClient() {
    const client = new Client({ name: "test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(files.url, { requestInit: { headers: files.headers } }));
    t.after(() => client.close());
    return client;
  }
  return { ...files, connectClient, daemon };
}

// Only the fake App Server changes state. Neither hooks nor tool requests carry usage.
async function update(client, env, change) {
  const usage = () => client.callTool({ name: "get_usage" });
  const previous = (await usage()).structuredContent.observedAt;
  const staging = join(env.HOME, "staging");
  writeFileSync(staging, JSON.stringify({ ...env, ...change }));
  // Reconnecting must not magically recover the simulated network or expired window.
  writeFileSync(join(env.HOME, "current"), JSON.stringify({ ...env, ...change }));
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

// The hook command of hooks.json with its exit status and output.
function hookCommand(env, kind, input) {
  const { hooks } = JSON.parse(readFileSync(join(root, "hooks/hooks.json")));
  const group = kind === "agent" ? hooks.PreToolUse[0] : hooks.UserPromptSubmit[0];
  const child = spawnSync("sh", ["-c", group.hooks[0].command], {
    env: { ...env, PLUGIN_ROOT: root }, input: JSON.stringify(input), encoding: "utf8",
  });
  return { status: child.status, stdout: child.stdout };
}

// A child that listens on a Unix socket and exits without closing it leaves the file behind,
// the way a service does when it stops.
function leaveSocket(path) {
  spawnSync(process.execPath, ["-e",
    "require('node:net').createServer().listen(process.argv[1], () => process.exit(0))", path]);
}

// One request over a hook socket, and everything that comes back.
function ask(path, input) {
  return new Promise(resolve => {
    const socket = openSocket(path);
    let output = "";
    socket.on("data", chunk => { output += chunk; });
    socket.on("error", () => {});
    socket.on("close", () => resolve(output));
    socket.end(input);
  });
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

// The store of a profile in its own HOME. No collector or service is attached to it.
function store(t) {
  const HOME = mkdtempSync(join(tmpdir(), "quota-store-"));
  const previous = process.env.HOME;
  process.env.HOME = HOME;
  const db = open();
  // The one row a collector creates at its first start.
  db.prepare("INSERT INTO quota_state(profile, status) VALUES (?, 'stopped')").run(profileKey());
  db.close();
  t.after(() => { process.env.HOME = previous; rmSync(HOME, { recursive: true, force: true }); });
  const write = (sql, ...args) => {
    const db = open();
    try { return db.prepare(sql).run(...args); } finally { db.close(); }
  };
  return {
    HOME, file: join(HOME, ".codex-meter", "usage.sqlite"),
    send: prompt => handleHook("prompt", { session_id: "A", hook_event_name: "UserPromptSubmit", prompt }),
    write,
  };
}

// The shape the collector stores: one weekly window observed the given number of seconds ago.
const reading = seconds => JSON.stringify(normalizeUsage("user", {
  accountId: "workspace", ordinaryUsageAllowed: true,
  rateLimits: { primary: { usedPercent: 60, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 4 * 86400 } },
}, Date.now() - seconds * 1000));

test("MCP advertises only reads and shares the same budget with concurrent hooks", async t => {
  const env = fixture(t);
  const { connectClient } = await service(t, env);
  const client = await connectClient();
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(t => t.name).sort(), ["get_budget", "get_usage", "get_usage_history"]);
  assert.ok(tools.every(t => t.annotations.readOnlyHint && !t.annotations.destructiveHint));
  const first = (await client.callTool({ name: "get_budget" })).structuredContent;
  assert.equal(first.state, "normal");
  assert.equal(first.allowancePoints, 10);
  const depleted = { ...env, USED: "72" };
  await update(client, env, depleted);
  const [prompt, agent, second] = await Promise.all([
    hook(depleted, "prompt"), hook(depleted, "agent"), connectClient(),
  ]);
  assert.match(prompt.additionalContext, /paused/);
  assert.equal(agent.permissionDecision, "deny");
  assert.equal((await second.callTool({ name: "get_budget" })).structuredContent.spentPoints, 12);
  const { daily } = (await second.callTool({ name: "get_usage_history" })).structuredContent;
  assert.equal(daily[0].weeklyRemainingPercent, 28);
  if (daily[0].date === first.observedAt.slice(0, 10)) assert.equal(daily[0].observedSpentPoints, 12);
  await update(client, env, { ...depleted, RESET: String(Number(env.RESET) + 3) });
  assert.equal((await hook(env, "agent")).permissionDecision, "deny");
  await update(client, env, { ACCOUNT: "other" });
  assert.equal(await hook(env, "agent"), "");
  await update(client, env, { USED: "0", RESET: String(Number(env.RESET) + 86400) });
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

test("expired data warns without granting or denying a budget", async t => {
  const env = fixture(t);
  const current = await connect(t, env);
  assert.equal((await current.callTool({ name: "get_usage" })).structuredContent.windows.length, 1);
  const expired = { ...env, RESET: "1" };
  await update(current, env, expired);
  const result = await current.callTool({ name: "get_budget" });
  assert.ok(!result.isError);
  assert.equal(result.structuredContent.state, "unknown");
  assert.equal(result.structuredContent.canProceed, null);
  assert.equal(result.structuredContent.reason, "invalid_reply");
  assert.ok(result.structuredContent.retryAt);
  assert.match((await hook(expired, "agent")).additionalContext, /Continue/);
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
  const { snapshot } = db.prepare("SELECT snapshot FROM quota_state").get();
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

test("a confirmed account block denies delegation, an inconclusive reading warns", async t => {
  const env = fixture(t);
  const client = await connect(t, env);
  const decision = async ALLOWED => {
    await update(client, env, { ALLOWED });
    return (await hook(env, "agent")).permissionDecision;
  };
  assert.equal(await decision("false"), "deny");
  assert.equal(await decision(""), undefined);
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
  assert.match(initial.reason, /Контроль темпа — ВКЛ/);
  assert.match(initial.reason, /Остаток на неделю — 40%/);
  assert.match(initial.reason, /Дневной бюджет — 10 п. п./);
  assert.match(initial.reason, /Потрачено — 0 п. п./);
  assert.match(initial.reason, /Остаток бюджета — 10 п. п./);
  assert.match(initial.reason, /Следующий период — /);
  assert.equal(statusLine(initial), "Статус — Работа разрешена");
  assert.deepEqual(await send("  QUOTA  OFF "), { decision: "block", reason: "Pace control is off for this session." });
  const status = await send("quota status");
  assert.equal(status.decision, "block");
  assert.match(status.reason, /Pace control — OFF/);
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
  assert.match((await send("продолжай")).additionalContext, /Pace control is off for this session\. Usage still counts\./);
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
  assert.deepEqual(await send("quota on"), { decision: "block", reason: "Pace control is on for this session." });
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
    [{ ALLOWED: "" }, "Работа без контроля бюджета", "Working without budget checks"],
    [{ USED: "62" }, "Расход опережает план", "Ahead of pace"],
    [{ USED: "100" }, "Пауза по лимиту аккаунта", "Paused by account limit"],
    [{ ALLOWED: "false" }, "Пауза по лимиту аккаунта", "Paused by account limit"],
    [{ USED: "75" }, "Пауза по недельному темпу", "Paused by weekly pace"],
  ]) {
    await update(client, env, change);
    assert.equal(statusLine(await send("квота статус")), "Статус — " + ru);
    assert.equal(statusLine(await send("quota status")), "Status — " + en);
  }
  await send("квота выкл");
  assert.equal(statusLine(await send("квота статус")), "Статус — Допуск исчерпан, перерасход разрешён");
  assert.equal(statusLine(await send("quota status")), "Status — Pace limit reached, overrun allowed");
  assert.match((await send("продолжай")).additionalContext, /Warn the user about the pace overrun\. Pace control is off for this session\. Usage still counts\./);
});

test("numeric quota commands set a session and account specific weekly margin", async t => {
  const env = fixture(t);
  let client = await connect(t, env);
  const check = async (sessionId, args) =>
    (await client.callTool({ name: "get_budget", _meta: { sessionId }, arguments: args })).structuredContent;
  const send = (prompt, extra) => hook(env, "prompt", {
    session_id: "A", hook_event_name: "UserPromptSubmit", prompt, ...extra,
  });
  const initial = await check("A");
  assert.equal(initial.paceLimitPoints, 20);
  assert.equal(initial.canProceed, true);
  assert.match((await send("квота 1")).reason, /−1 п\. п\./);
  assert.equal((await check("A", { paceLimitPoints: 100 })).canProceed, false);
  assert.equal((await hook(env, "agent", { session_id: "A" })).permissionDecision, "deny");
  assert.equal((await check("B")).paceLimitPoints, 20);
  assert.equal(await hook(env, "agent", { session_id: "B" }), "");
  const ru = (await send("квота статус")).reason;
  assert.match(ru, /По графику — /);
  assert.match(ru, /Отклонение -/);
  assert.match(ru, /Допуск — 1 п. п./);
  assert.match(ru, /Пауза при остатке /);
  assert.match(ru, /квота N/);
  for (const invalid of ["квота 0", "квота 101", "quota -1", "quota 1.5", "квота 2,5"]) {
    assert.match((await send(invalid)).reason, /1.*100/);
  }
  await send("explain quota 100");
  await send("quota 100", { agent_id: "subagent" });
  await send("quota 100", { session_id: "" });
  assert.equal((await check("A")).paceLimitPoints, 1);
  await send("quota off");
  assert.equal((await check("A")).canProceed, true);
  await send("quota on");
  assert.equal((await check("A")).canProceed, false);
  await send("quota off");
  assert.match((await send("  QUOTA  100  ")).reason, /−100 pp/);
  const active = await check("A");
  assert.equal(active.priority, false);
  assert.equal(active.canProceed, true);
  assert.equal(active.pauseAtPercent, 0);
  assert.match((await send("quota status")).reason, /Tolerance — 100 pp/);
  await client.close();
  client = await connect(t, env);
  assert.equal((await check("A")).paceLimitPoints, 100);
  await update(client, env, { ACCOUNT: "other" });
  assert.equal((await check("A")).paceLimitPoints, 20);
  await update(client, env, { USED: "100" });
  assert.equal((await check("A")).reason, "account_limit");
  assert.equal((await check("A")).canProceed, false);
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
  assert.deepEqual(await hook(env, "prompt", request), { decision: "block", reason: "Контроль темпа выключен для этой сессии." });
  await update(client, env, spent);
  const active = await check(meta("A"));
  assert.equal(active.priority, true);
  assert.equal(active.canProceed, true);
  assert.equal(active.overBudget, true);
  assert.equal(active.reason, "pace_limit");
  assert.equal(active.remainingPoints, 0);
  const status = (session, prompt = "квота статус") => hook(env, "prompt", { ...request, ...session, prompt });
  assert.match((await status(a)).reason, /Допуск исчерпан, перерасход разрешён/);
  assert.match((await status(b)).reason, /Пауза по недельному темпу/);
  // The collector takes the first observation, shared by every session.
  const shared = await check(meta());
  assert.equal(shared.spentPoints, 15);
  assert.equal(shared.state, "paused");
  // The tool cannot decide the pace exception for a session the client did not name. The hook decides.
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
  assert.match(next.additionalContext, /pace overrun/);
  assert.equal(await hook(spent, "agent", a), "");
  assert.equal((await hook(spent, "agent", b)).permissionDecision, "deny");
  // Session priority never overrides a confirmed account block.
  for (const [change, ru, en] of [
    [{ USED: "100" }, "Пауза по лимиту аккаунта", "Paused by account limit"],
    [{ ALLOWED: "false" }, "Пауза по лимиту аккаунта", "Paused by account limit"],
  ]) {
    await update(client, env, { ...spent, ...change });
    assert.equal((await hook(env, "agent", a)).permissionDecision, "deny");
    assert.equal(statusLine(await status(a)), "Статус — " + ru);
    assert.equal(statusLine(await status(a, "quota status")), "Status — " + en);
  }
  await update(client, env, { ...spent, ALLOWED: "" });
  assert.match((await hook(env, "agent", a)).additionalContext, /permission_unverified/);
  assert.equal((await hook(env, "agent", b)).permissionDecision, "deny");
  await update(client, env, { ...spent, ACCOUNT: "other" });
  assert.equal((await check(meta("A"))).priority, false);
  await update(client, env, spent);
  await hook(spent, "prompt", { ...request, prompt: "объясни квота вкл" });
  assert.equal((await check(meta("A"))).priority, true);
  await update(client, env, { RESET: "1" });
  assert.match((await hook(env, "agent", a)).additionalContext, /Continue/);
  assert.match((await status(a)).reason, /Неполные данные Codex/);
  const off = await hook({ ...spent, RESET: "1" }, "prompt", { ...request, prompt: "КВОТА ВКЛ" });
  assert.equal(off.reason, "Контроль темпа включён для этой сессии.");
  assert.match((await hook(env, "prompt", { ...request, prompt: "quota status" })).reason, /control — ON/);
  assert.match((await hook(env, "prompt", { ...request, prompt: "quota off" })).reason, /Control unchanged/);
  await client.close();
  writeFileSync(join(env.HOME, "current"), JSON.stringify(spent));
  const resumed = await connect(t, env);
  const after = await resumed.callTool({ name: "get_budget", ...meta("A") });
  assert.equal(after.structuredContent.priority, false);
  assert.equal(after.structuredContent.canProceed, false);
  await hook(spent, "prompt", { ...request, prompt: "[приоритет] finish" });
  assert.equal((await resumed.callTool({ name: "get_budget", ...meta("A") })).structuredContent.priority, false);
});

test("ten HTTP clients share one Meter and App Server, including after the first client disconnects", async t => {
  const env = fixture(t);
  const event = { session_id: "A", hook_event_name: "UserPromptSubmit" };
  const prompt = (prompt) => hook(env, "prompt", { ...event, prompt });
  const initial = await prompt("hello");
  assert.match(initial.additionalContext, /unknown/);
  assert.doesNotMatch(initial.additionalContext, /codex-quota|Pause/);
  assert.match((await hook(env, "agent", event)).additionalContext, /Continue/);
  assert.match((await prompt("квота выкл")).reason, /Контроль не изменён/);
  assert.match((await prompt("квота статус")).reason, /Пока нет измерений/);
  const { connectClient, launch, url, headers } = await service(t, env);
  assert.equal((await fetch(url)).status, 401);
  const extraStdio = spawn(process.execPath, [join(root, "server.js")], { env, stdio: "ignore" });
  assert.notEqual((await once(extraStdio, "exit"))[0], 0);
  assert.equal((await fetch(url, { headers: { Authorization: "Bearer " + "X".repeat(64) } })).status, 401);
  assert.equal((await fetch(url, { headers: { ...headers, Origin: "https://example.com" } })).status, 403);
  const { request } = await import("node:http");
  const wrongHost = request(url, { headers: { ...headers, Host: "example.com" } });
  wrongHost.end();
  const [rejected] = await once(wrongHost, "response");
  rejected.resume();
  assert.equal(rejected.statusCode, 403);
  const clients = await Promise.all(Array.from({ length: 10 }, connectClient));
  const read = async client => (await client.callTool({ name: "get_usage" })).structuredContent;
  const snapshots = await Promise.all(clients.map(read));
  const [first] = snapshots;
  assert.ok(first.observedAt);
  assert.ok(snapshots.every(row => row.observedAt === first.observedAt));
  assert.equal(await hook(env, "agent", event), "");
  await prompt("quota off");
  const check = async (client, sessionId) =>
    (await client.callTool({ name: "get_budget", _meta: { sessionId } })).structuredContent.priority;
  assert.equal(await check(clients[0], "A"), true);
  assert.equal(await check(clients[1], "B"), false);
  const other = { ...env, CODEX_HOME: join(env.HOME, "unrelated-profile") };
  const outside = await hook(other, "prompt", { ...event, prompt: "quota status" });
  assert.doesNotMatch(outside.reason, /Weekly remaining|control — OFF/);
  await clients[0].close();
  assert.equal((await read(clients[1])).observedAt, first.observedAt);
  const duplicate = launch();
  assert.notEqual((await once(duplicate, "exit"))[0], 0);
  assert.deepEqual(readFileSync(join(env.HOME, "calls"), "utf8").trim().split("\n"),
    ["initialize", "initialized", "account/read", "account/rateLimits/read"]);
  assert.equal((await read(clients[1])).observedAt, first.observedAt);
});

test("an account timeout reveals no RPC details and only status displays the last reading", async t => {
  const env = fixture(t);
  const client = await connect(t, env);
  const failed = await update(client, env, { OFFLINE: "1", NOTE: "account/rateLimits/updated" });
  assert.equal(failed.structuredContent.reason, "account_timeout");
  assert.ok(failed.structuredContent.retryAt);
  assert.equal(failed.structuredContent.canProceed, null);
  assert.doesNotMatch(JSON.stringify(failed), /hidden-account-value/);
  const status = prompt => hook(env, "prompt", { hook_event_name: "UserPromptSubmit", session_id: "A", prompt });
  const [ru, en] = await Promise.all([status("квота статус"), status("quota status")]);
  assert.match(ru.reason, /Остаток на неделю — 40%/);
  assert.match(ru.reason, /Последние данные получены/);
  assert.match(ru.reason, /проверке аккаунта/);
  assert.match(ru.reason, /Повторное подключение/);
  assert.match(en.reason, /Weekly remaining — 40%/);
  assert.match(en.reason, /Last reading/);
  assert.match(en.reason, /account check timed out/);
  assert.match(en.reason, /Retry in/);
  assert.doesNotMatch(ru.reason + en.reason, /hidden-account-value|Work allowed|Работа разрешена/);
});

test("a hung App Server is killed and the next read starts a new child", async t => {
  const env = fixture(t);
  const executable = join(env.HOME, "codex");
  const fake = readFileSync(executable, "utf8");
  writeFileSync(executable, "#!/usr/bin/env node\nsetInterval(() => {}, 60000);\n");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const client = createCodexClient(undefined, executable);
  t.after(() => client.close());
  const hung = client.read();
  t.mock.timers.tick(READ_TIMEOUT);
  await assert.rejects(hung, /start_timeout/);
  writeFileSync(join(env.HOME, "current"), JSON.stringify(env));
  writeFileSync(executable, fake);
  assert.equal((await client.read()).usage.windows[0].remainingPercent, 40);
});

test("status names every warning in the language of the command", t => {
  const { send, write } = store(t);
  const state = (status, snapshot = null) =>
    write("UPDATE quota_state SET status=?, snapshot=?, retry_at=NULL", status, snapshot);
  for (const [reason, ru, en] of [
    ["not_started", "Пока нет измерений.", "No readings yet."],
    ["loading", "Подключение к Codex.", "Connecting to Codex."],
    ["stopped", "Сборщик остановлен.", "Collector stopped."],
    ["stale", "Данные устарели.", "Reading expired."],
    ["storage", "Хранилище недоступно.", "Local storage unavailable."],
    ["codex_missing", "Codex CLI не найден.", "Codex CLI not found."],
    ["sign_in", "Войдите в Codex.", "Sign in to Codex."],
    ["account_timeout", "Codex не ответил при проверке аккаунта.", "Codex account check timed out."],
    ["quota_timeout", "Codex не ответил при запросе лимитов.", "Codex quota check timed out."],
    ["start_timeout", "Превышено время запуска Codex.", "Codex startup timed out."],
    ["account_failed", "Не удалось проверить аккаунт.", "Account check failed."],
    ["quota_failed", "Не удалось прочитать лимиты.", "Quota check failed."],
    ["invalid_reply", "Неполные данные Codex.", "Incomplete Codex response."],
    ["disconnected", "Соединение с Codex прервано.", "Codex disconnected."],
    ["no_weekly_data", "Недельный лимит неизвестен.", "Weekly limit unknown."],
    ["permission_unverified", "Доступность квоты не подтверждена.", "Quota availability unconfirmed."],
    // A reason written by a newer collector.
    ["newer_reason", "Codex недоступен.", "Codex unavailable."],
  ]) {
    state(reason);
    assert.deepEqual(send("квота статус"), { decision: "block",
      reason: "Контроль темпа — ВКЛ\n⚠ " + ru + "\nСтатус — Работа без контроля бюджета" }, reason);
    assert.deepEqual(send("quota status"), { decision: "block",
      reason: "Pace control — ON\n⚠ " + en + "\nStatus — Working without budget checks" }, reason);
    // Only a fresh reading of its account can release control. Enforcing it again works offline.
    assert.deepEqual(send("квота выкл"), { decision: "block",
      reason: "Контроль не изменён. Нет свежих данных аккаунта. Пока Meter недоступен, работа продолжается." }, reason);
    assert.deepEqual(send("quota off"), { decision: "block",
      reason: "Control unchanged. No fresh account data. Work continues while Meter is unavailable." }, reason);
    assert.deepEqual(send("квота вкл"), { decision: "block",
      reason: "Контроль темпа включён для этой сессии." }, reason);
    assert.deepEqual(send("quota on"), { decision: "block",
      reason: "Pace control is on for this session." }, reason);
  }
  // A stored preference cannot be confirmed without a reading of its account.
  state("sign_in");
  write("INSERT INTO session_priority VALUES ('A', 'scope')");
  assert.equal(send("квота статус").reason,
    "Контроль темпа — неизвестно\n⚠ Войдите в Codex.\nСтатус — Работа без контроля бюджета");
  assert.equal(send("quota status").reason,
    "Pace control — unknown\n⚠ Sign in to Codex.\nStatus — Working without budget checks");
});

test("a broken store fails with an exact reply for status and the control commands", t => {
  const { file, send } = store(t);
  writeFileSync(file, "not a database. ".repeat(512));
  assert.deepEqual(send("квота статус"), { decision: "block",
    reason: "Контроль темпа — неизвестно\n⚠ Хранилище недоступно.\nСтатус — Работа без контроля бюджета" });
  assert.deepEqual(send("quota status"), { decision: "block",
    reason: "Pace control — unknown\n⚠ Local storage unavailable.\nStatus — Working without budget checks" });
  for (const [prompt, reason] of [
    ["квота вкл", "Контроль не изменён. Проверьте локальное хранилище."],
    ["квота выкл", "Контроль не изменён. Проверьте локальное хранилище."],
    ["quota on", "Control unchanged. Check local storage."],
    ["quota off", "Control unchanged. Check local storage."],
  ]) assert.deepEqual(send(prompt), { decision: "block", reason }, prompt);
});

test("status gives the age of the previous reading in seconds or minutes", t => {
  const { send, write } = store(t);
  // Control was released for this session while the account was known.
  write("INSERT INTO session_priority VALUES ('A', ?)", JSON.parse(reading(0)).scope);
  const show = (status, snapshot) => {
    write("UPDATE quota_state SET status=?, snapshot=?, retry_at=NULL", status, snapshot);
    return [send("квота статус"), send("quota status")].map(reply => reply.reason.split("\n"));
  };
  const tail = (lines, control, age, warning, status) => {
    assert.equal(lines[0], control);
    assert.equal(lines.at(-3), age);
    assert.equal(lines.at(-2), warning);
    assert.equal(lines.at(-1), status);
  };
  const [seconds, secondsEn] = show("account_timeout", reading(30));
  assert.match(seconds.at(-3), /^Последние данные получены 3\d с назад\.$/);
  assert.match(secondsEn.at(-3), /^Last reading 3\ds ago\.$/);
  tail(seconds, "Контроль темпа — ВЫКЛ", seconds.at(-3), "⚠ Codex не ответил при проверке аккаунта.",
    "Статус — Работа без контроля бюджета");
  tail(secondsEn, "Pace control — OFF", secondsEn.at(-3), "⚠ Codex account check timed out.",
    "Status — Working without budget checks");
  // A minute is the first age that is no longer given in seconds.
  const [minute, minuteEn] = show("account_timeout", reading(60));
  assert.equal(minute.at(-3), "Последние данные получены 1 мин назад.");
  assert.equal(minuteEn.at(-3), "Last reading 1m ago.");
  // A reading older than 90 seconds expires while the collector still reports it ready.
  const [expired, expiredEn] = show("ready", reading(3600));
  tail(expired, "Контроль темпа — ВЫКЛ", "Последние данные получены 60 мин назад.", "⚠ Данные устарели.",
    "Статус — Работа без контроля бюджета");
  tail(expiredEn, "Pace control — OFF", "Last reading 60m ago.", "⚠ Reading expired.",
    "Status — Working without budget checks");
});

// A test of processes and sockets must fail, not hang the suite, when a platform behaves differently.
const bounded = { timeout: 30_000 };

test("the client names each Codex failure, and only a signed-out account hides the last reading", bounded, async t => {
  const HOME = mkdtempSync(join(tmpdir(), "quota-client-"));
  const previous = process.env.HOME;
  process.env.HOME = HOME;
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  // One fake App Server for every failure. Its mode file selects the answer to the next read.
  writeFileSync(join(HOME, "mode"), "ok");
  writeFileSync(join(HOME, "codex"), `#!/usr/bin/env node
const { appendFileSync, readFileSync } = require("node:fs");
const HOME = ${JSON.stringify(HOME)};
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method } = JSON.parse(line);
  if (method === "initialized") return;
  appendFileSync(HOME + "/calls", method + "\\n");
  const stage = { initialize: "start", "account/read": "account", "account/rateLimits/read": "quota" }[method];
  const mode = readFileSync(HOME + "/mode", "utf8").trim();
  let result = {};
  if (stage === "account") {
    if (mode === "account_failed") return console.log(JSON.stringify({ id, error: { code: -32603, message: "private detail" } }));
    result = { account: mode === "sign_in" ? null : { type: "chatgpt" }, userId: "user" };
  } else if (stage === "quota") {
    if (mode === "quota_failed") return console.log(JSON.stringify({ id, error: { code: -32000, message: "private detail" } }));
    if (mode === "quota_timeout") return;
    result = { accountId: "workspace", ordinaryUsageAllowed: true, rateLimits: { primary: {
      usedPercent: 60, windowDurationMins: 10080, resetsAt: ${Math.floor(Date.now() / 1000) + 4 * 86400} } } };
    // The child dies once the collector is idle again.
    if (mode === "exit") return process.stdout.write(JSON.stringify({ id, result }) + "\\n",
      () => setTimeout(() => process.exit(1), 50));
  }
  // The CLI may print a warning on stdout, with a reply or while idle. 42 is JSON, but not a message.
  if (mode === "noise") process.stdout.write("warning: not JSON\\n");
  if (mode === "noise_idle") setTimeout(() => process.stdout.write("warning: not JSON\\n"), 50);
  if (mode === "scalar") return console.log("42");
  console.log(JSON.stringify({ id, result }));
});
`, { mode: 0o700 });
  const mode = value => writeFileSync(join(HOME, "mode"), value);
  const spawns = () => readFileSync(join(HOME, "calls"), "utf8").split("initialize\n").length - 1;
  const db = open();
  const collectors = [];
  t.after(() => {
    for (const collector of collectors) collector.stop();
    db.close();
    process.env.HOME = previous;
    rmSync(HOME, { recursive: true, force: true });
  });
  const start = executable => {
    const collector = startCollector(db, notify => createCodexClient(notify, executable));
    collectors.push(collector);
    return collector;
  };
  const collector = start(join(HOME, "codex"));
  const state = () => query(db, "status", "a");
  const show = prompt => handleHook("prompt", { session_id: "a", hook_event_name: "UserPromptSubmit", prompt }).reason;
  // After a failure the next attempt waits for the backoff, after a success for a minute.
  const quotaReads = () => readFileSync(join(HOME, "calls"), "utf8").split("account/rateLimits/read\n").length - 1;
  // Real time passes while the mocked clock stands still.
  const until = async condition => {
    for (let i = 0; !condition(); i++) {
      assert.ok(i < 50_000, "The fake App Server did not react in time");
      await new Promise(resolve => setImmediate(resolve));
    }
  };
  const attempt = async (value, patience = 0) => {
    const reads = quotaReads();
    mode(value);
    t.mock.timers.tick(60_000);
    // The read timeout names the stage that is waiting when it fires.
    if (patience) await until(() => quotaReads() > reads);
    t.mock.timers.tick(patience);
    await collector.pending;
    return state();
  };

  await collector.pending;
  assert.equal(state().canProceed, true);
  for (const [value, reason, patience] of [
    ["account_failed", "account_failed", 0],
    ["quota_failed", "quota_failed", 0],
    ["quota_timeout", "quota_timeout", READ_TIMEOUT],
    // A stray line from the CLI while a reply is awaited.
    ["noise", "invalid_reply", 0],
    ["scalar", "invalid_reply", 0],
  ]) {
    const failed = await attempt(value, patience);
    assert.equal(failed.reason, reason, value);
    assert.equal(failed.state, "unknown");
    assert.equal(failed.canProceed, null);
    assert.equal(failed.weeklyRemainingPercent, 40, value);
    assert.doesNotMatch(JSON.stringify(failed), /private detail/);
  }
  const signedOut = await attempt("sign_in");
  assert.equal(signedOut.reason, "sign_in");
  assert.equal(signedOut.weeklyRemainingPercent, undefined);
  assert.equal(signedOut.lastReadingAgeSeconds, null);
  assert.equal(db.prepare("SELECT snapshot FROM quota_state").get().snapshot, null);

  // The child dies between two reads. The next attempt starts a new one.
  assert.equal((await attempt("exit")).canProceed, true);
  await until(() => state().reason === "disconnected");
  assert.equal(state().weeklyRemainingPercent, 40);
  assert.equal(state().canProceed, null);
  // A stray line while idle reads as a disconnect. Its own cause is lost.
  assert.equal((await attempt("noise_idle")).canProceed, true);
  await until(() => state().reason === "disconnected");
  const before = spawns();
  mode("ok");
  t.mock.timers.tick(5000);
  await collector.pending;
  assert.equal(spawns(), before + 1);
  assert.equal(state().canProceed, true);

  collector.stop();
  assert.equal(state().reason, "stopped");
  assert.match(show("квота статус"), /⚠ Сборщик остановлен\./);
  assert.match(show("quota status"), /⚠ Collector stopped\./);
  const absent = start(join(HOME, "absent"));
  await absent.pending;
  assert.equal(state().reason, "codex_missing");
  assert.match(show("квота статус"), /⚠ Codex CLI не найден\./);
  assert.match(show("quota status"), /⚠ Codex CLI not found\./);
});

test("the hook socket answers one complete request and drops the rest", bounded, async t => {
  // The listener of the local service, in this process on any platform.
  const { file } = store(t);
  const path = join(dirname(file), "prompt.sock");
  const ipc = listenHook("prompt", path);
  await once(ipc, "listening");
  t.after(() => ipc.close());
  // One connection to the prompt socket, until one side closes it.
  const exchange = (chunks, end = true) => new Promise(resolve => {
    const socket = openSocket(path);
    const started = Date.now();
    let output = "";
    socket.on("data", chunk => { output += chunk; });
    socket.on("error", () => {});
    socket.on("close", () => { clearTimeout(guard); resolve({ output, ms: Date.now() - started }); });
    const guard = setTimeout(() => { output += "The service left the connection open"; socket.destroy(); }, 8000);
    for (const chunk of chunks) socket.write(chunk);
    if (end) socket.end();
  });
  const event = JSON.stringify({ session_id: "A", hook_event_name: "UserPromptSubmit", prompt: "quota status" });
  const answered = (await exchange([event])).output;
  assert.match(answered, /"decision":"block"/);
  const limit = 4 * 1024 * 1024;
  // A request as large as the limit is still read.
  assert.equal((await exchange([event + " ".repeat(limit - event.length)])).output, answered);
  // A malformed request and one byte more are dropped without a reply.
  assert.equal((await exchange(["{"])).output, "");
  assert.equal((await exchange([event + " ".repeat(limit - event.length + 1)])).output, "");
  // A connection that stops sending is closed after two seconds.
  const idle = await exchange([event.slice(0, 9)], false);
  assert.equal(idle.output, "");
  assert.ok(idle.ms >= 1900, idle.ms + " ms");
});

test("a hook socket the service cannot use leaves HTTP and the standalone hook working", bounded, async t => {
  // The listener itself reports the failure instead of throwing, wherever the service runs it.
  const { file } = store(t);
  const blocked = join(dirname(file), "prompt.sock");
  writeFileSync(blocked, "not a socket");
  const reported = t.mock.method(console, "error", () => {});
  listenHook("prompt", blocked).once("error", () => {}).close();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(reported.mock.calls.map(call => call.arguments), [["Local hook unavailable. Using standalone hook."]]);
  assert.equal(readFileSync(blocked, "utf8"), "not a socket");
  // Only macOS lets the service listen. There HTTP and the standalone hook take over.
  if (process.platform !== "darwin") return;
  const env = fixture(t);
  const socket = join(env.HOME, ".codex-meter", "service", "prompt.sock");
  const { connectClient, daemon } = await service(t, env, {}, () => writeFileSync(socket, "not a socket"));
  let stderr = "";
  daemon.stderr.on("data", chunk => { stderr += chunk; });
  assert.equal((await (await connectClient()).callTool({ name: "get_usage" })).isError, undefined);
  const reply = await hook(env, "prompt", { session_id: "A", hook_event_name: "UserPromptSubmit", prompt: "quota status" });
  assert.match(reply.reason, /^Pace control — ON/);
  assert.equal(readFileSync(socket, "utf8"), "not a socket");
  const deadline = Date.now() + 5000;
  while (!stderr.includes("Local hook unavailable. Using standalone hook.")) {
    assert.ok(Date.now() < deadline, stderr);
    await wait(20);
  }
});

test("hooks use the service socket and fall back to a local launch when the service is stopped", bounded, async t => {
  const env = fixture(t);
  const { connectClient, daemon, dir, launch, url } = await service(t, env);
  await (await connectClient()).callTool({ name: "get_usage" });
  const event = { session_id: "A", hook_event_name: "UserPromptSubmit", prompt: "quota status" };
  const nc = existsSync("/usr/bin/nc");
  // Only macOS lets the service listen. There the hook needs no Node of its own.
  if (process.platform === "darwin" && nc) {
    // No Node on the hook PATH: only the service can answer.
    const fast = await hook({ ...env, PATH: "/usr/bin:/bin" }, "prompt", event);
    assert.equal(statusLine(fast), "Status — Work allowed");
    // A hook with nothing to say is marked as handled, so it needs no Node either.
    const quiet = hookCommand({ ...env, PATH: "/usr/bin:/bin" }, "agent",
      { session_id: "A", hook_event_name: "PreToolUse", tool_name: "spawn_agent" });
    assert.deepEqual([quiet.status, quiet.stdout], [0, ""]);
  }
  // The socket files outlive the service, which exits without closing them. Where the service never
  // listened, a child that does the same leaves the file behind.
  await new Promise(resolve => { daemon.once("exit", resolve); daemon.kill(); });
  const socket = join(dir, "prompt.sock");
  if (!existsSync(socket)) leaveSocket(socket);
  assert.ok(lstatSync(socket).isSocket());
  if (nc) {
    // A stale socket must not pass for an answered hook: nc fails here, and run.sh launches Node.
    assert.notEqual(spawnSync("/usr/bin/nc", ["-w", "1", "-U", socket], { input: "" }).status, 0);
  }
  const local = await hook(env, "prompt", event);
  assert.equal(statusLine(local), "Status — Working without budget checks");
  assert.match(local.reason, /⚠ Collector stopped\./);
  if (process.platform === "darwin" && nc) {
    // The service starts again over the socket files it left behind.
    const restarted = launch();
    t.after(async () => { if (restarted.kill()) await once(restarted, "exit"); });
    const deadline = Date.now() + 20_000;
    while (!await fetch(url).catch(() => null)) {
      assert.ok(Date.now() < deadline && restarted.exitCode === null, "Meter did not start again");
      await wait(20);
    }
    await (await connectClient()).callTool({ name: "get_usage" });
    assert.equal(statusLine(await hook({ ...env, PATH: "/usr/bin:/bin" }, "prompt", event)), "Status — Work allowed");
  }
});

test("the hook socket replaces the file a previous service left", bounded, async t => {
  const { file } = store(t);
  const path = join(dirname(file), "prompt.sock");
  leaveSocket(path);
  assert.ok(lstatSync(path).isSocket());
  const ipc = listenHook("prompt", path);
  await new Promise((resolve, reject) => { ipc.once("listening", resolve); ipc.once("error", reject); });
  t.after(() => ipc.close());
  const status = { session_id: "A", hook_event_name: "UserPromptSubmit", prompt: "quota status" };
  assert.match(await ask(path, JSON.stringify(status)), /"decision":"block"/);
});

test("the local service refuses an invalid configuration or credentials and serves only /mcp", bounded, async t => {
  const env = fixture(t);
  for (const [settings, auth, message] of [
    [{ port: "4321", codex: "/bin/codex", env }, undefined, "Invalid local service configuration"],
    [{ port: 4321, codex: "codex", env }, undefined, "Invalid local service configuration"],
    [undefined, { Authorization: "Bearer " + "X".repeat(63) }, "Invalid local credentials"],
  ]) {
    const { launch } = await serviceFiles(env, { settings, auth });
    const daemon = launch();
    let stderr = "";
    let timer;
    daemon.stderr.on("data", chunk => { stderr += chunk; });
    const exited = await Promise.race([once(daemon, "close"), new Promise(resolve => { timer = setTimeout(() => resolve([]), 8000); })]);
    clearTimeout(timer);
    if (exited.length === 0) daemon.kill();
    assert.equal(exited.length, 2, "The service kept running: " + message);
    assert.notEqual(exited[0], 0, message);
    assert.ok(stderr.includes(message), stderr);
  }
  const { url, headers } = await service(t, env);
  assert.equal((await fetch(new URL("/settings", url), { headers })).status, 404);
});

test("a service that accepts and stays silent sends the hook to a local launch", bounded, async t => {
  if (!existsSync("/usr/bin/nc")) return t.diagnostic("/usr/bin/nc is missing: run.sh always launches Node here");
  const { HOME } = store(t);
  const dir = join(HOME, ".codex-meter", "service");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "profile"), join(HOME, ".codex") + "\n");
  // A busy service keeps the connection and answers nothing within the second nc waits.
  const connections = new Set();
  const silent = createServer(connection => {
    connections.add(connection);
    connection.on("close", () => connections.delete(connection));
    connection.on("error", () => {});
    connection.resume();
  });
  await new Promise(resolve => silent.listen(join(dir, "prompt.sock"), resolve));
  t.after(() => { for (const connection of connections) connection.destroy(); silent.close(); });
  // nc may still report success. Only an answer counts.
  const nc = spawnSync("/usr/bin/nc", ["-w", "1", "-U", join(dir, "prompt.sock")],
    { input: '{"prompt":"quota status"}\n', encoding: "utf8" });
  assert.equal(nc.stdout, "");
  t.diagnostic("nc exits with status " + nc.status + " and no answer");
  const reply = await hook({ HOME, CODEX_HOME: join(HOME, ".codex"), PATH: HOME + ":" + process.env.PATH },
    "prompt", { session_id: "A", hook_event_name: "UserPromptSubmit", prompt: "quota status" });
  assert.match(reply.reason, /⚠ Collector stopped\./);
});

test("the hook socket marks a handled hook that has nothing to say", bounded, async t => {
  // A fresh reading with its history allows work, so the agent hook has nothing to add.
  const { file, write } = store(t);
  const snapshot = JSON.parse(reading(0));
  write("UPDATE quota_state SET status='ready', snapshot=?", JSON.stringify(snapshot));
  const db = open();
  try { record(db, snapshot); } finally { db.close(); }
  const path = join(dirname(file), "agent.sock");
  const ipc = listenHook("agent", path);
  await once(ipc, "listening");
  t.after(() => ipc.close());
  const event = { session_id: "A", hook_event_name: "PreToolUse", tool_name: "spawn_agent" };
  assert.equal(await ask(path, JSON.stringify(event)), "null\n");
});

test("a hook that is not a command states the decision and the advice exactly", t => {
  const { write } = store(t);
  const db = open();
  t.after(() => db.close());
  const now = Date.now();
  const reset = Math.floor(now / 1000) + 4 * 86400;
  // The observations of one account, each that many seconds ago, oldest first.
  const land = (observations, status) => {
    db.exec("DELETE FROM samples; DELETE FROM blocks; DELETE FROM session_priority");
    const samples = observations.map(([ago, left, allowed = true]) => normalizeUsage("user", {
      accountId: "workspace", ordinaryUsageAllowed: allowed,
      rateLimits: { primary: { usedPercent: 100 - left, windowDurationMins: 10080, resetsAt: reset } },
    }, now - ago * 1000));
    for (const sample of samples) record(db, sample);
    write("UPDATE quota_state SET status=?, snapshot=?, retry_at=NULL", status, JSON.stringify(samples.at(-1)));
  };
  const pause = "Pause expensive work and delegation. Brief answers and quota checks are OK. Tell the user why.";
  const warning = "Warn that Meter is unavailable. Continue without a pace check.";
  const deny = "Pause delegation. Check get_budget before resuming.";
  for (const [state, observations, status, advice, agent] of [
    ["normal", [[0, 40]], "ready", "Respect the weekly pace limit. Daily figures are estimates only.", "none"],
    ["ahead of pace", [[3600, 40], [0, 39]], "ready",
      "Pace exceeds the sustainable rate. Prioritize essential work, limit context and parallelism.", "none"],
    ["weekly pace limit", [[3600, 40], [0, 5]], "ready", pause, "deny"],
    ["account limit", [[0, 40, false]], "ready", pause, "deny"],
    ["unknown", [[0.5, 40]], "account_timeout", warning, "warning"],
  ]) {
    land(observations, status);
    const summary = "Codex quota: " + JSON.stringify(query(db, "get_budget", "A"));
    const hook = (mode, event) => handleHook(mode, { session_id: "A", ...event });
    assert.deepEqual(hook("prompt", { hook_event_name: "UserPromptSubmit", prompt: "continue" }),
      { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: summary + ". " + advice } }, state);
    assert.deepEqual(hook("agent", { hook_event_name: "PreToolUse", tool_name: "spawn_agent" }), {
      none: undefined,
      deny: { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny",
        permissionDecisionReason: summary + ". " + deny } },
      warning: { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: summary + ". " + warning } },
    }[agent], state);
  }
});

test("a client that leaves before the answer does not stop the hook socket", bounded, async t => {
  const { file } = store(t);
  const path = join(dirname(file), "prompt.sock");
  const ipc = listenHook("prompt", path);
  await new Promise((resolve, reject) => { ipc.once("listening", resolve); ipc.once("error", reject); });
  t.after(() => ipc.close());
  const status = JSON.stringify({ session_id: "A", hook_event_name: "UserPromptSubmit", prompt: "quota status" });
  // What the service side of that connection goes through, seen from the outside.
  const seen = new Promise(resolve => ipc.on("connection", socket => {
    const emit = socket.emit;
    const report = { errors: [], handled: true };
    socket.emit = (event, ...args) => {
      if (event === "error") {
        report.errors.push(args[0]?.code);
        report.handled = socket.listenerCount("error") > 0;
      }
      return emit.call(socket, event, ...args);
    };
    socket.once("close", () => resolve(report));
  }));
  // The request goes out unread, the way nc leaves after its second of waiting.
  const gone = openSocket(path);
  gone.on("error", () => {});
  gone.end(status, () => gone.destroy());
  const report = await seen;
  assert.equal(report.errors.length, 1, "The answer to the client that left did not fail");
  assert.match(report.errors[0], /^E(PIPE|CONNRESET)$/);
  assert.ok(report.handled, "The failed answer was not handled");
  assert.match(await ask(path, status), /"decision":"block"/);
});

test("the retry line appears only while the retry is still ahead", t => {
  const { send, write } = store(t);
  const state = retryAt => write("UPDATE quota_state SET status='account_timeout', snapshot=NULL, retry_at=?", retryAt);
  const lines = prompt => send(prompt).reason.split("\n");
  // The attempt is running or late: no time can be promised for it.
  state(Date.now());
  assert.deepEqual(lines("квота статус"),
    ["Контроль темпа — ВКЛ", "⚠ Codex не ответил при проверке аккаунта.", "Статус — Работа без контроля бюджета"]);
  assert.deepEqual(lines("quota status"),
    ["Pace control — ON", "⚠ Codex account check timed out.", "Status — Working without budget checks"]);
  state(Date.now() + 5_000);
  assert.deepEqual(lines("квота статус"), ["Контроль темпа — ВКЛ", "⚠ Codex не ответил при проверке аккаунта.",
    "Повторное подключение через 5 с.", "Статус — Работа без контроля бюджета"]);
  assert.deepEqual(lines("quota status"), ["Pace control — ON", "⚠ Codex account check timed out.",
    "Retry in 5s.", "Status — Working without budget checks"]);
});

test("a tool answers unavailable when the store cannot be read", bounded, async t => {
  const env = fixture(t);
  const client = await connect(t, env);
  await client.callTool({ name: "get_usage" });
  const db = new DatabaseSync(join(env.HOME, ".codex-meter", "usage.sqlite"));
  t.after(() => db.close());
  // Another connection corrupts the stored reading.
  db.prepare("UPDATE quota_state SET snapshot=?").run("{");
  const storage = {
    state: "unknown", canProceed: null, priority: null, overBudget: null,
    reason: "storage", lastReadingAgeSeconds: null, retryAt: null,
  };
  const budget = await client.callTool({ name: "get_budget" });
  assert.equal(budget.isError, undefined);
  assert.deepEqual(budget.structuredContent, storage);
  for (const name of ["get_usage", "get_usage_history"]) {
    const result = await client.callTool({ name });
    assert.equal(result.isError, true, name);
    assert.deepEqual(result.structuredContent, storage, name);
  }
});

test("a second stdio server next to the local service names the conflict", bounded, async t => {
  const env = fixture(t);
  await serviceFiles(env);
  const duplicate = spawn(process.execPath, [join(root, "server.js")], { env, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  duplicate.stderr.on("data", chunk => { stderr += chunk; });
  const [code] = await once(duplicate, "close");
  assert.notEqual(code, 0);
  assert.match(stderr, /This profile already uses the shared HTTP service\. Remove the duplicate stdio registration\./);
});
