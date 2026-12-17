import { randomUUID } from "node:crypto";
import { createCodexClient } from "./codex.js";
import { budgetAt, profileKey, record } from "./store.js";

const HEARTBEAT = 5_000;
const LEASE = 3 * HEARTBEAT;
const REFRESH = 60_000;

// Each connected MCP competes for one renewable lease per Codex profile.
export function startCollector(db, connect = createCodexClient) {
  const profile = profileKey();
  const id = randomUUID();
  let active = false;
  let closed = false;
  let pending = false;
  let due = 0;

  // An account change or a lost connection withdraws the last reading. A quota update only asks
  // for an earlier refresh; the reading stays valid until the next one arrives.
  const codex = connect(withdraw => {
    if (active && !closed) {
      due = 0;
      if (withdraw) mark("loading");
      if (!pending) setImmediate(tick);
    }
  });

  // Only the current owner may change its record; a former owner leaves its successor alone.
  const owned = (set, ...values) =>
    db.prepare(`UPDATE live_quota SET ${set} WHERE profile=? AND owner=?`).run(...values, profile, id);

  function mark(status) {
    try {
      owned("status=?", status);
    } catch {
      // Stop extending the lease if we cannot invalidate a failed observation.
      active = false;
      codex.close();
    }
  }

  function claim(now) {
    const row = db.prepare("SELECT owner, lease_until FROM live_quota WHERE profile=?").get(profile);
    // Allow for another contender taking a slightly later timestamp; recover after a clock rollback.
    const future = now + 2 * LEASE;
    if (row && row.lease_until > now && row.lease_until <= future) {
      if (!active || row.owner !== id) return false;
      return owned("lease_until=?", now + LEASE).changes === 1;
    }
    due = 0;
    return db.prepare(
      "INSERT INTO live_quota VALUES (?, ?, ?, 'loading', NULL) ON CONFLICT(profile) DO UPDATE SET " +
      "owner=excluded.owner, lease_until=excluded.lease_until, status='loading', snapshot=NULL " +
      "WHERE lease_until<=? OR lease_until>?"
    ).run(profile, id, now + LEASE, now, future).changes === 1;
  }

  async function refresh(now) {
    pending = true;
    try {
      const sample = await codex.read();
      if (!active || closed) return;
      db.exec("BEGIN IMMEDIATE");
      try {
        // A former owner must never overwrite its successor, including in the shared history.
        const written = db.prepare(
          "UPDATE live_quota SET status='ready', snapshot=? WHERE profile=? AND owner=? AND lease_until>?"
        ).run(JSON.stringify(sample), profile, id, Date.now());
        if (written.changes) {
          record(db, sample);
          const { budgetUntil } = budgetAt(db, sample);
          due = Math.min(now + REFRESH, budgetUntil ? Date.parse(budgetUntil) : Infinity,
            ...sample.usage.windows.map(w => Date.parse(w.resetsAt)));
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    } catch {
      if (active && !closed) {
        due = now + REFRESH;
        mark("failed");
      }
    } finally {
      pending = false;
    }
  }

  function tick() {
    if (closed) return;
    const now = Date.now();
    try {
      active = claim(now);
    } catch {
      active = false;
    }
    if (!active) {
      codex.close();
      due = 0;
    } else if (!pending && now >= due) {
      void refresh(now);
    }
  }

  const timer = setInterval(tick, HEARTBEAT);
  tick();
  return () => {
    closed = true;
    clearInterval(timer);
    codex.close();
    if (active) owned("lease_until=0");
  };
}
