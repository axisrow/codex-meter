import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { budget } from "./budget.js";

function open() {
  const dir = join(homedir(), ".codex-meter");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dir, "usage.sqlite"));
  db.exec("PRAGMA busy_timeout=2000");
  db.exec(
    "CREATE TABLE IF NOT EXISTS samples (scope TEXT, at INTEGER, until INTEGER, remaining REAL, PRIMARY KEY(scope, at));" +
    "CREATE TABLE IF NOT EXISTS browser (scope TEXT PRIMARY KEY, at INTEGER, report TEXT);" +
    "CREATE TABLE IF NOT EXISTS session_priority (session TEXT PRIMARY KEY, scope TEXT NOT NULL);" +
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

// This writer is used only by the local lifecycle hooks, never by an MCP request.
export function setPriority(sessionId, scope) {
  if (!sessionId) return;
  const db = open();
  try {
    if (scope) {
      db.prepare("INSERT OR REPLACE INTO session_priority VALUES (?, ?)").run(sessionId, scope);
    } else {
      db.prepare("DELETE FROM session_priority WHERE session=?").run(sessionId);
    }
  } finally {
    db.close();
  }
}

export function measure({ scope, usage }, tool, session) {
  const db = open();
  const at = Date.parse(usage.observedAt);
  const weekly = usage.windows.find(w => w.minutes === 10080);
  const until = weekly && Date.parse(weekly.resetsAt);
  try {
    // Serialize the observation and the baseline read across MCP servers and hooks.
    db.exec("BEGIN IMMEDIATE");
    if (weekly) {
      db.prepare("INSERT OR IGNORE INTO samples VALUES (?, ?, ?, ?)").run(scope, at, until, weekly.remainingPercent);
    }
    // The weekly balance alone cannot show a short-window limit or a missing permission.
    if (usage.allowed !== true || usage.windows.some(w => w.remainingPercent === 0)) {
      db.prepare("INSERT OR IGNORE INTO blocks VALUES (?, ?)").run(scope, at);
    }
    let result = usage;
    if (tool === "get_budget") {
      // The service sometimes reports the same reset a few seconds apart. Rows newer than this
      // reading stay included, so one processed late cannot reopen the budget they closed.
      const rows = weekly ? db.prepare(
        "SELECT at, until, remaining FROM samples WHERE scope=? AND until>? AND abs(until-?)<=60000 ORDER BY at"
      ).all(scope, at, until) : [];
      const known = Boolean(session?.session_id);
      const priority = known && Boolean(db.prepare(
        "SELECT 1 FROM session_priority WHERE session=? AND scope=?"
      ).get(session.session_id, scope));
      // A reading older than a blocked or unverified observation is superseded. Newer samples that
      // are allowed and above zero already tighten the remainder through the lowest balance.
      const blockedSince = Boolean(db.prepare(
        "SELECT 1 FROM blocks WHERE scope=? AND at>? LIMIT 1"
      ).get(scope, at));
      result = budget(usage, rows);
      const now = Date.now();
      const fresh = at <= now && now - at < 90_000 && now < Date.parse(result.budgetUntil) &&
        usage.windows.every(w => now < Date.parse(w.resetsAt));
      // null marks a session the caller did not name: the tool cannot tell whether it has priority.
      result.priority = known ? priority : null;
      result.overBudget = result.remainingPoints == null ? null : result.remainingPoints === 0;
      result.canProceed = false;
      if (fresh && usage.allowed === true && !blockedSince) {
        if (result.state !== "paused" || (priority && result.reason === "daily_budget")) {
          result.canProceed = true;
        } else if (!known && result.reason === "daily_budget") {
          // The daily decision for an unnamed session belongs to this turn's hook, which knows it.
          result.canProceed = null;
        }
      }
    } else if (tool === "get_usage_history") {
      result = history(db, scope, at);
    }
    db.exec("COMMIT");
    return result;
  } finally {
    db.close();
  }
}
