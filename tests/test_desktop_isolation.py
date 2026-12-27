import json
import os
import subprocess
import sys
import unittest
from pathlib import Path

from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from desktop_isolation.win32 import (
    ERROR_ACCESS_DENIED,
    IsolatedDesktop,
    WAIT_OBJECT_0,
    WAIT_TIMEOUT,
    input_desktop_name,
    terminate_isolated_processes,
    wait_for_desktop_attach,
)


def _has_interactive_desktop():
    if os.name != "nt":
        return False
    try:
        with IsolatedDesktop("CodexAgentTest"):
            return True
    except OSError:
        return False


@unittest.skipUnless(os.name == "nt", "requires Windows desktops")
class DesktopIsolationTests(unittest.TestCase):
    def test_invalid_desktop_names_are_rejected(self):
        for name in ("", "Default", "WinSta0\\Default", "bad/name"):
            with self.subTest(name=name), self.assertRaises(ValueError):
                IsolatedDesktop(name)

    @unittest.skipUnless(_has_interactive_desktop(), "requires an unlocked interactive Windows desktop")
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

    @unittest.skipUnless(_has_interactive_desktop(), "requires an unlocked interactive Windows desktop")
    def test_cli_inspect_does_not_require_command_json(self):
        helper = Path(__file__).resolve().parents[1] / "desktop_isolation" / "win32.py"
        completed = subprocess.run(
            [sys.executable, str(helper), "--desktop", "CodexAgentTest", "--inspect", "--inspect-default"],
            capture_output=True, text=True, timeout=20, check=False,
        )
        self.assertEqual(completed.returncode, 0, completed.stderr)
        payload = json.loads(completed.stdout.strip())
        self.assertEqual(payload["desktop"], "CodexAgentTest")
        self.assertIn(payload["input_desktop"], ("Default", "<locked>"))
        self.assertIsInstance(payload["windows"], list)
        self.assertIsInstance(payload["default_windows"], list)

    def test_input_desktop_name_returns_locked_on_access_denied(self):
        fake_user32 = mock.MagicMock()
        fake_user32.OpenInputDesktop.return_value = 0
        with mock.patch("desktop_isolation.win32._apis", return_value=(fake_user32, mock.MagicMock())), \
             mock.patch("desktop_isolation.win32.ctypes.get_last_error", return_value=ERROR_ACCESS_DENIED):
            self.assertEqual(input_desktop_name(), "<locked>")
        with mock.patch("desktop_isolation.win32._apis", return_value=(fake_user32, mock.MagicMock())), \
             mock.patch("desktop_isolation.win32.ctypes.get_last_error", return_value=6):
            with self.assertRaises(OSError):
                input_desktop_name()

    def test_wait_for_desktop_attach_reports_window_or_early_exit(self):
        fake_desk = mock.MagicMock()
        fake_desk.inspect.side_effect = [[], [{"pid": 42, "title": "Main"}]]
        fake_proc = mock.MagicMock()
        fake_proc.handle = 123
        fake_k32 = mock.MagicMock()
        fake_k32.WaitForSingleObject.return_value = WAIT_TIMEOUT
        with mock.patch("desktop_isolation.win32._apis", return_value=(mock.MagicMock(), fake_k32)):
            res = wait_for_desktop_attach(fake_desk, fake_proc, hold_ms=1000, poll_ms=10)
        self.assertEqual(res, {"attached": True, "exited_early": False, "exit_code": None})

        fake_desk_empty = mock.MagicMock()
        fake_desk_empty.inspect.return_value = []
        fake_k32_exit = mock.MagicMock()
        fake_k32_exit.WaitForSingleObject.return_value = WAIT_OBJECT_0

        def set_exit_code(_, ptr):
            ptr._obj.value = 37
            return True

        fake_k32_exit.GetExitCodeProcess.side_effect = set_exit_code
        with mock.patch("desktop_isolation.win32._apis", return_value=(mock.MagicMock(), fake_k32_exit)):
            res = wait_for_desktop_attach(fake_desk_empty, fake_proc, hold_ms=1000, poll_ms=10)
        self.assertEqual(res, {"attached": False, "exited_early": True, "exit_code": 37})

    def test_terminate_isolated_refuses_empty_executables(self):
        with self.assertRaises(ValueError):
            terminate_isolated_processes("CodexAgentTest", [])

    def test_terminate_isolated_refuses_when_running_on_default_desktop(self):
        fake_desktop = mock.MagicMock()
        fake_desktop.__enter__.return_value = fake_desktop
        fake_desktop.inspect.return_value = [{"pid": 200, "executable": r"C:\Apps\DoubaoWork.exe"}]
        with mock.patch("desktop_isolation.win32.IsolatedDesktop", return_value=fake_desktop), \
             mock.patch("desktop_isolation.win32.inspect_desktop_windows", return_value=[{"pid": 100, "executable": r"C:\Apps\DoubaoWork.exe"}]), \
             mock.patch("desktop_isolation.win32._apis") as mock_apis:
            res = terminate_isolated_processes("MulticaDoubao", ["DoubaoWork.exe"])
        self.assertEqual(res["status"], "refused")
        self.assertEqual(res["reason"], "main_desktop_conflict")
        self.assertEqual(res["default_pids"], [100])
        self.assertEqual(res["terminated_pids"], [])
        mock_apis.assert_not_called()

    def test_terminate_isolated_kills_only_matching_isolated_pids(self):
        fake_desktop = mock.MagicMock()
        fake_desktop.__enter__.return_value = fake_desktop
        fake_desktop.inspect.return_value = [
            {"pid": 201, "executable": r"C:\Apps\DoubaoWork.exe"},
            {"pid": 202, "executable": r"C:\Windows\notepad.exe"},
        ]
        fake_kernel32 = mock.MagicMock()
        fake_kernel32.OpenProcess.return_value = 999
        fake_kernel32.TerminateProcess.return_value = True
        fake_kernel32.WaitForSingleObject.return_value = WAIT_OBJECT_0
        with mock.patch("desktop_isolation.win32.IsolatedDesktop", return_value=fake_desktop), \
             mock.patch("desktop_isolation.win32.inspect_desktop_windows", return_value=[]), \
             mock.patch("desktop_isolation.win32._apis", return_value=(mock.MagicMock(), fake_kernel32)), \
             mock.patch("desktop_isolation.win32._process_image", return_value=r"C:\Apps\DoubaoWork.exe"):
            res = terminate_isolated_processes("MulticaDoubao", ["DoubaoWork.exe", "Doubao.exe"])
        self.assertEqual(res["status"], "terminated")
        self.assertEqual(res["terminated_pids"], [201])
        self.assertEqual(res["failed_pids"], [])
        fake_kernel32.TerminateProcess.assert_called_once_with(999, 1)


if __name__ == "__main__":
    unittest.main()

