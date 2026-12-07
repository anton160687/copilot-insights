"""Read-only adapter for the classic VS Code Copilot Chat store (turns, no usage)."""
from __future__ import annotations

import sqlite3
from pathlib import Path


def read(path: Path) -> dict[str, list[dict]]:
    if not path.exists():
        return {"sessions": [], "turns": [], "files": []}
    try:
        con = sqlite3.connect(f"file:{path.as_posix()}?mode=ro", uri=True)
        con.row_factory = sqlite3.Row
    except sqlite3.Error:
        return {"sessions": [], "turns": [], "files": []}

    result: dict[str, list[dict]] = {"sessions": [], "turns": [], "files": []}
    try:
        for row in con.execute(
            "SELECT id, cwd, repository, host_type, branch, summary, created_at, updated_at "
            "FROM sessions"
        ):
            result["sessions"].append(dict(row))
        for row in con.execute(
            "SELECT session_id, turn_index, user_message, assistant_response, timestamp FROM turns"
        ):
            result["turns"].append(dict(row))
        for row in con.execute("SELECT session_id, file_path FROM session_files"):
            result["files"].append(dict(row))
    except sqlite3.Error:
        pass
    finally:
        con.close()
    return result
