import ctypes
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from desktop_isolation.win32 import (
    ERROR_ACCESS_DENIED,
    EXTENDED_STARTUPINFO_PRESENT,
    IsolatedDesktop,
    PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
    STARTF_USESTDHANDLES,
    StartupInfoEx,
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


def _has_shell_window():
    if os.name != "nt":
        return False
    try:
        return bool(ctypes.windll.user32.GetShellWindow())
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
                self.assertIn(process.launch_method, ("breakaway", "breakaway_parent", "isolated_no_breakaway"))
            finally:
                process.close()
            self.assertEqual(input_desktop_name(), original_input)
            self.assertEqual(desktop.inspect(), [])
        self.assertEqual(input_desktop_name(), original_input)

    @unittest.skipUnless(_has_interactive_desktop() and _has_shell_window(), "requires an interactive Windows desktop with explorer shell")
    def test_launch_escapes_nested_kill_on_job_close_jobs(self):
        from ctypes import wintypes

        class JOBOBJECT_BASIC_LIMIT_INFORMATION(ctypes.Structure):
            _fields_ = [
                ("PerProcessUserTimeLimit", ctypes.c_longlong),
                ("PerJobUserTimeLimit", ctypes.c_longlong),
                ("LimitFlags", wintypes.DWORD),
                ("MinimumWorkingSetSize", ctypes.c_size_t),
                ("MaximumWorkingSetSize", ctypes.c_size_t),
                ("ActiveProcessLimit", wintypes.DWORD),
                ("Affinity", ctypes.c_size_t),
                ("PriorityClass", wintypes.DWORD),
                ("SchedulingClass", wintypes.DWORD),
            ]

        class IO_COUNTERS(ctypes.Structure):
            _fields_ = [
                (n, ctypes.c_ulonglong)
                for n in (
                    "ReadOperationCount",
                    "WriteOperationCount",
                    "OtherOperationCount",
                    "ReadTransferCount",
                    "WriteTransferCount",
                    "OtherTransferCount",
                )
            ]

        class JOBOBJECT_EXTENDED_LIMIT_INFORMATION(ctypes.Structure):
            _fields_ = [
                ("BasicLimitInformation", JOBOBJECT_BASIC_LIMIT_INFORMATION),
                ("IoInfo", IO_COUNTERS),
                ("ProcessMemoryLimit", ctypes.c_size_t),
                ("JobMemoryLimit", ctypes.c_size_t),
                ("PeakProcessMemoryUsed", ctypes.c_size_t),
                ("PeakJobMemoryUsed", ctypes.c_size_t),
            ]

        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        k32.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
        k32.CreateJobObjectW.restype = wintypes.HANDLE
        k32.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
        k32.SetInformationJobObject.restype = wintypes.BOOL
        k32.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
        k32.AssignProcessToJobObject.restype = wintypes.BOOL
        k32.IsProcessInJob.argtypes = [wintypes.HANDLE, wintypes.HANDLE, ctypes.POINTER(wintypes.BOOL)]
        k32.IsProcessInJob.restype = wintypes.BOOL
        k32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        k32.OpenProcess.restype = wintypes.HANDLE
        k32.TerminateProcess.argtypes = [wintypes.HANDLE, wintypes.UINT]
        k32.CloseHandle.argtypes = [wintypes.HANDLE]
        k32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        k32.WaitForSingleObject.restype = wintypes.DWORD

        def make_job(flags):
            j = k32.CreateJobObjectW(None, None)
            info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
            info.BasicLimitInformation.LimitFlags = flags
            self.assertTrue(k32.SetInformationJobObject(j, 9, ctypes.byref(info), ctypes.sizeof(info)))
            return j

        outer = make_job(0x2000)  # KILL_ON_JOB_CLOSE without breakaway
        inner = make_job(0x3000)  # KILL_ON_JOB_CLOSE | SILENT_BREAKAWAY_OK
        repo_root = str(Path(__file__).resolve().parents[1])
        helper_code = (
            "import json, sys; input(); "
            f"sys.path.insert(0, {repo_root!r}); "
            "from desktop_isolation.win32 import IsolatedDesktop; "
            "desk = IsolatedDesktop('CodexAgentTest'); "
            "proc = desk.launch([sys.executable, '-c', 'import time; time.sleep(30)']); "
            "print(json.dumps({'pid': proc.pid, 'method': proc.launch_method}), flush=True); "
            "proc.close(); desk.close()"
        )
        child = subprocess.Popen(
            [sys.executable, "-c", helper_code],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        ch = k32.OpenProcess(0x0100 | 0x0001 | 0x0400 | 0x1000, False, child.pid)
        self.assertTrue(ch)
        try:
            self.assertTrue(k32.AssignProcessToJobObject(outer, ch))
            self.assertTrue(k32.AssignProcessToJobObject(inner, ch))
        finally:
            k32.CloseHandle(ch)
        try:
            child.stdin.write("go\n")
            child.stdin.flush()
            raw = child.stdout.readline().strip()
            err = child.stderr.read()
            child.wait(10)
        finally:
            child.stdin.close()
            child.stdout.close()
            child.stderr.close()
        self.assertEqual(child.returncode, 0, err)
        data = json.loads(raw)
        self.assertEqual(data["method"], "breakaway_parent")
        sh = k32.OpenProcess(0x0001 | 0x1000 | 0x00100000, False, data["pid"])
        self.assertTrue(sh)
        try:
            in_outer = wintypes.BOOL()
            in_inner = wintypes.BOOL()
            k32.IsProcessInJob(sh, outer, ctypes.byref(in_outer))
            k32.IsProcessInJob(sh, inner, ctypes.byref(in_inner))
            self.assertFalse(in_outer.value)
            self.assertFalse(in_inner.value)
            k32.CloseHandle(inner)
            k32.CloseHandle(outer)
            inner = outer = None
            self.assertEqual(k32.WaitForSingleObject(sh, 300), WAIT_TIMEOUT)
        finally:
            k32.TerminateProcess(sh, 0)
            k32.CloseHandle(sh)
            if inner:
                k32.CloseHandle(inner)
            if outer:
                k32.CloseHandle(outer)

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

    def test_launch_clears_inherited_standard_handles(self):
        captured = {}
        fake_k32 = mock.MagicMock()
        fake_k32.CreateFileW.return_value = 777

        def fake_init_attr(buf, count, flags, size_ptr):
            if buf is None:
                size_ptr._obj.value = 64
                return False
            return True

        fake_k32.InitializeProcThreadAttributeList.side_effect = fake_init_attr
        fake_k32.UpdateProcThreadAttribute.return_value = True

        def fake_create_process(*args):
            captured["inherit_handles"] = args[4]
            captured["creation_flags"] = args[5]
            captured["startup_ex"] = args[8]._obj
            args[9]._obj.hProcess = 111
            args[9]._obj.hThread = 222
            args[9]._obj.dwProcessId = 333
            return True

        fake_k32.CreateProcessW.side_effect = fake_create_process
        desk = object.__new__(IsolatedDesktop)
        desk.name = "MulticaGemini"
        desk.handle = 42
        desk._user32 = mock.MagicMock()
        with mock.patch("desktop_isolation.win32.input_desktop_name", return_value="Default"), \
             mock.patch("desktop_isolation.win32._launch_via_parent_process", return_value=None), \
             mock.patch("desktop_isolation.win32._apis", return_value=(mock.MagicMock(), fake_k32)):
            proc = desk.launch(["C:\\app\\Gemini.exe"])
        self.assertEqual(proc.pid, 333)
        create_file_args = fake_k32.CreateFileW.call_args[0]
        self.assertEqual(create_file_args[0], "NUL")
        self.assertTrue(create_file_args[3]._obj.bInheritHandle)
        update_args = fake_k32.UpdateProcThreadAttribute.call_args[0]
        self.assertEqual(update_args[2], PROC_THREAD_ATTRIBUTE_HANDLE_LIST)
        self.assertTrue(captured["inherit_handles"])
        self.assertTrue(captured["creation_flags"] & EXTENDED_STARTUPINFO_PRESENT)
        startup_ex = captured["startup_ex"]
        self.assertEqual(startup_ex.StartupInfo.cb, ctypes.sizeof(StartupInfoEx))
        self.assertTrue(startup_ex.StartupInfo.dwFlags & STARTF_USESTDHANDLES)
        self.assertEqual(startup_ex.StartupInfo.hStdInput, 777)
        self.assertEqual(startup_ex.StartupInfo.hStdOutput, 777)
        self.assertEqual(startup_ex.StartupInfo.hStdError, 777)
        fake_k32.DeleteProcThreadAttributeList.assert_called_once()
        closed_handles = [call[0][0] for call in fake_k32.CloseHandle.call_args_list]
        self.assertIn(777, closed_handles)
        self.assertIn(222, closed_handles)

    def test_launch_prefers_parent_process_before_breakaway(self):
        fake_k32 = mock.MagicMock()
        fake_k32.CreateFileW.return_value = 888
        fake_proc = mock.MagicMock()
        fake_proc.pid = 4567
        fake_proc.launch_method = "breakaway_parent"
        desk = object.__new__(IsolatedDesktop)
        desk.name = "MulticaDoubao"
        desk.handle = 42
        desk._user32 = mock.MagicMock()
        with mock.patch("desktop_isolation.win32.input_desktop_name", return_value="Default"), \
             mock.patch("desktop_isolation.win32._launch_via_parent_process", return_value=fake_proc) as mock_parent, \
             mock.patch("desktop_isolation.win32._apis", return_value=(mock.MagicMock(), fake_k32)):
            proc = desk.launch(["C:\\app\\DoubaoWork.exe"])
        self.assertIs(proc, fake_proc)
        self.assertEqual(proc.launch_method, "breakaway_parent")
        mock_parent.assert_called_once()
        self.assertEqual(mock_parent.call_args.kwargs.get("nul_handle"), 888)
        fake_k32.CreateProcessW.assert_not_called()

    @unittest.skipUnless(_has_interactive_desktop(), "requires an unlocked interactive Windows desktop")
    def test_launched_process_gets_nul_stdio_handles_not_parent_pipes(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            out_path = Path(tmpdir) / "stdio.json"
            probe_code = (
                "import ctypes, json, sys; "
                "k32 = ctypes.WinDLL('kernel32'); "
                "k32.GetStdHandle.argtypes = [ctypes.c_int]; "
                "k32.GetStdHandle.restype = ctypes.c_void_p; "
                "k32.GetFileType.argtypes = [ctypes.c_void_p]; "
                "k32.GetFileType.restype = ctypes.c_uint; "
                "types = {str(n): k32.GetFileType(k32.GetStdHandle(n)) for n in (-10, -11, -12)}; "
                "sys.stdout.write('probe-out\\n'); sys.stdout.flush(); "
                "sys.stderr.write('probe-err\\n'); sys.stderr.flush(); "
                f"open({str(out_path)!r}, 'w', encoding='utf-8').write(json.dumps(types))"
            )
            with IsolatedDesktop("CodexAgentTest") as desktop:
                proc = desktop.launch([sys.executable, "-c", probe_code])
                try:
                    self.assertEqual(proc.wait(20), 0)
                finally:
                    proc.close()
            types = json.loads(out_path.read_text(encoding="utf-8"))
            self.assertEqual(types["-11"], 2)  # FILE_TYPE_CHAR (NUL), not FILE_TYPE_PIPE (3)
            self.assertEqual(types["-12"], 2)


if __name__ == "__main__":
    unittest.main()

