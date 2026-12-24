# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Что здесь

Два независимых продукта без общего кода. Единственная связь — контракт Native Messaging между расширением и MCP-сервером.

- `codex-meter-extension/` — Chrome MV3 extension без сборки (нет npm, бандлера, линтера). Классические скрипты: каждый файл — IIFE, прикрепляющий API к `window.CodexMeter*`. Дополняет `https://chatgpt.com/settings/usage?tab=analytics`: кнопка и панель со статистикой Credits/Tokens, переключатель `Official / Meter` в графике ChatGPT, popup управления, страница архива `history.html`.
- `mcp/` — read-only MCP-сервер на Streamable HTTP или отдельном stdio (Node ≥ 24, ESM), распространяется как Codex-плагин: инструменты `get_usage`, `get_usage_history`, `get_budget`, skill `codex-quota`, хуки `UserPromptSubmit` и `PreToolUse`. Читает квоту через `codex app-server`, работает при закрытом Chrome.

## Команды

Из корня репозитория. Нужен Node ≥ 24 (в CI — 26.6; `mcp` использует `node:sqlite`).

```sh
npm ci --prefix tests --ignore-scripts      # один раз, перед тестами расширения
npm ci --prefix mcp --ignore-scripts        # один раз, перед тестами MCP

node --test tests/*.test.cjs tests/*.test.js    # тесты расширения
npm test --prefix mcp                           # тесты MCP

node --test tests/routes.test.cjs               # один файл
node --test --test-name-pattern="budget" mcp/test/budget.test.js   # один тест

find codex-meter-extension -name '*.js' -print0 | xargs -0 -n1 node --check   # «линт»: только синтаксис
node -e 'JSON.parse(require("node:fs").readFileSync("codex-meter-extension/manifest.json", "utf8"))'
```

Источник истины по командам — `.github/workflows/ci.yml`.

- Расширение запускается только вручную: `chrome://extensions` → Developer mode → Load unpacked → `codex-meter-extension/`; после правок перезагрузить расширение и обновить вкладку ChatGPT.
- Установка MCP на macOS через `node mcp/install.js`, для отдельного клиента stdio через `node mcp/server.js`. Установка Codex-плагина и регистрация нативного хоста описаны в `mcp/README.md`.

## Архитектура

- Слои расширения и его контракты данных — `codex-meter-extension/ARCHITECTURE.md`.
- Устройство MCP, установка LaunchAgent и семантика бюджета — `mcp/README.md`.
- Архив baseline — `docs/quota-archive.md`.

Ниже — только то, чего в этих документах нет.

### Расширение

- Поток отчёта: popup или пассивное обновление `content.js` → `refreshReport()` → same-origin запросы к `/backend-api/wham/*` от имени страницы → `compactReport()` в `chrome.storage.local` → рендер в `content.js`.
- `content.js` — composition root и вся презентация (около 3.5k строк): держит `latestReport` в памяти, пассивно обновляет отчёт не чаще раза в 5 минут, а если видимый диапазон графика не покрыт — принудительно.
- Новый файл слоя нужно добавить во все списки загрузки, где он используется; состав списков — в ARCHITECTURE.md. Слои не трогают DOM, Chrome API и сеть на верхнем уровне: тесты выполняют исходник в `vm.runInNewContext(source, { window, ...stubs })`.
- Всё внедрённое в страницу помечено как owned (`isOwned`, `isCodexMeterOwned`), чтобы `MutationObserver` и роут-логика не реагировали на собственные изменения.
- Ошибки: бросается `Object.assign(new Error(message), { i18nKey })`, в ответах на сообщения `errorCode` — ключ i18n; переводится на границе UI.
- Префиксы `CQC_` и `codexQuotaCompass*` в сообщениях и ключах storage — бывшее название проекта Codex Quota Compass.

### i18n

- `shared/i18n.js` — один объект `MESSAGES` с девятью словарями (`de-DE`, `en-US`, `es-ES`, `fr-FR`, `ja-JP`, `ru-RU`, `zh-CN`, `zh-HK`, `zh-TW`). Новый ключ добавляется во все девять с одинаковыми плейсхолдерами `{name}`; отсутствующий ключ падает в `en-US`.
- `tests/i18n.test.cjs` проверяет синхронность словарей и существование всех ключей, на которые ссылаются `t()`, `data-i18n`, `data-i18n-title` и `errorCode`.
- Язык всех поверхностей — язык интерфейса браузера, а не страницы. Локаль страницы ChatGPT используется только для разбора дат её графика. `translatePage()` снимает `hidden` с `<body>`, поэтому должна отработать до показа разметки popup и history.

