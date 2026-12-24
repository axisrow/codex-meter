import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { budget } from "./budget.js";

export function open({ readOnly = false } = {}) {
  const dir = join(homedir(), ".codex-meter");
  if (!readOnly) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dir, "usage.sqlite"), { readOnly });
  if (readOnly) {
    db.exec("PRAGMA busy_timeout=20");
    return db;
  }
  db.exec("PRAGMA busy_timeout=2000");
  // Hooks read with a 20 ms budget while the collector writes. WAL keeps readers off the writer's lock.
  db.exec("PRAGMA journal_mode=WAL");
  db.exec(
    "CREATE TABLE IF NOT EXISTS quota_state (profile TEXT PRIMARY KEY, status TEXT NOT NULL, snapshot TEXT, retry_at INTEGER);" +
    "CREATE TABLE IF NOT EXISTS samples (scope TEXT, at INTEGER, until INTEGER, remaining REAL, PRIMARY KEY(scope, at));" +
    "CREATE TABLE IF NOT EXISTS browser (scope TEXT PRIMARY KEY, at INTEGER, report TEXT);" +
    "CREATE TABLE IF NOT EXISTS session_priority (session TEXT PRIMARY KEY, scope TEXT NOT NULL);" +
    "CREATE TABLE IF NOT EXISTS session_pace (session TEXT NOT NULL, scope TEXT NOT NULL, " +
    "points INTEGER NOT NULL CHECK(points BETWEEN 1 AND 100), PRIMARY KEY(session, scope));" +
    "CREATE TABLE IF NOT EXISTS blocks (scope TEXT, at INTEGER, PRIMARY KEY(scope, at))"
  );
  return db;
}

export function saveBrowserReport(scope, at, report) {
  const db = open();
  try {
    db.prepare(
      "INSERT INTO browser VALUES (?, ?, ?) ON CONFLICT(scope) DO UPDATE SET at=excluded.at, report=excluded.report WHERE excluded.at > browser.at"
    ).run(scope, at, JSON.stringify(report));
  } finally {
    db.close();
  }
}

function history(db, scope, at) {
  const row = db.prepare("SELECT report FROM browser WHERE scope=?").get(scope);
  const since = (Math.floor(at / 86_400_000) - 44) * 86_400_000;
  const samples = db.prepare(
    "SELECT at, until, remaining FROM samples WHERE scope=? AND at BETWEEN ? AND ? ORDER BY at"
  );
  const daily = [];
  let first;
  for (const sample of samples.iterate(scope, since, at)) {
    const observedAt = new Date(sample.at).toISOString();
    const date = observedAt.slice(0, 10);
    // Keep distinct windows on the same UTC date separate.
    if (daily.at(-1)?.date !== date || Math.abs(sample.until - first.until) > 60_000) {
      first = sample;
      daily.push({ date, firstObservedAt: observedAt });
    }
    const change = first.remaining - sample.remaining;
    Object.assign(daily.at(-1), {
      observedAt, weeklyRemainingPercent: sample.remaining,
      observedSpentPoints: sample !== first && change >= 0 ? change : null,
    });
  }
  return { daily: daily.reverse(), browser: row ? JSON.parse(row.report) : null };
}

export function profileKey() {
  const profile = resolve(process.env.CODEX_HOME || join(homedir(), ".codex"));
  return createHash("sha256").update(profile).digest("hex");
}

// Publish the observation and the ledger change in the same transaction.
export function record(db, { scope, usage }) {
  const at = Date.parse(usage.observedAt);
  const weekly = usage.windows.find(w => w.minutes === 10080);
  if (weekly) {
    db.prepare("INSERT OR IGNORE INTO samples VALUES (?, ?, ?, ?)")
      .run(scope, at, Date.parse(weekly.resetsAt), weekly.remainingPercent);
  }
  if (usage.allowed !== true || usage.windows.some(w => w.remainingPercent === 0)) {
    db.prepare("INSERT OR IGNORE INTO blocks VALUES (?, ?)").run(scope, at);
  }
}

// The budget of a sample, from the observations that share its weekly window.
export function budgetAt(db, { scope, usage }, paceLimitPoints) {
  const weekly = usage.windows.find(w => w.minutes === 10080);
  // Keep newer evidence, even when a delayed sample is processed out of order.
  const rows = weekly ? db.prepare(
    "SELECT at, until, remaining FROM samples WHERE scope=? AND until>? AND abs(until-?)<=60000 ORDER BY at"
  ).all(scope, Date.parse(usage.observedAt), Date.parse(weekly.resetsAt)) : [];
  return budget(usage, rows, paceLimitPoints);
}

