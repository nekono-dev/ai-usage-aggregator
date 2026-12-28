import os
import tempfile
import unittest

os.environ["DB_PATH"] = os.path.join(tempfile.mkdtemp(), "usage.db")
os.environ.setdefault("APP_API_KEY", "test-key")
from app import store  # noqa: E402


class ReportLayoutTest(unittest.TestCase):
    def test_empty_then_create_only_migration(self):
        self.assertEqual(store.get_report_layout()["layout"], None)
        created = store.patch_report_layout({"refreshSec": 15}, create_only=True)
        self.assertTrue(created["created"])
        self.assertEqual(created["revision"], 1)
        # 移行は一度だけ。既にあれば上書きしない
        again = store.patch_report_layout({"refreshSec": 99}, create_only=True)
        self.assertFalse(again["created"])
        self.assertEqual(again["layout"], {"refreshSec": 15})

    def test_patch_merges_by_field(self):
        store.patch_report_layout({"dashboard": [{"id": "last_7d:trend", "wide": True}]})
        result = store.patch_report_layout({"realtimeHours": 6})
        self.assertEqual(result["layout"]["refreshSec"], 15)
        self.assertEqual(result["layout"]["dashboard"],
                         [{"id": "last_7d:trend", "wide": True}])
        self.assertEqual(result["layout"]["realtimeHours"], 6)
        # 同じ項目は後勝ち、空の配置も保存できる
        result = store.patch_report_layout({"dashboard": []})
        self.assertEqual(result["layout"]["dashboard"], [])
        self.assertGreater(result["revision"], 1)


# report-web/custom.mjs の CATALOG と同じ部品ID
CATALOG_IDS = [
    "today:kpis", "today:bars",
    "last_7d:trend", "last_7d:models", "last_7d:unitprice",
    "last_7d:daily", "last_7d:share",
    "last_30d:trend", "last_30d:models", "last_30d:unitprice",
    "last_30d:daily", "last_30d:share",
]


class DashboardTileValidationTest(unittest.TestCase):
    def test_all_catalog_ids_are_accepted(self):
        from app.main import ReportLayoutIn

        layout = ReportLayoutIn(dashboard=[
            {"id": tile_id, "wide": True} for tile_id in CATALOG_IDS
        ])
        self.assertEqual([t.id for t in layout.dashboard], CATALOG_IDS)

    def test_unknown_period_is_rejected(self):
        from pydantic import ValidationError

        from app.main import ReportLayoutIn

        for bad in ("weekly:trend", "monthly:trend", "last_7d:Trend", "trend"):
            with self.assertRaises(ValidationError, msg=bad):
                ReportLayoutIn(dashboard=[{"id": bad, "wide": False}])


if __name__ == "__main__":
    unittest.main()
