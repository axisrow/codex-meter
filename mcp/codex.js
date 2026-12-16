import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";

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

// A short-lived stdio client. No thread, model request, login or account change.
export async function readUsage() {
  const child = spawn("codex", ["app-server", "--stdio"], {
    stdio: ["pipe", "pipe", "ignore"],
    timeout: 8000,
    killSignal: "SIGKILL",
  });
  const lines = createInterface({ input: child.stdout });
  child.on("error", () => lines.close());
  child.stdin.on("error", () => lines.close());
  const send = message => child.stdin.write(JSON.stringify(message) + "\n");
  try {
    send({ id: 1, method: "initialize", params: {
      clientInfo: { name: "codex_meter", title: "Codex Meter", version: "0.1.0" },
    } });
    let userId;
    for await (const line of lines) {
      const { id, result, error } = JSON.parse(line);
      if (error) break;
      if (id === 1) {
        send({ method: "initialized" });
        send({ id: 2, method: "account/read", params: { refreshToken: false } });
      } else if (id === 2) {
        if (result.account?.type !== "chatgpt" || !result.userId) break;
        userId = result.userId;
        send({ id: 3, method: "account/rateLimits/read", params: { excludeResetCreditDetails: true } });
      } else if (id === 3) {
        return normalizeUsage(userId, result, Date.now());
      }
    }
    throw new Error("Codex usage unavailable");
  } finally {
    lines.close();
    child.stdin.end();
    child.kill();
  }
}
