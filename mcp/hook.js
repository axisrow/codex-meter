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
  /^(?:квота\s+(вкл|выкл|статус)|quota\s+(on|off|status))$/u.exec(input.prompt.trim().toLowerCase());
input = undefined;
const action = command && (command[1] ?? command[2]);
const translate = (ru, en) => command[2] ? en : ru;

// Consume the standalone command locally without starting a model turn.
function reply(reason) {
  console.log(JSON.stringify({ decision: "block", reason }));
  process.exit(0);
}

if (command && !session) reply(translate("Не удалось определить сессию.", "Could not identify the session."));
if (command && action !== "статус" && action !== "status") {
  // The stored priority flag is the exception to daily quota enforcement.
  const allowOverrun = action === "выкл" || action === "off";
  try {
    setPriority(session, allowOverrun);
  } catch {
    reply(translate("Не удалось изменить контроль квоты. Проверьте подключение к Codex и локальное хранилище.",
      "Could not change quota control. Check your Codex connection and local storage."));
  }
  reply(allowOverrun
    ? translate("Контроль дневной квоты выключен для этой сессии.", "Daily quota control is off for this session.")
    : translate("Контроль дневной квоты включён для этой сессии.", "Daily quota control is on for this session."));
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

if (command) {
  if (budget.priority == null) reply(translate("Нет свежих данных о квоте.", "No fresh quota data available."));
  const locale = translate("ru-RU", "en-US");
  const format = new Intl.NumberFormat(locale, { maximumFractionDigits: 3 });
  const points = value => format.format(value) + translate(" п. п.", " pp");
  const control = budget.priority ? translate("ВЫКЛ", "OFF") : translate("ВКЛ", "ON");
  const lines = [translate("Контроль дневной квоты", "Daily quota control") + " — " + control];
  if (budget.weeklyRemainingPercent != null) {
    lines.push(
      translate("Остаток на неделю", "Weekly remaining") + " — " + format.format(budget.weeklyRemainingPercent) + "%",
      translate("Дневной бюджет", "Daily budget") + " — " + points(budget.allowancePoints),
      translate("Потрачено", "Spent") + " — " + points(budget.spentPoints),
      translate("Остаток бюджета", "Budget remaining") + " — " + points(budget.remainingPoints),
    );
  }
  let state = translate("Работа разрешена", "Work allowed");
  if (budget.reason === "account_limit") state = translate("Пауза по лимиту аккаунта", "Paused by account limit");
  else if (!budget.canProceed) state = budget.reason === "daily_budget"
    ? translate("Пауза по дневному бюджету", "Paused by daily budget")
    : translate("Доступность квоты не подтверждена", "Quota availability unconfirmed");
  else if (budget.overBudget) state = translate("Бюджет исчерпан, перерасход разрешён", "Budget spent, overrun allowed");
  else if (budget.state === "caution") state = translate("Расход опережает план", "Ahead of pace");
  lines.push(translate("Статус", "Status") + " — " + state);
  if (budget.budgetUntil) {
    const until = new Date(budget.budgetUntil).toLocaleString(locale, { dateStyle: "medium", timeStyle: "medium" });
    lines.push(translate("Следующий период", "Next budget period") + " — " + until);
  }
  reply(lines.join("\n"));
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
      ? "Warn the user about the daily overrun. Daily quota control is off for this session. Usage still counts."
      : "Daily quota control is off for this session. Usage still counts.";
  } else if (budget.state === "caution") {
    advice = "Pace exceeds the sustainable rate. Prioritize essential work, limit context and parallelism.";
  }
  console.log(JSON.stringify({ hookSpecificOutput: {
    hookEventName: "UserPromptSubmit",
    additionalContext: summary + ". " + advice + " Follow the codex-quota skill and recheck get_budget at milestones.",
  } }));
}
