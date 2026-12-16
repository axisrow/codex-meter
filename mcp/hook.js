import { text } from "node:stream/consumers";
import { readUsage } from "./codex.js";
import { measure, setPriority } from "./store.js";

const mode = process.argv[2];
let input;
try {
  input = JSON.parse(await text(process.stdin));
} catch {
  input = {};
}
// A session that loaded older hook definitions can still name a removed mode.
if (mode !== "prompt" && mode !== "agent") process.exit(0);
const session = typeof input?.session_id === "string" && input.session_id.trim()
  ? { session_id: input.session_id } : null;

const command = mode === "prompt" && input?.hook_event_name === "UserPromptSubmit" &&
  !input.agent_id && typeof input.prompt === "string" && /^приоритет\s+(вкл|выкл)$/iu.exec(input.prompt.trim());
input = undefined;
if (command) {
  // Handle control messages locally without spending a model turn.
  let reason = "Не удалось изменить приоритет этой сессии.";
  if (session) {
    try {
      const enable = command[1].toLowerCase() === "вкл";
      let scope = null;
      if (enable) {
        const reading = await readUsage();
        // Activation records its observation, so later checks count spending since then.
        measure(reading, "get_budget", session);
        scope = reading.scope;
      }
      setPriority(session.session_id, scope);
      reason = enable ? "Приоритет сессии включён." : "Приоритет сессии выключен.";
    } catch {
      reason = "Не удалось изменить приоритет. Проверьте подключение к Codex и локальное хранилище.";
    }
  }
  console.log(JSON.stringify({ decision: "block", reason }));
  process.exit(0);
}

let budget;
try {
  budget = measure(await readUsage(), "get_budget", session);
} catch {
  budget = { state: "unknown", canProceed: false, reason: "Live Codex quota unavailable" };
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
