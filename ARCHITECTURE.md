# Как устроен T3 Code Context Window Plugin

Подробный разбор внутреннего механизма: как плагин встраивается в Electron-приложение **T3 Code** без официального Plugin API, обходит ограничения `t3code://app/` и CSP, собирает живые токены со всех провайдеров и безопасно запускает нативный авто-компакт.

---

## 1. Общая архитектура

У **T3 Code (Desktop)** двухпроцессная архитектура:
- **Electron Main (`app.asar`)** — поднимает окно и раздаёт статику фронтенда по внутреннему протоколу **`t3code://app/`** напрямую из `server.asar/apps/server/dist/client/` с жёстким CSP (`script-src 'self'`, но `connect-src http: ws:`).
- **Node Backend (`server.asar`)** — запускается из `apps/server/dist/bin.mjs`, поднимает локальный HTTP/WebSocket-сервер (`127.0.0.1:3773`) и ведёт проекцию всех тредов и токенов в SQLite (`~/.t3/userdata/statev2.sqlite`, режим WAL).

```mermaid
flowchart TD
    subgraph Desktop["Electron Desktop Window (t3code://app/)"]
        HTML["index.html (инжектирован script)"]
        UI["entry.js + format.js + styles.css"]
        Fiber["React Fiber композитора (onCompactContext)"]
        WS["Пассивный перехват WebSocket"]
        Bridge["window.desktopBridge.getLocalEnvironmentBootstraps()"]
    end

    subgraph Server["T3 Code Backend (server.asar / 127.0.0.1:3773)"]
        Bin["apps/server/dist/bin.mjs (fail-safe bootstrap)"]
        HttpHook["server/plugin-bridge.mjs (http.createServer hook)"]
        Store["server/context-store.mjs (read-only SQLite)"]
    end

    subgraph Data["Локальное хранилище T3 Code"]
        DB["statev2.sqlite (WAL, read-only)"]
    end

    HTML --> UI
    UI --> Bridge
    UI --> WS
    UI -- "GET /__t3_plugins/api/context-window?threadId=..." --> HttpHook
    Bin --> HttpHook
    HttpHook --> Store
    Store -- "SELECT проекций" --> DB
    UI -- "Триггер авто-компакта (idle)" --> Fiber
```

> **Почему `app.asar` вообще не трогаем?**
> Electron-фьюзы в `T3 Code (Beta).exe` имеют `EnableEmbeddedAsarIntegrityValidation = 0`, а сам `app.asar` читает клиентские файлы и сервер из `server.asar`. Поэтому достаточно одного обратимого патча `server.asar` (с полной резервной копией `server.asar.bak`).

---

## 2. Обратимый патч `server.asar` ([src/asar.mjs](./src/asar.mjs), [scripts/patcher.mjs](./scripts/patcher.mjs))

Внутри `server.asar` лежит **3815 файлов**, из которых **23 помечены флагом `unpacked: true`** (нативные бинарники `node-pty`, `fff_c.dll` и др.), и у каждой записи в бинарном Pickle-заголовке хранится блочный SHA-256 `integrity` (блоки по 4 MiB).

Как работает наш движок переупаковки:
1. **Защита от повреждения живого процесса**: перед записью проверяется, не запущен ли `T3 Code (Beta).exe`. Если запущен — запись блокируется (если пользователь явно не передал `-StopT3`).
2. **Резервная копия и контроль хэшей**: перед первым патчем (и после обновлений T3 Code) оригинал сохраняется в `server.asar.bak`, а в `server.asar.t3plug.json` записываются `originalSha256` и `patchedSha256`.
3. **Потоковая точечная пересборка**:
   - Неизменённые файлы копируются напрямую с диска в новый архив буфером по 1 MiB (архив ~257 МБ пересобирается за ~2–3 сек), их метаданные и все 23 флага `unpacked: true` сохраняются без потерь.
   - Для изменённых и добавленных файлов пересчитываются `size`, `offset` и валидный SHA-256 `integrity`.
4. **Минимальный след — только нехэшированные точки входа**:
   - `apps/server/dist/bin.mjs` — внутрь `async function loadCliMain()` вставляется блок `/* T3_CONTEXT_PLUGIN_START */ ... /* T3_CONTEXT_PLUGIN_END */` с `try/catch` (если папку плагина удалить или переместить, T3 Code всё равно запустится без ошибок). Вспомогательные CLI-режимы (`--version`, `acp-mcp-call`, `__speech-worker` и т.п.) пропускаются.
   - `apps/server/dist/client/index.html` — перед `</body>` вставляется `<script type="module" src="/__t3_plugins/context-window/entry.js"></script>`.
   - `apps/server/dist/client/__t3_plugins/context-window/{entry.js,format.js,styles.css}` — клиентские файлы вкладываются прямо в каталог клиентских ассетов, чтобы протокол `t3code://app/` отдавал их с кодом `200` и соблюдал CSP `script-src 'self'`.
5. **Откат (`uninstall`)**: сверяет SHA-256 файла `server.asar.bak` с сохранённым `originalSha256` и атомарно возвращает оригинал байт-в-байт.

