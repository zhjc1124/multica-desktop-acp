import json
import os
import subprocess
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from desktop_isolation.win32 import IsolatedDesktop, input_desktop_name


@unittest.skipUnless(os.name == "nt", "requires Windows desktops")
class DesktopIsolationTests(unittest.TestCase):
    def test_invalid_desktop_names_are_rejected(self):
        for name in ("", "Default", "WinSta0\\Default", "bad/name"):
            with self.subTest(name=name), self.assertRaises(ValueError):
                IsolatedDesktop(name)

    def test_process_runs_and_exits_on_isolated_desktop(self):
        original_input = input_desktop_name()
        with IsolatedDesktop("CodexAgentTest") as desktop:
            process = desktop.launch([sys.executable, "-c", "raise SystemExit(23)"])
            try:
                self.assertEqual(process.wait(20), 23)
                self.assertIn(process.launch_method, ("breakaway", "isolated_no_breakaway"))
            finally:
                process.close()
            self.assertEqual(input_desktop_name(), original_input)
            self.assertEqual(desktop.inspect(), [])
        self.assertEqual(input_desktop_name(), original_input)

    def test_cli_inspect_does_not_require_command_json(self):
        helper = Path(__file__).resolve().parents[1] / "desktop_isolation" / "win32.py"
        completed = subprocess.run(
            [sys.executable, str(helper), "--desktop", "CodexAgentTest", "--inspect", "--inspect-default"],
            capture_output=True, text=True, timeout=20, check=False,
        )
        self.assertEqual(completed.returncode, 0, completed.stderr)
        payload = json.loads(completed.stdout.strip())
        self.assertEqual(payload["desktop"], "CodexAgentTest")
        self.assertEqual(payload["input_desktop"], "Default")
        self.assertIsInstance(payload["windows"], list)
        self.assertIsInstance(payload["default_windows"], list)


if __name__ == "__main__":
    unittest.main()

