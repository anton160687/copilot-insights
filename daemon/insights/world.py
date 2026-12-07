"""World model for the live feed.

The game client subscribes to the extension's SSE feed. This module assembles the
index-based half of the snapshot: districts (projects), objects (features) and
agents (chats). Live activity — working / standing / sleeping / blocked — is
derived by the extension from ``events.jsonl`` and merged in before broadcast.

Everything here is deterministic and read-only: same index -> same world.
"""
from __future__ import annotations

import math
import re
import sqlite3
from collections import defaultdict
from datetime import datetime, timezone
from typing import Any

PROTOCOL = 1
NO_PROJECT = "(без проекта)"
SCALE_CAP = 200_000_000

# Object complexity from tokens burned on it: bigger work = bigger building.
# Thresholds are calibrated on a real index (median feature ~8M, p90 ~190M).
TIERS: tuple[tuple[int, str], ...] = (
    (150_000_000, "plant"),
    (40_000_000, "factory"),
    (8_000_000, "workshop"),
    (1_000_000, "shed"),
    (0, "bench"),
)

SLUG_RE = re.compile(r"[^0-9A-Za-z\u0400-\u04FF]+")


def now_utc() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def tier_for(tokens: int) -> str:
    value = max(0, int(tokens or 0))
    for threshold, name in TIERS:
        if value >= threshold:
            return name
    return TIERS[-1][1]


def scale_for(tokens: int) -> float:
    """Normalized 0..1 size so the client can scale sprites without knowing tiers."""
    value = max(0, int(tokens or 0))
    return round(min(1.0, math.log10(1 + value) / math.log10(1 + SCALE_CAP)), 3)


def slug(text: str) -> str:
    cleaned = SLUG_RE.sub("-", text or "").strip("-").lower()
    return cleaned[:60] or "district"


def project_label(value: str | None) -> str:
    text = (value or "").strip()
    if not text or text in {"—", "-"}:
        return NO_PROJECT
    return text


def _int(value: Any) -> int:
    try:
        return int(value or 0)
    except (TypeError, ValueError):
        return 0


def _float(value: Any) -> float:
    try:
        return round(float(value or 0), 6)
    except (TypeError, ValueError):
        return 0.0


def _newest(left: str | None, right: str | None) -> str | None:
    if not left:
        return right
    if not right:
        return left
    return left if str(left) >= str(right) else right


