"""Price table for estimating spend when the provider reports zero cost (BYOK)."""
from __future__ import annotations

import tomllib
from pathlib import Path

Price = tuple[float, float, float, float]

FIELDS = ("usd_in_1m", "usd_out_1m", "usd_cache_read_1m", "usd_cache_write_1m")


def _price(entry: dict) -> Price:
    return tuple(float(entry.get(field, 0) or 0) for field in FIELDS)  # type: ignore[return-value]


def load(path: Path) -> dict[str, Price]:
    """Return ``pattern -> price``. ``*`` is the catch-all."""
    if not path.exists():
        return {}
    text = path.read_text(encoding="utf-8").lstrip("\ufeff")
    try:
        data = tomllib.loads(text)
    except tomllib.TOMLDecodeError as exc:
        raise ValueError(f"{path}: {exc}") from exc
    rules: dict[str, Price] = {}
    default = data.get("default")
    if isinstance(default, dict):
        rules["*"] = _price(default)
    for entry in data.get("model") or []:
        if isinstance(entry, dict) and entry.get("match"):
            rules[str(entry["match"])] = _price(entry)
    return rules


def to_rows(rules: dict[str, Price]) -> list[tuple[str, float, float, float, float]]:
    return [(pattern, *price) for pattern, price in rules.items()]