---

## 3. Серверный HTTP-мост без привязки к минифицированному коду ([server/plugin-bridge.mjs](./server/plugin-bridge.mjs))

Сервер T3 Code собран бандлером в файл с хэшем (`server-Ie9T7x7j.mjs`), который меняется при каждом обновлении приложения. При этом он импортирует стандартный модуль Node:
```js
import * as VS from "node:http";
// и создаёт сервер БЕЗ аргументов, навешивая request позже:
VS.createServer()
```

Чтобы плагин **не ломался после обновлений T3 Code**, мост не патчит `server-*.mjs` вообще:
1. В `bin.mjs` до загрузки `binMain` вызывается `installT3PluginBridge()`.
2. Через `createRequire(import.meta.url)("node:http")` оборачивается `http.createServer`, после чего вызывается `module.syncBuiltinESMExports()` — так живое ESM-связывание `import * as VS from "node:http"` получает нашу обёртку автоматически.
3. У каждого созданного `http.Server` оборачивается метод `server.emit`:
   - Если `eventName === "request"` и URL начинается с `/__t3_plugins/`, запрос обрабатывается нашим роутером **до** Effect-роутера T3 Code.
   - Все остальные HTTP-запросы и события `upgrade` (WebSocket) проходят насквозь без единого изменения.
4. На ответы `/__t3_plugins/api/*` выставляется `Access-Control-Allow-Origin: *` и обработка `OPTIONS`, чтобы десктопное окно `t3code://app/` могло свободно запрашивать `http://127.0.0.1:<port>/__t3_plugins/api/context-window`.

---

## 4. Агрегация токенов из `statev2.sqlite` ([server/context-store.mjs](./server/context-store.mjs))

Разные провайдеры в T3 Code сохраняют данные о контексте в **разные таблицы**:

| Провайдер | Где лежат данные в `statev2.sqlite` | Что доступно |
|---|---|---|
| **Antigravity (Gemini)** | `orchestration_v2_projection_provider_threads` (`payload_json.contextUsage`) | `usedTokens`, `maxTokens` (обновляется через ACP `usage_update`) |
| **Codex (GPT) / Claude / OpenCode** | `orchestration_v2_projection_provider_turns` (`payload_json.tokenUsage`) + `provider_threads` | `usedTokens`, `maxTokens`, `inputTokens`, `cachedInputTokens`, `outputTokens`, `reasoningOutputTokens`, `autoCompactThreshold` + история по ходам |
| **Compaction (любой провайдер)** | `orchestration_v2_projection_turn_items` (`type = 'compaction'`, `status = 'completed'`) | `beforeTokenCount`, `afterTokenCount`, `completedAt` |
| **Модель и статус занятости** | `orchestration_v2_projection_runs` | `modelSelection.model`, `status` (`running` / `completed` → флаг `activity.isBusy`) |

`context-store.mjs` открывает базу строго в режиме `{ readOnly: true }` с `PRAGMA busy_timeout = 250` и сразу закрывает соединение в `finally`, не мешая WAL-чекпоинтам T3 Code:
- Сравнивает временные метки `provider_turn.tokenUsage`, `provider_thread.contextUsage` и `compaction.afterTokenCount`, выбирая самый свежий авторитетный источник.
- Если драйвер не прислал `maxTokens`, подставляет известный лимит модели (например, `1 048 576` для Gemini 4, `1 000 000` для Claude 5.5, `475 000` для GPT-6.2).
- Вычисляет `remainingTokens`, `usedPercentage`, `cacheHitRate` (`cachedInputTokens / inputTokens`) и флаг `activity.isBusy`.
- Никогда не читает таблицы секретов/авторизации и не возвращает тексты сообщений.

---

## 5. Клиентский UI и обновление в реальном времени ([plugin/context-window/entry.js](./plugin/context-window/entry.js))

1. **Определение адреса бэкенда**:
   - В браузере (`http://...`) использует относительный путь `/__t3_plugins/api`.
   - В Electron Desktop (`t3code://app/`) читает живой `httpBaseUrl` из `window.desktopBridge.getLocalEnvironmentBootstraps()` (с резервным определением из WebSocket URL и фолбэком `http://127.0.0.1:3773`).
2. **Отслеживание активного треда**: перехватывает `history.pushState` / `replaceState`, `popstate` и `hashchange`, извлекая `threadId` из `/threads/<envId>/<threadId>`, `/threads/<threadId>`, hash-пути или `?threadId=...`.
3. **Реактивность без лишней нагрузки**:
   - Пассивный наблюдатель `window.WebSocket` проверяет входящие фреймы быстрым регэкспом на `usage_update | contextUsage | tokenUsage | provider_turn.updated | provider_thread.updated | compaction` и планирует дебаунс-запрос (280 мс).
   - Дополнительно работает мягкий опрос раз в 4 секунды только при открытой видимой вкладке (`!document.hidden`).
