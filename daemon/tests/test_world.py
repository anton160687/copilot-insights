from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from insights import store, world


def seed(con) -> None:
    sessions = [
        {
            "id": "s1",
            "project": "proj",
            "branch": "main",
            "title": "Сделать SSO",
            "cwd": r"C:\work\proj",
            "updated_at": "2026-11-01T10:00:00Z",
            "in_tok": 1_000_000,
            "out_tok": 1_000,
            "requests": 10,
            "usd_est": 1.5,
            "files_count": 3,
        },
        {
            "id": "s2",
            "project": "proj",
            "branch": "main",
            "title": "Фронт",
            "cwd": r"C:\work\proj",
            "updated_at": "2026-11-02T10:00:00Z",
            "in_tok": 60_000_000,
            "out_tok": 2_000,
            "requests": 20,
            "usd_est": 4.0,
            "files_count": 7,
        },
        {
            "id": "s3",
            "project": None,
            "branch": None,
            "title": "Без проекта",
            "updated_at": "2026-10-01T10:00:00Z",
            "in_tok": 10_000,
            "requests": 1,
        },
        {
            "id": "s4",
            "project": "proj",
            "branch": "old",
            "title": "Удалённая сессия",
            "updated_at": "2026-09-01T10:00:00Z",
            "in_tok": 5_000,
            "requests": 1,
            "archived": 1,
        },
    ]
    for session in sessions:
        store.upsert_session(con, session)

    chats = [
        ("c1", "s1", "Чат один", "2026-11-01T09:00:00Z", 0),
        ("c2", "s1", "Чат два", "2026-11-01T11:00:00Z", 0),
        ("c3", "s2", "Чат фронта", "2026-11-02T11:00:00Z", 0),
        ("c4", "s3", "Чат без проекта", "2026-10-01T11:00:00Z", 0),
        ("c5", "s4", "Чат старой сессии", "2026-09-01T11:00:00Z", 1),
        ("ahp-chat://subagent/x1", "s1", "Субагент", "2026-11-01T11:30:00Z", 0),
    ]
    for chat_id, session_id, title, updated_at, archived in chats:
        store.upsert_chat(
            con,
            {
                "id": chat_id,
                "session_id": session_id,
                "title": title,
                "updated_at": updated_at,
                "created_at": updated_at,
                "archived": archived,
                "is_read": 0 if chat_id == "c2" else 1,
            },
        )

    con.execute("INSERT INTO features(id, label, project, branch, source) VALUES (?,?,?,?, 'auto')",
                ("proj:auth", "auth", "proj", "main"))
    con.execute("INSERT INTO features(id, label, project, branch, source) VALUES (?,?,?,?, 'auto')",
                ("proj:ui", "ui", "proj", "main"))
    con.executemany(
        "INSERT INTO feature_sessions(feature_id, session_id, confidence, source) VALUES (?,?,?, 'auto')",
        [("proj:auth", "s1", 0.9), ("proj:auth", "s2", 0.5), ("proj:ui", "s2", 0.4)],
    )

    con.executemany(
        "INSERT INTO requests(session_id, chat_id, in_tok, out_tok, cost) VALUES (?,?,?,?,?)",
        [("s1", "c1", 1000, 10, 0.0), ("s1", "c2", 2000, 20, 0.0)],
    )
    con.execute(
        "INSERT INTO approvals(session_id, request_id, chat_id, kind, tool_name, title, ts, status) "
        "VALUES (?,?,?,?,?,?,?, 'pending')",
        ("s1", "req-1", "c2", "permission", "powershell", "Нужно согласие", "2026-11-01T12:00:00Z"),
    )
    con.commit()


class WorldTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.con = store.connect(Path(self.tmp.name) / "insights.db")
        store.init(self.con)
        seed(self.con)

    def tearDown(self) -> None:
        self.con.close()
        self.tmp.cleanup()

    def test_tiers_and_scale(self) -> None:
        self.assertEqual(world.tier_for(0), "bench")
        self.assertEqual(world.tier_for(999_999), "bench")
        self.assertEqual(world.tier_for(1_000_000), "shed")
        self.assertEqual(world.tier_for(8_000_000), "workshop")
        self.assertEqual(world.tier_for(40_000_000), "factory")
        self.assertEqual(world.tier_for(150_000_000), "plant")
        self.assertEqual(world.scale_for(0), 0.0)
        self.assertEqual(world.scale_for(10_000_000_000), 1.0)
        self.assertLess(world.scale_for(1_000_000), world.scale_for(100_000_000))

    def test_world_groups_objects_and_agents(self) -> None:
        payload = world.build_world(self.con)
        agents = {item["id"]: item for item in payload["agents"]}
        objects = {item["id"]: item for item in payload["objects"]}

        self.assertEqual(payload["index"]["sessions"], 4)
        self.assertEqual(payload["index"]["chats"], 6)
        self.assertEqual(payload["index"]["pending"], 1)

        self.assertEqual(objects["proj:auth"]["sessions"], 2)
        self.assertEqual(objects["proj:auth"]["chats"], 4)
        self.assertEqual(objects["proj:auth"]["tokens"], 61_000_000)
        self.assertEqual(objects["proj:auth"]["tier"], "factory")
        self.assertEqual(objects["proj:ui"]["chats"], 0)

        self.assertEqual(agents["c1"]["objectId"], "proj:auth")
        self.assertEqual(agents["c3"]["objectId"], "proj:auth")
        self.assertEqual(agents["c4"]["district"], world.slug(world.NO_PROJECT))
        self.assertTrue(agents["c5"]["archived"])
        self.assertTrue(agents["c2"]["unread"])
        self.assertTrue(agents["ahp-chat://subagent/x1"]["subagent"])
        self.assertFalse(agents["c1"]["subagent"])

    def test_chat_tokens_use_requests_and_session_remainder(self) -> None:
        payload = world.build_world(self.con)
        agents = {item["id"]: item for item in payload["agents"]}

        self.assertEqual(agents["c1"]["tokens"], 1_000)
        # Неразделённый остаток сессии достаётся самому новому чату.
        self.assertEqual(agents["c2"]["tokens"], 1_000_000 - 1_000)
        # Единственный чат без запросов наследует итоги сессии.
        self.assertEqual(agents["c3"]["tokens"], 60_000_000)

    def test_pending_points_to_chat(self) -> None:
        payload = world.build_world(self.con)
        self.assertEqual(len(payload["pending"]), 1)
        self.assertEqual(payload["pending"][0]["agentId"], "c2")

    def test_hide_archived_drops_removed_chats(self) -> None:
        payload = world.build_world(self.con, hide_archived=True)
        ids = {item["id"] for item in payload["agents"]}
        self.assertNotIn("c5", ids)
        self.assertIn("c1", ids)

    def test_districts_have_paths_and_labels(self) -> None:
        payload = world.build_world(self.con)
        districts = {item["id"]: item for item in payload["districts"]}
        proj = districts["proj"]
        self.assertEqual(proj["chats"], 5)
        self.assertEqual(proj["objects"], 2)
        self.assertIn(r"C:\work\proj", proj["paths"])
        self.assertIn(world.slug(world.NO_PROJECT), districts)

    def test_agent_limit_keeps_newest(self) -> None:
        payload = world.build_world(self.con, limit=2)
        self.assertEqual(len(payload["agents"]), 2)
        self.assertEqual(payload["agents"][0]["id"], "c3")


if __name__ == "__main__":
    unittest.main()
