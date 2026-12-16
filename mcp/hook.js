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
const { session_id, turn_id } = input ?? {};
const task = typeof session_id === "string" && session_id && typeof turn_id === "string" && turn_id
  ? { session_id, turn_id } : null;

if (mode === "end") {
  if (task) setPriority(task);
  process.exit(0);
}
if (mode === "context") {
  // Replace model-supplied arguments with the actual calling turn.
  console.log(JSON.stringify({ hookSpecificOutput: {
    hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: task ?? {},
  } }));
  process.exit(0);
}

const requested = mode === "prompt" && input?.hook_event_name === "UserPromptSubmit" &&
  !input.agent_id && typeof input.prompt === "string" && /^\s*\[приоритет\](?:\s|$)/iu.test(input.prompt);
input = undefined;
let budget;
try {
  if (mode === "prompt" && task) setPriority({ session_id });
  const sample = await readUsage();
  if (requested && task) setPriority(task, sample.scope);
  budget = measure(sample, "get_budget", task);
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
      ? "Warn the user about the daily overrun. Priority permits this turn only. Usage still counts."
      : "Priority applies to this turn only. Usage still counts.";
  } else if (budget.state === "caution") {
    advice = "Pace exceeds the sustainable rate. Prioritize essential work, limit context and parallelism.";
  }
  console.log(JSON.stringify({ hookSpecificOutput: {
    hookEventName: "UserPromptSubmit",
    additionalContext: summary + ". " + advice + " Follow the codex-quota skill and recheck get_budget at milestones.",
  } }));
}
