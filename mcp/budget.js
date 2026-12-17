const DAY = 86_400_000;
const round = value => Math.round(value * 1000) / 1000;

export function budget(usage, observations) {
  const { observedAt, windows, allowed } = usage;
  const now = Date.parse(observedAt);
  const weekly = windows.find(w => w.minutes === 7 * 24 * 60);
  const exhausted = allowed === false || windows.some(w => w.remainingPercent === 0);
  if (!weekly || !observations.length) {
    return { observedAt, state: exhausted ? "paused" : "unknown", reason: exhausted ? "account_limit" : "no_weekly_data" };
  }

  const reset = Date.parse(weekly.resetsAt);
  // All sessions share the first measurement of each 24-hour interval.
  const start = observations[0].at + Math.floor((now - observations[0].at) / DAY) * DAY;
  const base = observations.find(row => row.at >= start);
  // The latest reading knows the window's end better than the day's first observation does.
  const end = Math.min(start + DAY, reset);
  const allowance = round(base.remaining * (end - base.at) / (base.until - base.at));
  // A delayed reading from another session must not reopen an exhausted budget.
  const low = observations.reduce((min, row) =>
    row.at >= start ? Math.min(min, row.remaining) : min, weekly.remainingPercent);
  const spent = round(base.remaining - low);
  const left = round(Math.max(0, allowance - spent));
  const first = observations.find(row => row.at >= now - DAY);
  const elapsed = now - first.at;
  const delta = first.remaining - weekly.remainingPercent;
  // A single rounded percentage, or a very short interval, cannot establish a trend.
  const pace = elapsed >= 3_600_000 && delta >= 0 ? delta * DAY / elapsed : null;
  const depletion = pace > 0 ? now + weekly.remainingPercent * DAY / pace : null;
  const early = depletion !== null && depletion < reset;
  // Null permission is unavailable, not a recovery. Only the backend may resume pacing.
  const permitted = allowed === true;
  const state = exhausted || left <= 0 ? "paused" : permitted ? (early ? "caution" : "normal") : "unknown";
  const reason = exhausted ? "account_limit" : left <= 0 ? "daily_budget"
    : permitted ? (early ? "ahead_of_pace" : null) : "permission_unverified";
  return {
    observedAt,
    state,
    reason,
    weeklyRemainingPercent: weekly.remainingPercent,
    resetsAt: weekly.resetsAt,
    budgetUntil: new Date(end).toISOString(),
    allowancePoints: allowance,
    spentPoints: spent,
    remainingPoints: left,
    pacePointsPerDay: pace === null ? null : round(pace),
    projectedExhaustion: early ? new Date(depletion).toISOString() : null,
  };
}
