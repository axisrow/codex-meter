import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeUsage } from "../codex.js";
import { measure } from "../store.js";

const hour = 3_600_000, day = 24 * hour, origin = Date.parse("2026-12-14T22:29:16Z");

test("a delayed reading uses the newer evidence and never reopens a spent budget", t => {
  // The store lives under the OS home directory.
  const HOME = mkdtempSync(join(tmpdir(), "quota-store-test-"));
  const previous = process.env.HOME;
  process.env.HOME = HOME;
  t.after(() => { process.env.HOME = previous; rmSync(HOME, { recursive: true, force: true }); });
  const check = (hours, remaining) => measure(normalizeUsage("user", {
    accountId: "workspace", ordinaryUsageAllowed: true,
    rateLimits: { primary: { usedPercent: 100 - remaining, windowDurationMins: 10080, resetsAt: (origin + 4 * day) / 1000 } },
  }, origin + hours * hour), "get_budget");
  assert.equal(check(0, 40).allowancePoints, 10);
  assert.equal(check(2, 29).state, "paused");
  const delayed = check(1, 35);
  assert.equal(delayed.state, "paused");
  assert.equal(delayed.remainingPoints, 0);
});
