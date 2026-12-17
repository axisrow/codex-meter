import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { setTimeout as wait } from "node:timers/promises";
import { startCollector } from "./collector.js";
import { READ_TIMEOUT } from "./codex.js";
import { open, query, unavailable } from "./store.js";

const server = new McpServer({ name: "codex-meter", version: "0.1.0" });
const tools = {
  get_usage: "Read the latest Codex quota windows, remaining percentages and scheduled UTC reset times. Check observedAt for the sample time.",
  get_usage_history: "Observed changes in weekly quota per UTC day and window over 45 days. Optional Chrome daily and per-model totals have their own snapshot time.",
  get_budget: "Check the shared 24-hour allowance, spend and pace in percentage points before expensive work. A null forecast means no early exhaustion predicted or insufficient data. Use canProceed for the current session; null means the client did not identify it and the session's hook decides. Takes no arguments.",
};

const db = open();
let stop;
let closed = false;
server.server.onclose = () => {
  closed = true;
  stop?.();
  db.close();
};

// Only explicit tool calls can wait for a cold profile. Hooks never wait for the network.
// The wait outlasts one Codex read, so a cold profile still delivers its first sample.
async function read(name, sessionId) {
  const deadline = performance.now() + READ_TIMEOUT + 1_000;
  while (!closed) {
    const data = query(db, name, sessionId);
    if (data) return data;
    if (performance.now() >= deadline) break;
    await wait(100);
  }
  throw new Error("Quota unavailable");
}

for (const [name, description] of Object.entries(tools)) {
  server.registerTool(name, {
    description,
    annotations: { readOnlyHint: true, destructiveHint: false },
  }, async ctx => {
    try {
      // Codex CLI names the calling session in request metadata (with_mcp_tool_call_ids_meta in
      // codex-rs/core/src/mcp_tool_call.rs). Tool arguments never select it.
      const sessionId = ctx.mcpReq._meta?.sessionId;
      const data = await read(name, typeof sessionId === "string" ? sessionId : undefined);
      return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
    } catch (error) {
      const data = unavailable(error);
      return { isError: true, content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
    }
  });
}

await server.connect(new StdioServerTransport());
if (!closed) stop = startCollector(db);
