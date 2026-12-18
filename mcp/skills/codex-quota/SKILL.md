---
name: codex-quota
description: Explain the measured Codex budget, recent spending and pace when explicitly requested.
---

Use `get_budget` without arguments. Explain the weekly balance separately from the local daily allowance, consumption and remainder in percentage points. Report the next budget period in local time. Estimates depend on observed usage. A missing forecast does not mean unlimited usage.

- For `unknown`, missing tools or stale readings, warn that Meter cannot verify the budget. Work can continue. Never report stale figures as current.
- For a confirmed account limit, explain the pause. A daily exception cannot override it.
- For `daily_budget`, explain whether a session exception applies. If the client omits the session ID, defer to the prompt hook. Only the user's standalone `quota off` or `квота выкл` can allow daily overrun. Usage still counts against the weekly balance.
- `quota on` or `квота вкл` restores daily control. `quota status` or `квота статус` shows local status.

Use `get_usage` for current windows and `get_usage_history` for historical context. Check the browser report's own timestamp. Do not poll, change session settings, request a reset or buy credits.
