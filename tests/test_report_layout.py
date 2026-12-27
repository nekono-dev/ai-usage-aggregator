import os
import tempfile
import unittest

os.environ["DB_PATH"] = os.path.join(tempfile.mkdtemp(), "usage.db")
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
        store.patch_report_layout({"dashboard": [{"id": "weekly:trend", "wide": True}]})
        result = store.patch_report_layout({"realtimeHours": 6})
        self.assertEqual(result["layout"]["refreshSec"], 15)
        self.assertEqual(result["layout"]["dashboard"],
                         [{"id": "weekly:trend", "wide": True}])
        self.assertEqual(result["layout"]["realtimeHours"], 6)
        # 同じ項目は後勝ち、空の配置も保存できる
        result = store.patch_report_layout({"dashboard": []})
        self.assertEqual(result["layout"]["dashboard"], [])
        self.assertGreater(result["revision"], 1)


if __name__ == "__main__":
    unittest.main()
