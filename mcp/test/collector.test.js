import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeUsage, ReadError } from "../codex.js";
import { startCollector } from "../collector.js";
import { open, query } from "../store.js";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "meter-collector-"));
  const home = homedir();
  process.env.HOME = dir;
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse("2026-12-17T06:00:00Z") });
  const db = open();
  t.after(() => {
    db.close();
    process.env.HOME = home;
    rmSync(dir, { recursive: true, force: true });
  });
  return db;
}

// The same shape the collector receives from the Codex client.
const sample = (now, seconds = 4 * 86400) => normalizeUsage("user", {
  accountId: "workspace", ordinaryUsageAllowed: true,
  rateLimits: { primary: { usedPercent: 30, windowDurationMins: 10080, resetsAt: Math.floor((now + seconds * 1000) / 1000) } },
}, now);

test("retry delays follow failure completion, keep the last reading and reset after recovery", async t => {
  const db = fixture(t);
  const initial = Date.now();
  let requests = 0;
  let offline = false;
  const collector = startCollector(db, () => ({
    async read() {
      requests++;
      if (offline) throw new ReadError("account_timeout");
      return sample(Date.now(), 4 * 86400 - (Date.now() - initial) / 1000);
    },
    close() {},
  }));
  const read = () => query(db, "get_budget", "a");
  assert.equal(read().reason, "loading");
  await collector.pending;
  assert.equal(read().canProceed, true);
  offline = true;
  t.mock.timers.tick(60_000);
  await collector.pending;
  for (const delay of [5, 15, 30, 60, 60]) {
    const failed = read();
    assert.equal(failed.reason, "account_timeout");
    assert.equal(failed.canProceed, null);
    assert.equal(failed.weeklyRemainingPercent, undefined);
    assert.equal(failed.lastReadingAgeSeconds, (Date.now() - initial) / 1000);
    const status = query(db, "status", "a");
    assert.equal(status.weeklyRemainingPercent, 70);
    assert.equal(status.canProceed, null);
    assert.equal(Date.parse(failed.retryAt) - Date.now(), delay * 1000);
    const before = requests;
    t.mock.timers.tick(delay * 1000 - 1);
    assert.equal(requests, before);
    t.mock.timers.tick(1);
    await collector.pending;
    assert.equal(requests, before + 1);
  }
  assert.equal(db.prepare("SELECT count(*) AS n FROM samples").get().n, 1);
  offline = false;
  t.mock.timers.tick(60_000);
  await collector.pending;
  assert.equal(read().canProceed, true);
  offline = true;
  t.mock.timers.tick(60_000);
  await collector.pending;
  assert.equal(Date.parse(read().retryAt) - Date.now(), 5000);
  collector.stop();
});

test("restarting preserves the display snapshot and ignores a late result after stop", async t => {
  const db = fixture(t);
  const late = Promise.withResolvers();
  let reads = 0;
  const old = startCollector(db, () => ({
    read: () => ++reads === 1 ? Promise.resolve(sample(Date.now())) : late.promise,
    close() {},
  }));
  await old.pending;
  t.mock.timers.tick(60_000);
  old.stop();
  const next = startCollector(db, () => ({ read: async () => { throw new Error("private info"); }, close() {} }));
  await next.pending;
  const blocked = sample(Date.now());
  blocked.usage.allowed = false;
  late.resolve(blocked);
  await old.pending;
  const status = query(db, "status", "a");
  assert.equal(status.reason, "storage");
  assert.equal(status.weeklyRemainingPercent, 70);
  assert.equal(status.canProceed, null);
  assert.equal(db.prepare("SELECT count(*) AS n FROM blocks").get().n, 0);
  next.stop();
});

test("a stale sample or an expired window only warns, and other profiles have no cached data", async t => {
  const db = fixture(t);
  const collector = startCollector(db, () => ({ read: async () => sample(Date.now()), close() {} }));
  await collector.pending;
  const now = Date.now();
  const read = ts => query(db, "get_budget", "a", ts);
  assert.equal(read(now + 89_999).canProceed, true);
  assert.equal(read(now + 90_000).reason, "stale");
  db.prepare("UPDATE quota_state SET snapshot=?").run(JSON.stringify(sample(now, 10)));
  assert.equal(read(now + 10_000).canProceed, null);
  const previous = process.env.CODEX_HOME;
  try {
    process.env.CODEX_HOME = join(homedir(), "other-profile");
    assert.equal(read(now).reason, "not_started");
    assert.equal(query(db, "status", "a").weeklyRemainingPercent, undefined);
  } finally {
    if (previous == null) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
    collector.stop();
  }
});

test("a quota notification keeps the reading, account change hides even the cached numbers", async t => {
  const db = fixture(t);
  let invalidate;
  let reads = 0;
  const collector = startCollector(db, callback => {
    invalidate = callback;
    return { read: () => ++reads === 1 ? Promise.resolve(sample(Date.now())) : new Promise(() => {}), close() {} };
  });
  await collector.pending;
  invalidate("quota");
  t.mock.timers.tick(0);
  assert.equal(reads, 2);
  assert.equal(query(db, "get_budget", "a").canProceed, true);
  invalidate("account");
  assert.equal(query(db, "get_budget", "a").reason, "loading");
  assert.equal(query(db, "status", "a").weeklyRemainingPercent, undefined);
  collector.stop();
});

