# Copilot Insights

Local, offline analytics for GitHub Copilot chat history in VS Code: find chats by
feature, see where tokens go, and estimate cost. **English** · [Русский](#русский)

> Everything runs on your machine. The index lives in a local SQLite file, the
> source databases are only read, and there are no network calls.

## Why

- **Find chats by feature, not by title.** "Where did we touch SSO?" returns the
  sessions grouped by the code module they worked on, with filters for project,
  branch, file and date.
- **See where tokens go.** A breakdown by model, thinking level, tools and cache
  shows that, for example, 23K of 199K tokens per request are tool descriptions.
- **Track spend.** Bring your own price list (BYOK providers report `cost = 0`)
  and get a `$` estimate next to the factual token counts.

## Data sources (read-only)

| What | Where | Used for |
|---|---|---|
| `agent-host.db` | `%APPDATA%\Code\User\globalStorage\` | chats: title, model, thinking level, project, branch, diff |
| `session-state/*/events.jsonl` | `%USERPROFILE%\.copilot\` | messages, tool calls, per-request usage, files |
| `session-store.db` | `...\github.copilot-chat\` | legacy Chat sessions missing from `agent-host` |

Nothing is written to these files. The index is stored in `data/insights.db`
(git-ignored).

## Quick start

```powershell
cd daemon
python -m insights probe --deep     # what was found, token totals
python -m insights sync             # index (full run ~70 s, incremental ~2 s)
python -m insights features         # features grouped by code module
python -m insights feature shop/checkout   # sessions that touched this module
python -m insights find "avatar" --project web-shop --since 2026-10-01
python -m insights show 03ed79a4    # session card
python -m insights top --by tokens  # most expensive sessions
python -m insights world --json     # world model for the live feed
```

Or through the wrapper in the repository root: `.\insights.cmd find "sso"`.

### Prices

```powershell
.\insights.cmd prices --init   # creates prices.toml from the template
# fill in usd_*_1m and run sync again to get the "$" column
```

Without `prices.toml` only tokens are reported — those are a fact from the logs.

## Commands

| Command | Purpose |
|---|---|
| `probe [--deep]` | sources, volumes, chat-to-log matching |
| `sync [--rebuild]` | incremental indexing + feature rebuild |
| `find <text>` | FTS5 over messages and tool arguments |
| `show <id\|prefix\|title>` | session card: tokens, tools, files, requests |
| `features [--rebuild]` | features: sessions, tokens, confidence, last activity |
| `feature <name>` | all sessions that worked on a feature |
| `top [--by tokens\|cost\|requests]` | session ranking |
| `export --out file.csv` | export requests for external analytics |
| `prices [--init]` | price list |
| `pending [--all]` | pending approvals and questions (`--json`) |
| `decide <id> --approve\|--reject` | record a decision in the audit log |
| `world [--hide-archived] [--limit N]` | world model for the live feed (`--json`) |
| `status` | active sessions and pending count |

`find` filters: `--project --branch --since --until --model --feature --files
--min-tokens --include-archived`. `find`, `show`, `features` and `top` accept `--json`.

## VS Code extension

Build and install (no npm needed — the extension has no dependencies):

```powershell
powershell -ExecutionPolicy Bypass -File scripts\build-vsix.ps1
code --install-extension dist\copilot-insights-0.2.1.vsix
```

Reload the window after installing: `Developer: Reload Window`. A **Copilot
Insights** icon appears in the Activity Bar with two views: `Features`
(feature → sessions) and `Top by tokens`.

Commands (`Ctrl+Shift+P`, `Insights:` prefix):

| Command | What it does |
|---|---|
| `Insights: Refresh index` | incremental `sync` with progress |
| `Insights: Reload index` | re-read the tree without sync |
| `Insights: Search chats` | FTS5 search → session card |
| `Insights: Top by tokens` | panel with the most expensive sessions |
| `Insights: Check environment` | paths, Python version, available `chat.open` commands |

The session card shows tokens, cache share, tools, files, recent requests and
replies, and can open the chat in Copilot itself.

### How the chat opens

A working combination (verified on VS Code 1.143/1.144):

- command `workbench.action.chat.openAgentHostChat` with the argument
  `{ chatResource, parentSessionResource }`;
- deep link `agent-host-session://<provider>/<session id>?chat=<encoded chat uri>`.

The strategy is controlled by `copilotInsights.openChatStrategy`
(`auto` / `command` / `uri` / `clipboard`). If none works, the link is copied to the
clipboard and `Insights: Check environment` prints the `.chat.open*` commands
available in your build.

## Live feed (SSE)

The extension starts a local SSE server that serves a world model:
**districts** are projects, **objects** are features, **agents** are chats. Every
agent has a `working / blocked / standing / sleeping` state; every object has
tokens, a building class (`tier`) and the number of agents working on it.

```powershell
# in VS Code: Ctrl+Shift+P -> "Insights: Enable live feed"
# the stream URL is copied to the clipboard, then:
curl.exe -N "http://127.0.0.1:4790/events?token=..."
curl.exe "http://127.0.0.1:4790/api/world?token=..."   # JSON snapshot
```

Commands: `Enable / Disable / Open in browser / Copy stream URL`.
Autostart: `copilotInsights.liveFeedEnabled`. Protocol, fields and state rules
are in [docs/LIVE-FEED.md](docs/LIVE-FEED.md).

## How features are grouped

The grouping key is the dominant project folder (two levels deep) among the files
a session touched: `shop/checkout`, `portal/templates`. External paths (temp
directories, other drives) are dropped. Without files the branch is used; if the
branch is `main`/`master`, the session title is used. `confidence` is the share of
files in the dominant folder.

This approach is deterministic and does not merge everything into one cluster,
unlike transitive clustering by file intersection.

## Privacy

- All sources are opened read-only; nothing is written back.
- The index stays in `data/insights.db` (git-ignored).
- The live feed binds to `127.0.0.1` and requires a random token by default.
- The optional mobile cockpit sends only the tool name, project and session id to
  the phone unless `shareDetails` is enabled.

## Limitations

- `agent-host.db` and `events.jsonl` schemas are internal and may change: adapters
  are isolated in `daemon/insights/adapters/`, with `events.jsonl` as the source of truth.
- Chats deleted in VS Code (`tombstoned`) are indexed with `archived = 1` and are
  hidden by default.
- `cost` from BYOK providers is zero, so money is always an estimate from `prices.toml`.
- Opening a specific chat relies on a VS Code command that may change between builds.

## Tests

```powershell
cd daemon
python -m unittest discover -s tests -v

cd ..
node scripts\smoke-test.js       # deep link, formatting, JSON contract with the daemon
node scripts\extension-test.js   # extension activation with an emulated VS Code API
node scripts\live-test.js        # live feed: agent states, SSE, token, patches
node scripts\remote-test.js      # mobile cockpit: notification -> command -> audit
```

## Project layout

```
daemon/insights/        collector, schema, CLI
  adapters/             agent_host.py, events_jsonl.py, chat_store.py
  world.py              world model for the live feed (districts, objects, agents)
extension/              VS Code extension (no dependencies)
  extension.js          activation, commands, autosync
  src/daemon.js         runs the insights CLI and parses JSON
  src/tree.js           "Features" and "Top" trees
  src/sessionPanel.js   session card (webview)
  src/chatLink.js       opening chats and deep links
  src/link.js           link builder (pure function)
  src/bridge.js         mobile cockpit (ntfy)
  src/liveFeed.js       live feed: config, timers, world + states
  src/liveModel.js      agent states from events.jsonl (pure functions)
  src/liveServer.js     HTTP + SSE on node:http
  src/livePage.js       diagnostic feed page
scripts/                build-vsix.ps1, smoke-test.js, extension-test.js, live-test.js, remote-test.js
docs/                   data model, live feed, mobile cockpit
data/                   insights.db, exports (not committed)
dist/                   built .vsix (not committed)
```

## License

MIT — see [LICENSE](LICENSE).

---

## Русский

Локальная аналитика истории чатов Copilot в VS Code: поиск чатов по фичам,
учёт токенов и оценка стоимости. Всё работает офлайн — данные не покидают машину.

### Зачем

- **Найти чаты по фиче, а не по названию.** «Где мы трогали SSO?» → список сессий,
  сгруппированных по модулю кода, с фильтрами по проекту, ветке, файлу и дате.
- **Понять, куда уходят токены.** Разбивка по модели, thinking/effort, инструментам
  и кэшу; видно, что 23K токенов из 199K на запрос — это описания инструментов.
- **Следить за расходом.** Своя таблица тарифов (BYOK-провайдеры пишут `cost = 0`),
  оценка `$` рядом с фактическими токенами.

### Источники (только чтение)

| Что | Где | Что берём |
|---|---|---|
| `agent-host.db` | `%APPDATA%\Code\User\globalStorage\` | чаты: заголовок, модель, thinkingLevel, проект, ветка, дифф |
| `session-state/*/events.jsonl` | `%USERPROFILE%\.copilot\` | сообщения, tool calls, usage на каждый запрос, файлы |
| `session-store.db` | `...\github.copilot-chat\` | старые Chat-сессии, которых нет в agent-host |

Ничего не пишется в эти файлы. Индекс живёт в `data/insights.db` (в `.gitignore`).

### Быстрый старт

```powershell
cd daemon
python -m insights probe --deep     # что найдено, сколько токенов
python -m insights sync             # индексация (полная ~70 c, инкремент ~2 c)
python -m insights features         # фичи по модулям кода
python -m insights feature shop/checkout   # сессии, которые трогали этот модуль
python -m insights find "avatar" --project web-shop --since 2026-10-01
python -m insights show 03ed79a4    # детали сессии
python -m insights top --by tokens  # самые дорогие сессии
python -m insights world --json     # модель мира для живой ленты
```

Или через обёртку из корня репозитория: `.\insights.cmd find "sso"`.

### Тарифы

```powershell
.\insights.cmd prices --init   # создаст prices.toml из шаблона
# заполните usd_*_1m и повторите sync — появится колонка «$»
```

Без `prices.toml` считаются только токены — это факт из логов.

### Команды

| Команда | Назначение |
|---|---|
| `probe [--deep]` | источники, объёмы, сопоставление чатов и логов |
| `sync [--rebuild]` | инкрементальная индексация + пересборка фич |
| `find <текст>` | FTS5 по сообщениям и аргументам инструментов |
| `show <id\|префикс\|заголовок>` | карточка сессии: токены, инструменты, файлы, запросы |
| `features [--rebuild]` | фичи: сессии, токены, уверенность, последняя активность |
| `feature <название>` | все сессии, которые работали с этой фичей |
| `top [--by tokens\|cost\|requests]` | рейтинг сессий |
| `export --out file.csv` | выгрузка запросов для внешней аналитики |
| `prices [--init]` | прайс-лист |
| `pending [--all]` | ожидающие согласия и вопросы (`--json`) |
| `decide <id> --approve\|--reject` | зафиксировать решение в аудите |
| `world [--hide-archived] [--limit N]` | модель мира для живой ленты (`--json`) |
| `status` | активные сессии и число ожиданий |

Фильтры `find`: `--project --branch --since --until --model --feature --files
--min-tokens --include-archived`. У `find`, `show`, `features`, `top` есть `--json`.

### Расширение VS Code

Сборка и установка (npm не нужен — расширение без зависимостей):

```powershell
powershell -ExecutionPolicy Bypass -File scripts\build-vsix.ps1
code --install-extension dist\copilot-insights-0.2.1.vsix
```

После установки перезагрузите окно: `Developer: Reload Window`.
В Activity Bar появится иконка **Copilot Insights** с двумя панелями:
`Фичи` (фича → сессии) и `Топ по токенам`.

Команды (палитра `Ctrl+Shift+P`, префикс `Insights:`):

| Команда | Что делает |
|---|---|
| `Insights: Обновить индекс` | инкрементальный `sync` с прогрессом |
| `Insights: Перечитать индекс` | перечитать дерево без sync |
| `Insights: Поиск по чатам` | FTS5-поиск → карточка сессии |
| `Insights: Топ по токенам` | панель самых дорогих сессий |
| `Insights: Проверить окружение` | пути, версия Python, доступные `chat.open` команды |

Карточка сессии показывает токены, долю кэша, инструменты, файлы, последние
запросы и реплики, и умеет открыть сам чат в Copilot.

#### Как открывается чат

Найдена рабочая связка (проверено на VS Code 1.143/1.144):

- команда `workbench.action.chat.openAgentHostChat` с аргументом
  `{ chatResource, parentSessionResource }`;
- deep-link `agent-host-session://<provider>/<session id>?chat=<encoded chat uri>`.

Стратегия задаётся `copilotInsights.openChatStrategy` (`auto` / `command` / `uri` / `clipboard`).
Если ни один способ не сработал, ссылка копируется в буфер, а
`Insights: Проверить окружение` покажет, какие `.chat.open*` команды есть в вашей сборке.

### Живая лента: данные для игры

Плагин поднимает локальный SSE-сервер, который отдаёт модель мира:
**районы** — проекты, **объекты** — фичи, **агенты** — чаты. У каждого агента есть
состояние `working / blocked / standing / sleeping`, у каждого объекта — токены,
класс здания (`tier`) и число работающих на нём агентов.

```powershell
# в VS Code: Ctrl+Shift+P -> "Insights: Включить живую ленту"
# адрес потока копируется в буфер, дальше:
curl.exe -N "http://127.0.0.1:4790/events?token=..."
curl.exe "http://127.0.0.1:4790/api/world?token=..."   # снимок JSON
```

Команды: `Включить / Выключить / Открыть в браузере / Скопировать адрес потока`.
Автозапуск — `copilotInsights.liveFeedEnabled`. Протокол, поля и правила
состояний — в [docs/LIVE-FEED.md](docs/LIVE-FEED.md).

### Фичи

Ключ группировки — доминирующая папка проекта (2 уровня) среди файлов, которые
сессия трогала: `shop/checkout`, `portal/templates`. Внешние пути (temp, чужие
диски) отбрасываются. Если файлов нет — берётся ветка, если ветка `main/master` —
заголовок сессии. `confidence` = доля файлов в доминирующей папке.

Такой подход детерминирован и не «склеивает» всё в один кластер, в отличие от
транзитивной кластеризации по пересечению файлов.

### Приватность

- Все источники открываются только на чтение; в них ничего не пишется.
- Индекс остаётся в `data/insights.db` (в `.gitignore`).
- Живая лента слушает `127.0.0.1` и по умолчанию требует случайный токен.
- Необязательный мобильный пульт отправляет на телефон только имя инструмента,
  проект и id сессии, если не включён `shareDetails`.

### Ограничения

- Схемы `agent-host.db` и `events.jsonl` внутренние и могут измениться: адаптеры
  изолированы в `daemon/insights/adapters/`, `events.jsonl` — источник истины.
- Чаты, удалённые в VS Code (`tombstoned`), индексируются с `archived = 1` и по
  умолчанию скрыты.
- `cost` в логах BYOK равен нулю, поэтому деньги — всегда оценка по `prices.toml`.
- Открытие конкретного чата опирается на команду VS Code, которая может измениться
  между сборками.

### Тесты

```powershell
cd daemon
python -m unittest discover -s tests -v

cd ..
node scripts\smoke-test.js       # deep-link, форматирование, контракт JSON с демоном
node scripts\extension-test.js   # активация расширения с эмуляцией VS Code API
node scripts\live-test.js        # живая лента: состояния агентов, SSE, токен, патчи
node scripts\remote-test.js      # мобильный пульт: уведомление → команда → аудит
```

### Структура

```
daemon/insights/        коллектор, схема, CLI
  adapters/             agent_host.py, events_jsonl.py, chat_store.py
  world.py              модель мира для живой ленты (районы, объекты, агенты)
extension/              расширение VS Code (без зависимостей)
  extension.js          активация, команды, автозапуск sync
  src/daemon.js         запуск insights CLI и разбор JSON
  src/tree.js           деревья «Фичи» и «Топ»
  src/sessionPanel.js   карточка сессии (webview)
  src/chatLink.js       открытие чата и deep-link
  src/link.js           сборка ссылки (чистая функция)
  src/bridge.js         мобильный пульт (ntfy)
  src/liveFeed.js       живая лента: конфиг, таймеры, мир + состояния
  src/liveModel.js      состояния агентов из events.jsonl (чистые функции)
  src/liveServer.js     HTTP + SSE на node:http
  src/livePage.js       диагностическая страница ленты
scripts/                build-vsix.ps1, smoke-test.js, extension-test.js, live-test.js, remote-test.js
docs/                   модель данных, живая лента, мобильный пульт
data/                   insights.db, экспорт (не коммитится)
dist/                   собранный .vsix (не коммитится)
```

### Лицензия

MIT — см. [LICENSE](LICENSE).
