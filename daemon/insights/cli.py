"""Command line interface: probe, sync, find, show, features, top, export, prices."""
from __future__ import annotations

import argparse
import csv
import json
import re
import sqlite3
import sys
import time
from collections import Counter, OrderedDict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable, Sequence

from . import linking, pricing, store, world
from .adapters import agent_host, chat_store, events_jsonl
from .config import REPO_DIR, Config


def now_utc() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def fmt_tokens(value: Any) -> str:
    number = int(value or 0)
    if abs(number) >= 1_000_000_000:
        return f"{number / 1_000_000_000:.2f}B"
    if abs(number) >= 1_000_000:
        return f"{number / 1_000_000:.2f}M"
    if abs(number) >= 10_000:
        return f"{number / 1_000:.0f}K"
    return f"{number:,}".replace(",", " ")


def fmt_money(value: Any) -> str:
    number = float(value or 0)
    return f"${number:,.2f}" if number > 0 else "—"


def fmt_dt(value: str | None) -> str:
    if not value:
        return "—"
    return str(value)[:16].replace("T", " ")


def render_table(headers: Sequence[str], rows: Iterable[Sequence[Any]]) -> str:
    body = [["" if cell is None else str(cell) for cell in row] for row in rows]
    widths = [len(header) for header in headers]
    for row in body:
        for index, cell in enumerate(row):
            widths[index] = max(widths[index], len(cell))
    lines = ["  ".join(header.ljust(widths[i]) for i, header in enumerate(headers)).rstrip()]
    lines.append("  ".join("-" * width for width in widths))
    for row in body:
        lines.append("  ".join(cell.ljust(widths[i]) for i, cell in enumerate(row)).rstrip())
    return "\n".join(lines)


def open_db(args: argparse.Namespace) -> tuple[Config, sqlite3.Connection]:
    cfg = Config.discover(
        db_path=Path(args.db) if getattr(args, "db", None) else None,
        prices_path=Path(args.prices) if getattr(args, "prices", None) else None,
    )
    con = store.connect(cfg.db_path)
    store.init(con)
    return cfg, con


def build_fts_query(text: str) -> str | None:
    tokens = re.findall(r"[\w\u0400-\u04FF]+", text, flags=re.UNICODE)
    if not tokens:
        return None
    quoted = [f'"{token}"' for token in tokens[:-1]]
    quoted.append(f'"{tokens[-1]}"*')
    return " AND ".join(quoted)


# --------------------------------------------------------------------------- probe


def cmd_probe(args: argparse.Namespace) -> int:
    cfg = Config.discover(
        db_path=Path(args.db) if args.db else None,
        prices_path=Path(args.prices) if args.prices else None,
    )
    dirs = cfg.session_dirs()
    logs = [directory / "events.jsonl" for directory in dirs]
    logs = [path for path in logs if path.exists()]
    total_mb = sum(path.stat().st_size for path in logs) / (1024 * 1024)

    payload = {
        "copilot_home": str(cfg.copilot_home),
        "state_dir": str(cfg.state_dir),
        "agent_host_db": str(cfg.agent_host_db),
        "chat_store_db": str(cfg.chat_store_db),
        "db_path": str(cfg.db_path),
        "prices": str(cfg.prices_path),
        "prices_exists": cfg.prices_path.exists(),
        "session_dirs": len(dirs),
        "session_logs": len(logs),
        "logs_mb": round(total_mb, 1),
    }

    chats = agent_host.read(cfg.agent_host_db)["chats"] if cfg.agent_host_db.exists() else []
    sdk_ids = {chat["session_id"] for chat in chats if not chat["session_id"].startswith("chat:")}
    folder_ids = {directory.name for directory in dirs}
    payload.update(
        {
            "chats": len(chats),
            "chats_with_sdk_id": len(sdk_ids),
            "matched": len(sdk_ids & folder_ids),
            "folders_without_chat": len(folder_ids - sdk_ids),
        }
    )

    if cfg.db_path.exists():
        con = store.connect(cfg.db_path)
        store.init(con)
        payload["index"] = {
            "sessions": con.execute("SELECT COUNT(*) FROM sessions").fetchone()[0],
            "chats": con.execute("SELECT COUNT(*) FROM chats").fetchone()[0],
            "messages": con.execute("SELECT COUNT(*) FROM messages").fetchone()[0],
            "requests": con.execute("SELECT COUNT(*) FROM requests").fetchone()[0],
            "features": con.execute("SELECT COUNT(*) FROM features").fetchone()[0],
            "in_tok": con.execute("SELECT COALESCE(SUM(in_tok), 0) FROM sessions").fetchone()[0],
            "usd": round(con.execute("SELECT COALESCE(SUM(usd_est), 0) FROM sessions").fetchone()[0], 4),
        }
        con.close()

    if args.deep:
        payload["usage"] = _deep_scan(logs)

    if args.json:
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return 0

    print(f"Copilot home : {payload['copilot_home']}")
    print(f"Session state: {payload['state_dir']}")
    print(f"agent-host   : {payload['agent_host_db']}")
    print(f"chat store   : {payload['chat_store_db']}")
    print(f"prices       : {payload['prices']} {'(нет файла)' if not payload['prices_exists'] else ''}")
    print(f"index        : {payload['db_path']}")
    print()
    print(f"Сессий (папок)        : {payload['session_dirs']}")
    print(f"Логов events.jsonl    : {payload['session_logs']} ({payload['logs_mb']} MB)")
    print(f"Чатов агент-хоста     : {payload['chats']} (с sdk id: {payload['chats_with_sdk_id']})")
    print(f"Сопоставлено с логами : {payload['matched']}   папок без чата: {payload['folders_without_chat']}")
    if "index" in payload:
        index = payload["index"]
        print(
            f"Индекс                : {index['sessions']} сессий, {index['chats']} чатов, "
            f"{index['messages']} сообщений, {index['requests']} запросов, {index['features']} фич"
        )
    if "usage" in payload:
        usage = payload["usage"]
        print()
        print(f"Запросов              : {usage['requests']}")
        print(
            f"Токены                : in {fmt_tokens(usage['in_tok'])}, out {fmt_tokens(usage['out_tok'])}, "
            f"cache read {fmt_tokens(usage['cache_read'])}"
        )
        print(f"Средний input/запрос  : {fmt_tokens(usage['in_tok'] / max(usage['requests'], 1))}")
        print(f"Доля кеша             : {usage['cache_ratio']} %")
        print(f"Токенов на инструменты: {fmt_tokens(usage['tool_tokens'] / max(usage['requests'], 1))} за запрос")
    return 0


