import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeUsage } from "../codex.js";
import { decision, open, profileKey, query, record, setQuotaControl } from "../store.js";

const hour = 3_600_000, day = 24 * hour;

// The store lives under the OS home directory.
function store(t) {
  const HOME = mkdtempSync(join(tmpdir(), "quota-store-test-"));
  const previous = process.env.HOME;
  process.env.HOME = HOME;
  const db = open();
  t.after(() => { process.env.HOME = previous; db.close(); rmSync(HOME, { recursive: true, force: true }); });
  return db;
}

test("a delayed reading uses the newer evidence and never reopens a spent budget", t => {
  const db = store(t);
  const origin = Date.now() - 3 * hour;
  const check = (at, remaining, session, limits = {}) => {
    const sample = normalizeUsage("user", {
      accountId: limits.account ?? "workspace", ordinaryUsageAllowed: "allowed" in limits ? limits.allowed : true,
      rateLimits: {
        primary: { usedPercent: 100 - remaining, windowDurationMins: 10080, resetsAt: Math.floor((origin + 4 * day) / 1000) },
        ...limits.windows,
      },
    }, at);
    record(db, sample);
    return decision(db, sample, session?.session_id);
  };
  assert.equal(check(origin, 40).allowancePoints, 10);
  assert.equal(check(origin + 2 * hour, 29).state, "paused");
  const delayed = check(origin + hour, 35);
  assert.equal(delayed.state, "paused");
  assert.equal(delayed.observedAt, new Date(origin + 2 * hour).toISOString());
  assert.equal(delayed.weeklyRemainingPercent, 29);
  assert.equal(delayed.remainingPoints, 0);

  // Priority follows the newest evidence and never a late reading.
  const session = { session_id: "priority" };
  const now = Date.now();
  db.prepare("INSERT INTO session_priority VALUES (?, ?)").run("priority", createHash("sha256").update("workspace:user").digest("hex"));
  // A session the caller did not name leaves the daily decision to the hook that knows it.
  assert.equal(check(now - 45_000, 30).canProceed, null);
  assert.equal(check(now - 40_000, 30, session).canProceed, true);
  // Readings that concurrent checks take milliseconds apart must not deny each other priority.
  assert.equal(check(now - 50_000, 31, session).canProceed, true);

  // A newer short-window limit, revoked or unverified permission, or an exhausted weekly window
  // supersedes an older allowed reading. Each late reading is newer than the blocks before it.
  const fiveHour = { usedPercent: 100, windowDurationMins: 300, resetsAt: Math.floor((origin + 5 * hour) / 1000) };
  for (const [index, [remaining, limits]] of [
    [25, { windows: { secondary: fiveHour } }], [25, { allowed: false }], [25, { allowed: null }], [0, {}],
  ].entries()) {
    const at = now - 30_000 + index * 5_000;
    assert.equal(check(at, remaining, undefined, limits).canProceed, false);
    assert.equal(check(at - 2_000, 35, session).canProceed, false);
  }
  // A session without priority that is still within its allowance cannot rely on that reading either.
  assert.equal(check(now - 40_000, 40, undefined, { account: "fresh" }).canProceed, true);
  assert.equal(check(now - 20_000, 40, undefined, { account: "fresh", allowed: false }).canProceed, false);
  assert.equal(check(now - 30_000, 40, undefined, { account: "fresh" }).canProceed, false);
});

test("hooks keep reading while a writer holds the database", t => {
  const writer = store(t);
  writer.exec("BEGIN EXCLUSIVE");
  const reader = open({ readOnly: true });
  try {
    assert.equal(query(reader, "get_budget", "session").reason, "not_started");
  } finally {
    reader.close();
  }
});

test("priority needs a live shared reading, while disabling works without one", t => {
  const db = store(t);
  const toggles = () => db.prepare("SELECT count(*) AS n FROM session_priority").get().n;
  assert.throws(() => setQuotaControl("session", "off"), /Fresh account unavailable/);
  assert.throws(() => setQuotaControl("session", 20), /Fresh account unavailable/);
  const sample = normalizeUsage("user", {
    accountId: "workspace", ordinaryUsageAllowed: true,
    rateLimits: { primary: { usedPercent: 30, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 604800 } },
  }, Date.now());
  // A snapshot retained during a failed refresh is only for display.
  db.prepare("INSERT INTO quota_state VALUES (?, 'account_timeout', ?, NULL)").run(profileKey(), JSON.stringify(sample));
  assert.throws(() => setQuotaControl("session", "off"), /Fresh account unavailable/);
  assert.throws(() => setQuotaControl("session", 100), /Fresh account unavailable/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM session_pace").get().n, 0);
  assert.equal(toggles(), 0);
  setQuotaControl("session", "on");
  db.exec("UPDATE quota_state SET status='ready'");
  setQuotaControl("session", "off");
  assert.equal(toggles(), 1);
});

test("a weekly reset reported later than the day's first reading does not end the budget early", t => {
  const db = store(t);
  const origin = Date.now();
  const reading = (at, resetsAt) => normalizeUsage("user", {
    accountId: "workspace", ordinaryUsageAllowed: true,
    rateLimits: { primary: { usedPercent: 30, windowDurationMins: 10080, resetsAt } },
  }, at);
  const first = Math.floor(origin / 1000) + 600;
  record(db, reading(origin, first));
  const now = first * 1000 + 5_000;
  const later = reading(now - 15_000, first + 40);
  db.prepare("INSERT INTO quota_state VALUES (?, 'ready', ?, NULL)").run(profileKey(), JSON.stringify(later));
  assert.equal(query(db, "get_budget", "session", now).budgetUntil, new Date((first + 40) * 1000).toISOString());
});

test("a fresh reading past its budget boundary warns until the next reading", t => {
  const db = store(t);
  const origin = Date.now();
  const reading = (at, resetsAt) => normalizeUsage("user", {
    accountId: "workspace", ordinaryUsageAllowed: true,
    rateLimits: { primary: { usedPercent: 30, windowDurationMins: 10080, resetsAt } },
  }, at);
  const reset = Math.floor(origin / 1000) + 4 * 86400;
  // The day's first observation puts the boundary a day ahead.
  record(db, reading(origin, reset));
  const boundary = origin + day;
  const latest = reading(boundary - 30_000, reset);
  record(db, latest);
  db.prepare("INSERT INTO quota_state VALUES (?, 'ready', ?, NULL)").run(profileKey(), JSON.stringify(latest));
  // Past the boundary the reading is still fresh, but it no longer decides the budget.
  const now = boundary + 5_000;
  assert.deepEqual(query(db, "get_budget", "session", now), {
    state: "unknown", canProceed: null, priority: null, overBudget: null,
    reason: "stale", lastReadingAgeSeconds: 35, retryAt: null,
  });
  assert.deepEqual(query(db, "get_usage", "session", now), latest.usage);
});