4. **Нативное встраивание в DOM и темы**:
   - Использует CSS-переменные самого T3 Code (`--background`, `--foreground`, `--muted-foreground`, `--border`, `--popover`), поэтому автоматически подстраивается под светлую, тёмную и кастомные темы.
   - Якорится в `[data-chat-composer-footer-controls]` (или `[data-chat-header]` / перетаскиваемый `floating`), а `MutationObserver` возвращает пилюлю на место при перерендерах React.

---

## 6. Механизм безопасного авто-компакта ([format.js](./plugin/context-window/format.js), [entry.js](./plugin/context-window/entry.js))

Самая интересная часть — как плагин запускает **настоящий нативный `/compact` T3 Code**, не ломая стриминг и не попадая в бесконечный цикл:

```mermaid
sequenceDiagram
    participant UI as Context Window Plugin
    participant API as /__t3_plugins/api/context-window
    participant SM as State Machine (format.js)
    participant React as T3 Composer React Fiber

    UI->>API: Запрос снапшота (usedTokens, activity.isBusy)
    API-->>UI: usedTokens = 205K, isBusy = false
    UI->>React: Поиск __reactFiber$ вверх от [data-chat-composer-form]
    React-->>UI: onCompactContext, compactDisabled, compactThreadUnavailable
    UI->>SM: evaluateAutoCompactDecision(...)

    alt Порог достигнут, но модель отвечает (isBusy или compactDisabled)
        SM-->>UI: waiting_idle (показать бейдж ⏳ и ждать конца ответа)
    else Порог достигнут и тред свободен (idle)
        SM-->>UI: trigger
        UI->>UI: Обратный отсчёт 3с (⚡3с… с кнопкой Отмена)
        UI->>React: props.onCompactContext() -> нативный /compact
        UI->>UI: Запись lastTrigger (cooldown 90с + анти-луп)
    end
```

### Как работает вызов нативного `/compact`
Компонент композера в `ThreadRouteView` получает от T3 Code готовые пропсы:
- `onCompactContext` — штатный обработчик команды `/compact` (для Codex отправляет `thread/compact/start`, для Antigravity/ACP/OpenCode/Pi — `/compact`, для Cursor — `/compress`).
- `compactDisabled` — `true`, пока идёт генерация, отправка или уже выполняется compaction.
- `compactThreadUnavailable` — `true`, если провайдер не поддерживает `/compact` или есть незакрытые approval/user-input запросы.

Плагин берёт DOM-узел композера (`[data-chat-composer-form]`), находит его React Fiber (`__reactFiber$...`) и поднимается по `.return` до компонента с `onCompactContext`. Никакой имитации ввода текста в поле чата и никаких хаков с кликами по скрытым меню.

### Защита от случайного срабатывания и зацикливания
Чистая функция `evaluateAutoCompactDecision()` проверяет 5 барьеров подряд:
1. **Минимум порога**: ввод парсится функцией `parseTokenInput()` (`100k`, `200к`, `180 000`, `1.5m`) с нижним ограничением `10 000` токенов.
2. **Ожидание тишины (`idle`)**: пока `activity.isBusy === true` или `compactDisabled === true`, сжатие откладывается до завершения текущего ответа.
3. **3-секундное окно отмены**: перед вызовом `onCompactContext()` идёт отсчёт `3 → 2 → 1` с кнопкой **«Отмена»** — если вы просто открыли старый длинный тред, авто-компакт не ударит внезапно.
4. **Cooldown 90 секунд**: после запуска повторный триггер заблокирован минимум на 90 секунд.
5. **Anti-loop (контроль снижения/роста)**: если после compaction объём контекста всё равно остался выше вашего порога, повторный авто-компакт **не запустится**, пока контекст либо не упадёт ниже порога (и снова вырастет), либо не увеличится минимум на `+15%` (не меньше `+25K` токенов) поверх значения прошлого запуска.

---

## 7. Карта файлов проекта

- [src/asar.mjs](./src/asar.mjs) — парсер и потоковый переупаковщик ASAR с сохранением `unpacked` и SHA-256 `integrity`.
- [scripts/patcher.mjs](./scripts/patcher.mjs) — CLI патчера (`status`, `install`, `reapply`, `uninstall`, `dry-run`).
- [server/context-store.mjs](./server/context-store.mjs) — read-only агрегатор метрик контекста и статуса занятости из `statev2.sqlite`.
- [server/plugin-bridge.mjs](./server/plugin-bridge.mjs) — перехватчик `node:http.createServer` и HTTP API `/__t3_plugins/*`.
- [plugin/context-window/format.js](./plugin/context-window/format.js) — чистые функции форматирования, парсинга порогов и стейт-машина авто-компакта.
- [plugin/context-window/entry.js](./plugin/context-window/entry.js) — UI-виджет, инспектор, пассивный WS-наблюдатель и контроллер авто-компакта.
- [plugin/context-window/styles.css](./plugin/context-window/styles.css) — нативные стили на CSS-переменных T3 Code.
- [tests/](./tests/) — 12 автотестов (`asar`, `context-store`, `plugin-bridge`, `format`, `patcher-dry-run` на копии реального `server.asar`).