def _deep_scan(paths: Sequence[Path]) -> dict:
    totals = Counter()
    requests = 0
    started = time.time()
    for path in paths:
        try:
            with path.open("rb") as handle:
                for raw in handle:
                    if b'"session.usage_record"' not in raw:
                        continue
                    try:
                        usage = json.loads(raw.decode("utf-8", "replace"))["data"]["usage"]
                    except (ValueError, KeyError, TypeError):
                        continue
                    requests += 1
                    totals["in"] += int(usage.get("inputTokens") or 0)
                    totals["out"] += int(usage.get("outputTokens") or 0)
                    totals["cache_read"] += int(usage.get("cacheReadTokens") or 0)
                    totals["tool_tokens"] += int(usage.get("toolTokenCount") or 0)
        except OSError:
            continue
    return {
        "requests": requests,
        "in_tok": totals["in"],
        "out_tok": totals["out"],
        "cache_read": totals["cache_read"],
        "tool_tokens": totals["tool_tokens"],
        "cache_ratio": round(100 * totals["cache_read"] / max(totals["in"] + totals["cache_read"], 1), 2),
        "seconds": round(time.time() - started, 1),
    }


# --------------------------------------------------------------------------- sync


def cmd_sync(args: argparse.Namespace) -> int:
    cfg, con = open_db(args)
    if args.rebuild:
        store.reset(con)

    started = time.time()
    try:
        rules = pricing.load(cfg.prices_path)
    except ValueError as exc:
        print(f"Ошибка прайс-листа: {exc}")
        return 2
    if rules:
        store.replace_prices(con, pricing.to_rows(rules))

    counters = Counter()
    host = agent_host.read(cfg.agent_host_db)

    for chat in host["chats"]:
        store.upsert_session(
            con,
            {
                "id": chat["session_id"],
                "source": "agent-host",
                "project": chat.get("project"),
                "project_uri": chat.get("project_uri"),
                "branch": chat.get("branch"),
                "cwd": chat.get("cwd"),
                "has_chat": 1,
                "archived": chat.get("archived"),
            },
        )
        store.upsert_chat(
            con,
            {
                "id": chat["id"],
                "session_id": chat["session_id"],
                "title": chat.get("title"),
                "title_source": chat.get("title_source"),
                "model": chat.get("model"),
                "model_key": events_jsonl.model_key(chat.get("model")),
                "thinking_level": chat.get("thinking_level"),
                "archived": chat.get("archived"),
                "is_read": chat.get("is_read"),
                "created_at": chat.get("created_at"),
                "updated_at": chat.get("updated_at"),
                "adds": chat.get("adds"),
                "dels": chat.get("dels"),
                "files_count": chat.get("files_count"),
                "owner_session_uri": chat.get("owner_session_uri"),
            },
        )
        counters["chats"] += 1
    con.commit()

    for directory in cfg.session_dirs():
        path = directory / "events.jsonl"
        if not path.exists():
            continue
        stat = path.stat()
        offset, size, mtime = store.source_offset(con, str(path))
        if offset and stat.st_size == size and abs(stat.st_mtime - mtime) < 1e-6:
            counters["logs_skipped"] += 1
            continue
        parser = events_jsonl.SessionLogParser(con, directory.name, path, offset=offset)
        stats = parser.run()
        store.save_source(
            con, str(path), "events", stat.st_size, stat.st_mtime, stats.next_offset, now_utc()
        )
        counters["logs"] += 1
        counters["events"] += stats.events
        counters["messages"] += stats.messages
        counters["requests"] += stats.requests
        counters["files"] += stats.files
        counters["errors"] += stats.errors
    con.commit()

    legacy = chat_store.read(cfg.chat_store_db)
    known = {row[0] for row in con.execute("SELECT id FROM sessions")}
    imported_legacy: set[str] = set()
    for item in legacy["sessions"]:
        if item["id"] in known:
            continue
        store.upsert_session(
            con,
            {
                "id": item["id"],
                "source": "chat-store",
                "project": item.get("repository") or item.get("cwd"),
                "repo": item.get("repository"),
                "branch": item.get("branch"),
                "cwd": item.get("cwd"),
                "title": item.get("summary"),
                "client": item.get("host_type"),
                "started_at": item.get("created_at"),
                "updated_at": item.get("updated_at"),
                "has_events": 0,
            },
        )
        imported_legacy.add(item["id"])
        counters["legacy_sessions"] += 1

    for turn in legacy["turns"]:
        session_id = turn["session_id"]
        if session_id not in imported_legacy:
            continue
        base = int(turn["turn_index"] or 0) * 2
        turn_id = str(turn["turn_index"])
        if turn.get("user_message"):
            text = str(turn["user_message"])[: events_jsonl.MAX_MESSAGE_CHARS]
            store.add_message(
                con,
                event_id=f"{session_id}:cs:u:{base}",
                session_id=session_id,
                idx=base,
                turn_id=turn_id,
                role="user",
                ts=turn.get("timestamp"),
                chars=len(text),
                text=text,
            )
        if turn.get("assistant_response"):
            text = str(turn["assistant_response"])[: events_jsonl.MAX_MESSAGE_CHARS]
            store.add_message(
                con,
                event_id=f"{session_id}:cs:a:{base + 1}",
                session_id=session_id,
                idx=base + 1,
                turn_id=turn_id,
                role="assistant",
                ts=turn.get("timestamp"),
                chars=len(text),
                text=text,
            )
        counters["legacy_turns"] += 1

    for item in legacy["files"]:
        if item["session_id"] not in imported_legacy:
            continue
        raw = str(item["file_path"])
        store.add_session_file(
            con,
            item["session_id"],
            raw,
            events_jsonl.normalize_path(raw, None),
            "chat-store",
            None,
        )
    con.commit()

    con.execute(
        """
        UPDATE messages SET chat_id = (
            SELECT c.id FROM chats c WHERE c.session_id = messages.session_id LIMIT 1
        )
        WHERE chat_id IS NULL
          AND (SELECT COUNT(*) FROM chats c WHERE c.session_id = messages.session_id) = 1
        """
    )
    con.execute(
        """
        UPDATE requests SET chat_id = (
            SELECT c.id FROM chats c WHERE c.session_id = requests.session_id LIMIT 1
        )
        WHERE chat_id IS NULL
          AND (SELECT COUNT(*) FROM chats c WHERE c.session_id = requests.session_id) = 1
        """
    )
    con.execute(
        """
        UPDATE sessions SET
            title = COALESCE(title, (
                SELECT c.title FROM chats c
                WHERE c.session_id = sessions.id AND c.title IS NOT NULL
                ORDER BY c.updated_at DESC LIMIT 1
            )),
            model = COALESCE(model, (
                SELECT c.model FROM chats c
                WHERE c.session_id = sessions.id AND c.model IS NOT NULL
                ORDER BY c.updated_at DESC LIMIT 1
            )),
            model_key = COALESCE(model_key, (
                SELECT c.model_key FROM chats c
                WHERE c.session_id = sessions.id AND c.model_key IS NOT NULL
                ORDER BY c.updated_at DESC LIMIT 1
            )),
            reasoning_effort = COALESCE(reasoning_effort, (
                SELECT c.thinking_level FROM chats c
                WHERE c.session_id = sessions.id AND c.thinking_level IS NOT NULL
                ORDER BY c.updated_at DESC LIMIT 1
            ))
        """
    )
    con.execute(
        """
        UPDATE sessions SET files_count = MAX(files_count, (
            SELECT COUNT(*) FROM session_files f WHERE f.session_id = sessions.id
        ))
        """
    )
    con.commit()

    if not args.no_features:
        counters["features"] = linking.build(con)

    for (session_id,) in con.execute("SELECT id FROM sessions").fetchall():
        store.recompute_session_totals(con, session_id, rules)
    con.commit()

    elapsed = time.time() - started
    summary = {
        "db": str(cfg.db_path),
        "seconds": round(elapsed, 2),
        "sessions": con.execute("SELECT COUNT(*) FROM sessions").fetchone()[0],
        "chats": con.execute("SELECT COUNT(*) FROM chats").fetchone()[0],
        "messages": con.execute("SELECT COUNT(*) FROM messages").fetchone()[0],
        "requests": con.execute("SELECT COUNT(*) FROM requests").fetchone()[0],
        "features": con.execute("SELECT COUNT(*) FROM features").fetchone()[0],
        "in_tok": con.execute("SELECT COALESCE(SUM(in_tok),0) FROM sessions").fetchone()[0],
        "usd_est": round(con.execute("SELECT COALESCE(SUM(usd_est),0) FROM sessions").fetchone()[0], 4),
        "counters": dict(counters),
    }
    con.close()

    if args.json:
        print(json.dumps(summary, ensure_ascii=False, indent=2))
        return 0
    print(f"Индекс: {summary['db']}")
    print(
        f"Сессий {summary['sessions']}, чатов {summary['chats']}, сообщений {summary['messages']}, "
        f"запросов {summary['requests']}, фич {summary['features']}"
    )
    print(
        f"Токены in: {fmt_tokens(summary['in_tok'])}, оценка: {fmt_money(summary['usd_est'])} "
        f"за {summary['seconds']} c"
    )
    counter_text = ", ".join(f"{key}={value}" for key, value in sorted(counters.items()) if value)
    if counter_text:
        print(f"Изменения: {counter_text}")
    return 0