### MCP

- На macOS один LaunchAgent запускает `server.js --http`. Все клиенты используют один сборщик. `collector.js` читает квоту через `codex.js` и в одной транзакции пишет снимок в `quota_state` и историю через `record()`. Скилл вызывается явно.
- Хуки (`hooks/run.sh prompt|agent`) вызывают `handleHook()` через закрытый Unix-сокет сервиса или отдельный запуск Node. Читают локальный снимок через `query()` без запуска Codex и сетевых запросов. `квота 20` / `quota 20` задают допуск от 1 до 100 п. п. для текущей сессии и аккаунта. Пауза наступает, когда недельный остаток ниже графика на величину допуска или больше. По умолчанию допуск 20 п. п. Дневной бюджет справочный. `квота выкл` / `quota off` отключают контроль темпа (`priority: true`), `квота вкл` / `quota on` восстанавливают выбранный допуск. `квота статус` / `quota status` только показывают состояние.
- `budgetAt()` в `store.js` считает бюджет сэмпла по общей истории (чистый расчёт — `budget.js`), `decision()` добавляет политику сессии: приоритет, блокировки, `canProceed`.
- При отсутствии свежих данных вызов инструмента может дождаться текущего чтения Codex. При сбое `unknown` даёт предупреждение, работа продолжается.
- Инварианты: к Codex App Server уходят только `account/read` с `refreshToken: false` и `account/rateLimits/read`; идентификатор аккаунта — только `scope` = SHA-256(`<account_id>:<user_id>`); устаревшие данные отображаются только в команде статуса.

### Мост Chrome → MCP

`chrome.storage.onChanged` → `infrastructure/mcp-report.js` (service worker) → при выданном permission `nativeMessaging` → `chrome.runtime.sendNativeMessage("io.github.axisrow.codex_meter", …)` → `mcp/native.js` валидирует сообщение zod-схемой и пишет в таблицу `browser` SQLite → `get_usage_history` отдаёт отчёт с совпадающим `scope`.

- Схема сообщения прописана с двух сторон: `mcp-report.js` и `native.js`. Меняются вместе, проверяются `mcp/test/bridge.test.js`.
- Нативный хост регистрируется через `node mcp/register-native.js EXTENSION_ID`. Созданный launcher содержит абсолютный путь к `mcp/native.js`, поэтому перенос каталога репозитория ломает мост.

### Тесты

- Расширение: CommonJS, `node:test` + `node:assert/strict`, новые тесты — в `.cjs`. Три старых `.test.js` — обычные скрипты с `assert` без `node:test`. `content.js` автоматически проверяется точечно: i18n-ключи (`tests/i18n.test.cjs`), селекторы окон квоты (`tests/quota-selection.test.js`) и `getPageLocale` (`tests/usage-page.test.cjs`); последние два вырезают блоки из исходника по точным якорям, так что переименование или перенос этих объявлений роняет suite. DOM-логика и `popup.js` — вручную в Chrome.
- MCP: ESM, `node:test`. `collector.test.js` и `store.test.js` работают с реальным `store.js` во временном `HOME`; сэмплы собираются через `normalizeUsage()` из `codex.js`, чтобы форма совпадала с боевой. `integration.test.js` запускает настоящие `server.js` и `hook.js` с фейковым исполняемым файлом `codex` и проверяет оба транспорта, а также команды из `hooks/hooks.json`.
- Все тесты офлайновые и не используют реальный аккаунт.

## Релиз

Версия расширения — `codex-meter-extension/manifest.json`. GitHub Release `v<версия>` (не prerelease) или ручной запуск `Publish Chrome Web Store` пакует `codex-meter-extension/` в zip и отправляет в магазин. Публикация падает, если tag не совпадает с версией, версия уже опубликована или в магазине есть версия на проверке.

Коммиты — Conventional Commits со scope (`feat(mcp):`, `fix(i18n):`, `perf:`), PR вливаются squash-ом.
