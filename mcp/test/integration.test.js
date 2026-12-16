import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { endianness, tmpdir } from "node:os";
import { join } from "node:path";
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
const { appendFileSync } = require("node:fs");
const { HOME, USED, ALLOWED, ACCOUNT, RESET } = process.env;
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  appendFileSync(HOME + "/calls", method + "\\n");
  if (method === "initialized") return;
  let result;
  if (method === "initialize") result = {};
  else if (method === "account/read" && params.refreshToken === false) result = { account: { type: "chatgpt" }, userId: "user" };
  else if (method === "account/rateLimits/read" && params.excludeResetCreditDetails === true) {
    result = { accountId: ACCOUNT, ordinaryUsageAllowed: ALLOWED === "" ? null : ALLOWED === "true", rateLimits: { primary: {
      usedPercent: Number(USED), windowDurationMins: 10080, resetsAt: Number(RESET)
    }}};
  } else process.exit(1);
  console.log(JSON.stringify({ id, result }));
});
`, { mode: 0o700 });
  return { HOME, PATH: HOME + ":" + process.env.PATH, USED: "60", ALLOWED: "true", ACCOUNT: "workspace", RESET: String(reset) };
}

async function connect(t, env) {
  const client = new Client({ name: "test", version: "1" });
  const config = JSON.parse(readFileSync(join(root, ".mcp.json"))).mcpServers["codex-meter"];
  await client.connect(new StdioClientTransport({ ...config, cwd: join(root, config.cwd), env }));
  t.after(() => client.close());
  return client;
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
  const [prompt, agent, second] = await Promise.all([
    hook(depleted, "prompt"), hook(depleted, "agent"), connect(t, depleted),
  ]);
  assert.match(prompt.additionalContext, /paused/);
  assert.equal(agent.permissionDecision, "deny");
  assert.equal((await second.callTool({ name: "get_budget" })).structuredContent.spentPoints, 12);
  const { daily } = (await second.callTool({ name: "get_usage_history" })).structuredContent;
  assert.equal(daily[0].weeklyRemainingPercent, 28);
  if (daily[0].date === first.observedAt.slice(0, 10)) assert.equal(daily[0].observedSpentPoints, 12);
  assert.equal((await hook({ ...depleted, RESET: String(reset + 3) }, "agent")).permissionDecision, "deny");
  assert.equal(await hook({ ...depleted, ACCOUNT: "other" }, "agent"), "");
  assert.equal(await hook({ ...depleted, RESET: String(reset + 86400) }, "agent"), "");
  const calls = readFileSync(join(env.HOME, "calls"), "utf8").trim().split("\n");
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
  const client = await connect(t, expired);
  const result = await client.callTool({ name: "get_budget" });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.state, "unknown");
  assert.equal((await hook(expired, "agent")).permissionDecision, "deny");
  assert.match((await hook(expired, "prompt")).additionalContext, /unknown/);
});

test("delegation resumes only after the backend grants permission again", async t => {
  const env = fixture(t);
  const decision = async ALLOWED => (await hook({ ...env, ALLOWED }, "agent")).permissionDecision;
  assert.equal(await decision("false"), "deny");
  assert.equal(await decision(""), "deny");
  assert.match((await hook({ ...env, ALLOWED: "" }, "prompt")).additionalContext, /permission_unverified/);
  assert.equal(await hook({ ...env, ALLOWED: "true" }, "agent"), "");
});

test("priority is an explicit per-session switch that survives ordinary turns", async t => {
  const env = fixture(t);
  // Codex CLI 0.178.0 builds tools/call metadata in codex-rs/core/src/mcp_tool_call.rs:
  // build_mcp_tool_call_request_meta adds callId, with_mcp_tool_call_ids_meta adds threadId and sessionId.
  const meta = sessionId => ({ _meta: { callId: "call-1", threadId: "thread-A", ...(sessionId && { sessionId }) } });
  const a = { session_id: "A" };
  const b = { session_id: "B" };
  const request = { ...a, hook_event_name: "UserPromptSubmit", prompt: "приоритет вкл" };
  const spent = { ...env, USED: "75" };
  const client = await connect(t, spent);
  const check = async (params, args) =>
    (await client.callTool({ name: "get_budget", arguments: args, ...params })).structuredContent;
  assert.deepEqual(await hook(env, "prompt", request), { decision: "block", reason: "Приоритет сессии включён." });
  const active = await check(meta("A"));
  assert.equal(active.priority, true);
  assert.equal(active.canProceed, true);
  assert.equal(active.overBudget, true);
  assert.equal(active.reason, "daily_budget");
  assert.equal(active.remainingPoints, 0);
  // Activation takes the first observation, so its reading anchors the budget that other sessions share.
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
  for (const change of [{ USED: "100" }, { ALLOWED: "false" }, { ALLOWED: "" }, { RESET: "1" }]) {
    assert.equal((await hook({ ...spent, ...change }, "agent", a)).permissionDecision, "deny");
  }
  const other = await connect(t, { ...spent, ACCOUNT: "other" });
  assert.equal((await other.callTool({ name: "get_budget", ...meta("A") })).structuredContent.priority, false);
  await hook(spent, "prompt", { ...request, prompt: "объясни приоритет выкл" });
  assert.equal((await check(meta("A"))).priority, true);
  const off = await hook({ ...spent, RESET: "1" }, "prompt", { ...request, prompt: "ПРИОРИТЕТ ВЫКЛ" });
  assert.equal(off.reason, "Приоритет сессии выключен.");
  assert.equal((await check(meta("A"))).canProceed, false);
  await hook(spent, "prompt", { ...request, prompt: "[приоритет] finish" });
  assert.equal((await check(meta("A"))).priority, false);
});