# --------------------------------------------------------------------------- find


def cmd_find(args: argparse.Namespace) -> int:
    cfg, con = open_db(args)
    query = build_fts_query(args.query)
    if not query:
        print("Пустой запрос.")
        return 2

    where = ["messages_fts MATCH ?"]
    params: list[Any] = [query]
    if not args.include_archived:
        where.append("COALESCE(s.archived, 0) = 0")
    if args.project:
        where.append("LOWER(COALESCE(s.project, '')) LIKE ?")
        params.append(f"%{args.project.lower()}%")
    if args.branch:
        where.append("COALESCE(s.branch, '') = ?")
        params.append(args.branch)
    if args.since:
        where.append("COALESCE(s.updated_at, '') >= ?")
        params.append(args.since)
    if args.until:
        where.append("COALESCE(s.updated_at, '') <= ?")
        params.append(args.until + "\uffff")
    if args.model:
        where.append("s.model_key = ?")
        params.append(args.model)
    if args.feature:
        where.append(
            "s.id IN (SELECT fs.session_id FROM feature_sessions fs "
            "JOIN features f ON f.id = fs.feature_id "
            "WHERE LOWER(f.id) LIKE ? OR LOWER(f.label) LIKE ?)"
        )
        params.extend([f"%{args.feature.lower()}%", f"%{args.feature.lower()}%"])
    if args.min_tokens:
        where.append("s.in_tok >= ?")
        params.append(args.min_tokens)
    if args.files:
        where.append(
            "s.id IN (SELECT sf.session_id FROM session_files sf WHERE sf.norm_path LIKE ?)"
        )
        params.append(f"%{args.files.lower()}%")

    sql = f"""
        SELECT m.session_id, m.ts, m.role,
               snippet(messages_fts, 0, '«', '»', ' … ', 12) AS snip,
               bm25(messages_fts) AS rank
        FROM messages_fts
        JOIN messages m ON m.id = messages_fts.rowid
        JOIN sessions s ON s.id = m.session_id
        WHERE {' AND '.join(where)}
        ORDER BY rank
        LIMIT ?
    """
    params.append(args.scan)

    hits: "OrderedDict[str, dict]" = OrderedDict()
    for row in con.execute(sql, params):
        info = hits.get(row["session_id"])
        if info is None:
            hits[row["session_id"]] = {
                "session_id": row["session_id"],
                "hits": 1,
                "snippet": row["snip"],
                "ts": row["ts"],
            }
        else:
            info["hits"] += 1

    session_ids = list(hits)[: args.limit]
    if session_ids:
        placeholders = ",".join("?" for _ in session_ids)
        meta = {
            row["id"]: row
            for row in con.execute(
                f"SELECT s.id, s.project, s.branch, s.title, s.updated_at, s.in_tok, s.usd_est, "
                f"s.model_key, (SELECT f.label FROM feature_sessions fs JOIN features f "
                f"ON f.id = fs.feature_id WHERE fs.session_id = s.id ORDER BY fs.confidence DESC "
                f"LIMIT 1) AS feature FROM sessions s WHERE s.id IN ({placeholders})",
                session_ids,
            )
        }
        for session_id in session_ids:
            hits[session_id].update(dict(meta.get(session_id) or {}))
    con.close()

    results = [hits[session_id] for session_id in session_ids]
    if args.json:
        print(json.dumps(results, ensure_ascii=False, indent=2))
        return 0
    if not results:
        print("Ничего не найдено.")
        return 1
    rows = [
        [
            fmt_dt(item.get("updated_at")),
            item.get("project") or "—",
            item.get("branch") or "—",
            item.get("session_id", "")[:8],
            fmt_tokens(item.get("in_tok")),
            fmt_money(item.get("usd_est")),
            item.get("hits"),
            (item.get("title") or item.get("snippet") or "").replace("\n", " ")[:60],
        ]
        for item in results
    ]
    print(
        render_table(
            ["дата", "проект", "ветка", "session", "tokens", "$", "hits", "заголовок / фрагмент"],
            rows,
        )
    )
    print()
    for item in results[: min(args.show_snippets, len(results))]:
        print(f"[{item['session_id'][:8]}] {item.get('snippet', '')}")
    return 0


