"""Streaming, resumable parser for ``session-state/<id>/events.jsonl``.

The log is append-only, so sync keeps a byte offset per file and reads only the tail.
A partially written last line is never consumed.
"""
from __future__ import annotations

import json
import sqlite3
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .. import store

MAX_MESSAGE_CHARS = 200_000
MAX_TOOL_TEXT_CHARS = 2_000
PATH_ARG_KEYS = {
    "path",
    "filePath",
    "file_path",
    "file",
    "files",
    "filename",
    "target_file",
    "targetFile",
    "relativePath",
    "relative_path",
    "uri",
}


@dataclass
class ParseStats:
    events: int = 0
    messages: int = 0
    tool_calls: int = 0
    requests: int = 0
    settings: int = 0
    files: int = 0
    approvals: int = 0
    errors: int = 0
    next_offset: int = 0


def model_key(model: str | None) -> str | None:
    if not model:
        return None
    return model.rsplit("/", 1)[-1]


def normalize_path(path: str, cwd: str | None) -> str:
    text = path.replace("\\", "/").strip()
    if cwd:
        base = cwd.replace("\\", "/").rstrip("/")
        if text.lower().startswith(base.lower() + "/"):
            text = text[len(base) + 1 :]
    elif text.startswith("./"):
        text = text[2:]
    return text.rstrip("/").lower()


def flatten_content(value: Any) -> str:
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        parts: list[str] = []
        for item in value:
            if isinstance(item, str):
                parts.append(item)
            elif isinstance(item, dict):
                text = item.get("text") or item.get("content")
                if isinstance(text, str):
                    parts.append(text)
        return "\n".join(parts)
    if isinstance(value, dict):
        text = value.get("text") or value.get("content")
        if isinstance(text, str):
            return text
    return ""


def extract_paths(value: Any, depth: int = 0) -> list[str]:
    if depth > 4:
        return []
    found: list[str] = []
    if isinstance(value, dict):
        for key, item in value.items():
            if isinstance(item, str) and key in PATH_ARG_KEYS:
                found.append(item)
            elif isinstance(item, (dict, list)):
                found.extend(extract_paths(item, depth + 1))
    elif isinstance(value, list):
        for item in value:
            found.extend(extract_paths(item, depth + 1))
    return [p for p in found if 0 < len(p) < 500 and "\n" not in p]


