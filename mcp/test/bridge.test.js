import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { runInNewContext } from "node:vm";

const extension = path => readFileSync(new URL("../../codex-meter-extension/" + path, import.meta.url), "utf8");
const settle = () => new Promise(resolve => setImmediate(resolve));
const report = {
  capturedAt: "2026-01-03T00:00:00.000Z", accountScope: "workspace:user",
  startDate: "2026-01-01", endDate: "2026-01-03", pageUrl: "private",
  dailyList: [{ date: "2026-01-01", totals: { text_total_tokens: 200 }, clients: ["private"] }],
  modelTokenStats: { models: [{ model: "example", tokens: 200, raw: "private" }] },
};

// One fake browser for the popup page, the service worker and the native host.
function bridge(sendMessage = async () => ({ ok: true })) {
  const state = { granted: false };
  const messages = [], listeners = {};
  const chrome = {
    permissions: {
      contains: async () => state.granted,
      request: async () => (state.granted = true),
      remove: async () => { state.granted = false; },
    },
    runtime: {
      getURL: name => "chrome-extension://test/" + name,
      onMessage: { addListener: fn => { listeners.message = fn; } },
      sendMessage,
      sendNativeMessage: async (name, data) => {
        assert.equal(name, "io.github.axisrow.codex_meter");
        messages.push(JSON.parse(JSON.stringify(data)));
        return { ok: true };
      },
    },
    storage: {
      local: { get: async key => ({ [key]: report }) },
      onChanged: { addListener: fn => { listeners.change = fn; } },
    },
    tabs: { query: async () => [] },
    i18n: { getUILanguage: () => "en-US" },
  };
  const window = {};
  for (const path of ["shared/config.js", "domain/usage-domain.js", "infrastructure/mcp-report.js"]) {
    runInNewContext(extension(path), { window, chrome, crypto, TextEncoder });
  }
  return {
    state, messages, window, chrome,
    change: () => listeners.change({ codexQuotaCompassLatest: { newValue: report } }, "local"),
    message: (request, sender, reply) => listeners.message(request, sender, reply),
  };
}

// The popup page with one stand-in element per selector.
function popup(window, chrome) {
  const elements = new Map();
  const document = {
    documentElement: { lang: "", style: { setProperty() {} } },
    body: {},
    querySelector: selector => {
      if (!elements.has(selector)) elements.set(selector, {
        checked: false, disabled: true, dataset: {}, title: "", tabIndex: 0, innerHTML: "", textContent: "",
        setAttribute() {},
        listeners: {},
        addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); },
        // Resolves once every handler of the event has finished.
        dispatch(type) { return Promise.all((this.listeners[type] ?? []).map(fn => fn({ target: this }))); },
      });
      return elements.get(selector);
    },
    querySelectorAll: () => [],
  };
  window.CodexMeterReportRepository = { load: async () => ({ latest: null, snapshots: [] }) };
  // popup.html loads the shared dictionary before the page script.
  for (const path of ["shared/i18n.js", "popup.js"]) {
    runInNewContext(extension(path), { window, chrome, document, navigator: { language: "en-US" } });
  }
  return elements;
}

test("the optional Chrome bridge only sends scoped aggregates on consent", async () => {
  const b = bridge();
  b.change();
  await settle();
  assert.equal(b.messages.length, 0);
  b.state.granted = true;
  const request = { type: "CQC_SYNC_MCP" };
  assert.equal(b.message(request, { url: "https://chatgpt.com/" }), false);
  const result = await new Promise(resolve => b.message(request, { url: b.chrome.runtime.getURL("popup.html") }, resolve));
  assert.equal(result.ok, true);
  assert.deepEqual(b.messages[0], {
    type: "usage", scope: createHash("sha256").update("workspace:user").digest("hex"),
    observedAt: report.capturedAt, startDate: report.startDate, endDate: report.endDate,
    days: [{ date: "2026-01-01", tokens: 200 }], models: [{ model: "example", tokens: 200 }],
  });
  b.state.granted = false;
  b.change();
  await settle();
  assert.equal(b.messages.length, 1);
});

for (const [failure, sendMessage] of [
  ["a rejected", async () => { throw new Error("The message port closed before a response was received."); }],
  ["a failed", async () => ({ ok: false })],
]) {
  test(`${failure} first sync rolls back the permission, so a later snapshot stays private`, async () => {
    const b = bridge(sendMessage);
    const elements = popup(b.window, b.chrome);
    await settle();
    const toggle = elements.get("#shareMcp");
    toggle.checked = true;
    await toggle.dispatch("change");
    assert.equal(b.state.granted, false);
    assert.equal(toggle.checked, false);
    assert.equal(toggle.disabled, false);
    assert.match(elements.get("#status").innerHTML, /Check the local MCP host registration/);
    b.change();
    await settle();
    assert.equal(b.messages.length, 0);
  });
}