# --------------------------------------------------------------------------- show


def _resolve_session(con: sqlite3.Connection, ident: str) -> tuple[sqlite3.Row | None, str | None]:
    rows = con.execute(
        "SELECT * FROM sessions WHERE id = ? OR id LIKE ?", (ident, ident + "%")
    ).fetchall()
    if len(rows) == 1:
        return rows[0], None
    if len(rows) > 1:
        return None, "Несколько сессий: " + "; ".join(
            f"{row['id'][:8]} — {(row['title'] or '')[:40]}" for row in rows[:8]
        )
    rows = con.execute(
        "SELECT s.* FROM sessions s JOIN chats c ON c.session_id = s.id "
        "WHERE c.id = ? OR c.id LIKE ?",
        (ident, "%" + ident + "%"),
    ).fetchall()
    if len(rows) == 1:
        return rows[0], None
    rows = con.execute(
        "SELECT * FROM sessions WHERE title LIKE ? ORDER BY updated_at DESC LIMIT 2",
        (f"%{ident}%",),
    ).fetchall()
    if len(rows) == 1:
        return rows[0], None
    if len(rows) > 1:
        return None, "Несколько сессий: " + ", ".join(row["id"][:12] for row in rows)
    return None, "Сессия не найдена."


def cmd_show(args: argparse.Namespace) -> int:
    cfg, con = open_db(args)
    row, error = _resolve_session(con, args.session)
    if row is None:
        print(error)
        return 1
    session_id = row["id"]
    feature = con.execute(
        "SELECT f.label, fs.confidence FROM feature_sessions fs JOIN features f ON f.id = fs.feature_id "
        "WHERE fs.session_id = ? ORDER BY fs.confidence DESC LIMIT 1",
        (session_id,),
    ).fetchone()
    payload = {
        "session_id": session_id,
        "title": row["title"],
        "project": row["project"],
        "branch": row["branch"],
        "cwd": row["cwd"],
        "model": row["model"],
        "reasoning_effort": row["reasoning_effort"],
        "context_tier": row["context_tier"],
        "started_at": row["started_at"],
        "updated_at": row["updated_at"],
        "requests": row["requests"],
        "in_tok": row["in_tok"],
        "out_tok": row["out_tok"],
        "cache_read_tok": row["cache_read_tok"],
        "usd_est": row["usd_est"],
        "adds": row["adds"],
        "dels": row["dels"],
        "feature": dict(feature) if feature else None,
    }
    chat = con.execute(
        "SELECT id, owner_session_uri, thinking_level, updated_at FROM chats "
        "WHERE session_id = ? ORDER BY updated_at DESC LIMIT 1",
        (session_id,),
    ).fetchone()
    payload["chat"] = (
        {
            "id": chat["id"],
            "session_uri": chat["owner_session_uri"],
            "thinking_level": chat["thinking_level"],
        }
        if chat
        else None
    )
    tools = [
        dict(item)
        for item in con.execute(
            "SELECT tool_name, COUNT(*) AS calls, SUM(COALESCE(ok,0)) AS ok, "
            "ROUND(AVG(duration_ms)) AS avg_ms FROM tool_calls WHERE session_id = ? "
            "GROUP BY tool_name ORDER BY calls DESC LIMIT 8",
            (session_id,),
        )
    ]
    files = [
        item[0]
        for item in con.execute(
            "SELECT norm_path FROM session_files WHERE session_id = ? ORDER BY norm_path LIMIT ?",
            (session_id, args.files),
        )
    ]
    recent = [
        dict(item)
        for item in con.execute(
            "SELECT ts, model_key, in_tok, out_tok, tool_token_count, num_tool_calls, "
            "duration_ms FROM requests WHERE session_id = ? ORDER BY ts DESC LIMIT ?",
            (session_id, args.turns),
        )
    ]
    recent.reverse()
    messages = [
        dict(item)
        for item in con.execute(
            "SELECT role, ts, substr(text, 1, ?) AS text FROM messages WHERE session_id = ? "
            "AND role IN ('user','assistant') ORDER BY idx DESC LIMIT ?",
            (args.chars, session_id, args.messages),
        )
    ]
    messages.reverse()
    payload.update({"tools": tools, "files": files, "requests_tail": recent, "messages_tail": messages})
    con.close()

    if args.json:
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return 0

    print(f"Сессия   : {session_id}")
    print(f"Тема     : {payload['title'] or '—'}")
    print(f"Проект   : {payload['project'] or '—'} · {payload['branch'] or '—'} · {payload['cwd'] or '—'}")
    effort = payload["reasoning_effort"] or "—"
    tier = payload["context_tier"] or "—"
    print(f"Модель   : {payload['model'] or '—'} (effort {effort}, tier {tier})")
    print(f"Период   : {fmt_dt(payload['started_at'])} → {fmt_dt(payload['updated_at'])}")
    print(
        f"Токены   : {fmt_tokens(payload['in_tok'])} in · {fmt_tokens(payload['out_tok'])} out · "
        f"{fmt_tokens(payload['cache_read_tok'])} cache · {payload['requests']} запросов · {fmt_money(payload['usd_est'])}"
    )
    if feature:
        print(f"Фича     : {feature['label']} (confidence {feature['confidence']})")
    print(f"Дифф     : +{payload['adds']} / -{payload['dels']}")
    if tools:
        print("\nИнструменты:")
        print(
            render_table(
                ["инструмент", "вызовов", "ok", "avg ms"],
                [[t["tool_name"], t["calls"], t["ok"], t["avg_ms"]] for t in tools],
            )
        )
    if files:
        print("\nФайлы:")
        for path in files:
            print(f"  {path}")
    if recent:
        print("\nПоследние запросы:")
        print(
            render_table(
                ["время", "модель", "in", "out", "tools", "calls", "ms"],
                [
                    [
                        fmt_dt(r["ts"]),
                        r["model_key"] or "—",
                        fmt_tokens(r["in_tok"]),
                        fmt_tokens(r["out_tok"]),
                        fmt_tokens(r["tool_token_count"]),
                        r["num_tool_calls"],
                        r["duration_ms"],
                    ]
                    for r in recent
                ],
            )
        )
    if messages:
        print("\nПоследние реплики:")
        for message in messages:
            text = (message["text"] or "").replace("\n", " ")
            print(f"  [{message['role']}] {text}")
    return 0