test("disconnects back off, and a wake past the scheduled time triggers one read", async t => {
  const db = fixture(t);
  let requests = 0;
  let invalidate;
  const collector = startCollector(db, callback => {
    invalidate = callback;
    return { async read() { requests++; return sample(Date.now()); }, close() {} };
  });
  await collector.pending;
  invalidate("disconnected");
  assert.equal(query(db, "get_budget", "a").reason, "disconnected");
  t.mock.timers.tick(5000);
  await collector.pending;
  t.mock.timers.setTime(Date.now() + 3_600_000);
  assert.equal(query(db, "get_budget", "a").reason, "stale");
  t.mock.timers.tick(5000);
  await collector.pending;
  assert.equal(requests, 3);
  assert.equal(query(db, "get_budget", "a").canProceed, true);
  collector.stop();
});

test("a locked store stops neither the account change nor the next attempt", async t => {
  const db = fixture(t);
  // Fail fast while another connection holds the write lock.
  db.exec("PRAGMA busy_timeout=1");
  const attempts = [];
  let invalidate;
  const collector = startCollector(db, callback => {
    invalidate = callback;
    return {
      read: () => new Promise((resolve, reject) => attempts.push({ resolve, reject })),
      close() {},
    };
  });
  attempts[0].resolve(sample(Date.now()));
  await collector.pending;
  const writer = open();
  try {
    writer.exec("BEGIN EXCLUSIVE");
    // Neither the status of the account change nor that of the failed read can be stored.
    assert.doesNotThrow(() => invalidate("account"));
    assert.equal(attempts.length, 2);
    attempts[1].reject(new ReadError("account_timeout"));
    await collector.pending;
    // The next attempt is still scheduled.
    t.mock.timers.tick(5000);
    assert.equal(attempts.length, 3);
    attempts[2].reject(new ReadError("account_timeout"));
    await collector.pending;
  } finally {
    writer.exec("ROLLBACK");
    writer.close();
  }
  // Once the store is free, a reading lands again.
  t.mock.timers.tick(60_000);
  assert.equal(attempts.length, 4);
  attempts[3].resolve(sample(Date.now()));
  await collector.pending;
  assert.equal(query(db, "get_budget", "a").canProceed, true);
  collector.stop();
});

// A collector whose readings end only when the test ends them.
function manual(t) {
  const db = fixture(t);
  const attempts = [];
  const collector = startCollector(db, () => ({
    read: () => new Promise((resolve, reject) => attempts.push({ resolve, reject })),
    close() {},
  }));
  // The next scheduled attempt succeeds with a fresh sample.
  const land = async () => {
    t.mock.timers.tick(60_000);
    attempts.at(-1).resolve(sample(Date.now()));
    await collector.pending;
  };
  return { attempts, collector, db, land };
}

test("a busy write fails the reading and leaves no transaction open", async t => {
  const { collector, db, land } = manual(t);
  await land();
  const samples = () => db.prepare("SELECT count(*) AS n FROM samples").get().n;
  const status = () => db.prepare("SELECT status FROM quota_state").get().status;
  assert.equal(samples(), 1);
  // Fail fast while another connection holds the write lock.
  db.exec("PRAGMA busy_timeout=1");
  const writer = open();
  try {
    writer.exec("BEGIN EXCLUSIVE");
    await land();
    // The reading could not even start its transaction. None stayed open, and the history is intact.
    assert.equal(samples(), 1);
    assert.equal(query(db, "get_budget", "a").canProceed, true);
  } finally {
    writer.exec("ROLLBACK");
    writer.close();
  }
  // The backoff brings the next reading once the lock is gone.
  await land();
  assert.equal(samples(), 2);
  assert.equal(status(), "ready");
  collector.stop();
});

test("a write that fails inside the reading transaction is rolled back", async t => {
  const { collector, db, land } = manual(t);
  await land();
  const samples = () => db.prepare("SELECT count(*) AS n FROM samples").get().n;
  const status = () => db.prepare("SELECT status FROM quota_state").get().status;
  // The sample is already recorded when the status update fails in the same transaction.
  db.exec("CREATE TEMP TRIGGER refuse BEFORE UPDATE ON quota_state BEGIN SELECT RAISE(ABORT, 'storage is full'); END");
  await land();
  // The transaction rolled back as a whole: the sample went with the failed status.
  assert.equal(samples(), 1);
  // No transaction is left open on the connection.
  assert.equal(query(db, "get_budget", "a").canProceed, true);
  db.exec("DROP TRIGGER refuse");
  await land();
  assert.equal(samples(), 2);
  assert.equal(status(), "ready");
  collector.stop();
});
