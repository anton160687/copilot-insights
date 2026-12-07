"""Feature grouping: map sessions to the code area they actually touched.

Titles are auto-generated and often vague, so the dominant project-relative
directory is used as the grouping key. It is deterministic, explainable and
avoids the transitive chaining that pairwise clustering suffers from.
"""
from __future__ import annotations

import hashlib
import re
import sqlite3
from collections import Counter, defaultdict

MEANINGLESS_BRANCHES = {"main", "master", "develop", "dev"}
EXTERNAL_PREFIXES = ("/", "~")
DRIVE_RE = re.compile(r"^[a-z]:/")


def is_external(path: str) -> bool:
    return path.startswith(EXTERNAL_PREFIXES) or bool(DRIVE_RE.match(path))


def module_of(path: str) -> str | None:
    if is_external(path):
        return None
    parts = path.split("/")
    if len(parts) >= 3:
        return "/".join(parts[:2])
    if len(parts) == 2:
        return parts[0]
    return "(root)"


def dominant_module(files: set[str]) -> tuple[str | None, float]:
    counter: Counter[str] = Counter()
    for path in files:
        module = module_of(path)
        if module:
            counter[module] += 1
    if not counter:
        return None, 0.0
    total = sum(counter.values())
    top, count = counter.most_common(1)[0]
    return top, round(count / total, 3)


def label_for(files: set[str], branch: str | None, fallback: str) -> tuple[str, float]:
    module, share = dominant_module(files)
    if module:
        return module, share
    if branch and branch.lower() not in MEANINGLESS_BRANCHES:
        return branch, 0.0
    return fallback, 0.0


def _slug(text: str) -> str:
    cleaned = re.sub(r"[^0-9A-Za-z\u0400-\u04FF]+", "-", text).strip("-").lower()
    return cleaned[:60] or "feature"


def _fallback_title(row: sqlite3.Row) -> str:
    title = (row["title"] or "").strip().replace("\n", " ")
    if title:
        return title[:48]
    return row["branch"] or row["project"] or "без названия"


def build(con: sqlite3.Connection) -> int:
    sessions = {
        row["id"]: row
        for row in con.execute(
            "SELECT s.id, s.project, s.branch, s.title FROM sessions s "
            "WHERE COALESCE(s.archived, 0) = 0"
        )
    }
    files: dict[str, set[str]] = defaultdict(set)
    for row in con.execute("SELECT session_id, norm_path FROM session_files"):
        files[row["session_id"]].add(row["norm_path"])

    con.execute("DELETE FROM feature_sessions WHERE source = 'auto'")
    con.execute("DELETE FROM features WHERE source = 'auto'")

    grouped: dict[tuple[str, str], list[str]] = defaultdict(list)
    scores: dict[tuple[str, str], dict[str, float]] = defaultdict(dict)
    for session_id, row in sessions.items():
        label, score = label_for(files.get(session_id, set()), row["branch"], _fallback_title(row))
        key = (row["project"] or "—", label)
        grouped[key].append(session_id)
        scores[key][session_id] = score

    used: set[str] = set()
    for (project, label), members in grouped.items():
        feature_id = f"{_slug(project)}:{_slug(label)}"
        if feature_id in used:
            digest = hashlib.sha1(",".join(sorted(members)).encode()).hexdigest()[:6]
            feature_id = f"{feature_id}-{digest}"
        used.add(feature_id)
        branch = sessions[members[0]]["branch"]
        con.execute(
            "INSERT OR REPLACE INTO features(id, label, project, branch, source) "
            "VALUES (?,?,?,?, 'auto')",
            (feature_id, label, project, branch),
        )
        con.executemany(
            "INSERT OR REPLACE INTO feature_sessions(feature_id, session_id, confidence, source) "
            "VALUES (?,?,?, 'auto')",
            [(feature_id, session_id, scores[(project, label)][session_id]) for session_id in members],
        )

    return len(grouped)