# --------------------------------------------------------------------------- features / top


def cmd_features(args: argparse.Namespace) -> int:
    cfg, con = open_db(args)
    if args.rebuild:
        linking.build(con)
        con.commit()
    archived_filter = "" if args.include_archived else "WHERE COALESCE(s.archived, 0) = 0"
    rows = con.execute(
        f"""
        SELECT f.id, f.label, f.project, COUNT(fs.session_id) AS sessions,
               COALESCE(SUM(s.in_tok), 0) AS in_tok,
               COALESCE(SUM(s.usd_est), 0) AS usd,
               MAX(s.updated_at) AS last_seen,
               ROUND(AVG(fs.confidence), 2) AS confidence
        FROM features f
        JOIN feature_sessions fs ON fs.feature_id = f.id
        JOIN sessions s ON s.id = fs.session_id
        {archived_filter}
        GROUP BY f.id
        ORDER BY in_tok DESC
        """
    ).fetchall()
    con.close()
    data = [dict(row) for row in rows]
    if args.json:
        print(json.dumps(data, ensure_ascii=False, indent=2))
        return 0
    if not data:
        print("Фичи не построены. Запустите: insights sync")
        return 1
    print(
        render_table(
            ["фича", "проект", "сессий", "tokens", "$", "conf", "последняя"],
            [
                [
                    item["label"],
                    item["project"] or "—",
                    item["sessions"],
                    fmt_tokens(item["in_tok"]),
                    fmt_money(item["usd"]),
                    item["confidence"],
                    fmt_dt(item["last_seen"]),
                ]
                for item in data
            ],
        )
    )
    return 0


