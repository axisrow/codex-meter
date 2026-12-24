import { lstatSync, unlinkSync } from "node:fs";
import { createServer } from "node:net";
import { text } from "node:stream/consumers";
import { open, query, setQuotaControl, unavailable } from "./store.js";

// Consume the standalone command locally without starting a model turn.
const reply = reason => ({ decision: "block", reason });

export function handleHook(mode, input) {
  if (mode !== "prompt" && mode !== "agent") return;
  const session = typeof input?.session_id === "string" ? input.session_id.trim() : "";

  const command = mode === "prompt" && input?.hook_event_name === "UserPromptSubmit" &&
    !input.agent_id && typeof input.prompt === "string" &&
    /^(квота|quota)\s+(\S+)$/u.exec(input.prompt.trim().toLowerCase());
  const translate = (ru, en) => command?.[1] === "quota" ? en : ru;
  const arg = command?.[2];
  let action;
  if (arg === translate("вкл", "on")) action = "on";
  else if (arg === translate("выкл", "off")) action = "off";
  else if (arg === translate("статус", "status")) action = "status";
  else if (/^[+−-]?\d+(?:[.,]\d+)?%?$/.test(arg)) action = /^\d+$/.test(arg) ? Number(arg) : NaN;

  if (action !== undefined && !session) return reply(translate("Не удалось определить сессию.", "Could not identify the session."));
  if (action !== undefined && action !== "status") {
    try {
      setQuotaControl(session, action);
    } catch (error) {
      if (error instanceof RangeError) return reply(translate(
        "Укажите целое число от 1 до 100. Например, «квота 20».", "Enter a whole number from 1 to 100, for example “quota 20”."));
      if (error.message === "Fresh account unavailable") {
        return reply(translate("Контроль не изменён. Нет свежих данных аккаунта. Пока Meter недоступен, работа продолжается.",
          "Control unchanged. No fresh account data. Work continues while Meter is unavailable."));
      }
      return reply(translate("Контроль не изменён. Проверьте локальное хранилище.",
        "Control unchanged. Check local storage."));
    }
    if (typeof action === "number") return reply(translate(
      `Контроль темпа включён для этой сессии. Пауза при отклонении от графика на −${action} п. п.`,
      `Pace control is on for this session. Work pauses at −${action} pp against the weekly target.`));
    return reply(action === "off"
      ? translate("Контроль темпа выключен для этой сессии.", "Pace control is off for this session.")
      : translate("Контроль темпа включён для этой сессии.", "Pace control is on for this session."));
  }

  let db;
  let budget;
  try {
    db = open({ readOnly: true });
    budget = query(db, action === "status" ? "status" : "get_budget", session);
  } catch (error) {
    budget = unavailable(error.errcode === 14 ? "not_started" : "storage");
    if (budget.reason === "not_started") budget.priority = false;
  } finally {
    db?.close();
  }

  if (action === "status") {
    const locale = translate("ru-RU", "en-US");
    const format = new Intl.NumberFormat(locale, { maximumFractionDigits: 3 });
    const points = value => format.format(value) + translate(" п. п.", " pp");
    const control = budget.priority == null ? translate("неизвестно", "unknown") : budget.priority ? translate("ВЫКЛ", "OFF") : translate("ВКЛ", "ON");
    const lines = [translate("Контроль темпа", "Pace control") + " — " + control];
    if (budget.weeklyRemainingPercent != null) {
      lines.push(
        translate("Остаток на неделю", "Weekly remaining") + " — " + format.format(budget.weeklyRemainingPercent) + "%",
        translate("По графику", "Weekly target") + " — " + format.format(budget.weeklyTargetPercent) + "%",
        translate("Отклонение ", "Difference ") + points(budget.paceDeltaPoints),
        translate("Допуск", "Tolerance") + " — " + points(budget.paceLimitPoints),
      );
      if (!budget.priority && budget.state !== "unknown") {
        const threshold = format.format(budget.pauseAtPercent) + "%";
        lines.push(translate(`Пауза при остатке ${threshold} или меньше`, `Pause at ${threshold} remaining or less`));
      }
      lines.push(
        translate("Дневной бюджет", "Daily budget") + " — " + points(budget.allowancePoints),
        translate("Потрачено", "Spent") + " — " + points(budget.spentPoints),
        translate("Остаток бюджета", "Budget remaining") + " — " + points(budget.remainingPoints),
      );
    }
    if (budget.state === "unknown") {
      const age = budget.lastReadingAgeSeconds;
      if (age != null) {
        const elapsed = age < 60 ? age + translate(" с", "s") : Math.floor(age / 60) + translate(" мин", "m");
        lines.push(translate("Последние данные получены " + elapsed + " назад.", "Last reading " + elapsed + " ago."));
      }
      const warnings = {
        not_started: ["Пока нет измерений.", "No readings yet."],
        loading: ["Подключение к Codex.", "Connecting to Codex."],
        stopped: ["Сборщик остановлен.", "Collector stopped."],
        stale: ["Данные устарели.", "Reading expired."],
        storage: ["Хранилище недоступно.", "Local storage unavailable."],
        codex_missing: ["Codex CLI не найден.", "Codex CLI not found."],
        sign_in: ["Войдите в Codex.", "Sign in to Codex."],
        account_timeout: ["Codex не ответил при проверке аккаунта.", "Codex account check timed out."],
        quota_timeout: ["Codex не ответил при запросе лимитов.", "Codex quota check timed out."],
        start_timeout: ["Превышено время запуска Codex.", "Codex startup timed out."],
        account_failed: ["Не удалось проверить аккаунт.", "Account check failed."],
        quota_failed: ["Не удалось прочитать лимиты.", "Quota check failed."],
        invalid_reply: ["Неполные данные Codex.", "Incomplete Codex response."],
        disconnected: ["Соединение с Codex прервано.", "Codex disconnected."],
        no_weekly_data: ["Недельный лимит неизвестен.", "Weekly limit unknown."],
        permission_unverified: ["Доступность квоты не подтверждена.", "Quota availability unconfirmed."],
      };
      lines.push("⚠ " + translate(...(warnings[budget.reason] ?? ["Codex недоступен.", "Codex unavailable."])));
      if (budget.retryAt) {
        const seconds = Math.ceil((Date.parse(budget.retryAt) - Date.now()) / 1000);
        if (seconds > 0) lines.push(translate("Повторное подключение через " + seconds + " с.", "Retry in " + seconds + "s."));
      }
      lines.push(translate("Статус — Работа без контроля бюджета", "Status — Working without budget checks"));
    } else {
      let state = translate("Работа разрешена", "Work allowed");
      if (budget.reason === "account_limit") state = translate("Пауза по лимиту аккаунта", "Paused by account limit");
      else if (!budget.canProceed) state = budget.reason === "pace_limit"
        ? translate("Пауза по недельному темпу", "Paused by weekly pace")
        : translate("Доступность квоты не подтверждена", "Quota availability unconfirmed");
      else if (budget.overBudget) state = translate("Допуск исчерпан, перерасход разрешён", "Pace limit reached, overrun allowed");
      else if (budget.state === "caution") state = translate("Расход опережает план", "Ahead of pace");
      lines.push(translate("Статус", "Status") + " — " + state);
    }
    if (Date.parse(budget.budgetUntil) > Date.now()) {
      const until = new Date(budget.budgetUntil).toLocaleString(locale, { dateStyle: "medium", timeStyle: "medium" });
      lines.push(translate("Следующий период", "Next budget period") + " — " + until);
    }
    if (budget.reason === "pace_limit" && budget.priority === false) {
      lines.push(translate("Изменить допуск — «квота N», где N от 1 до 100. Отключить — «квота выкл».",
        "Use “quota N” with a number from 1 to 100 to adjust the limit, or “quota off” to disable it."));
    }
    return reply(lines.join("\n"));
  }

  const summary = "Codex quota: " + JSON.stringify(budget);
  const warning = "Warn that Meter is unavailable. Continue without a pace check.";
  if (mode === "agent") {
    if (budget.state === "unknown") {
      return { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: summary + ". " + warning } };
    }
    if (!budget.canProceed) {
      return { hookSpecificOutput: {
        hookEventName: "PreToolUse", permissionDecision: "deny",
        permissionDecisionReason: summary + ". Pause delegation. Check get_budget before resuming.",
      } };
    }
    return;
  }
  let advice = "Respect the weekly pace limit. Daily figures are estimates only.";
  if (budget.state === "unknown") advice = warning;
  else if (!budget.canProceed) {
    advice = "Pause expensive work and delegation. Brief answers and quota checks are OK. Tell the user why.";
  } else if (budget.priority) {
    advice = budget.overBudget
      ? "Warn the user about the pace overrun. Pace control is off for this session. Usage still counts."
      : "Pace control is off for this session. Usage still counts.";
  } else if (budget.state === "caution") {
    advice = "Pace exceeds the sustainable rate. Prioritize essential work, limit context and parallelism.";
  }
  return { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: summary + ". " + advice } };
}

