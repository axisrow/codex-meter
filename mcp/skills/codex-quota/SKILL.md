---
name: codex-quota
description: Pace Codex work against a shared usage allowance. Use for quota questions, long or multi-stage tasks, expensive analysis, and before delegating work to agents.
---

Use the current turn's Codex Meter budget from the submission hook. If missing, call `get_budget` before expensive work. Check again before delegation, at phase boundaries and after a long operation. Do not poll in a loop.

Follow the current turn's `canProceed` decision. Call `get_budget` without arguments. Only the user's standalone messages `quota off` or `квота выкл` allow a daily overrun in this session (`priority: true`). The commands `quota on` and `квота вкл` restore daily enforcement. The commands `quota status` and `квота статус` only display the current state. Never change the setting yourself or interpret these commands as a request to change model speed.

- **Priority** — If `priority` and `canProceed` are both true, continue the requested task, including necessary delegation. If `overBudget` is true, warn the user that usage counts against the remaining weekly allowance. This exception applies only to `daily_budget` and stays active in that session until the user switches it off.
- **normal** — Work within the reported remaining percentage points. Other sessions draw from the same allowance.
- **caution** — The current pace would exhaust quota early. Prioritize the requested result, narrow reads and run targeted checks. Avoid optional parallel work. Prefer a cheaper model only when available and authorized.
- **paused** without a confirmed daily exception — Do not start another expensive step or agent. Stop at a safe boundary, preserve progress, and briefly report the reason, unfinished work and next budget check time. Brief replies and quota queries remain available.
- `canProceed: null` with `priority: null` — The client did not identify the session, so the tool cannot decide the daily budget. Follow the current turn's hook decision. Without one, stay within the allowance.
- **unknown**, `canProceed: false`, unavailable tools or an expired observation — Verify with a fresh read before heavy work. If it fails, explain the missing data and pause that work.

Use `get_usage` for current windows and `get_usage_history` for historical context. Distinguish the daily budget from the account's remaining percentage. Report forecasts as estimates. A missing forecast does not mean unlimited usage. Check the browser report's own timestamp before using it.

Read only. Never change account limits, request a reset, buy credits, or work around a blocked launch. A timestamp marks when to check again. Only fresh observations can confirm available quota.
