import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeUsage } from "../codex.js";
import { decision, open, query, record } from "../store.js";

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
    assert.equal(query(reader, "get_budget", "session"), null);
  } finally {
    reader.close();
  }
});
