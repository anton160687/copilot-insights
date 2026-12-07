from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from insights import pricing, store
from insights.adapters import events_jsonl


def make_events() -> list[dict]:
    return [
        {
            "type": "session.start",
            "id": "e1",
            "timestamp": "2026-11-01T10:00:00.000Z",
            "data": {
                "sessionId": "s1",
                "producer": "test",
                "selectedModel": "deepseek/deepseek-flash",
                "reasoningEffort": "high",
                "contextTier": "long",
                "startTime": "2026-11-01T10:00:00.000Z",
                "context": {"cwd": r"C:\work\proj", "branch": "main", "headCommit": "abc"},
            },
        },
        {
            "type": "user.message",
            "id": "e2",
            "timestamp": "2026-11-01T10:00:01.000Z",
            "data": {"content": "как работает SSO", "turnId": "0"},
        },
        {
            "type": "tool.execution_start",
            "id": "e3",
            "timestamp": "2026-11-01T10:00:02.000Z",
            "data": {
                "toolCallId": "t1",
                "toolName": "view",
                "arguments": {"filePath": r"C:\work\proj\shop\auth\views.py"},
            },
        },
        {
            "type": "tool.execution_complete",
            "id": "e4",
            "timestamp": "2026-11-01T10:00:03.100Z",
            "data": {"toolCallId": "t1", "success": True, "result": {"content": "ok" * 100}},
        },
        {
            "type": "assistant.message",
            "id": "e5",
            "timestamp": "2026-11-01T10:00:04.000Z",
            "data": {"content": "SSO работает так", "model": "deepseek-flash", "turnId": "0"},
        },
        {
            "type": "session.usage_record",
            "id": "e6",
            "timestamp": "2026-11-01T10:00:05.000Z",
            "data": {
                "usage": {
                    "model": "deepseek-flash",
                    "inputTokens": 1000,
                    "outputTokens": 50,
                    "cacheReadTokens": 10,
                    "cacheWriteTokens": 5,
                    "reasoningTokens": 1,
                    "cost": 0.0,
                    "duration": 100,
                    "timeToFirstTokenMs": 90,
                    "toolTokenCount": 300,
                    "availableToolCount": 70,
                    "numToolCalls": 1,
                    "requestBodyBytes": 9000,
                    "isByok": True,
                    "finishReason": "stop",
                    "reasoningEffort": "high",
                    "apiCallId": "call-1",
                }
            },
        },
        {
            "type": "session.shutdown",
            "id": "e7",
            "timestamp": "2026-11-01T10:01:00.000Z",
            "data": {
                "accountingSnapshot": {
                    "codeChanges": {
                        "linesAdded": 10,
                        "linesRemoved": 2,
                        "filesModifiedCount": 1,
                        "filesModified": [r"C:\work\proj\shop\auth\views.py"],
                    }
                }
            },
        },
    ]


class EventsParserTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.db = store.connect(self.root / "insights.db")
        store.init(self.db)
        self.log = self.root / "events.jsonl"
        self.write(make_events())

    def tearDown(self) -> None:
        self.db.close()
        self.tmp.cleanup()

    def write(self, events: list[dict], mode: str = "w") -> None:
        with self.log.open(mode, encoding="utf-8") as handle:
            for event in events:
                handle.write(json.dumps(event, ensure_ascii=False) + "\n")

    def parse(self, offset: int = 0) -> events_jsonl.ParseStats:
        parser = events_jsonl.SessionLogParser(self.db, "s1", self.log, offset=offset)
        stats = parser.run()
        store.recompute_session_totals(self.db, "s1")
        return stats

    def test_session_metadata_and_totals(self) -> None:
        self.parse()
        row = self.db.execute("SELECT * FROM sessions WHERE id='s1'").fetchone()
        self.assertEqual(row["branch"], "main")
        self.assertEqual(row["model_key"], "deepseek-flash")
        self.assertEqual(row["reasoning_effort"], "high")
        self.assertEqual(row["in_tok"], 1000)
        self.assertEqual(row["out_tok"], 50)
        self.assertEqual(row["requests"], 1)
        self.assertEqual(row["adds"], 10)

    def test_messages_and_tool_calls(self) -> None:
        self.parse()
        roles = [
            row["role"]
            for row in self.db.execute("SELECT role FROM messages WHERE session_id='s1' ORDER BY idx")
        ]
        self.assertEqual(roles, ["user", "tool", "assistant"])
        tool = self.db.execute("SELECT * FROM tool_calls WHERE session_id='s1'").fetchone()
        self.assertEqual(tool["tool_name"], "view")
        self.assertEqual(tool["duration_ms"], 1100)

    def test_files_normalized(self) -> None:
        self.parse()
        paths = [
            row["norm_path"]
            for row in self.db.execute("SELECT norm_path FROM session_files WHERE session_id='s1'")
        ]
        self.assertEqual(paths, ["shop/auth/views.py"])

    def test_fts_search(self) -> None:
        self.parse()
        rows = self.db.execute(
            "SELECT m.session_id FROM messages_fts JOIN messages m ON m.id=messages_fts.rowid "
            'WHERE messages_fts MATCH \'"SSO"*\''
        ).fetchall()
        self.assertTrue(rows)
        self.assertEqual(rows[0]["session_id"], "s1")

    def test_incremental_offset(self) -> None:
        first = self.parse()
        self.assertEqual(first.requests, 1)
        extra = make_events()[5]
        extra = json.loads(json.dumps(extra))
        extra["id"] = "e8"
        extra["data"]["usage"]["inputTokens"] = 500
        extra["data"]["usage"]["apiCallId"] = "call-2"
        self.write([extra], mode="a")

        second = self.parse(offset=first.next_offset)
        self.assertEqual(second.requests, 1)
        total = self.db.execute(
            "SELECT COUNT(*) AS n, SUM(in_tok) AS tok FROM requests WHERE session_id='s1'"
        ).fetchone()
        self.assertEqual(total["n"], 2)
        self.assertEqual(total["tok"], 1500)

    def test_partial_line_is_not_consumed(self) -> None:
        size = self.log.stat().st_size
        with self.log.open("a", encoding="utf-8") as handle:
            handle.write('{"type":"session.usage_record","data":{"usage":{')
        parser = events_jsonl.SessionLogParser(self.db, "s1", self.log, offset=0)
        stats = parser.run()
        self.assertEqual(stats.next_offset, size)
        self.assertEqual(stats.errors, 0)

    def test_price_estimate(self) -> None:
        self.parse()
        rules = {"deepseek-flash": (1.0, 2.0, 0.0, 0.0)}
        store.recompute_session_totals(self.db, "s1", rules)
        row = self.db.execute("SELECT usd_est FROM sessions WHERE id='s1'").fetchone()
        self.assertAlmostEqual(row["usd_est"], (1000 * 1.0 + 50 * 2.0) / 1_000_000, places=9)

    def test_price_loader(self) -> None:
        path = self.root / "prices.toml"
        path.write_text(
            "[default]\nusd_in_1m = 0.1\n\n[[model]]\nmatch = \"deepseek-*\"\nusd_out_1m = 0.5\n",
            encoding="utf-8",
        )
        rules = pricing.load(path)
        self.assertEqual(rules["*"], (0.1, 0.0, 0.0, 0.0))
        self.assertEqual(rules["deepseek-*"], (0.0, 0.5, 0.0, 0.0))
        self.assertEqual(store.lookup_price(rules, "deepseek-flash", "deepseek-flash"), (0.0, 0.5, 0.0, 0.0))


if __name__ == "__main__":
    unittest.main()