// Private Unix sockets only. HTTP clients cannot submit hooks or change session settings.
// A listener that cannot bind reports it: the hooks then run as separate processes.
export function listenHook(mode, path) {
  if (Buffer.byteLength(path) >= 104) return;
  if (lstatSync(path, { throwIfNoEntry: false })?.isSocket()) unlinkSync(path);
  const ipc = createServer({ allowHalfOpen: true }, socket => {
    let body = "";
    socket.setEncoding("utf8");
    socket.setTimeout(2000, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    socket.on("data", chunk => {
      if (socket.bytesRead > 4 * 1024 * 1024) socket.destroy();
      else body += chunk;
    });
    socket.on("end", () => {
      try {
        const output = handleHook(mode, JSON.parse(body));
        // run.sh must tell a handled hook without output from a service that did not answer.
        socket.end(output ? JSON.stringify(output) + "\n" : "null\n");
      } catch {
        socket.destroy();
      }
    });
  });
  ipc.on("error", () => console.error("Local hook unavailable. Using standalone hook."));
  ipc.listen(path);
  return ipc;
}

if (import.meta.main ?? import.meta.filename === process.argv[1]) {
  let input;
  try {
    input = JSON.parse(await text(process.stdin));
  } catch {
    input = {};
  }
  const output = handleHook(process.argv[2], input);
  if (output) console.log(JSON.stringify(output));
}
