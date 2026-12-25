const DAY = 86_400_000;
const round = value => Math.round(value * 1000) / 1000;

export function budget(usage, observations, paceLimitPoints = 20) {
  const { observedAt, windows, allowed } = usage;
  const weekly = windows.find(w => w.minutes === 7 * 24 * 60);
  const exhausted = allowed === false || windows.some(w => w.remainingPercent === 0);
  if (!weekly || !observations.length) {
    return { observedAt, state: exhausted ? "paused" : "unknown", reason: exhausted ? "account_limit" : "no_weekly_data" };
  }

  // Compare the newest balance and its own timestamp, even for an out-of-order read.
  const at = Date.parse(observedAt);
  const latest = observations.at(-1);
  const { at: now, until: reset, remaining } = latest.at > at ? latest
    : { at, until: Date.parse(weekly.resetsAt), remaining: weekly.remainingPercent };
  const target = Math.min(100, 100 * (reset - now) / (weekly.minutes * 60_000));
  const overBudget = remaining <= target - paceLimitPoints;
  // All sessions share the first measurement of each 24-hour interval.
  const start = observations[0].at + Math.floor((now - observations[0].at) / DAY) * DAY;
  const base = observations.find(row => row.at >= start);
  // The latest reading knows the window's end better than the day's first observation does.
  const end = Math.min(start + DAY, reset);
  const allowance = round(base.remaining * (end - base.at) / (base.until - base.at));
  // Keep the daily high-water mark for reporting, independently of the weekly threshold.
  const low = observations.reduce((min, row) =>
    row.at >= start ? Math.min(min, row.remaining) : min, remaining);
  const spent = round(base.remaining - low);
  const left = round(Math.max(0, allowance - spent));
  const first = observations.find(row => row.at >= now - DAY);
  const elapsed = now - first.at;
  const delta = first.remaining - remaining;
  // A single rounded percentage, or a very short interval, cannot establish a trend.
  const pace = elapsed >= 3_600_000 && delta >= 0 ? delta * DAY / elapsed : null;
  const depletion = pace > 0 ? now + remaining * DAY / pace : null;
  const early = depletion !== null && depletion < reset;
  // Null permission is unavailable, not a recovery. Only the backend may resume pacing.
  const permitted = allowed === true;
  const accountLimit = exhausted || remaining === 0;
  const state = accountLimit || overBudget ? "paused" : permitted ? (early ? "caution" : "normal") : "unknown";
  const reason = accountLimit ? "account_limit" : overBudget ? "pace_limit"
    : permitted ? (early ? "ahead_of_pace" : null) : "permission_unverified";
  return {
    observedAt: new Date(now).toISOString(),
    state,
    reason,
    weeklyRemainingPercent: remaining,
    weeklyTargetPercent: round(target),
    paceDeltaPoints: round(remaining - target),
    paceLimitPoints,
    pauseAtPercent: Math.max(0, round(target - paceLimitPoints)),
    overBudget,
    resetsAt: new Date(reset).toISOString(),
    budgetUntil: new Date(end).toISOString(),
    allowancePoints: allowance,
    spentPoints: spent,
    remainingPoints: left,
    pacePointsPerDay: pace === null ? null : round(pace),
    projectedExhaustion: early ? new Date(depletion).toISOString() : null,
  };
}
