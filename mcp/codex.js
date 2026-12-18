import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
import { homedir } from "node:os";

export function normalizeUsage(userId, response, now) {
  const limits = response.rateLimitsByLimitId?.codex ?? response.rateLimits;
  if (!userId || !response.accountId || !limits || (limits.limitId && limits.limitId !== "codex")) {
    throw new Error("Unidentified Codex quota");
  }
  const windows = [limits.primary, limits.secondary].filter(Boolean).map(window => {
    const { usedPercent, windowDurationMins, resetsAt } = window;
    if (!Number.isFinite(usedPercent) || usedPercent < 0 ||
        !Number.isSafeInteger(windowDurationMins) || windowDurationMins <= 0 ||
        !Number.isSafeInteger(resetsAt) || resetsAt * 1000 <= now) {
      throw new Error("Incomplete or expired quota observation");
    }
    return {
      minutes: windowDurationMins,
      remainingPercent: Math.max(0, 100 - usedPercent),
      resetsAt: new Date(resetsAt * 1000).toISOString(),
    };
  });
  const scope = createHash("sha256").update(response.accountId + ":" + userId).digest("hex");
  return {
    scope,
    usage: {
      observedAt: new Date(now).toISOString(),
      allowed: limits.spendControlReached || limits.rateLimitReachedType ? false : response.ordinaryUsageAllowed ?? null,
      windows,
    },
  };
}

export const READ_TIMEOUT = 25_000;

// Only these local codes cross the storage boundary. RPC errors may contain account details.
export class ReadError extends Error {}

// One read is in flight at a time. Notifications can also arrive between reads.
export function createCodexClient(invalidate = () => {}, executable = "codex") {
  let child;
  let request;
  let nextId = 0;
  let revision = 0;

  function close(reason = "disconnected") {
    request?.reject(new ReadError(reason));
    request = undefined;
    child?.kill("SIGKILL");
    child = undefined;
  }

  function disconnect(reason) {
    const idle = !request;
    close(reason);
    if (idle) invalidate("disconnected");
  }

  function receive(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      disconnect("invalid_reply");
      return;
    }
    if (!message || typeof message !== "object") return disconnect("invalid_reply");
    if (message.method === "account/updated" || message.method === "account/rateLimits/updated") {
      revision++;
      // Only an account change can make the last reading describe someone else.
      invalidate(message.method === "account/updated" ? "account" : "quota");
      return;
    }
    if (!request || message.id !== request.id) return;
    if (message.error) {
      const timedOut = /timed?\s*out/i.test(message.error.message);
      return close(request.stage + (timedOut ? "_timeout" : "_failed"));
    }
    request.resolve(message.result);
    request = undefined;
  }

  function call(method, params) {
    const id = ++nextId;
    const stage = method === "initialize" ? "start" : method === "account/read" ? "account" : "quota";
    return new Promise((resolve, reject) => {
      request = { id, stage, resolve, reject };
      child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
    });
  }

  async function read() {
    const timer = setTimeout(() => close((request?.stage ?? "start") + "_timeout"), READ_TIMEOUT);
    try {
      if (!child) {
        // The account reader should not load this project's own MCP configuration.
        const proc = spawn(executable, ["app-server", "--stdio"], {
          cwd: homedir(), stdio: ["pipe", "pipe", "ignore"],
        });
        child = proc;
        const disconnected = error => {
          if (child === proc) disconnect(error?.code === "ENOENT" ? "codex_missing" : "disconnected");
        };
        proc.on("error", disconnected);
        proc.stdin.on("error", disconnected);
        const lines = createInterface({ input: proc.stdout });
        lines.on("line", line => { if (child === proc) receive(line); });
        lines.on("close", disconnected);
        lines.on("error", disconnected);
        await call("initialize", {
          clientInfo: { name: "codex_meter", title: "Codex Meter", version: "0.2.0" },
        });
        proc.stdin.write('{"method":"initialized"}\n');
      }
      // Account notifications can land anywhere between the identity and quota replies. Read again
      // until one whole read sees a stable account; the timeout above bounds the retries.
      for (;;) {
        const before = revision;
        const account = await call("account/read", { refreshToken: false });
        if (account?.account?.type !== "chatgpt" || !account.userId) throw new ReadError("sign_in");
        const limits = await call("account/rateLimits/read", { excludeResetCreditDetails: true });
        if (before === revision) return normalizeUsage(account.userId, limits, Date.now());
      }
    } catch (error) {
      close();
      throw error instanceof ReadError ? error : new ReadError("invalid_reply");
    } finally {
      clearTimeout(timer);
    }
  }

  return { read, close };
}
