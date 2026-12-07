"""Discovery of local Copilot sources and tool paths.

Every source is read-only. Nothing here touches the network.
"""
from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

DAEMON_DIR = Path(__file__).resolve().parent.parent
REPO_DIR = DAEMON_DIR.parent


def _pick(candidates: list[Path], fallback: Path) -> Path:
    for candidate in candidates:
        if candidate and candidate.exists():
            return candidate
    return fallback


@dataclass(frozen=True)
class Config:
    copilot_home: Path
    state_dir: Path
    agent_host_db: Path
    chat_store_db: Path
    db_path: Path
    prices_path: Path

    @classmethod
    def discover(
        cls,
        db_path: Path | None = None,
        prices_path: Path | None = None,
        copilot_home: Path | None = None,
    ) -> "Config":
        home = copilot_home or Path(
            os.environ.get("INSIGHTS_COPILOT_HOME") or Path.home() / ".copilot"
        )
        state_dir = Path(os.environ.get("INSIGHTS_SESSION_STATE") or home / "session-state")

        storage_roots: list[Path] = []
        if os.environ.get("INSIGHTS_GLOBAL_STORAGE"):
            storage_roots.append(Path(os.environ["INSIGHTS_GLOBAL_STORAGE"]))
        appdata = os.environ.get("APPDATA")
        if appdata:
            storage_roots.extend(
                Path(appdata) / product / "User" / "globalStorage"
                for product in ("Code", "Code - Insiders", "VSCodium")
            )
        storage_roots.extend(
            [
                Path.home() / ".config" / "Code" / "User" / "globalStorage",
                Path.home()
                / "Library"
                / "Application Support"
                / "Code"
                / "User"
                / "globalStorage",
            ]
        )

        agent_host = _pick(
            [root / "agent-host.db" for root in storage_roots],
            storage_roots[0] / "agent-host.db",
        )
        chat_store = _pick(
            [root / "github.copilot-chat" / "session-store.db" for root in storage_roots],
            storage_roots[0] / "github.copilot-chat" / "session-store.db",
        )

        return cls(
            copilot_home=home,
            state_dir=state_dir,
            agent_host_db=Path(os.environ.get("INSIGHTS_AGENT_HOST_DB") or agent_host),
            chat_store_db=Path(os.environ.get("INSIGHTS_CHAT_STORE_DB") or chat_store),
            db_path=Path(db_path or os.environ.get("INSIGHTS_DB") or REPO_DIR / "data" / "insights.db"),
            prices_path=Path(prices_path or os.environ.get("INSIGHTS_PRICES") or REPO_DIR / "prices.toml"),
        )

    def session_dirs(self) -> list[Path]:
        if not self.state_dir.exists():
            return []
        return sorted(p for p in self.state_dir.iterdir() if p.is_dir() and not p.name.startswith("."))
