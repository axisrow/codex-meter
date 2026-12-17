import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeUsage } from "../codex.js";
import { startCollector } from "../collector.js";
import { open, query } from "../store.js";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "meter-collector-"));
  const home = homedir();
  process.env.HOME = dir;
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.parse("2026-12-17T06:00:00Z") });
  const db = open();
  t.after(() => {
    db.close();
    process.env.HOME = home;
    rmSync(dir, { recursive: true, force: true });
  });
  return db;
}

// The same shape the collector receives from the Codex client.
const sample = (now, seconds = 604800) => normalizeUsage("user", {
  accountId: "workspace", ordinaryUsageAllowed: true,
  rateLimits: { primary: { usedPercent: 30, windowDurationMins: 10080, resetsAt: Math.floor((now + seconds * 1000) / 1000) } },
}, now);

test("one collector renews every minute, fails closed and recovers without any agent request", async t => {
  const db = fixture(t);
  const initial = Date.now();
  let requests = 0;
  const stop = startCollector(db, () => ({
    async read() {
      if (++requests === 2) throw new Error("offline");
      return sample(Date.now(), 604800 - (Date.now() - initial) / 1000);
    },
    close() {},
  }));
  assert.equal(query(db, "get_budget", "a"), null);
  await Promise.resolve();
  for (let i = 0; i < 11; i++) t.mock.timers.tick(5_000);
  t.mock.timers.tick(4_999);
  assert.equal(query(db, "get_budget", "a").canProceed, true);
  assert.equal(requests, 1);
  t.mock.timers.tick(1);
  await Promise.resolve();
  assert.throws(() => query(db, "get_budget", "a"), { lastReadingAgeSeconds: 60 });
  assert.equal(db.prepare("SELECT count(*) AS n FROM samples").get().n, 1);
  for (let i = 0; i < 12; i++) t.mock.timers.tick(5_000);
  await Promise.resolve();
  assert.equal(requests, 3);
  assert.equal(query(db, "get_budget", "a").canProceed, true);
  stop();
  assert.equal(query(db, "get_budget", "a"), null);
});

test("a late result from a displaced owner cannot overwrite its successor or the ledger", async t => {
  const db = fixture(t);
  const slow = Promise.withResolvers();
  const old = startCollector(db, () => ({ read: () => slow.promise, close() {} }));
  db.exec("UPDATE live_quota SET lease_until=0");
  const next = startCollector(db, () => ({ read: async () => sample(Date.now()), close() {} }));
  await Promise.resolve();
  const late = sample(Date.now() - 1);
  late.usage.allowed = false;
  slow.resolve(late);
  await Promise.resolve();
  old();
  assert.equal(query(db, "get_budget", "a").canProceed, true);
  assert.equal(db.prepare("SELECT count(*) AS n FROM blocks").get().n, 0);
  next();
});

test("a 90-second-old sample, expired window or changed profile cannot grant priority", async t => {
  const db = fixture(t);
  const stop = startCollector(db, () => ({ read: async () => sample(Date.now()), close() {} }));
  await Promise.resolve();
  const now = Date.now();
  const read = ts => query(db, "get_budget", "a", ts);
  db.prepare("UPDATE live_quota SET lease_until=?").run(now + 95_000);
  assert.equal(read(now + 89_999).canProceed, true);
  assert.equal(read(now + 90_000), null);
  db.prepare("UPDATE live_quota SET snapshot=?").run(JSON.stringify(sample(now, 10)));
  assert.equal(read(now + 10_000), null);
  const previous = process.env.CODEX_HOME;
  try {
    process.env.CODEX_HOME = join(homedir(), "other-profile");
    assert.equal(read(now), null);
  } finally {
    if (previous == null) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
    stop();
  }
});

test("a quota update keeps the last reading while an account change withdraws it", async t => {
  const db = fixture(t);
  let invalidate;
  let reads = 0;
  const stop = startCollector(db, callback => {
    invalidate = callback;
    // The first read lands at once; the next one stays pending.
    return { read: () => ++reads === 1 ? Promise.resolve(sample(Date.now())) : new Promise(() => {}), close() {} };
  });
  await new Promise(setImmediate);
  assert.equal(query(db, "get_budget", "a").canProceed, true);
  invalidate(false);
  await new Promise(setImmediate);
  assert.equal(reads, 2);
  assert.equal(query(db, "get_budget", "a").canProceed, true);
  invalidate(true);
  assert.equal(query(db, "get_budget", "a"), null);
  stop();
});
