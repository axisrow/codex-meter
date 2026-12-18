import { createCodexClient, ReadError } from "./codex.js";
import { budgetAt, profileKey, record } from "./store.js";

const RETRY = [5_000, 15_000, 30_000, 60_000];

// One collector per service, independent of the lifetime of any MCP client.
export function startCollector(db, connect = createCodexClient) {
  const profile = profileKey();
  const mark = db.prepare(
    "UPDATE quota_state SET status=?, retry_at=?, snapshot=CASE WHEN ? THEN NULL ELSE snapshot END WHERE profile=?"
  );
  db.prepare(
    "INSERT INTO quota_state(profile,status) VALUES (?, 'loading') ON CONFLICT(profile) DO UPDATE SET status='loading', retry_at=NULL"
  ).run(profile);

  let closed = false;
  let pending;
  let timer;
  let failures = 0;
  let due = 0;
  const codex = connect(event => {
    if (closed) return;
    if (event === "disconnected") return failed(event);
    if (event === "account") {
      // Like failed(), the account change must not stop the service on a busy or unavailable file.
      try { mark.run("loading", null, 1, profile); } catch {}
    }
    // read() already retries notifications received between the two RPC replies.
    if (!pending) {
      clearTimeout(timer);
      due = 0;
      tick();
    }
  });

  function schedule(when) {
    due = when;
    clearTimeout(timer);
    // Recheck wall time after sleep, even if the monotonic timer stopped on suspend.
    timer = setTimeout(tick, Math.min(5_000, Math.max(0, due - Date.now())));
  }

  function tick() {
    if (closed || pending) return;
    if (Date.now() < due) return schedule(due);
    pending = refresh().catch(error => {
      if (!closed) failed(error instanceof ReadError ? error.message : "storage");
    }).finally(() => { pending = undefined; });
  }

  function failed(reason) {
    const next = Date.now() + RETRY[Math.min(failures++, RETRY.length - 1)];
    try {
      mark.run(reason, next, Number(reason === "sign_in"), profile);
    } catch {
      // The next attempt must still run after a busy or unavailable SQLite file.
    }
    schedule(next);
  }

  async function refresh() {
    const sample = await codex.read();
    if (closed) return;
    db.exec("BEGIN IMMEDIATE");
    try {
      record(db, sample);
      const { budgetUntil } = budgetAt(db, sample);
      db.prepare("UPDATE quota_state SET status='ready', snapshot=?, retry_at=NULL WHERE profile=?")
        .run(JSON.stringify(sample), profile);
      db.exec("COMMIT");
      failures = 0;
      schedule(Math.min(Date.now() + 60_000, budgetUntil ? Date.parse(budgetUntil) : Infinity,
        ...sample.usage.windows.map(w => Date.parse(w.resetsAt))));
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  tick();
  return {
    get pending() { return pending; },
    stop() {
      closed = true;
      clearTimeout(timer);
      codex.close();
      mark.run("stopped", null, 0, profile);
    },
  };
}
