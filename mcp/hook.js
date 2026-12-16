import { readUsage } from "./codex.js";
import { measure } from "./store.js";

// Match the event in hooks.json. No need to parse or log a prompt or tool arguments.
process.stdin.resume();
let budget;
try {
  budget = measure(await readUsage(), "get_budget");
} catch {
  budget = { state: "unknown", reason: "Live Codex quota unavailable" };
}

const stop = budget.state === "paused" || budget.state === "unknown";
const summary = "Codex quota: " + JSON.stringify(budget);
if (process.argv[2] === "agent") {
  if (stop) {
    console.log(JSON.stringify({ hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: summary + ". Pause delegation. Check get_budget before resuming.",
    } }));
  }
} else {
  const advice = stop
    ? "Pause expensive work and delegation. Brief answers and quota checks are OK. Tell the user why."
    : budget.state === "caution"
      ? "Pace exceeds the sustainable rate. Prioritize essential work, limit context and parallelism."
      : "Stay within the shared allowance.";
  console.log(JSON.stringify({ hookSpecificOutput: {
    hookEventName: "UserPromptSubmit",
    additionalContext: summary + ". " + advice + " Follow the codex-quota skill and recheck get_budget at milestones.",
  } }));
}