def cmd_feature(args: argparse.Namespace) -> int:
    cfg, con = open_db(args)
    pattern = f"%{args.name.lower()}%"
    archived = "" if args.include_archived else "AND COALESCE(s.archived, 0) = 0"
    features = con.execute(
        f"""
        SELECT f.id, f.label, f.project, f.branch,
               COUNT(fs.session_id) AS sessions,
               COALESCE(SUM(s.in_tok), 0) AS in_tok,
               COALESCE(SUM(s.usd_est), 0) AS usd
        FROM features f
        JOIN feature_sessions fs ON fs.feature_id = f.id
        JOIN sessions s ON s.id = fs.session_id
        WHERE (LOWER(f.label) LIKE ? OR LOWER(f.id) LIKE ?) {archived}
        GROUP BY f.id
        ORDER BY in_tok DESC
        LIMIT 5
        """,
        (pattern, pattern),
    ).fetchall()
    if not features:
        con.close()
        print(f"Фича «{args.name}» не найдена. Список: insights features")
        return 1

    payload = []
    for feature in features:
        sessions = con.execute(
            f"""
            SELECT s.id, s.updated_at, s.model_key, s.in_tok, s.usd_est, s.title, s.branch,
                   (SELECT c.id FROM chats c WHERE c.session_id = s.id
                    ORDER BY c.updated_at DESC LIMIT 1) AS chat_id,
                   (SELECT c.owner_session_uri FROM chats c WHERE c.session_id = s.id
                    ORDER BY c.updated_at DESC LIMIT 1) AS session_uri
            FROM feature_sessions fs
            JOIN sessions s ON s.id = fs.session_id
            WHERE fs.feature_id = ? {archived}
            ORDER BY s.updated_at DESC
            LIMIT ?
            """,
            (feature["id"], args.limit),
        ).fetchall()
        payload.append({"feature": dict(feature), "sessions": [dict(row) for row in sessions]})
    con.close()

    if args.json:
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return 0

    for item in payload:
        feature = item["feature"]
        print(
            f"\n{feature['label']}  ·  {feature['project'] or '—'}  ·  "
            f"{feature['sessions']} сессий  ·  {fmt_tokens(feature['in_tok'])}  ·  {fmt_money(feature['usd'])}"
        )
        print(
            render_table(
                ["дата", "session", "ветка", "модель", "tokens", "$", "заголовок"],
                [
                    [
                        fmt_dt(session["updated_at"]),
                        session["id"][:8],
                        session["branch"] or "—",
                        session["model_key"] or "—",
                        fmt_tokens(session["in_tok"]),
                        fmt_money(session["usd_est"]),
                        (session["title"] or "—").replace("\n", " ")[:60],
                    ]
                    for session in item["sessions"]
                ],
            )
        )
    return 0


def cmd_pending(args: argparse.Namespace) -> int:
    cfg, con = open_db(args)
    where = [] if args.all else ["a.status = 'pending'"]
    if args.session:
        where.append("a.session_id LIKE ?")
    sql = f"""
        SELECT a.session_id, a.request_id, a.tool_call_id, a.tool_name, a.kind, a.title,
               a.detail, a.ts, a.status, a.decided_by, a.response,
               s.title AS session_title, s.project, s.branch,
               (SELECT c.id FROM chats c WHERE c.session_id = a.session_id
                ORDER BY c.updated_at DESC LIMIT 1) AS chat_id,
               (SELECT c.owner_session_uri FROM chats c WHERE c.session_id = a.session_id
                ORDER BY c.updated_at DESC LIMIT 1) AS session_uri
        FROM approvals a
        LEFT JOIN sessions s ON s.id = a.session_id
        {('WHERE ' + ' AND '.join(where)) if where else ''}
        ORDER BY a.ts DESC
        LIMIT ?
    """
    params: list[Any] = []
    if args.session:
        params.append(f"{args.session}%")
    params.append(args.limit)
    rows = [dict(row) for row in con.execute(sql, params)]
    con.close()

    if args.json:
        print(json.dumps(rows, ensure_ascii=False, indent=2))
        return 0
    if not rows:
        print("Нет ожидающих согласий.")
        return 0
    print(
        render_table(
            ["время", "тип", "session", "инструмент", "что просят"],
            [
                [
                    fmt_dt(item["ts"]),
                    item["kind"],
                    item["session_id"][:8],
                    item["tool_name"] or "—",
                    (item["title"] or "—").replace("\n", " ")[:70],
                ]
                for item in rows
            ],
        )
    )
    return 0


def cmd_decide(args: argparse.Namespace) -> int:
    cfg, con = open_db(args)
    row = con.execute(
        "SELECT session_id, request_id, status FROM approvals WHERE request_id = ? "
        "OR request_id LIKE ? ORDER BY ts DESC LIMIT 2",
        (args.request_id, args.request_id + "%"),
    ).fetchall()
    if not row:
        con.close()
        print("Запрос не найден.")
        return 1
    if len(row) > 1 and row[0]["session_id"] != row[1]["session_id"]:
        con.close()
        print("Запрос встречается в нескольких сессиях — укажите полный request_id.")
        return 1
    status = "approved" if args.approve else "denied"
    con.execute(
        "UPDATE approvals SET status=?, decided_at=datetime('now'), decided_by=?, response=? "
        "WHERE session_id=? AND request_id=?",
        (status, args.by, args.note, row[0]["session_id"], row[0]["request_id"]),
    )
    con.commit()
    con.close()
    print(f"{row[0]['request_id']} → {status} ({args.by})")
    return 0


