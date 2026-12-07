# Copilot Insights

VS Code front end for the local `insights.db` index built by the `insights`
daemon: features, sessions, tokens and cost.

- **Features** — a `feature → sessions` tree with session counts, tokens and a `$` estimate.
- **Top by tokens** — the 25 most expensive sessions.
- **Search** — FTS5 over messages and tool arguments.
- **Session card** — tokens, cache share, tools, files, recent requests and replies.
- **Open chat** — a VS Code command or the `agent-host-session://…` deep link.
- **Live feed (SSE)** — a local stream for games/dashboards: chats as agents,
  features as objects, `working / blocked / standing / sleeping` states in real time.
- **Status bar** — total tokens in the index.

Requirements: Python 3.11+ with the `insights` module available (the `daemon`
directory of this repository) and an index built with `Insights: Refresh index`
or `insights sync`. The extension has no dependencies and no build step: plain CommonJS.

Full settings, live feed addresses and chat-opening strategies are documented in
[docs/LIVE-FEED.md](../docs/LIVE-FEED.md) and [README.md](../README.md).

The Russian documentation follows.

## Copilot Insights (расширение VS Code)

Просмотр локального индекса `insights.db`: фичи, сессии, токены, стоимость.

## Что умеет

- **Фичи** — дерево `фича → сессии` с числом сессий, токенами и оценкой `$`.
- **Топ по токенам** — 25 самых дорогих сессий.
- **Поиск** — `Insights: Поиск по чатам` (FTS5 по сообщениям и аргументам инструментов).
- **Карточка сессии** — токены, кэш, инструменты, файлы, последние запросы и реплики.
- **Открыть чат** — команда VS Code либо deep-link `agent-host-session://…`.
- **Живая лента (SSE)** — локальный поток для игры: чаты как агенты, фичи как
  объекты, состояния `working / blocked / standing / sleeping` в реальном времени.
- **Статус-бар** — суммарные токены в индексе.

## Требования

- Python 3.11+ с доступным модулем `insights` (каталог `daemon` этого репозитория).
- Построенный индекс: команда `Insights: Обновить индекс` или `insights sync` в терминале.

Расширение не содержит зависимостей и не требует сборки: это чистый CommonJS.

## Настройки

| Ключ | По умолчанию | Смысл |
|---|---|---|
| `copilotInsights.pythonPath` | `python` | интерпретатор Python |
| `copilotInsights.daemonPath` | авто | каталог с `insights/cli.py` |
| `copilotInsights.dbPath` | авто | путь к `insights.db` |
| `copilotInsights.pricesPath` | авто | путь к `prices.toml` |
| `copilotInsights.autoSync` | `true` | инкрементальный sync при старте |
| `copilotInsights.maxSessionsPerFeature` | `25` | сессий внутри фичи |
| `copilotInsights.openChatStrategy` | `auto` | `command` / `uri` / `clipboard` |
| `copilotInsights.showArchived` | `false` | показывать удалённые сессии |
| `copilotInsights.liveFeedEnabled` | `false` | поднимать живую ленту при старте |
| `copilotInsights.liveFeedHost` | `127.0.0.1` | адрес SSE-сервера |
| `copilotInsights.liveFeedPort` | `4790` | порт (занят — берётся следующий) |
| `copilotInsights.liveFeedToken` | авто | токен доступа к потоку |
| `copilotInsights.liveFeedRequireToken` | `true` | требовать `?token=` |
| `copilotInsights.liveFeedScanSeconds` | `2` | период опроса активности чатов |
| `copilotInsights.liveFeedRefreshSeconds` | `30` | период перечитывания мира из индекса |
| `copilotInsights.liveFeedSyncSeconds` | `0` | авто-sync при включённой ленте |
| `copilotInsights.liveActiveSeconds` | `120` | порог «работает» |
| `copilotInsights.liveRecentSeconds` | `3600` | порог «стоит» / «спит» |
| `copilotInsights.copilotHome` | авто | каталог `~/.copilot` |

## Живая лента

`Insights: Включить живую ленту` копирует адрес потока. Подписчик — игра или
браузер — получает SSE: `hello`, `snapshot`, `patch`, `ping`.

| Адрес | Что отдаёт |
|---|---|
| `/events?token=…` | поток состояний агентов |
| `/api/world?token=…` | полный снимок мира |
| `/api/health` | живость и счётчики, без токена |
| `/?token=…` | страница-диагностика |

Районы — проекты, объекты — фичи (класс здания по токенам), агенты — чаты.
Полный контракт в [docs/LIVE-FEED.md](../docs/LIVE-FEED.md).

## Открытие чата

Чат открывается одной из стратегий (в порядке `auto`):

1. `workbench.action.chat.openAgentHostChat` с `{ chatResource, parentSessionResource }`.
2. `vscode.open` для ссылки `agent-host-session://<provider>/<id>?chat=<encoded chat uri>`.
3. Копирование ссылки в буфер.

Если ни один способ не работает в вашей сборке VS Code, выполните
`Insights: Проверить окружение` — команда выведет список доступных
`*.chat.open*` команд и пример ссылки.

## Сборка .vsix

```powershell
powershell -ExecutionPolicy Bypass -File scripts/build-vsix.ps1
code --install-extension dist/copilot-insights-0.2.1.vsix
```
