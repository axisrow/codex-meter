import test from "node:test";
import assert from "node:assert/strict";
import { budget } from "../budget.js";
import { normalizeUsage } from "../codex.js";

const start = Date.parse("2026-12-14T22:29:16Z");
const hour = 3600_000;
const day = 24 * hour;
const until = start + 4 * day;

function read(samples, extra = {}, ordinaryUsageAllowed = true) {
  const rows = samples.map(([hours, remaining]) => ({ at: start + hours * hour, remaining, until }));
  const { at, remaining } = rows.at(-1);
  const primary = { usedPercent: 100 - remaining, windowDurationMins: 10080, resetsAt: until / 1000 };
  const { usage } = normalizeUsage("user", {
    accountId: "workspace", ordinaryUsageAllowed, rateLimits: { primary, ...extra },
  }, at);
  return budget(usage, rows);
}

test("single weekly window, fixed daily allowance and no fabricated forecast", () => {
  const first = read([[0, 40]]);
  assert.equal(first.allowancePoints, 10);
  assert.equal(first.projectedExhaustion, null);
  assert.equal(first.pacePointsPerDay, null);
  assert.equal(first.budgetUntil, "2026-12-15T22:29:16.000Z");
  const later = read([[0, 40], [12, 31]]);
  assert.equal(later.state, "caution");
  assert.equal(later.allowancePoints, 10);
  assert.equal(later.remainingPoints, 1);
  assert.equal(later.pacePointsPerDay, 18);
  assert.equal(Date.parse(later.projectedExhaustion), start + 12 * hour + 31 / 18 * day);
  assert.equal(read([[0, 40], [13, 30]]).state, "paused");
  assert.equal(read([[0, 40], [13, 30], [14, 31]]).state, "paused");
});

test("unused allowance carries forward at the exact 24h boundary, including the final partial day", () => {
  const samples = [[0, 40], [23, 36]];
  assert.equal(read(samples).remainingPoints, 6);
  assert.equal(read([...samples, [24, 36]]).allowancePoints, 12);
  assert.equal(read([...samples, [95, 4]]).remainingPoints, 4);
  assert.equal(read([[95, 4]]).budgetUntil, new Date(until).toISOString());
});

test("0% and explicit account blocks pause, missing or expired data never grants a budget", () => {
  assert.equal(read([[0, 0]]).state, "paused");
  assert.equal(read([[0, 50]], { spendControlReached: true }).state, "paused");
  assert.equal(read([[0, 50]], { rateLimitReachedType: "workspace_member_usage_limit_reached" }).state, "paused");
  const short = { windowDurationMins: 300, usedPercent: 100, resetsAt: (start + hour) / 1000 };
  assert.equal(read([[0, 50]], { secondary: short }).state, "paused");
  assert.equal(budget({ windows: [], observedAt: new Date(start).toISOString() }, []).state, "unknown");
  assert.throws(() => read([[96, 25]]), /expired/);
  assert.throws(() => read([[0, 25]], { secondary: { ...short, usedPercent: null } }), /Incomplete/);
  assert.throws(() => normalizeUsage(null, {}, start), /Unidentified/);
});

test("an unverified permission never resumes work; a local block still pauses", () => {
  const unverified = read([[0, 40]], {}, null);
  assert.equal(unverified.state, "unknown");
  assert.equal(unverified.reason, "permission_unverified");
  assert.equal(read([[0, 40], [12, 31]], {}, null).state, "unknown");
  const spent = read([[0, 40], [13, 30]], {}, null);
  assert.equal(spent.state, "paused");
  assert.equal(spent.reason, "daily_budget");
  assert.equal(read([[0, 40]], {}, false).state, "paused");
  assert.equal(read([[0, 40]], {}, true).state, "normal");
});

test("use the Codex bucket regardless of slot order without exposing any identity", () => {
  const { usage } = normalizeUsage("private", {
    accountId: "private", ordinaryUsageAllowed: false,
    rateLimitsByLimitId: { codex: { secondary: { windowDurationMins: 10080, usedPercent: 25, resetsAt: until / 1000 } } },
  }, start);
  assert.equal(usage.windows.length, 1);
  assert.equal(usage.windows[0].remainingPercent, 75);
  assert.equal(budget(usage, [{ at: start, remaining: 75, until }]).state, "paused");
  assert.ok(!JSON.stringify(usage).includes("private"));
});