export function decision(db, sample, sessionId, now = Date.now()) {
  const { scope, usage } = sample;
  const limit = sessionId ? db.prepare("SELECT points FROM session_pace WHERE session=? AND scope=?")
    .get(sessionId, scope)?.points : undefined;
  const result = budgetAt(db, sample, limit);
  const at = Date.parse(usage.observedAt);
  const priority = sessionId ? Boolean(db.prepare(
    "SELECT 1 FROM session_priority WHERE session=? AND scope=?"
  ).get(sessionId, scope)) : null;
  const blockedSince = db.prepare("SELECT 1 FROM blocks WHERE scope=? AND at>? LIMIT 1").get(scope, at);
  result.priority = priority;
  result.overBudget ??= null;
  if (priority && result.reason === "pace_limit" && usage.allowed == null) {
    result.state = "unknown";
    result.reason = "permission_unverified";
  }
  result.canProceed = false;
  if (!blockedSince && result.state === "unknown") result.canProceed = null;
  if (usage.allowed === true && !blockedSince && now < Date.parse(result.budgetUntil)) {
    // When the client omits the session ID the prompt hook decides the exception.
    result.canProceed = result.reason === "pace_limit" ? priority : result.state !== "paused";
  }
  return result;
}

function fresh(usage, now) {
  const age = now - Date.parse(usage.observedAt);
  return age >= 0 && age < 90_000 && usage.windows.every(w => now < Date.parse(w.resetsAt));
}

function current(db, now) {
  const row = db.prepare("SELECT status, snapshot, retry_at FROM quota_state WHERE profile=?").get(profileKey());
  const sample = JSON.parse(row?.snapshot ?? null);
  const reason = row?.status === "ready" ? (sample && fresh(sample.usage, now) ? null : "stale")
    : row?.status ?? "not_started";
  return { sample, reason, retryAt: row?.retry_at };
}

export function unavailable(reason = "storage", retryAt, usage, now = Date.now()) {
  return {
    state: "unknown", canProceed: null, priority: null, overBudget: null, reason,
    lastReadingAgeSeconds: usage ? Math.max(0, Math.floor((now - Date.parse(usage.observedAt)) / 1000)) : null,
    retryAt: retryAt ? new Date(retryAt).toISOString() : null,
  };
}

export function query(db, tool, sessionId, now = Date.now()) {
  db.exec("BEGIN");
  try {
    const { sample, reason, retryAt } = current(db, now);
    if (!reason && tool === "get_usage") return sample.usage;
    if (!reason && tool === "get_usage_history") return history(db, sample.scope, Date.parse(sample.usage.observedAt));
    const result = sample && (!reason || tool === "status") ? decision(db, sample, sessionId, now) : null;
    if (!reason && (!result.budgetUntil || now < Date.parse(result.budgetUntil))) return result;

    const warning = unavailable(reason ?? "stale", retryAt, sample?.usage, now);
    if (tool !== "status") return warning;
    // Only the local status command may display historical numbers. Never reuse their decision.
    if (result) return { ...result, ...warning, priority: result.priority };
    if (!db.prepare("SELECT 1 FROM session_priority WHERE session=?").get(sessionId)) warning.priority = false;
    return warning;
  } finally {
    db.exec("COMMIT");
  }
}

// Only the user's local prompt hook can change a session's preference.
export function setQuotaControl(sessionId, value) {
  if (!sessionId) throw new Error("Missing session");
  if (value !== "on" && value !== "off" && !(Number.isInteger(value) && value >= 1 && value <= 100)) {
    throw new RangeError("Invalid pace limit");
  }
  const db = open();
  try {
    db.exec("BEGIN IMMEDIATE");
    if (value === "on") {
      db.prepare("DELETE FROM session_priority WHERE session=?").run(sessionId);
    } else {
      const { sample, reason } = current(db, Date.now());
      if (reason) throw new Error("Fresh account unavailable");
      if (value === "off") {
        db.prepare("INSERT OR REPLACE INTO session_priority VALUES (?, ?)").run(sessionId, sample.scope);
      } else {
        db.prepare("INSERT OR REPLACE INTO session_pace VALUES (?, ?, ?)").run(sessionId, sample.scope, value);
        db.prepare("DELETE FROM session_priority WHERE session=? AND scope=?").run(sessionId, sample.scope);
      }
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}