class SessionLogParser:
    def __init__(
        self,
        con: sqlite3.Connection,
        session_id: str,
        path: Path,
        offset: int = 0,
        cwd: str | None = None,
    ) -> None:
        self.con = con
        self.session_id = session_id
        self.path = Path(path)
        self.offset = offset
        self.cwd = cwd
        self.stats = ParseStats(next_offset=offset)
        self.turn: str | None = None
        self.turn_seq = 0
        self.msg_idx = self._max_message_idx()
        self.pending_tools: dict[str, dict[str, Any]] = {}
        self.updated_at: str | None = None
        self.files: set[str] = set()

    def _max_message_idx(self) -> int:
        row = self.con.execute(
            "SELECT COALESCE(MAX(idx), 0) FROM messages WHERE session_id = ?",
            (self.session_id,),
        ).fetchone()
        return int(row[0])

    def _next_idx(self) -> int:
        self.msg_idx += 1
        return self.msg_idx

    def _touch(self, timestamp: str | None) -> None:
        if timestamp and (self.updated_at is None or timestamp > self.updated_at):
            self.updated_at = timestamp

    def run(self) -> ParseStats:
        if not self.path.exists():
            return self.stats
        size = self.path.stat().st_size
        if size < self.offset:
            self.offset = 0

        store.upsert_session(self.con, {"id": self.session_id, "has_events": 1})

        consumed = self.offset
        with self.path.open("rb") as handle:
            handle.seek(self.offset)
            for raw in handle:
                if not raw.endswith(b"\n"):
                    break
                consumed += len(raw)
                line = raw.decode("utf-8", "replace").strip()
                if not line:
                    continue
                self.stats.events += 1
                try:
                    event = json.loads(line)
                except ValueError:
                    self.stats.errors += 1
                    continue
                try:
                    self._handle(event)
                except (KeyError, TypeError, ValueError):
                    self.stats.errors += 1

        self.stats.next_offset = consumed
        if self.updated_at:
            store.upsert_session(
                self.con, {"id": self.session_id, "updated_at": self.updated_at}
            )
        self.con.commit()
        return self.stats

    def _handle(self, event: dict) -> None:
        kind = event.get("type")
        data = event.get("data") or {}
        ts = event.get("timestamp")
        event_id = event.get("id")
        self._touch(ts)

        if kind == "session.start":
            self._on_session_start(data, ts)
        elif kind == "user.message":
            self._on_user_message(data, ts, event_id)
        elif kind == "assistant.message":
            self._on_assistant_message(data, ts, event_id)
        elif kind == "tool.execution_start":
            self._on_tool_start(data, ts, event_id)
        elif kind == "tool.execution_complete":
            self._on_tool_complete(data, ts, event_id)
        elif kind == "session.usage_record":
            self._on_usage(data, ts, event_id)
        elif kind == "session.model_change":
            self._on_model_change(data, ts)
        elif kind == "permission.requested":
            self._on_permission_requested(data, ts)
        elif kind == "permission.completed":
            self._on_permission_completed(data, ts)
        elif kind == "session.shutdown":
            self._on_shutdown(data, ts)

    def _on_session_start(self, data: dict, ts: str | None) -> None:
        context = data.get("context") or {}
        if isinstance(context.get("cwd"), str):
            self.cwd = context["cwd"]
        model = data.get("selectedModel")
        store.upsert_session(
            self.con,
            {
                "id": self.session_id,
                "client": data.get("producer"),
                "cwd": context.get("cwd"),
                "branch": context.get("branch"),
                "head_commit": context.get("headCommit"),
                "started_at": data.get("startTime") or ts,
                "model": model,
                "model_key": model_key(model),
                "reasoning_effort": data.get("reasoningEffort"),
                "context_tier": data.get("contextTier"),
                "has_events": 1,
            },
        )

    def _on_user_message(self, data: dict, ts: str | None, event_id: str | None) -> None:
        turn_id = data.get("turnId")
        if turn_id in (None, ""):
            self.turn_seq += 1
            turn_id = f"u{self.turn_seq}"
        self.turn = str(turn_id)
        text = flatten_content(data.get("content"))
        attachments = data.get("attachments") or []
        if attachments:
            names = [
                str(a.get("displayName") or a.get("name") or "attachment")
                for a in attachments
                if isinstance(a, dict)
            ]
            text = f"{text}\n[attachments: {', '.join(names)}]"
        self._add_message(event_id, "user", ts, text, model=None)

    def _on_assistant_message(self, data: dict, ts: str | None, event_id: str | None) -> None:
        text = flatten_content(data.get("content"))
        if not text:
            return
        self._add_message(event_id, "assistant", ts, text, model=data.get("model"))

    def _add_message(
        self,
        event_id: str | None,
        role: str,
        ts: str | None,
        text: str,
        model: str | None,
    ) -> None:
        if not text:
            return
        text = text[:MAX_MESSAGE_CHARS]
        idx = self._next_idx()
        inserted = store.add_message(
            self.con,
            event_id=f"{self.session_id}:{event_id or idx}",
            session_id=self.session_id,
            idx=idx,
            turn_id=self.turn,
            role=role,
            ts=ts,
            model=model,
            chars=len(text),
            text=text,
        )
        if inserted:
            self.stats.messages += 1

    def _on_tool_start(self, data: dict, ts: str | None, event_id: str | None) -> None:
        call_id = data.get("toolCallId") or event_id
        if not call_id:
            return
        name = data.get("toolName") or "tool"
        args = data.get("arguments")
        self.pending_tools[call_id] = {"name": name, "ts": ts, "args": args}
        self._add_tool_message(call_id, name, args, ts)
        if name in ("ask_user", "askUser"):
            self._add_question(call_id, args, ts)
        for raw_path in extract_paths(args):
            normalized = normalize_path(raw_path, self.cwd)
            if normalized and not normalized.startswith("http"):
                store.add_session_file(
                    self.con, self.session_id, raw_path, normalized, "tool", ts
                )
                self.files.add(normalized)
                self.stats.files += 1

    def _add_tool_message(self, call_id: str, name: str, args: Any, ts: str | None) -> None:
        try:
            payload = json.dumps(args, ensure_ascii=False, separators=(",", ":"))
        except (TypeError, ValueError):
            payload = str(args)
        text = f"{name} {payload}"[:MAX_TOOL_TEXT_CHARS]
        inserted = store.add_message(
            self.con,
            event_id=f"{self.session_id}:tool:{call_id}",
            session_id=self.session_id,
            idx=self._next_idx(),
            turn_id=self.turn,
            role="tool",
            ts=ts,
            model=None,
            chars=len(text),
            text=text,
        )
        if inserted:
            self.stats.messages += 1

    def _on_tool_complete(self, data: dict, ts: str | None, event_id: str | None) -> None:
        call_id = data.get("toolCallId") or event_id
        if not call_id:
            return
        pending = self.pending_tools.pop(call_id, {})
        name = pending.get("name") or data.get("toolName") or "tool"
        start_ts = pending.get("ts")
        duration = None
        if start_ts and ts:
            duration = _duration_ms(start_ts, ts)
        result = data.get("result")
        result_bytes = len(result.get("content") or "") if isinstance(result, dict) else 0
        args_bytes = 0
        if pending.get("args") is not None:
            try:
                args_bytes = len(json.dumps(pending["args"], ensure_ascii=False))
            except (TypeError, ValueError):
                args_bytes = 0
        self.con.execute(
            "INSERT INTO tool_calls(session_id, tool_call_id, turn_id, tool_name, ok, duration_ms, "
            "args_bytes, result_bytes) VALUES (?,?,?,?,?,?,?,?) "
            "ON CONFLICT(session_id, tool_call_id) DO UPDATE SET ok=excluded.ok, "
            "duration_ms=excluded.duration_ms, result_bytes=excluded.result_bytes",
            (
                self.session_id,
                call_id,
                self.turn,
                name,
                1 if data.get("success") else 0,
                duration,
                args_bytes,
                result_bytes,
            ),
        )
        self.stats.tool_calls += 1
        if name in ("ask_user", "askUser"):
            answer = ""
            if isinstance(result, dict):
                answer = str(result.get("content") or result.get("text") or "")[:500]
            self.con.execute(
                "UPDATE approvals SET status='answered', decided_at=?, response=? "
                "WHERE session_id=? AND request_id=? AND status='pending'",
                (ts, answer, self.session_id, call_id),
            )

    def _on_usage(self, data: dict, ts: str | None, event_id: str | None) -> None:
        usage = data.get("usage") or {}
        accounting = usage.get("accounting") or {}
        api_call_id = usage.get("apiCallId") or accounting.get("usageId")
        model = usage.get("model")
        cur = self.con.execute(
            "INSERT OR IGNORE INTO requests(event_id, api_call_id, session_id, turn_id, ts, model, "
            "model_key, reasoning_effort, in_tok, out_tok, cache_read_tok, cache_write_tok, "
            "reasoning_tok, tool_token_count, available_tool_count, num_tool_calls, body_bytes, "
            "duration_ms, ttft_ms, cost, is_byok, initiator, agent_id, finish_reason) "
            "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                f"{self.session_id}:{event_id or api_call_id}",
                api_call_id,
                self.session_id,
                self.turn,
                ts,
                model,
                model_key(model),
                usage.get("reasoningEffort"),
                int(usage.get("inputTokens") or 0),
                int(usage.get("outputTokens") or 0),
                int(usage.get("cacheReadTokens") or 0),
                int(usage.get("cacheWriteTokens") or 0),
                int(usage.get("reasoningTokens") or 0),
                int(usage.get("toolTokenCount") or 0),
                int(usage.get("availableToolCount") or 0),
                int(usage.get("numToolCalls") or 0),
                int(usage.get("requestBodyBytes") or 0),
                int(usage.get("duration") or 0),
                float(usage.get("timeToFirstTokenMs") or 0),
                float(usage.get("cost") or 0),
                1 if usage.get("isByok") else 0,
                usage.get("initiator"),
                usage.get("agentId") or data.get("agentId"),
                usage.get("finishReason"),
            ),
        )
        if cur.rowcount > 0:
            self.stats.requests += 1

    def _on_model_change(self, data: dict, ts: str | None) -> None:
        model = data.get("newModel")
        if model:
            store.upsert_session(
                self.con,
                {
                    "id": self.session_id,
                    "model": model,
                    "model_key": model_key(model),
                    "reasoning_effort": data.get("reasoningEffort"),
                    "context_tier": data.get("contextTier"),
                },
            )
        self.con.execute(
            "INSERT INTO settings_events(session_id, ts, model, reasoning_effort, context_tier, source) "
            "VALUES (?,?,?,?,?,?)",
            (
                self.session_id,
                ts,
                model,
                data.get("reasoningEffort"),
                data.get("contextTier"),
                "model_change",
            ),
        )
        self.stats.settings += 1

    def _add_question(self, call_id: str, args: Any, ts: str | None) -> None:
        try:
            payload = json.dumps(args, ensure_ascii=False)
        except (TypeError, ValueError):
            payload = str(args)
        title = "ask_user"
        if isinstance(args, dict):
            questions = args.get("questions")
            if isinstance(questions, list) and questions:
                first = questions[0]
                if isinstance(first, dict):
                    title = str(first.get("question") or first.get("title") or "ask_user")[:200]
            elif args.get("question"):
                title = str(args["question"])[:200]
        self.con.execute(
            "INSERT INTO approvals(session_id, request_id, tool_call_id, tool_name, kind, title, "
            "detail, ts, status) VALUES (?,?,?,?, 'question', ?, ?, ?, 'pending') "
            "ON CONFLICT(session_id, request_id) DO NOTHING",
            (self.session_id, call_id, call_id, "ask_user", title, payload[:2000], ts),
        )
        self.stats.approvals += 1

    def _on_permission_requested(self, data: dict, ts: str | None) -> None:
        request_id = data.get("requestId")
        request = data.get("permissionRequest") or {}
        if not request_id:
            return
        kind = request.get("kind") or "permission"
        tool_call_id = request.get("toolCallId")
        tool_name = request.get("toolName") or kind
        detail = (
            request.get("fullCommandText")
            or request.get("commandLine")
            or request.get("uri")
            or request.get("path")
            or request.get("reason")
            or ""
        )
        if isinstance(detail, (dict, list)):
            detail = json.dumps(detail, ensure_ascii=False)
        title = tool_name if not detail else f"{tool_name}: {str(detail)[:120]}"
        self.con.execute(
            "INSERT INTO approvals(session_id, request_id, tool_call_id, tool_name, kind, title, "
            "detail, ts, status) VALUES (?,?,?,?,?,?,?,?, 'pending') "
            "ON CONFLICT(session_id, request_id) DO UPDATE SET title=excluded.title, "
            "detail=excluded.detail",
            (
                self.session_id,
                request_id,
                tool_call_id,
                tool_name,
                "permission",
                title[:300],
                str(detail)[:2000],
                ts,
            ),
        )
        self.stats.approvals += 1

    def _on_permission_completed(self, data: dict, ts: str | None) -> None:
        request_id = data.get("requestId")
        if not request_id:
            return
        result = data.get("result") or {}
        decision = str(result.get("kind") or "").lower()
        status = "approved" if "approv" in decision or "allow" in decision else "denied"
        self.con.execute(
            "UPDATE approvals SET status=?, decided_at=?, decided_by=? "
            "WHERE session_id=? AND request_id=?",
            (status, ts, data.get("decisionSource") or "user", self.session_id, request_id),
        )

    def _on_shutdown(self, data: dict, ts: str | None) -> None:
        snapshot = data.get("accountingSnapshot") or data
        changes = snapshot.get("codeChanges") or {}
        files = changes.get("filesModified") or []
        for raw_path in files:
            if not isinstance(raw_path, str):
                continue
            normalized = normalize_path(raw_path, self.cwd)
            if normalized:
                store.add_session_file(
                    self.con, self.session_id, raw_path, normalized, "shutdown", ts
                )
                self.files.add(normalized)
                self.stats.files += 1
        if changes:
            self.con.execute(
                "UPDATE sessions SET adds=MAX(adds, ?), dels=MAX(dels, ?), "
                "files_count=MAX(files_count, ?) WHERE id=?",
                (
                    int(changes.get("linesAdded") or 0),
                    int(changes.get("linesRemoved") or 0),
                    int(changes.get("filesModifiedCount") or len(files)),
                    self.session_id,
                ),
            )


def _duration_ms(start: str, end: str) -> int | None:
    from datetime import datetime

    try:
        fmt = "%Y-%m-%dT%H:%M:%S.%fZ"
        delta = datetime.strptime(end, fmt) - datetime.strptime(start, fmt)
        return int(delta.total_seconds() * 1000)
    except ValueError:
        return None
