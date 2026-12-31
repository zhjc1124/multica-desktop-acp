"""Offline cases for the read-only Gemini window probe: refusals, ref cut-off
and the report shape. No desktop, window or worker is touched."""

import importlib
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
SCRIPTS = ROOT / "scripts"


@unittest.skipUnless(sys.platform == "win32", "The bridge requires Windows.")
class ProbeWindowsTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        sys.path.insert(0, str(SCRIPTS))
        cls.probe = importlib.import_module("probe_windows")

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.output = Path(self.tmp.name) / "probe-windows.json"

    def test_refuses_the_visible_input_desktop_without_launching(self):
        with patch.object(self.probe, "input_desktop_name", return_value=self.probe.DESKTOP_NAME), \
             patch.object(self.probe, "active_job", return_value=None), \
             patch.object(self.probe, "IsolatedDesktop") as desk, \
             patch.object(self.probe, "_worker_oneshot") as worker:
            code = self.probe.main(["--output", str(self.output)])
        self.assertEqual(code, 2)
        desk.assert_not_called()
        worker.assert_not_called()
        self.assertFalse(self.output.exists())

    def test_refuses_an_unfinished_job_without_launching(self):
        with patch.object(self.probe, "input_desktop_name", return_value="Default"), \
             patch.object(self.probe, "active_job", return_value={"job_id": "gd-" + "0" * 32, "status": "running"}), \
             patch.object(self.probe, "IsolatedDesktop") as desk, \
             patch.object(self.probe, "_worker_oneshot") as worker:
            code = self.probe.main(["--output", str(self.output)])
        self.assertEqual(code, 2)
        desk.assert_not_called()
        worker.assert_not_called()
        self.assertFalse(self.output.exists())

    def test_conversation_ref_keeps_scheme_host_and_six_characters(self):
        cut = self.probe.cut_conversation_ref
        self.assertEqual(cut("https://gemini.google.com/app/ab12cd34ef90"),
                         "https://gemini.google.com/app/ab12cd")
        self.assertEqual(cut("https://gemini.google.com/u/1/app/abcdef123456"),
                         "https://gemini.google.com/u/1/app/abcdef")
        self.assertEqual(cut("https://gemini.google.com/app/abc"),
                         "https://gemini.google.com/app/abc")
        self.assertEqual(cut(""), "")

    def test_report_holds_one_object_per_window_with_cut_refs(self):
        reply = {
            "status": "ok",
            "desktop": self.probe.DESKTOP_NAME,
            "windows": [
                {
                    "handle": 131074, "title": "Google Gemini", "pid": 52172,
                    "class": "Chrome_WidgetWin_1",
                    "rect": {"left": 0, "top": 0, "width": 1280, "height": 720},
                    "bridge_window": False, "tree_read": True, "node_count": 412,
                    "conversation_documents": 1,
                    "conversation_refs": ["https://gemini.google.com/app/ab12cd34ef90"],
                    "has_input_control": True, "busy": False, "error": "",
                },
                {
                    "handle": 131075, "title": "Gemini", "pid": 52172,
                    "class": "Chrome_WidgetWin_1",
                    "rect": {"left": 0, "top": 0, "width": 1280, "height": 720},
                    "bridge_window": True, "tree_read": True, "node_count": 400,
                    "conversation_documents": 0, "conversation_refs": [],
                    "has_input_control": True, "busy": False, "error": "",
                },
            ],
        }
        with patch.object(self.probe, "input_desktop_name", return_value="Default"), \
             patch.object(self.probe, "active_job", return_value=None), \
             patch.object(self.probe, "STATE", Path(self.tmp.name) / "state"), \
             patch.object(self.probe, "IsolatedDesktop"), \
             patch.object(self.probe, "_worker_oneshot", return_value=reply) as worker:
            code = self.probe.main(["--output", str(self.output)])
        self.assertEqual(code, 0)
        self.assertEqual(worker.call_args.args[1:], ("list_windows", {}))
        report = json.loads(self.output.read_text(encoding="utf-8"))
        self.assertEqual(report["desktop"], self.probe.DESKTOP_NAME)
        self.assertEqual(report["bridge_version"], self.probe.VERSION)
        self.assertIs(report["active_job"], False)
        self.assertEqual(len(report["windows"]), 2)
        self.assertEqual(report["windows"][0]["conversation_refs"], ["https://gemini.google.com/app/ab12cd"])
        self.assertEqual(report["windows"][1]["conversation_refs"], [])
        self.assertTrue(report["windows"][1]["bridge_window"])

    def test_worker_error_and_empty_window_list_exit_three(self):
        for reply in ({"status": "error", "message": "tree unavailable"},
                      {"status": "ok", "windows": []}):
            with self.subTest(reply=reply):
                with patch.object(self.probe, "input_desktop_name", return_value="Default"), \
                     patch.object(self.probe, "active_job", return_value=None), \
                     patch.object(self.probe, "STATE", Path(self.tmp.name) / "state"), \
                     patch.object(self.probe, "IsolatedDesktop"), \
                     patch.object(self.probe, "_worker_oneshot", return_value=reply):
                    code = self.probe.main(["--output", str(self.output)])
                self.assertEqual(code, 3)
                self.assertFalse(self.output.exists())


if __name__ == "__main__":
    unittest.main()