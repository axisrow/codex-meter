---
name: codex-quota
description: Explain the measured Codex budget, recent spending and pace when explicitly requested.
---

Use `get_budget` without arguments. Compare `weeklyRemainingPercent` with `weeklyTargetPercent`. A negative `paceDeltaPoints` means the balance is below target. Show the session tolerance in percentage points and the current pause threshold (`pauseAtPercent`). Daily spending and forecasts are informational.

- For `unknown`, missing tools or stale readings, warn that Meter cannot verify the budget. Work can continue. Never report stale figures as current.
- A confirmed account limit always takes precedence.
- For `pace_limit`, check `canProceed` and `priority` before explaining the pause. If the client omits the session ID, defer to the prompt hook.
- The user's standalone `quota 20` or `квота 20` sets the tolerance and enables control for this account and session. Accept integers from 1 to 100, default 20. At a 60% target and 20-point tolerance the pause starts at 40% remaining.
- `quota off` or `квота выкл` suspends pace control. `quota on` or `квота вкл` restores the saved value. `quota status` or `квота статус` shows local status.

Use `get_usage` for current windows and `get_usage_history` for historical context. Check the browser report's own timestamp. Do not poll, change session settings, request a reset or buy credits.
