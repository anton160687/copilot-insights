from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from insights import linking, store


class LinkingTest(unittest.TestCase):
    def test_module_of(self) -> None:
        self.assertEqual(linking.module_of("shop/auth/views.py"), "shop/auth")
        self.assertEqual(linking.module_of("core/views.py"), "core")
        self.assertEqual(linking.module_of("manage.py"), "(root)")
        self.assertIsNone(linking.module_of("c:/users/test/temp/a.py"))
        self.assertIsNone(linking.module_of("/tmp/a.py"))

    def test_dominant_module_ignores_external_paths(self) -> None:
        files = {
            "shop/auth/views.py",
            "shop/auth/models.py",
            "c:/users/test/appdata/temp/x.py",
        }
        module, share = linking.dominant_module(files)
        self.assertEqual(module, "shop/auth")
        self.assertEqual(share, 1.0)

    def test_label_prefers_module_then_branch_then_title(self) -> None:
        files = {"shop/auth/views.py", "shop/auth/models.py"}
        self.assertEqual(linking.label_for(files, "main", "title")[0], "shop/auth")
        self.assertEqual(linking.label_for(set(), "feature/sso", "title")[0], "feature/sso")
        self.assertEqual(linking.label_for(set(), "main", "перенос отчётов")[0], "перенос отчётов")

    def test_build_groups_sessions_by_module(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            con = store.connect(Path(tmp) / "insights.db")
            store.init(con)
            for session_id, title in (("s1", "auth one"), ("s2", "auth two"), ("s3", "checkout")):
                store.upsert_session(
                    con,
                    {"id": session_id, "project": "demo", "branch": "main", "title": title},
                )
            store.add_session_file(
                con, "s1", "shop/auth/views.py", "shop/auth/views.py", "tool", None
            )
            store.add_session_file(
                con, "s2", "shop/auth/models.py", "shop/auth/models.py", "tool", None
            )
            store.add_session_file(
                con, "s3", "shop/checkout/models.py", "shop/checkout/models.py", "tool", None
            )
            created = linking.build(con)
            self.assertEqual(created, 2)
            labels = {row["label"] for row in con.execute("SELECT label FROM features")}
            self.assertEqual(labels, {"shop/auth", "shop/checkout"})
            con.close()

    def test_archived_sessions_are_skipped(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            con = store.connect(Path(tmp) / "insights.db")
            store.init(con)
            store.upsert_session(con, {"id": "s1", "project": "demo", "archived": 1})
            created = linking.build(con)
            self.assertEqual(created, 0)
            con.close()


if __name__ == "__main__":
    unittest.main()
