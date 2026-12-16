import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { readUsage } from "./codex.js";
import { measure } from "./store.js";

const server = new McpServer({ name: "codex-meter", version: "0.1.0" });
const tools = {
  get_usage: "Read live Codex quota windows, remaining percentages and scheduled UTC reset times.",
  get_usage_history: "Observed changes in weekly quota per UTC day and window over 45 days. Optional Chrome daily and per-model totals have their own snapshot time.",
  get_budget: "Check the shared 24-hour allowance, spend and pace in percentage points before expensive work. A null forecast means no early exhaustion predicted or insufficient data. Use canProceed for the current session; null means the client did not identify it and the session's hook decides. Takes no arguments.",
};

let pending;
for (const [name, description] of Object.entries(tools)) {
  server.registerTool(name, {
    description,
    annotations: { readOnlyHint: true, destructiveHint: false },
  }, async ctx => {
    try {
      pending ??= readUsage().finally(() => { pending = undefined; });
      // Codex CLI names the calling session in request metadata (with_mcp_tool_call_ids_meta in
      // codex-rs/core/src/mcp_tool_call.rs). Tool arguments never select it.
      const sessionId = ctx.mcpReq._meta?.sessionId;
      const data = measure(await pending, name, typeof sessionId === "string" && sessionId ? { session_id: sessionId } : undefined);
      return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
    } catch {
      const data = { state: "unknown", canProceed: false, priority: false, overBudget: null, reason: "Fresh account quota unavailable. Check Codex sign-in, connectivity and local storage before heavy work." };
      return { isError: true, content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
    }
  });
}

await server.connect(new StdioServerTransport());
