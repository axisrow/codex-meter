import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import { readUsage } from "./codex.js";
import { measure } from "./store.js";

const server = new McpServer({ name: "codex-meter", version: "0.1.0" });
const tools = {
  get_usage: "Read live Codex quota windows, remaining percentages and scheduled UTC reset times.",
  get_usage_history: "Observed changes in weekly quota per UTC day and window over 45 days. Optional Chrome daily and per-model totals have their own snapshot time.",
  get_budget: "Check the shared 24-hour allowance, spend and pace in percentage points before expensive work. A null forecast means no early exhaustion predicted or insufficient data. Use canProceed for this task. Leave session_id and turn_id to the Codex hook.",
};

let pending;
for (const [name, description] of Object.entries(tools)) {
  server.registerTool(name, {
    description,
    inputSchema: name === "get_budget" ? z.strictObject({
      session_id: z.string().min(1).optional(),
      turn_id: z.string().min(1).optional(),
    }) : undefined,
    annotations: { readOnlyHint: true, destructiveHint: false },
  }, async args => {
    try {
      pending ??= readUsage().finally(() => { pending = undefined; });
      const data = measure(await pending, name, args);
      return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
    } catch {
      const data = { state: "unknown", canProceed: false, priority: false, overBudget: null, reason: "Fresh account quota unavailable. Check Codex sign-in, connectivity and local storage before heavy work." };
      return { isError: true, content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
    }
  });
}

await server.connect(new StdioServerTransport());
