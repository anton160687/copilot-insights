"""SQLite schema and small data-access helpers for the insights index."""
from __future__ import annotations

import sqlite3
from pathlib import Path
from typing import Any, Iterable, Sequence

SCHEMA_VERSION = 1

SCHEMA = r"""
CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sources (
    path        TEXT PRIMARY KEY,
    kind        TEXT NOT NULL,
    size        INTEGER NOT NULL DEFAULT 0,
    mtime       REAL NOT NULL DEFAULT 0,
    byte_offset INTEGER NOT NULL DEFAULT 0,
    scanned_at  TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
    id               TEXT PRIMARY KEY,
    source           TEXT NOT NULL DEFAULT 'events',
    project          TEXT,
    project_uri      TEXT,
    repo             TEXT,
    branch           TEXT,
    cwd              TEXT,
    head_commit      TEXT,
    title            TEXT,
    client           TEXT,
    started_at       TEXT,
    updated_at       TEXT,
    model            TEXT,
    model_key        TEXT,
    reasoning_effort TEXT,
    context_tier     TEXT,
    adds             INTEGER NOT NULL DEFAULT 0,
    dels             INTEGER NOT NULL DEFAULT 0,
    files_count      INTEGER NOT NULL DEFAULT 0,
    archived         INTEGER NOT NULL DEFAULT 0,
    has_events       INTEGER NOT NULL DEFAULT 0,
    has_chat         INTEGER NOT NULL DEFAULT 0,
    requests         INTEGER NOT NULL DEFAULT 0,
    in_tok           INTEGER NOT NULL DEFAULT 0,
    out_tok          INTEGER NOT NULL DEFAULT 0,
    cache_read_tok   INTEGER NOT NULL DEFAULT 0,
    usd_est          REAL NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project, branch);
CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at);

CREATE TABLE IF NOT EXISTS chats (
    id                TEXT PRIMARY KEY,
    session_id        TEXT NOT NULL,
    title             TEXT,
    title_source      TEXT,
    model             TEXT,
    model_key         TEXT,
    thinking_level    TEXT,
    archived          INTEGER NOT NULL DEFAULT 0,
    is_read           INTEGER NOT NULL DEFAULT 1,
    created_at        TEXT,
    updated_at        TEXT,
    adds              INTEGER NOT NULL DEFAULT 0,
    dels              INTEGER NOT NULL DEFAULT 0,
    files_count       INTEGER NOT NULL DEFAULT 0,
    owner_session_uri TEXT
);
CREATE INDEX IF NOT EXISTS idx_chats_session ON chats(session_id);

CREATE TABLE IF NOT EXISTS messages (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id   TEXT UNIQUE,
    session_id TEXT NOT NULL,
    chat_id    TEXT,
    idx        INTEGER NOT NULL,
    turn_id    TEXT,
    role       TEXT NOT NULL,
    ts         TEXT,
    model      TEXT,
    chars      INTEGER NOT NULL DEFAULT 0,
    text       TEXT
);
CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, idx);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
    text,
    content='messages',
    content_rowid='id',
    tokenize="unicode61 remove_diacritics 2"
);

CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;
CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.id, old.text);
    INSERT INTO messages_fts(rowid, text) VALUES (new.id, new.text);
END;

CREATE TABLE IF NOT EXISTS tool_calls (
    session_id   TEXT NOT NULL,
    tool_call_id TEXT NOT NULL,
    turn_id      TEXT,
    tool_name    TEXT,
    ok           INTEGER,
    duration_ms  INTEGER,
    args_bytes   INTEGER,
    result_bytes INTEGER,
    PRIMARY KEY (session_id, tool_call_id)
);

CREATE TABLE IF NOT EXISTS requests (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id            TEXT UNIQUE,
    api_call_id         TEXT,
    session_id          TEXT NOT NULL,
    chat_id             TEXT,
    turn_id             TEXT,
    ts                  TEXT,
    model               TEXT,
    model_key           TEXT,
    reasoning_effort    TEXT,
    in_tok              INTEGER NOT NULL DEFAULT 0,
    out_tok             INTEGER NOT NULL DEFAULT 0,
    cache_read_tok      INTEGER NOT NULL DEFAULT 0,
    cache_write_tok     INTEGER NOT NULL DEFAULT 0,
    reasoning_tok       INTEGER NOT NULL DEFAULT 0,
    tool_token_count    INTEGER NOT NULL DEFAULT 0,
    available_tool_count INTEGER NOT NULL DEFAULT 0,
    num_tool_calls      INTEGER NOT NULL DEFAULT 0,
    body_bytes          INTEGER NOT NULL DEFAULT 0,
    duration_ms         INTEGER,
    ttft_ms             REAL,
    cost                REAL,
    is_byok             INTEGER NOT NULL DEFAULT 0,
    initiator           TEXT,
    agent_id            TEXT,
    finish_reason       TEXT
);
CREATE INDEX IF NOT EXISTS idx_requests_session ON requests(session_id, ts);
CREATE INDEX IF NOT EXISTS idx_requests_model ON requests(model_key);

CREATE TABLE IF NOT EXISTS session_files (
    session_id TEXT NOT NULL,
    file_path  TEXT NOT NULL,
    norm_path  TEXT NOT NULL,
    source     TEXT NOT NULL DEFAULT 'tool',
    first_seen TEXT,
    PRIMARY KEY (session_id, norm_path)
);
CREATE INDEX IF NOT EXISTS idx_session_files_norm ON session_files(norm_path);

CREATE TABLE IF NOT EXISTS settings_events (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id       TEXT NOT NULL,
    ts               TEXT,
    model            TEXT,
    reasoning_effort TEXT,
    context_tier     TEXT,
    source           TEXT
);
CREATE INDEX IF NOT EXISTS idx_settings_session ON settings_events(session_id, ts);

CREATE TABLE IF NOT EXISTS approvals (
    session_id   TEXT NOT NULL,
    request_id   TEXT NOT NULL,
    chat_id      TEXT,
    tool_call_id TEXT,
    tool_name    TEXT,
    kind         TEXT NOT NULL DEFAULT 'permission',
    title        TEXT,
    detail       TEXT,
    ts           TEXT,
    status       TEXT NOT NULL DEFAULT 'pending',
    decided_at   TEXT,
    decided_by   TEXT,
    response     TEXT,
    PRIMARY KEY (session_id, request_id)
);
CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status, ts);

CREATE TABLE IF NOT EXISTS features (
    id         TEXT PRIMARY KEY,
    label      TEXT NOT NULL,
    project    TEXT,
    branch     TEXT,
    source     TEXT NOT NULL DEFAULT 'auto',
    created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS feature_sessions (
    feature_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    confidence REAL NOT NULL DEFAULT 0,
    source     TEXT NOT NULL DEFAULT 'auto',
    PRIMARY KEY (feature_id, session_id)
);
CREATE INDEX IF NOT EXISTS idx_feature_sessions_session ON feature_sessions(session_id);

CREATE TABLE IF NOT EXISTS prices (
    pattern         TEXT PRIMARY KEY,
    usd_in_1m       REAL NOT NULL DEFAULT 0,
    usd_out_1m      REAL NOT NULL DEFAULT 0,
    usd_cache_read_1m REAL NOT NULL DEFAULT 0,
    usd_cache_write_1m REAL NOT NULL DEFAULT 0
);
"""

