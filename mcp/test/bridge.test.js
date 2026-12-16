import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { runInNewContext } from "node:vm";

test("the optional Chrome bridge only sends scoped aggregates on consent", async () => {
  let granted = false, onChange, onMessage;
  const messages = [];
  const report = {
    capturedAt: "2026-01-03T00:00:00.000Z", accountScope: "workspace:user",
    startDate: "2026-01-01", endDate: "2026-01-03", pageUrl: "private",
    dailyList: [{ date: "2026-01-01", totals: { text_total_tokens: 200 }, clients: ["private"] }],
    modelTokenStats: { models: [{ model: "example", tokens: 200, raw: "private" }] },
  };
  const chrome = {
    permissions: { contains: async () => granted },
    runtime: {
      getURL: name => "chrome-extension://test/" + name,
      onMessage: { addListener: fn => { onMessage = fn; } },
      sendNativeMessage: async (name, data) => {
        assert.equal(name, "io.github.axisrow.codex_meter");
        messages.push(JSON.parse(JSON.stringify(data)));
        return { ok: true };
      },
    },
    storage: {
      local: { get: async key => ({ [key]: report }) },
      onChanged: { addListener: fn => { onChange = fn; } },
    },
  };
  const window = {};
  for (const path of ["shared/config.js", "domain/usage-domain.js", "infrastructure/mcp-report.js"]) {
    runInNewContext(readFileSync(new URL("../../codex-meter-extension/" + path, import.meta.url), "utf8"),
      { window, chrome, crypto, TextEncoder });
  }
  const change = () => onChange({ codexQuotaCompassLatest: { newValue: report } }, "local");
  change();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(messages.length, 0);
  granted = true;
  const request = { type: "CQC_SYNC_MCP" };
  assert.equal(onMessage(request, { url: "https://chatgpt.com/" }), false);
  const result = await new Promise(resolve => onMessage(request, { url: chrome.runtime.getURL("popup.html") }, resolve));
  assert.equal(result.ok, true);
  assert.deepEqual(messages[0], {
    type: "usage", scope: createHash("sha256").update("workspace:user").digest("hex"),
    observedAt: report.capturedAt, startDate: report.startDate, endDate: report.endDate,
    days: [{ date: "2026-01-01", tokens: 200 }], models: [{ model: "example", tokens: 200 }],
  });
  granted = false;
  change();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(messages.length, 1);
});
