import { text } from "node:stream/consumers";
import { open, query, setPriority, unavailable } from "./store.js";

const mode = process.argv[2];
let input;
try {
  input = JSON.parse(await text(process.stdin));
} catch {
  input = {};
}
// A session that loaded older hook definitions can still name a removed mode.
if (mode !== "prompt" && mode !== "agent") process.exit(0);
const session = typeof input?.session_id === "string" ? input.session_id.trim() : "";

const command = mode === "prompt" && input?.hook_event_name === "UserPromptSubmit" &&
  !input.agent_id && typeof input.prompt === "string" &&
  /^(?:приоритет\s+(вкл|выкл)|priority\s+(on|off))$/iu.exec(input.prompt.trim());
input = undefined;
if (command) {
  // Handle control messages locally without spending a model turn.
  const [, russian, english] = command;
  const enable = english ? english.toLowerCase() === "on" : russian.toLowerCase() === "вкл";
  let reason = english ? "Could not change priority for this session." : "Не удалось изменить приоритет этой сессии.";
  if (session) {
    try {
      setPriority(session, enable);
      reason = english
        ? (enable ? "Session priority enabled." : "Session priority disabled.")
        : (enable ? "Приоритет сессии включён." : "Приоритет сессии выключен.");
    } catch {
      reason = english
        ? "Could not change priority. Check your Codex connection and local storage."
        : "Не удалось изменить приоритет. Проверьте подключение к Codex и локальное хранилище.";
    }
  }
  console.log(JSON.stringify({ decision: "block", reason }));
  process.exit(0);
}

let db;
let budget;
try {
  db = open({ readOnly: true });
  budget = query(db, "get_budget", session) ?? unavailable();
} catch (error) {
  // A missing database or a failed refresh must not grant delegation.
  budget = unavailable(error);
} finally {
  db?.close();
}

const summary = "Codex quota: " + JSON.stringify(budget);
if (mode === "agent") {
  if (!budget.canProceed) {
    console.log(JSON.stringify({ hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: summary + ". Pause delegation. Check get_budget before resuming.",
    } }));
  }
} else {
  let advice = "Stay within the shared allowance.";
  if (!budget.canProceed) {
    advice = "Pause expensive work and delegation. Brief answers and quota checks are OK. Tell the user why.";
  } else if (budget.priority) {
    advice = budget.overBudget
      ? "Warn the user about the daily overrun. Session priority is enabled. Usage still counts."
      : "Session priority is enabled. Usage still counts.";
  } else if (budget.state === "caution") {
    advice = "Pace exceeds the sustainable rate. Prioritize essential work, limit context and parallelism.";
  }
  console.log(JSON.stringify({ hookSpecificOutput: {
    hookEventName: "UserPromptSubmit",
    additionalContext: summary + ". " + advice + " Follow the codex-quota skill and recheck get_budget at milestones.",
  } }));
}