def cmd_world(args: argparse.Namespace) -> int:
    cfg, con = open_db(args)
    payload = world.build_world(con, hide_archived=args.hide_archived, limit=args.limit)
    con.close()
    if args.json:
        # Приёмник — живой фид и игра: компактный JSON, без отступов.
        print(json.dumps(payload, ensure_ascii=False))
        return 0

    index = payload["index"]
    print(
        f"мир: {index['sessions']} сессий · {index['chats']} агентов · "
        f"{index['features']} объектов · ожиданий {index['pending']} · "
        f"{fmt_tokens(index['tokens'])} токенов"
    )
    print()
    print(
        render_table(
            ["район", "объектов", "агентов", "tokens", "последняя"],
            [
                [
                    item["label"],
                    item["objects"],
                    item["chats"],
                    fmt_tokens(item["tokens"]),
                    fmt_dt(item["lastSeen"]),
                ]
                for item in payload["districts"]
            ],
        )
    )
    print()
    top = payload["objects"][:20]
    if top:
        print(
            render_table(
                ["объект", "район", "класс", "агентов", "tokens"],
                [
                    [
                        item["label"],
                        item["district"],
                        item["tier"],
                        item["chats"],
                        fmt_tokens(item["tokens"]),
                    ]
                    for item in top
                ],
            )
        )
    return 0


def cmd_status(args: argparse.Namespace) -> int:
    cfg, con = open_db(args)
    rows = con.execute(
        """
        SELECT s.id, s.title, s.project, s.branch, s.model_key, s.updated_at,
               (SELECT COUNT(*) FROM approvals a WHERE a.session_id = s.id AND a.status='pending') AS pending,
               (SELECT COUNT(*) FROM requests r WHERE r.session_id = s.id) AS requests,
               (SELECT COALESCE(SUM(r.in_tok),0) FROM requests r WHERE r.session_id = s.id) AS in_tok
        FROM sessions s
        WHERE s.updated_at >= ?
        ORDER BY s.updated_at DESC
        LIMIT ?
        """,
        (args.since, args.limit),
    ).fetchall()
    con.close()
    data = [dict(row) for row in rows]
    if args.json:
        print(json.dumps(data, ensure_ascii=False, indent=2))
        return 0
    print(
        render_table(
            ["обновлено", "session", "проект", "модель", "ожидает", "запросов", "tokens"],
            [
                [
                    fmt_dt(item["updated_at"]),
                    item["id"][:8],
                    item["project"] or "—",
                    item["model_key"] or "—",
                    item["pending"],
                    item["requests"],
                    fmt_tokens(item["in_tok"]),
                ]
                for item in data
            ],
        )
    )
    return 0


def cmd_top(args: argparse.Namespace) -> int:
    cfg, con = open_db(args)
    column = {"tokens": "in_tok", "cost": "usd_est", "requests": "requests"}[args.by]
    rows = con.execute(
        f"SELECT id, title, project, branch, model_key, updated_at, requests, in_tok, out_tok, usd_est, "
        f"(SELECT c.id FROM chats c WHERE c.session_id = sessions.id "
        f" ORDER BY c.updated_at DESC LIMIT 1) AS chat_id, "
        f"(SELECT c.owner_session_uri FROM chats c WHERE c.session_id = sessions.id "
        f" ORDER BY c.updated_at DESC LIMIT 1) AS session_uri "
        f"FROM sessions WHERE {'' if args.include_archived else 'COALESCE(archived, 0) = 0 AND '}"
        f"1=1 ORDER BY {column} DESC LIMIT ?",
        (args.limit,),
    ).fetchall()
    con.close()
    data = [dict(row) for row in rows]
    if args.json:
        print(json.dumps(data, ensure_ascii=False, indent=2))
        return 0
    print(
        render_table(
            ["session", "проект", "ветка", "модель", "запросов", "in", "out", "$", "обновлено"],
            [
                [
                    item["id"][:8],
                    item["project"] or "—",
                    item["branch"] or "—",
                    item["model_key"] or "—",
                    item["requests"],
                    fmt_tokens(item["in_tok"]),
                    fmt_tokens(item["out_tok"]),
                    fmt_money(item["usd_est"]),
                    fmt_dt(item["updated_at"]),
                ]
                for item in data
            ],
        )
    )
    return 0


# --------------------------------------------------------------------------- export / prices


def cmd_export(args: argparse.Namespace) -> int:
    cfg, con = open_db(args)
    cursor = con.execute(
        """
        SELECT r.ts, r.session_id, s.project, s.branch,
               COALESCE(c.title, s.title) AS title,
               r.model, r.model_key, r.reasoning_effort, r.in_tok, r.out_tok,
               r.cache_read_tok, r.cache_write_tok, r.tool_token_count,
               r.available_tool_count, r.num_tool_calls, r.duration_ms, r.ttft_ms,
               r.cost, r.is_byok, r.initiator
        FROM requests r
        LEFT JOIN sessions s ON s.id = r.session_id
        LEFT JOIN chats c ON c.id = r.chat_id
        ORDER BY r.ts
        """
    )
    headers = [description[0] for description in cursor.description]
    rows = cursor.fetchall()
    con.close()

    if args.out:
        target = Path(args.out)
        target.parent.mkdir(parents=True, exist_ok=True)
        with target.open("w", encoding="utf-8-sig", newline="") as handle:
            writer = csv.writer(handle)
            writer.writerow(headers)
            writer.writerows([tuple(row) for row in rows])
        print(f"Экспортировано {len(rows)} строк в {target}")
        return 0
    writer = csv.writer(sys.stdout)
    writer.writerow(headers)
    writer.writerows([tuple(row) for row in rows])
    return 0


