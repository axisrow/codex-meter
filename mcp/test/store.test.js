import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeUsage } from "../codex.js";
import { measure, setPriority } from "../store.js";

const hour = 3_600_000, day = 24 * hour;

test("a delayed reading uses the newer evidence and never reopens a spent budget", t => {
  // The store lives under the OS home directory.
  const HOME = mkdtempSync(join(tmpdir(), "quota-store-test-"));
  const previous = process.env.HOME;
  process.env.HOME = HOME;
  t.after(() => { process.env.HOME = previous; rmSync(HOME, { recursive: true, force: true }); });
  const origin = Date.now() - 3 * hour;
  const check = (at, remaining, session) => measure(normalizeUsage("user", {
    accountId: "workspace", ordinaryUsageAllowed: true,
    rateLimits: { primary: { usedPercent: 100 - remaining, windowDurationMins: 10080, resetsAt: Math.floor((origin + 4 * day) / 1000) } },
  }, at), "get_budget", session);
  assert.equal(check(origin, 40).allowancePoints, 10);
  assert.equal(check(origin + 2 * hour, 29).state, "paused");
  const delayed = check(origin + hour, 35);
  assert.equal(delayed.state, "paused");
  assert.equal(delayed.remainingPoints, 0);

  // Priority never overrides a newer observation of an exhausted account.
  const session = { session_id: "priority" };
  const now = Date.now();
  setPriority("priority", createHash("sha256").update("workspace:user").digest("hex"));
  assert.equal(check(now - 2000, 30, session).canProceed, true);
  // Readings that concurrent checks take milliseconds apart must not deny each other priority.
  assert.equal(check(now - 10_000, 31, session).canProceed, true);
  assert.equal(check(now - 1000, 0, session).canProceed, false);
  assert.equal(check(now - 30_000, 35, session).canProceed, false);
});
