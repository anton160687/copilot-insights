# Модель данных

## Источники

### 1. `%APPDATA%\Code\User\globalStorage\agent-host.db`

| Таблица | Поля | Использование |
|---|---|---|
| `sessions_v2` | `session_uri`, `start_time`, `modified_time`, `payload` (JSON) | проект, ветка, `workingDirectories`, общий дифф |
| `chats_v2` | `chat_uri`, `owner_session_uri`, `provider_data`, `metadata`, `archived`, `tombstoned` | заголовок, модель, thinkingLevel, дифф, признак удаления |
| `session_state_values` | `session_uri`, `key`, `value` | изменения и служебное состояние (пока не индексируется) |

Ключевые соответствия:

- `chats_v2.provider_data.sdkSessionId` → имя папки `~/.copilot/session-state/<id>`.
- `chats_v2.metadata.data.summary` → заголовок чата.
- `chats_v2.provider_data.model.id` и `.config.thinkingLevel` → модель и effort.
- `chats_v2.tombstoned = 1` → чат удалён в UI, индексируется как `archived = 1`.

Записи `sessions_v2` без чата и без лога пустые и не индексируются.

### 2. `~/.copilot/session-state/<id>/events.jsonl`

Построчный JSON: `{type, data, id, timestamp, parentId}`.

| `type` | Что берём |
|---|---|
| `session.start` | cwd, ветка, head commit, модель, effort, context tier |
| `user.message` | текст, вложения, `turnId` |
| `assistant.message` | текст, модель |
| `tool.execution_start` | имя инструмента, аргументы (в FTS), пути файлов |
| `tool.execution_complete` | успех, длительность, размер результата |
| `session.usage_record` | токены, кэш, `toolTokenCount`, `availableToolCount`, TTFT, `initiator` |
| `session.model_change` | смена модели/effort/tier во времени |
| `session.shutdown` | `accountingSnapshot.codeChanges` → файлы и дифф |

Особенности:

- Файл только дописывается, поэтому хранится `byte_offset` и читается хвост.
- Последняя строка без `\n` не читается, чтобы не индексировать половину события.
- Тексты сообщений ограничены 200 тыс. символов, аргументы инструментов — 2 тыс.
  (полные результаты инструментов не сохраняются, только размеры).

### 3. `...\github.copilot-chat\session-store.db`

Старые Chat-сессии: `sessions`, `turns`, `session_files`. Импортируются только те
сессии, которых нет в остальных источниках.

## Схема `insights.db`

| Таблица | Назначение |
|---|---|
| `sources` | путь, размер, mtime, `byte_offset`, время сканирования |
| `sessions` | агрегат по сессии: проект, ветка, модель, effort, дифф, суммы токенов и `$` |
| `chats` | чат: заголовок, модель, thinkingLevel, архивность |
| `messages` | реплики `user` / `assistant` / `tool` + FTS5 `messages_fts` |
| `tool_calls` | вызовы инструментов: успех, длительность, размеры |
| `requests` | один запрос к модели: токены, кэш, tools, TTFT, `initiator`, `agent_id` |
| `session_files` | файлы, которых касалась сессия (`norm_path` — относительный, нижний регистр) |
| `settings_events` | история смен модели / effort / context tier |
| `features`, `feature_sessions` | группировка сессий по модулям |
| `prices` | прайс-лист (pattern → цена за 1M токенов) |

`session_files.norm_path` приводится к пути относительно `cwd` сессии; внешние
пути (другие диски, temp) помечаются как внешние и не участвуют в группировке.

## Модель данных

`insights world --json` (и SSE-событие `snapshot`) отдаёт модель мира для игры:

```jsonc
{
  "districts": [ { "id", "label", "tokens", "chats", "objects", "paths" } ],
  "objects":   [ { "id", "label", "district", "tokens", "tier", "scale", "live" } ],
  "agents":    [ { "id", "sessionId", "title", "objectId", "tokens", "state" } ],
  "pending":   [ { "requestId", "agentId", "kind", "tool" } ]
}
```

`tier` — класс здания по токенам: `bench < 1M < shed < 8M < workshop < 40M <
factory < 150M < plant`. `scale` — нормированный 0…1 размер. Токены чата берутся
из `requests.chat_id`; нераспределённый остаток сессии достаётся самому новому
чату. Живые состояния (`working / blocked / standing / sleeping`) добавляет
расширение из `events.jsonl`, в БД их нет.

## Метрики

| Метрика | Формула |
|---|---|
| `tokens/request` | `SUM(in_tok) / COUNT(requests)` |
| Доля кэша | `cache_read / (in_tok + cache_read)` |
| Доля tools в промпте | `tool_token_count / in_tok` |
| Оценка `$` | `Σ in*price_in + out*price_out + cache_read*price_cr + cache_write*price_cw` (за 1M) |
| `confidence` фичи | доля файлов сессии в доминирующей папке проекта |

`cost` из `usage_record` сохраняется как факт, но у BYOK он равен нулю — поэтому
`usd_est` считается всегда отдельно по `prices.toml`.

## Ссылки на чат

Чат открывается deep-link'ом рабочей области:

```
agent-host-session://<provider>/<session id>?chat=<urlencoded chat uri>
```

- `provider` — схема `owner_session_uri` из `chats_v2` (здесь `copilotcli`);
- `<session id>` — часть `owner_session_uri` после `:/`;
- `chat` — `chats.id` (`ahp-chat://default/<base64>`), обязателен для выбора нужного чата
  внутри сессии.

Внутри VS Code это разбирают `c7e` (сборка) и `oLe`/`l7e` (разбор). Команда
`workbench.action.chat.openAgentHostChat` принимает `{ chatResource, parentSessionResource }`
и открывает чат в сайдбаре. Расширение пробует её, затем `vscode.open` по ссылке,
затем копирует ссылку в буфер.

## Ограничения и подводные камни

- `session.usage_record` есть не во всех исторических сессиях: у части чатов
  токены = 0, но сообщения и файлы проиндексированы.
- Несколько чатов могут ссылаться на один `sdkSessionId` — тогда сессия одна,
  чатов несколько (`chats.session_id`).
- В `tool.execution_complete` нет времени старта, длительность считается по
  разнице timestamp событий, поэтому «долгие» инструменты вроде `ask_user`
  показывают время ожидания человека.
- `thinking_level` из метаданных чата подставляется в `sessions.reasoning_effort`,
  если в логе не было `session.start`.
