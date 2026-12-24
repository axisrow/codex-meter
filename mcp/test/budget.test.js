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
  const spent = read([[0, 40], [13, 30]]);
  assert.equal(spent.remainingPoints, 0);
  assert.equal(spent.state, "caution");
  assert.equal(spent.overBudget, false);
});

test("weekly pace uses the reset time, not the first observation or a daily allowance", () => {
  const at = until - 0.6 * 7 * day;
  const check = (remaining, limit, now = at) => budget({
    observedAt: new Date(now).toISOString(), allowed: true,
    windows: [{ minutes: 10080, resetsAt: new Date(until).toISOString(), remainingPercent: remaining }],
  }, [{ at: now, remaining, until }], limit);
  const above = check(41);
  assert.equal(above.weeklyTargetPercent, 60);
  assert.equal(above.paceLimitPoints, 20);
  assert.equal(above.paceDeltaPoints, -19);
  assert.equal(above.pauseAtPercent, 40);
  assert.equal(above.overBudget, false);
  assert.equal(check(40).reason, "pace_limit");
  assert.equal(check(39).state, "paused");
  assert.equal(check(40.001).overBudget, false);
  assert.equal(check(60, 1).overBudget, false);
  assert.equal(check(59, 1).overBudget, true);
  assert.equal(check(1, 100).pauseAtPercent, 0);
  assert.equal(check(1, 100).overBudget, false);
  assert.equal(check(0, 100).reason, "account_limit");
  assert.equal(check(0.5, 1, until - 60_000).overBudget, false);
  assert.equal(check(40, 20, at + 1).overBudget, false);
  // As time passes the weekly target catches up without waiting for a daily reset.
  assert.equal(check(40, 20, at + hour).overBudget, false);
  assert.equal(check(41, 20, at + 2 * day).paceDeltaPoints, 9.571);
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
  const spent = read([[0, 40], [13, 28]], {}, null);
  assert.equal(spent.state, "paused");
  assert.equal(spent.reason, "pace_limit");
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