CHILD_TABLES = ("messages", "requests", "tool_calls", "session_files", "settings_events", "approvals")


def connect(db_path: Path | str) -> sqlite3.Connection:
    path = Path(db_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(str(path))
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("PRAGMA synchronous=NORMAL")
    con.execute("PRAGMA busy_timeout=5000")
    return con


def init(con: sqlite3.Connection) -> None:
    con.executescript(SCHEMA)
    con.execute(
        "INSERT INTO meta(key, value) VALUES('schema_version', ?) "
        "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        (str(SCHEMA_VERSION),),
    )
    con.commit()


def reset(con: sqlite3.Connection) -> None:
    for table in CHILD_TABLES + ("chats", "features", "feature_sessions", "sessions", "sources"):
        con.execute(f"DELETE FROM {table}")
    con.execute("INSERT INTO messages_fts(messages_fts) VALUES('rebuild')")
    con.commit()


def upsert_session(con: sqlite3.Connection, values: dict[str, Any]) -> None:
    allowed = {
        "id", "source", "project", "project_uri", "repo", "branch", "cwd", "head_commit",
        "title", "client", "started_at", "updated_at", "model", "model_key",
        "reasoning_effort", "context_tier", "adds", "dels", "files_count", "archived",
        "has_events", "has_chat", "requests", "in_tok", "out_tok", "cache_read_tok", "usd_est",
    }
    data = {k: v for k, v in values.items() if k in allowed and v is not None}
    if "id" not in data:
        raise ValueError("session id is required")
    columns = ", ".join(data)
    placeholders = ", ".join("?" for _ in data)
    updates = ", ".join(f"{k}=excluded.{k}" for k in data if k != "id")
    con.execute(
        f"INSERT INTO sessions ({columns}) VALUES ({placeholders}) "
        f"ON CONFLICT(id) DO UPDATE SET {updates}",
        tuple(data.values()),
    )


def upsert_chat(con: sqlite3.Connection, values: dict[str, Any]) -> None:
    allowed = {
        "id", "session_id", "title", "title_source", "model", "model_key", "thinking_level",
        "archived", "is_read", "created_at", "updated_at", "adds", "dels", "files_count",
        "owner_session_uri",
    }
    data = {k: v for k, v in values.items() if k in allowed and v is not None}
    columns = ", ".join(data)
    placeholders = ", ".join("?" for _ in data)
    updates = ", ".join(f"{k}=excluded.{k}" for k in data if k != "id")
    con.execute(
        f"INSERT INTO chats ({columns}) VALUES ({placeholders}) "
        f"ON CONFLICT(id) DO UPDATE SET {updates}",
        tuple(data.values()),
    )


def add_message(con: sqlite3.Connection, **values: Any) -> bool:
    columns = ", ".join(values)
    placeholders = ", ".join("?" for _ in values)
    cur = con.execute(
        f"INSERT OR IGNORE INTO messages ({columns}) VALUES ({placeholders})",
        tuple(values.values()),
    )
    return cur.rowcount > 0


def add_session_file(
    con: sqlite3.Connection, session_id: str, file_path: str, norm_path: str, source: str, ts: str | None
) -> None:
    con.execute(
        "INSERT OR IGNORE INTO session_files(session_id, file_path, norm_path, source, first_seen) "
        "VALUES (?, ?, ?, ?, ?)",
        (session_id, file_path, norm_path, source, ts),
    )


def source_offset(con: sqlite3.Connection, path: str) -> tuple[int, int, float]:
    row = con.execute(
        "SELECT byte_offset, size, mtime FROM sources WHERE path = ?", (path,)
    ).fetchone()
    if not row:
        return 0, 0, 0.0
    return int(row["byte_offset"]), int(row["size"]), float(row["mtime"])


def save_source(
    con: sqlite3.Connection, path: str, kind: str, size: int, mtime: float, byte_offset: int, scanned_at: str
) -> None:
    con.execute(
        "INSERT INTO sources(path, kind, size, mtime, byte_offset, scanned_at) VALUES (?,?,?,?,?,?) "
        "ON CONFLICT(path) DO UPDATE SET kind=excluded.kind, size=excluded.size, "
        "mtime=excluded.mtime, byte_offset=excluded.byte_offset, scanned_at=excluded.scanned_at",
        (path, kind, size, mtime, byte_offset, scanned_at),
    )


def replace_prices(con: sqlite3.Connection, rules: Iterable[Sequence[Any]]) -> None:
    con.execute("DELETE FROM prices")
    con.executemany(
        "INSERT INTO prices(pattern, usd_in_1m, usd_out_1m, usd_cache_read_1m, usd_cache_write_1m) "
        "VALUES (?,?,?,?,?)",
        list(rules),
    )


def recompute_session_totals(con: sqlite3.Connection, session_id: str, prices: dict[str, tuple[float, float, float, float]] | None = None) -> None:
    row = con.execute(
        "SELECT COUNT(*) AS n, COALESCE(SUM(in_tok),0) AS i, COALESCE(SUM(out_tok),0) AS o, "
        "COALESCE(SUM(cache_read_tok),0) AS c, COALESCE(SUM(cost),0) AS cost "
        "FROM requests WHERE session_id = ?",
        (session_id,),
    ).fetchone()

    usd = 0.0
    if prices:
        for req in con.execute(
            "SELECT model, model_key, in_tok, out_tok, cache_read_tok, cache_write_tok FROM requests WHERE session_id = ?",
            (session_id,),
        ):
            price = lookup_price(prices, req["model"], req["model_key"])
            if price:
                usd += (
                    req["in_tok"] * price[0]
                    + req["out_tok"] * price[1]
                    + req["cache_read_tok"] * price[2]
                    + req["cache_write_tok"] * price[3]
                ) / 1_000_000

    con.execute(
        "UPDATE sessions SET requests=?, in_tok=?, out_tok=?, cache_read_tok=?, usd_est=? WHERE id=?",
        (row["n"], row["i"], row["o"], row["c"], round(usd, 6), session_id),
    )


def lookup_price(
    prices: dict[str, tuple[float, float, float, float]], model: str | None, model_key: str | None
) -> tuple[float, float, float, float] | None:
    import fnmatch

    for key in (model, model_key):
        if key and key in prices:
            return prices[key]
    for pattern, price in prices.items():
        if pattern == "*":
            continue
        for key in (model, model_key):
            if key and fnmatch.fnmatch(key.lower(), pattern.lower()):
                return price
    return prices.get("*")
