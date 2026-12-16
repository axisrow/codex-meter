(function () {
  "use strict";

  const { STORAGE_LATEST } = window.CodexMeterConfig.CONFIG;
  const { tokenTotal } = window.CodexMeterDomain;

  async function publish(report) {
    if (!await chrome.permissions.contains({ permissions: ["nativeMessaging"] })) return false;

    // Only the aggregate fields below cross the browser boundary.
    let message = { type: "ping" };
    if (report?.accountScope) {
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(report.accountScope));
      message = {
        type: "usage",
        scope: Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join(""),
        observedAt: report.capturedAt,
        startDate: report.startDate,
        endDate: report.endDate,
        days: report.dailyList.map(({ date, totals }) => ({ date, tokens: tokenTotal(totals) })),
        models: (report.modelTokenStats?.models || []).map(({ model, tokens }) => ({ model, tokens })),
      };
    }
    const result = await chrome.runtime.sendNativeMessage("io.github.axisrow.codex_meter", message);
    return result?.ok === true;
  }

  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (message?.type !== "CQC_SYNC_MCP" || sender.url !== chrome.runtime.getURL("popup.html")) return false;
    chrome.storage.local.get(STORAGE_LATEST)
      .then(data => publish(data[STORAGE_LATEST]))
      .then(ok => reply({ ok }), () => reply({ ok: false }));
    return true;
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    const report = changes[STORAGE_LATEST]?.newValue;
    if (area === "local" && report) {
      publish(report).catch(() => console.warn("Codex Meter MCP host unavailable"));
    }
  });
})();