def build_world(
    con: sqlite3.Connection, *, hide_archived: bool = False, limit: int = 0
) -> dict[str, Any]:
    """Assemble the world snapshot from ``insights.db``."""
    archived_filter = "WHERE COALESCE(s.archived, 0) = 0" if hide_archived else ""
    chat_filter = (
        "WHERE COALESCE(s.archived, 0) = 0 AND COALESCE(c.archived, 0) = 0"
        if hide_archived
        else ""
    )

    totals = con.execute(
        "SELECT COUNT(*) AS sessions, COALESCE(SUM(in_tok),0) AS tokens, "
        "COALESCE(SUM(out_tok),0) AS out_tokens, COALESCE(SUM(usd_est),0) AS usd "
        "FROM sessions"
    ).fetchone()
    chats_total = _int(con.execute("SELECT COUNT(*) AS n FROM chats").fetchone()["n"])

    district_ids: dict[str, str] = {}
    used_ids: set[str] = set()
    district_stats: dict[str, dict[str, Any]] = {}

    def district_for(project: str | None) -> str:
        label = project_label(project)
        if label in district_ids:
            return district_ids[label]
        base = slug(label)
        candidate = base
        suffix = 1
        while candidate in used_ids:
            suffix += 1
            candidate = f"{base}-{suffix}"
        used_ids.add(candidate)
        district_ids[label] = candidate
        district_stats[candidate] = {
            "id": candidate,
            "label": label,
            "tokens": 0,
            "outTokens": 0,
            "usd": 0.0,
            "sessions": 0,
            "chats": 0,
            "objects": 0,
            "lastSeen": None,
            "paths": [],
        }
        return candidate

    # ---- objects (features) -------------------------------------------------
    object_rows = con.execute(
        f"""
        SELECT f.id, f.label, f.project, f.branch, f.source,
               COUNT(fs.session_id) AS sessions,
               COALESCE(AVG(fs.confidence), 0) AS confidence,
               COALESCE(SUM(s.in_tok), 0) AS tokens,
               COALESCE(SUM(s.out_tok), 0) AS out_tokens,
               COALESCE(SUM(s.usd_est), 0) AS usd,
               COALESCE(SUM(s.requests), 0) AS requests,
               COALESCE(SUM(s.files_count), 0) AS files,
               MAX(s.updated_at) AS last_seen
        FROM features f
        JOIN feature_sessions fs ON fs.feature_id = f.id
        JOIN sessions s ON s.id = fs.session_id
        {archived_filter}
        GROUP BY f.id
        ORDER BY tokens DESC
        """
    ).fetchall()

    objects: list[dict[str, Any]] = []
    object_labels: dict[str, str] = {}
    for row in object_rows:
        district_id = district_for(row["project"])
        tokens = _int(row["tokens"])
        objects.append(
            {
                "id": row["id"],
                "label": row["label"],
                "district": district_id,
                "branch": row["branch"],
                "source": row["source"],
                "sessions": _int(row["sessions"]),
                "chats": 0,
                "tokens": tokens,
                "outTokens": _int(row["out_tokens"]),
                "usd": _float(row["usd"]),
                "requests": _int(row["requests"]),
                "files": _int(row["files"]),
                "lastSeen": row["last_seen"],
                "confidence": _float(row["confidence"]),
                "tier": tier_for(tokens),
                "scale": scale_for(tokens),
            }
        )
        object_labels[row["id"]] = row["label"]
        stats = district_stats[district_id]
        stats["tokens"] += tokens
        stats["outTokens"] += _int(row["out_tokens"])
        stats["usd"] += _float(row["usd"])
        stats["objects"] += 1
        stats["lastSeen"] = _newest(stats["lastSeen"], row["last_seen"])

    object_index = {item["id"]: item for item in objects}

    # ---- session -> object (highest confidence wins) ------------------------
    session_object: dict[str, str] = {}
    for row in con.execute(
        "SELECT session_id, feature_id FROM feature_sessions "
        "ORDER BY confidence DESC, feature_id ASC"
    ):
        if row["feature_id"] in object_index:
            session_object.setdefault(row["session_id"], row["feature_id"])

    # ---- agents (chats) -----------------------------------------------------
    agent_rows = con.execute(
        f"""
        SELECT c.id AS chat_id, c.session_id, c.title AS chat_title, c.model_key AS chat_model,
               c.thinking_level, c.archived AS chat_archived, c.is_read,
               c.created_at AS chat_created, c.updated_at AS chat_updated,
               c.adds, c.dels, c.files_count, c.owner_session_uri,
               s.project, s.branch, s.title AS session_title, s.model_key AS session_model,
               s.in_tok, s.out_tok, s.usd_est, s.requests AS session_requests,
               s.updated_at AS session_updated, s.archived AS session_archived, s.cwd
        FROM chats c
        LEFT JOIN sessions s ON s.id = c.session_id
        {chat_filter}
        ORDER BY COALESCE(c.updated_at, s.updated_at) DESC
        """
    ).fetchall()

    chat_totals = {
        row["chat_id"]: row
        for row in con.execute(
            "SELECT chat_id, COUNT(*) AS requests, COALESCE(SUM(in_tok),0) AS tokens, "
            "COALESCE(SUM(out_tok),0) AS out_tokens, COALESCE(SUM(cost),0) AS usd "
            "FROM requests WHERE chat_id IS NOT NULL GROUP BY chat_id"
        )
    }
    session_totals = {
        row["id"]: row
        for row in con.execute(
            "SELECT id, in_tok, out_tok, requests, usd_est, updated_at FROM sessions"
        )
    }

    by_session: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for row in agent_rows:
        totals_row = chat_totals.get(row["chat_id"])
        by_session[row["session_id"]].append(
            {
                "id": row["chat_id"],
                "sessionId": row["session_id"],
                "title": row["chat_title"] or row["session_title"] or (row["chat_id"] or "")[:12],
                "model": row["chat_model"] or row["session_model"],
                "thinkingLevel": row["thinking_level"],
                "district": district_for(row["project"]),
                "objectId": session_object.get(row["session_id"]),
                "objectLabel": object_labels.get(session_object.get(row["session_id"]))
                if session_object.get(row["session_id"])
                else None,
                "tokens": _int(totals_row["tokens"]) if totals_row else 0,
                "outTokens": _int(totals_row["out_tokens"]) if totals_row else 0,
                "usd": _float(totals_row["usd"]) if totals_row else 0.0,
                "requests": _int(totals_row["requests"]) if totals_row else 0,
                "adds": _int(row["adds"]),
                "dels": _int(row["dels"]),
                "files": _int(row["files_count"]),
                "archived": bool(row["chat_archived"]) or bool(row["session_archived"]),
                "subagent": "/subagent/" in str(row["chat_id"] or ""),
                "unread": row["is_read"] == 0,
                "createdAt": row["chat_created"],
                "updatedAt": row["chat_updated"] or row["session_updated"],
                "lastActivity": _newest(row["chat_updated"], row["session_updated"]),
                "chatUri": row["chat_id"],
                "sessionUri": row["owner_session_uri"],
                "branch": row["branch"],
            }
        )

    # Requests carry chat_id, so per-chat sums are exact. Whatever is left in the
    # session totals (older logs without chat_id) goes to the newest chat.
    for session_id, group in by_session.items():
        totals_row = session_totals.get(session_id)
        if not totals_row:
            continue
        attributed = sum(item["tokens"] for item in group)
        attributed_out = sum(item["outTokens"] for item in group)
        attributed_requests = sum(item["requests"] for item in group)
        if len(group) == 1:
            item = group[0]
            if item["tokens"] == 0:
                item["tokens"] = _int(totals_row["in_tok"])
                item["outTokens"] = _int(totals_row["out_tok"])
                item["requests"] = _int(totals_row["requests"])
                item["usd"] = _float(totals_row["usd_est"])
            continue
        # Остаток сессии отдаём самому новому обычному чату: субагент —
        # вспомогательная ветка, на нём объём сессии смотрелся бы странно.
        primary = [item for item in group if not item["subagent"]] or group
        newest = max(primary, key=lambda item: item["updatedAt"] or "")
        newest["tokens"] += max(0, _int(totals_row["in_tok"]) - attributed)
        newest["outTokens"] += max(0, _int(totals_row["out_tok"]) - attributed_out)
        newest["requests"] += max(0, _int(totals_row["requests"]) - attributed_requests)
        newest["usd"] += _float(totals_row["usd_est"])

    agents = [item for group in by_session.values() for item in group]
    agents.sort(key=lambda item: item["updatedAt"] or "", reverse=True)
    if limit:
        agents = agents[:limit]

    for agent in agents:
        stats = district_stats.get(agent["district"])
        if stats is not None:
            stats["chats"] += 1
        if agent["objectId"] and agent["objectId"] in object_index:
            object_index[agent["objectId"]]["chats"] += 1

    # ---- pending approvals --------------------------------------------------
    pending: list[dict[str, Any]] = []
    newest_chat_by_session = {
        item["sessionId"]: item["id"]
        for item in sorted(agents, key=lambda item: item["updatedAt"] or "", reverse=True)
    }
    for row in con.execute(
        "SELECT session_id, request_id, chat_id, kind, tool_name, title, ts "
        "FROM approvals WHERE status = 'pending' ORDER BY ts DESC"
    ):
        agent_id = row["chat_id"] if row["chat_id"] else newest_chat_by_session.get(row["session_id"])
        pending.append(
            {
                "requestId": row["request_id"],
                "agentId": agent_id,
                "sessionId": row["session_id"],
                "kind": row["kind"],
                "tool": row["tool_name"],
                "title": row["title"],
                "ts": row["ts"],
            }
        )

    # ---- districts ----------------------------------------------------------
    paths: dict[str, list[str]] = defaultdict(list)
    for row in con.execute(
        "SELECT DISTINCT project, cwd FROM sessions WHERE cwd IS NOT NULL AND cwd != ''"
    ):
        district_id = district_for(row["project"])
        if row["cwd"] and row["cwd"] not in paths[district_id] and len(paths[district_id]) < 3:
            paths[district_id].append(row["cwd"])

    for row in con.execute(
        "SELECT project, COUNT(*) AS sessions, COALESCE(SUM(in_tok),0) AS tokens, "
        "COALESCE(SUM(out_tok),0) AS out_tokens, COALESCE(SUM(usd_est),0) AS usd, "
        "MAX(updated_at) AS last_seen FROM sessions GROUP BY project"
    ):
        district_id = district_for(row["project"])
        stats = district_stats[district_id]
        stats["sessions"] += _int(row["sessions"])
        stats["lastSeen"] = _newest(stats["lastSeen"], row["last_seen"])

    districts = sorted(district_stats.values(), key=lambda item: item["tokens"], reverse=True)
    for item in districts:
        item["paths"] = paths.get(item["id"], [])

    return {
        "protocol": PROTOCOL,
        "generatedAt": now_utc(),
        "index": {
            "sessions": _int(totals["sessions"]),
            "chats": chats_total,
            "features": len(objects),
            "pending": len(pending),
            "tokens": _int(totals["tokens"]),
            "outTokens": _int(totals["out_tokens"]),
            "usd": _float(totals["usd"]),
        },
        "districts": districts,
        "objects": objects,
        "agents": agents,
        "pending": pending,
    }
