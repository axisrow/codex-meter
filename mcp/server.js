import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { startCollector } from "./collector.js";
import { createCodexClient } from "./codex.js";
import { handleHook, listenHook } from "./hook.js";
import { open, query, unavailable } from "./store.js";

const tools = {
  get_usage: "Read the latest Codex quota windows, remaining percentages and scheduled UTC reset times. Check observedAt for the sample time.",
  get_usage_history: "Observed changes in weekly quota per UTC day and window over 45 days. Optional Chrome daily and per-model totals have their own snapshot time.",
  get_budget: "Read the weekly balance, target and session pace limit. Daily estimates are informational. Respect canProceed for confirmed limits. For unknown, warn and continue. Takes no arguments.",
};

const dir = join(homedir(), ".codex-meter", "service");
const settings = join(dir, "service.json");
const db = open();
let collector;
function server() {
  const mcp = new McpServer({ name: "codex-meter", version: "0.2.0" });
  for (const [name, description] of Object.entries(tools)) {
    mcp.registerTool(name, {
      description,
      annotations: { readOnlyHint: true, destructiveHint: false },
    }, async ctx => {
      // Only Codex request metadata, never tool arguments, selects the session.
      const id = ctx.mcpReq._meta?.sessionId;
      const session = typeof id === "string" ? id : undefined;
      let data;
      try {
        data = query(db, name, session);
        if (data.state === "unknown" && collector.pending) {
          await collector.pending;
          data = query(db, name, session);
        }
      } catch {
        data = unavailable();
      }
      return {
        ...(name !== "get_budget" && data.state === "unknown" && { isError: true }),
        content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data,
      };
    });
  }
  return mcp;
}

function stop() {
  collector?.stop();
  db.close();
  process.exit(0);
}
process.once("SIGTERM", stop);
process.once("SIGINT", stop);

if (process.argv[2] === "--http") {
  process.umask(0o077);
  const { port, codex, env } = JSON.parse(readFileSync(settings, "utf8"));
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !isAbsolute(codex) || !isAbsolute(env.CODEX_HOME)) {
    throw new Error("Invalid local service configuration");
  }
  const { Authorization } = JSON.parse(readFileSync(join(dir, "headers.json"), "utf8"));
  if (!/^Bearer [a-f0-9]{64}$/.test(Authorization)) throw new Error("Invalid local credentials");
  const token = Buffer.from(Authorization);
  const host = "127.0.0.1:" + port;
  const handler = createMcpHandler(server, { maxRequestBodySize: 64 * 1024 });
  const http = createServer(async (req, res) => {
    if (req.url !== "/mcp") return res.writeHead(404).end();
    const { origin, authorization } = req.headers;
    if (req.headers.host !== host || (origin !== undefined && origin !== "http://" + host)) {
      return res.writeHead(403).end();
    }
    const header = Buffer.from(authorization ?? "");
    if (header.length !== token.length || !timingSafeEqual(header, token)) return res.writeHead(401).end();
    try {
      const request = new Request("http://" + host + "/mcp", {
        method: req.method, headers: req.headers,
        ...(req.method === "POST" && { body: Readable.toWeb(req), duplex: "half" }),
      });
      const response = await handler.fetch(request);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) await pipeline(Readable.fromWeb(response.body), res);
      else res.end();
    } catch {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  });
  // Bind first. A duplicate launch must never start another reader.
  http.listen(port, "127.0.0.1", () => {
    Object.assign(process.env, env);
    collector = startCollector(db, notify => createCodexClient(notify, codex));
    // Linux nc keeps its side of the connection open after stdin ends, so the hook would never
    // get an answer there. The hooks run locally instead.
    if (process.platform === "darwin") {
      listenHook("prompt", join(dir, "prompt.sock"));
      listenHook("agent", join(dir, "agent.sock"));
    }
  });
} else {
  const profile = resolve(process.env.CODEX_HOME || join(homedir(), ".codex"));
  if (existsSync(settings) && JSON.parse(readFileSync(settings, "utf8")).env.CODEX_HOME === profile) {
    throw new Error("This profile already uses the shared HTTP service. Remove the duplicate stdio registration.");
  }
  const stdio = server();
  stdio.server.onclose = stop;
  collector = startCollector(db);
  await stdio.connect(new StdioServerTransport());
}
