# Codex Meter Architecture

This extension is intentionally buildless, so each layer is a classic MV3 script that attaches to `window` and is listed in dependency order: in `manifest.json` for the content script, as `<script>` tags in `popup.html` and `history.html`, and in `importScripts` for the service worker.

## Layers

- `domain/usage-domain.js`
  - Pure usage rules: token totals, input totals, cache ratio, limit-window normalization, cycle stats, compact report shape, and numeric formatting.
  - Builds chart series and full-data summaries from flat daily client/model records. Keeps unclassified residuals separate and reports grouped totals that exceed reported totals.
  - Does not read DOM, call Chrome APIs, or fetch network data.

- `domain/quota-snapshot.js`
  - Pure archive summary: pairs each day's Credits with the same day's percentage and derives one baseline sample per valid day (`Credits × 100 / percentage`), plus the median, minimum, maximum and sample count.
  - Drops missing, zero, negative, non-numeric and future-dated percentages instead of fabricating a baseline. Independent from quota-cycle inference.
  - Does not read DOM, call Chrome APIs, or open IndexedDB.

- `application/report-service.js`
  - The report refresh use case.
  - Coordinates the ChatGPT client, domain calculations, and report repository.
  - Owns the workflow, not the rendering.

- `application/quota-archive-service.js`
  - The explicit baseline archive use case.
  - Accepts only a report captured within five minutes for the account still signed in, then reads the account and the daily percentage breakdown and hands the enriched report to the injected `persist` function.
  - Coalesces concurrent captures and does not retry. It is not attached to report refresh or any passive path, so only an explicit capture adds requests.

- `infrastructure/chatgpt-client.js`
  - Reads ChatGPT bootstrap data from the current page.
  - Calls private `wham` endpoints with the page bearer token.

- `infrastructure/usage-page.js`
  - Adapts the current ChatGPT Usage history DOM, date ranges, and period navigation into stable page-level operations.
  - Reconstructs the full period from the official slider's 1-based index when its accessible value contains a selected single day.
  - Keeps current page selectors and labels out of the report workflow and rendering logic.

- `infrastructure/report-repository.js`
  - Persists compact snapshots in `chrome.storage.local`.
  - Stores the `compactReport` allowlist from `domain/usage-domain.js`; other report fields are dropped.
  - Hides Chrome storage details from the application and presentation code.

- `infrastructure/quota-archive.js`
  - Persists immutable baseline summaries in the extension-origin IndexedDB `codex-meter-quota-archive` (version 1, `snapshots` store), keyed by account and capture time.
  - Reuses the store of the earlier maintained version so its archives stay readable, and never replaces an existing record. Lists records newest first.

- `infrastructure/mcp-report.js`
  - Publishes the latest snapshot to the optional local MCP server through Native Messaging once the user grants `nativeMessaging`.
  - Sends only a SHA-256 of `accountScope`, the report dates, daily token totals and per-model token totals. Answers the popup's `CQC_SYNC_MCP` request and follows storage changes of the latest report.
  - No Credits, account identifiers or raw per-day model rows cross the browser boundary.

- `shared/config.js`
  - Shared configuration, DOM ids, route constants, and route checks.

- `shared/i18n.js`
  - Resolves the browser UI language synchronously via `chrome.i18n.getUILanguage()` and defaults to English for unsupported languages.
  - Provides translations and date formatting for the popup, panel, charts and archive history. The popup and history translate their markup before showing it.
  - Keep keys and placeholders in sync across the nine dictionaries. Run `node --test tests/i18n.test.cjs` from the repository root to check them before fallback.

- `content.js`
  - Content-page composition root and ChatGPT usage-page presentation.
  - Handles the popup's `CQC_RUN_ANALYSIS` and `CQC_CAPTURE_QUOTA_ARCHIVE` messages, and forwards a captured baseline to the service worker.
  - Owns button placement, modal rendering, exports, and route observer wiring. The ChatGPT locale is used to parse the original chart dates.
  - Owns chart dimensions, series visibility, pointer and keyboard date selection, and period/day legend presentation.
  - Keeps chart nodes stable across interactions and transitions rendered geometry and visibility using the official motion timing, with immediate final states when reduced motion is enabled.

- `popup.js`
  - Extension popup composition and presentation.
  - Reads snapshots through the repository instead of talking to storage directly.
  - Mirrors the active ChatGPT tab's current theme variables, with the system theme as the fallback elsewhere.
  - Starts baseline captures and opens the archive page.
  - Requests the optional Native Messaging permission for the MCP bridge, asks for the first sync, and rolls the permission back when that sync fails.

- `background.js`
  - Service worker and composition root for storage that belongs to the extension origin, not `chatgpt.com`.
  - Sets `self.window = self` and loads the same classic layer files.
  - Stores baseline archives on the content script's `CQC_ARCHIVE_REPORT` message, and publishes the latest report to the MCP host from `infrastructure/mcp-report.js`.

- `history.js`
  - Standalone archive page (`history.html`).
  - Imports older local snapshots that already contain percentage data, lists the archive with an account filter, and exports it as JSON.
  - Makes no ChatGPT requests and keeps export disabled when there is nothing to export.

## Dependency Direction

```text
presentation -> application -> domain
presentation -> infrastructure
application -> infrastructure
infrastructure -> domain only when storing compact report shapes
domain -> no project layer
```

No domain code depends on Chrome, fetch, DOM, or ChatGPT Usage history page structure. That keeps the quota math portable if this later becomes a CLI, background worker, or protocol-based collector.

## Page and Data Contracts

- The supported route is exactly `https://chatgpt.com/settings/usage?tab=analytics`; unrelated query parameters are allowed, but the origin, path, and `tab=analytics` value must match.
- The current Usage history page combines Work, Codex, and other usage. `usage-page.js` owns that page structure while `content.js` consumes the adapter.
- `/backend-api/wham/usage` supplies plan limit windows. `/backend-api/wham/analytics/daily-workspace-usage-counts` supplies absolute Credits, turns, and Token fields. Requests cover the latest 45 days by default; navigating further back extends `start_date` to the beginning of the current visible range, while `end_date` remains an exclusive upper bound.
- `/backend-api/wham/usage/daily-token-usage-breakdown?units=percent` supplies percentage breakdowns only and must not replace the absolute Token series.
- `/backend-api/wham/usage/daily-workspace-user-token-usage-breakdown` optionally supplies per-model uncached input, cached input and output Tokens. A failed request leaves the model sections unavailable without failing the report. Raw per-day model rows are not stored; only the per-model summary is.
- Daily `clients` supply absolute Tokens, Credits, and turns; daily `models` supply turns and a Credits field that may be zero for the entire account range. Model grouping is unavailable for Tokens, and model credit grouping requires nonzero details in the visible range. Hiding a series does not alter the full-data share denominator.
- The baseline archive pairs daily percentages with same-day Credits, captured explicitly within five minutes of a report. See `docs/quota-archive.md` for capture rules, retention and privacy limits.
- The MCP bridge message is validated by `mcp/native.js` and keeps only the latest report per hashed account. See `mcp/README.md`.