def cmd_prices(args: argparse.Namespace) -> int:
    cfg, con = open_db(args)
    con.close()
    if args.init:
        source = REPO_DIR / "prices.example.toml"
        if cfg.prices_path.exists():
            print(f"Файл уже существует: {cfg.prices_path}")
        elif source.exists():
            cfg.prices_path.write_text(source.read_text(encoding="utf-8"), encoding="utf-8")
            print(f"Создан {cfg.prices_path} — заполните цены и запустите insights sync")
        else:
            print(f"Нет шаблона {source}")
            return 1
    try:
        rules = pricing.load(cfg.prices_path)
    except ValueError as exc:
        print(f"Ошибка прайс-листа: {exc}")
        return 2
    if args.json:
        print(json.dumps({pattern: list(price) for pattern, price in rules.items()}, ensure_ascii=False, indent=2))
        return 0
    if not rules:
        print(f"Прайс-лист не найден: {cfg.prices_path}")
        print("Создайте его: insights prices --init")
        return 1
    print(f"Прайс-лист: {cfg.prices_path}")
    print(
        render_table(
            ["pattern", "$/1M in", "$/1M out", "$/1M cache read", "$/1M cache write"],
            [[pattern, *price] for pattern, price in rules.items()],
        )
    )
    return 0


# --------------------------------------------------------------------------- entrypoint


def build_parser() -> argparse.ArgumentParser:
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--db", help="путь к insights.db")
    common.add_argument("--prices", help="путь к prices.toml")
    common.add_argument("--json", action="store_true", help="вывод в JSON")

    parser = argparse.ArgumentParser(
        prog="insights",
        description="Локальная аналитика чатов Copilot: поиск по фичам, токены, оценка стоимости.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    probe = sub.add_parser("probe", parents=[common], help="показать найденные источники и объёмы")
    probe.add_argument("--deep", action="store_true", help="посчитать токены по всем логам")
    probe.set_defaults(func=cmd_probe)

    sync = sub.add_parser("sync", parents=[common], help="проиндексировать логи в insights.db")
    sync.add_argument("--rebuild", action="store_true", help="перестроить индекс с нуля")
    sync.add_argument("--no-features", action="store_true", help="не пересобирать фичи")
    sync.set_defaults(func=cmd_sync)

    find = sub.add_parser("find", parents=[common], help="полнотекстовый поиск по чатам")
    find.add_argument("query")
    find.add_argument("--project")
    find.add_argument("--branch")
    find.add_argument("--since", help="YYYY-MM-DD")
    find.add_argument("--until", help="YYYY-MM-DD")
    find.add_argument("--model")
    find.add_argument("--feature")
    find.add_argument("--files", help="glob-подстрока пути файла")
    find.add_argument("--min-tokens", type=int, default=0)
    find.add_argument("--limit", type=int, default=20)
    find.add_argument("--scan", type=int, default=500, help="сколько строк FTS просматривать")
    find.add_argument("--show-snippets", type=int, default=3)
    find.add_argument("--include-archived", action="store_true")
    find.set_defaults(func=cmd_find)

    show = sub.add_parser("show", parents=[common], help="детали сессии")
    show.add_argument("session", help="id, префикс id или часть заголовка")
    show.add_argument("--files", type=int, default=20)
    show.add_argument("--turns", type=int, default=8)
    show.add_argument("--messages", type=int, default=4)
    show.add_argument("--chars", type=int, default=160, help="обрезка текста сообщения")
    show.set_defaults(func=cmd_show)

    features = sub.add_parser("features", parents=[common], help="список фич")
    features.add_argument("--rebuild", action="store_true")
    features.add_argument("--include-archived", action="store_true")
    features.set_defaults(func=cmd_features)

    feature = sub.add_parser("feature", parents=[common], help="сессии одной фичи")
    feature.add_argument("name", help="часть названия фичи")
    feature.add_argument("--limit", type=int, default=25)
    feature.add_argument("--include-archived", action="store_true")
    feature.set_defaults(func=cmd_feature)

    pending = sub.add_parser("pending", parents=[common], help="ожидающие согласия и вопросы")
    pending.add_argument("--session", help="фильтр по id сессии")
    pending.add_argument("--all", action="store_true", help="включая решённые")
    pending.add_argument("--limit", type=int, default=50)
    pending.set_defaults(func=cmd_pending)

    decide = sub.add_parser("decide", parents=[common], help="зафиксировать решение (аудит)")
    decide.add_argument("request_id")
    decide.add_argument("--approve", action="store_true")
    decide.add_argument("--reject", dest="approve", action="store_false")
    decide.add_argument("--by", default="user")
    decide.add_argument("--note", default="")
    decide.set_defaults(func=cmd_decide, approve=None)

    world_parser = sub.add_parser(
        "world", parents=[common], help="модель мира для живой ленты: районы, объекты, агенты"
    )
    world_parser.add_argument("--hide-archived", action="store_true", help="без удалённых чатов")
    world_parser.add_argument("--limit", type=int, default=0, help="максимум агентов (0 — все)")
    world_parser.set_defaults(func=cmd_world)

    status = sub.add_parser("status", parents=[common], help="активные сессии и ожидания")
    status.add_argument("--since", default="1970-01-01")
    status.add_argument("--limit", type=int, default=15)
    status.set_defaults(func=cmd_status)

    top = sub.add_parser("top", parents=[common], help="самые дорогие сессии")
    top.add_argument("--by", choices=["tokens", "cost", "requests"], default="tokens")
    top.add_argument("--limit", type=int, default=15)
    top.add_argument("--include-archived", action="store_true")
    top.set_defaults(func=cmd_top)

    export = sub.add_parser("export", parents=[common], help="экспорт запросов в CSV")
    export.add_argument("--out", help="путь к CSV (по умолчанию stdout)")
    export.set_defaults(func=cmd_export)

    prices = sub.add_parser("prices", parents=[common], help="показать/создать прайс-лист")
    prices.add_argument("--init", action="store_true")
    prices.set_defaults(func=cmd_prices)

    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return int(args.func(args) or 0)


if __name__ == "__main__":
    raise SystemExit(main())
