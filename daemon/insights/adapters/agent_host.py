"""Read-only adapter for agent-host.db (sessions and chats of the agent host)."""
from __future__ import annotations

import json
import sqlite3
from pathlib import Path
from typing import Any


def _loads(value: Any) -> dict:
    if not value:
        return {}
    try:
        parsed = json.loads(value)
    except (TypeError, ValueError):
        return {}
    return parsed if isinstance(parsed, dict) else {}


def _iso_from_ms(value: Any) -> str | None:
    from datetime import datetime, timezone

    try:
        return (
            datetime.fromtimestamp(int(value) / 1000, tz=timezone.utc)
            .isoformat()
            .replace("+00:00", "Z")
        )
    except (TypeError, ValueError, OSError):
        return None


def _first_dir(value: Any) -> str | None:
    if isinstance(value, str):
        return value
    if isinstance(value, list) and value:
        first = value[0]
        if isinstance(first, str):
            return first
        if isinstance(first, dict):
            return first.get("path") or first.get("uri") or first.get("fsPath")
    return None


def _connect(path: Path) -> sqlite3.Connection | None:
    if not path.exists():
        return None
    try:
        con = sqlite3.connect(f"file:{path.as_posix()}?mode=ro", uri=True)
        con.row_factory = sqlite3.Row
        return con
    except sqlite3.Error:
        return None


def read(path: Path) -> dict[str, list[dict]]:
    """Return ``{"sessions": [...], "chats": [...]}``; empty lists when unavailable."""
    con = _connect(path)
    if con is None:
        return {"sessions": [], "chats": []}

    sessions: list[dict] = []
    payloads: dict[str, dict] = {}
    chats: list[dict] = []
    try:
        for row in con.execute(
            "SELECT session_uri, provider, start_time, modified_time, payload FROM sessions_v2"
        ):
            payload = _loads(row["payload"])
            data = payload.get("data") or {}
            payloads[row["session_uri"]] = data
            meta = data.get("_meta") or {}
            git = meta.get("git") or {}
            project = data.get("project") or {}
            changes = data.get("changes") or {}
            sessions.append(
                {
                    "session_id": (payload.get("id") or row["session_uri"].split(":/", 1)[-1]),
                    "provider": row["provider"],
                    "project": project.get("displayName"),
                    "project_uri": project.get("uri"),
                    "branch": git.get("branchName"),
                    "cwd": _first_dir(data.get("workingDirectories")),
                    "title": data.get("summary"),
                    "started_at": _iso_from_ms(row["start_time"]),
                    "updated_at": _iso_from_ms(row["modified_time"]),
                    "adds": int(changes.get("additions") or 0),
                    "dels": int(changes.get("deletions") or 0),
                    "files_count": int(changes.get("files") or 0),
                    "archived": 1 if data.get("isArchived") else 0,
                }
            )

        for row in con.execute(
            "SELECT chat_uri, owner_session_uri, provider_data, metadata, archived, is_read, "
            "COALESCE(tombstoned, 0) AS tombstoned FROM chats_v2"
        ):
            data = payloads.get(row["owner_session_uri"]) or {}
            meta = (_loads(row["metadata"]).get("data") or {})
            provider = _loads(row["provider_data"])
            model = provider.get("model") or {}
            config = model.get("config") or {}
            sdk_id = provider.get("sdkSessionId")
            project = data.get("project") or {}
            git = (data.get("_meta") or {}).get("git") or {}
            changes = meta.get("changes") or data.get("changes") or {}
            chats.append(
                {
                    "id": row["chat_uri"],
                    "session_id": sdk_id or f"chat:{row['chat_uri']}",
                    "title": meta.get("summary") or data.get("summary"),
                    "title_source": meta.get("titleSource"),
                    "model": model.get("id"),
                    "thinking_level": config.get("thinkingLevel"),
                    "archived": 1 if (row["archived"] or row["tombstoned"]) else 0,
                    "tombstoned": int(row["tombstoned"] or 0),
                    "is_read": 1 if row["is_read"] else 0,
                    "adds": int(changes.get("additions") or 0),
                    "dels": int(changes.get("deletions") or 0),
                    "files_count": int(changes.get("files") or 0),
                    "owner_session_uri": row["owner_session_uri"],
                    "project": project.get("displayName"),
                    "project_uri": project.get("uri"),
                    "branch": git.get("branchName"),
                    "cwd": _first_dir(data.get("workingDirectories")),
                    "created_at": _iso_from_ms(data.get("modifiedTime")),
                    "updated_at": _iso_from_ms(data.get("modifiedTime")),
                }
            )
    except sqlite3.Error:
        pass
    finally:
        con.close()

    return {"sessions": sessions, "chats": chats}
