from __future__ import annotations

import argparse
import ctypes
import json
import os
import subprocess
import time
from ctypes import wintypes
from pathlib import Path


DESKTOP_ACCESS = 0x0001 | 0x0002 | 0x0004 | 0x0040 | 0x0080
DESKTOP_READ_ENUMERATE = 0x0001 | 0x0040
CREATE_NO_WINDOW = 0x08000000
CREATE_NEW_PROCESS_GROUP = 0x00000200
CREATE_BREAKAWAY_FROM_JOB = 0x01000000
ERROR_ACCESS_DENIED = 5
UOI_NAME = 2
WAIT_OBJECT_0 = 0
WAIT_TIMEOUT = 258
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
PROCESS_TERMINATE = 0x0001
SYNCHRONIZE = 0x00100000


class StartupInfo(ctypes.Structure):
    _fields_ = [
        ("cb", wintypes.DWORD), ("lpReserved", wintypes.LPWSTR),
        ("lpDesktop", wintypes.LPWSTR), ("lpTitle", wintypes.LPWSTR),
        ("dwX", wintypes.DWORD), ("dwY", wintypes.DWORD),
        ("dwXSize", wintypes.DWORD), ("dwYSize", wintypes.DWORD),
        ("dwXCountChars", wintypes.DWORD), ("dwYCountChars", wintypes.DWORD),
        ("dwFillAttribute", wintypes.DWORD), ("dwFlags", wintypes.DWORD),
        ("wShowWindow", wintypes.WORD), ("cbReserved2", wintypes.WORD),
        ("lpReserved2", ctypes.c_void_p), ("hStdInput", wintypes.HANDLE),
        ("hStdOutput", wintypes.HANDLE), ("hStdError", wintypes.HANDLE),
    ]


class ProcessInformation(ctypes.Structure):
    _fields_ = [
        ("hProcess", wintypes.HANDLE), ("hThread", wintypes.HANDLE),
        ("dwProcessId", wintypes.DWORD), ("dwThreadId", wintypes.DWORD),
    ]


def _apis():
    if os.name != "nt":
        raise OSError("Win32 desktop isolation is available only on Windows.")
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    user32.OpenDesktopW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    user32.OpenDesktopW.restype = wintypes.HANDLE
    user32.CreateDesktopW.argtypes = [wintypes.LPCWSTR, wintypes.LPCWSTR, ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p]
    user32.CreateDesktopW.restype = wintypes.HANDLE
    user32.CloseDesktop.argtypes = [wintypes.HANDLE]
    user32.CloseDesktop.restype = wintypes.BOOL
    user32.OpenInputDesktop.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    user32.OpenInputDesktop.restype = wintypes.HANDLE
    user32.GetUserObjectInformationW.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD)]
    user32.GetUserObjectInformationW.restype = wintypes.BOOL
    user32.EnumDesktopWindows.argtypes = [wintypes.HANDLE, ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM), wintypes.LPARAM]
    user32.EnumDesktopWindows.restype = wintypes.BOOL
    user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
    user32.GetWindowTextW.restype = ctypes.c_int
    user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
    user32.GetWindowThreadProcessId.restype = wintypes.DWORD
    kernel32.CreateProcessW.argtypes = [wintypes.LPCWSTR, wintypes.LPWSTR, ctypes.c_void_p, ctypes.c_void_p, wintypes.BOOL, wintypes.DWORD, ctypes.c_void_p, wintypes.LPCWSTR, ctypes.POINTER(StartupInfo), ctypes.POINTER(ProcessInformation)]
    kernel32.CreateProcessW.restype = wintypes.BOOL
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel32.CloseHandle.restype = wintypes.BOOL
    kernel32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    kernel32.WaitForSingleObject.restype = wintypes.DWORD
    kernel32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
    kernel32.GetExitCodeProcess.restype = wintypes.BOOL
    kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.TerminateProcess.argtypes = [wintypes.HANDLE, wintypes.UINT]
    kernel32.TerminateProcess.restype = wintypes.BOOL
    kernel32.QueryFullProcessImageNameW.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD)]
    kernel32.QueryFullProcessImageNameW.restype = wintypes.BOOL
    return user32, kernel32


def _object_name(user32, handle):
    buffer = ctypes.create_unicode_buffer(256)
    needed = wintypes.DWORD()
    if not user32.GetUserObjectInformationW(handle, UOI_NAME, buffer, ctypes.sizeof(buffer), ctypes.byref(needed)):
        raise ctypes.WinError(ctypes.get_last_error())
    return buffer.value


def input_desktop_name():
    user32, _ = _apis()
    handle = user32.OpenInputDesktop(0, False, 0x0001)
    if not handle:
        err = ctypes.get_last_error()
        # A user-owned isolated desktop would always be readable if it were the
        # active input desktop. ERROR_ACCESS_DENIED indicates a secure SYSTEM
        # desktop (e.g. Winlogon lock screen or UAC prompt), never our hidden desktop.
        if err == ERROR_ACCESS_DENIED:
            return "<locked>"
        raise ctypes.WinError(err)
    try:
        return _object_name(user32, handle)
    finally:
        user32.CloseDesktop(handle)


def _process_image(kernel32, pid):
    process = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not process:
        return ""
    try:
        buffer = ctypes.create_unicode_buffer(32768)
        size = wintypes.DWORD(len(buffer))
        if not kernel32.QueryFullProcessImageNameW(process, 0, buffer, ctypes.byref(size)):
            return ""
        return buffer.value
    finally:
        kernel32.CloseHandle(process)


def inspect_desktop_windows(desktop_name):
    user32, kernel32 = _apis()
    handle = user32.OpenDesktopW(desktop_name, 0, False, DESKTOP_READ_ENUMERATE)
    if not handle:
        raise ctypes.WinError(ctypes.get_last_error())
    windows = []
    callback_type = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

    @callback_type
    def collect(window, _):
        title = ctypes.create_unicode_buffer(512)
        user32.GetWindowTextW(window, title, len(title))
        pid = wintypes.DWORD()
        user32.GetWindowThreadProcessId(window, ctypes.byref(pid))
        if pid.value:
            windows.append({"pid": pid.value, "title": title.value, "executable": _process_image(kernel32, pid.value)})
        return True

    try:
        ctypes.set_last_error(0)
        if not user32.EnumDesktopWindows(handle, collect, 0):
            error = ctypes.get_last_error()
            if error:
                raise ctypes.WinError(error)
        return windows
    finally:
        user32.CloseDesktop(handle)


class IsolatedDesktop:
    """Launch and inspect processes on a named, non-input Win32 desktop."""

    def __init__(self, name):
        if not isinstance(name, str) or not name or "\\" in name or "/" in name or name.casefold() == "default":
            raise ValueError("Desktop name must be a simple non-default name.")
        self.name = name
        user32, _ = _apis()
        self._user32 = user32
        self.handle = user32.OpenDesktopW(name, 0, False, DESKTOP_ACCESS)
        if not self.handle:
            self.handle = user32.CreateDesktopW(name, None, None, 0, DESKTOP_ACCESS, None)
        if not self.handle:
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            if _object_name(user32, self.handle) != name or input_desktop_name() == name:
                raise RuntimeError("The requested desktop is the active input desktop.")
        except Exception:
            self.close()
            raise

    def launch(self, command, cwd=None):
        if not self.handle or input_desktop_name() == self.name:
            raise RuntimeError("Refusing to launch on the visible input desktop.")
        if not isinstance(command, (list, tuple)) or not command:
            raise ValueError("Command must contain an executable and optional arguments.")
        command = [str(item) for item in command]
        startup = StartupInfo()
        startup.cb = ctypes.sizeof(startup)
        startup.lpDesktop = "WinSta0\\" + self.name
        info = ProcessInformation()
        line = ctypes.create_unicode_buffer(subprocess.list2cmdline(command))
        workdir = str(Path(cwd).resolve()) if cwd else None
        _, kernel32 = _apis()
        flags = CREATE_NO_WINDOW | CREATE_BREAKAWAY_FROM_JOB
        launch_method = "breakaway"
        if not kernel32.CreateProcessW(command[0], line, None, None, False, flags, None, workdir, ctypes.byref(startup), ctypes.byref(info)):
            err = ctypes.get_last_error()
            if err != ERROR_ACCESS_DENIED:
                raise ctypes.WinError(err)
            # Parent Job Object may forbid breakaway; retry strictly on the SAME isolated desktop.
            if input_desktop_name() == self.name:
                raise RuntimeError("Refusing to launch on the visible input desktop.")
            retry_flags = CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP
            line = ctypes.create_unicode_buffer(subprocess.list2cmdline(command))
            if not kernel32.CreateProcessW(command[0], line, None, None, False, retry_flags, None, workdir, ctypes.byref(startup), ctypes.byref(info)):
                raise ctypes.WinError(ctypes.get_last_error())
            launch_method = "isolated_no_breakaway"
        kernel32.CloseHandle(info.hThread)
        return IsolatedProcess(kernel32, info.hProcess, info.dwProcessId, launch_method=launch_method)

    def inspect(self):
        if not self.handle:
            raise RuntimeError("Desktop handle is closed.")
        _, kernel32 = _apis()
        windows = []
        callback_type = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

        @callback_type
        def collect(window, _):
            title = ctypes.create_unicode_buffer(512)
            self._user32.GetWindowTextW(window, title, len(title))
            pid = wintypes.DWORD()
            self._user32.GetWindowThreadProcessId(window, ctypes.byref(pid))
            if pid.value:
                windows.append({"pid": pid.value, "title": title.value, "executable": _process_image(kernel32, pid.value)})
            return True

        ctypes.set_last_error(0)
        if not self._user32.EnumDesktopWindows(self.handle, collect, 0):
            error = ctypes.get_last_error()
            if error:
                raise ctypes.WinError(error)
        return windows

    def close(self):
        if self.handle:
            self._user32.CloseDesktop(self.handle)
            self.handle = None

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()


class IsolatedProcess:
    def __init__(self, kernel32, handle, pid, launch_method="breakaway"):
        self._kernel32 = kernel32
        self.handle = handle
        self.pid = pid
        self.launch_method = launch_method

    def wait(self, timeout=None):
        milliseconds = 0xFFFFFFFF if timeout is None else max(0, int(timeout * 1000))
        result = self._kernel32.WaitForSingleObject(self.handle, milliseconds)
        if result == WAIT_TIMEOUT:
            raise TimeoutError("Isolated process did not exit before the timeout.")
        if result != WAIT_OBJECT_0:
            raise ctypes.WinError(ctypes.get_last_error())
        code = wintypes.DWORD()
        if not self._kernel32.GetExitCodeProcess(self.handle, ctypes.byref(code)):
            raise ctypes.WinError(ctypes.get_last_error())
        return code.value

    def close(self):
        if self.handle:
            self._kernel32.CloseHandle(self.handle)
            self.handle = None

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()


def _matching_pids(windows, executable_names):
    seen = set()
    pids = []
    for win in windows:
        exe = win.get("executable") or ""
        pid = win.get("pid")
        if not pid or pid in seen:
            continue
        if Path(exe).name.casefold() in executable_names:
            seen.add(pid)
            pids.append(pid)
    return pids


def terminate_isolated_processes(desktop_name, executable_names, wait_ms=5000):
    """Terminate matching processes only on an isolated non-input Win32 desktop."""
    targets = {name.strip().casefold() for name in executable_names if str(name).strip()}
    if not targets:
        raise ValueError("At least one executable basename is required.")
    with IsolatedDesktop(desktop_name) as desktop:
        default_pids = _matching_pids(inspect_desktop_windows("Default"), targets)
        if default_pids:
            return {
                "status": "refused",
                "reason": "main_desktop_conflict",
                "desktop": desktop_name,
                "terminated_pids": [],
                "failed_pids": [],
                "default_pids": default_pids,
            }
        isolated_pids = _matching_pids(desktop.inspect(), targets)
        if not isolated_pids:
            return {
                "status": "not_running",
                "desktop": desktop_name,
                "terminated_pids": [],
                "failed_pids": [],
                "default_pids": [],
            }
        _, kernel32 = _apis()
        terminated = []
        failed = []
        for pid in isolated_pids:
            handle = kernel32.OpenProcess(PROCESS_TERMINATE | SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
            if not handle:
                failed.append({"pid": pid, "reason": "open_failed"})
                continue
            try:
                image_name = Path(_process_image(kernel32, pid)).name.casefold()
                if image_name not in targets:
                    failed.append({"pid": pid, "reason": "executable_mismatch"})
                    continue
                if not kernel32.TerminateProcess(handle, 1):
                    failed.append({"pid": pid, "reason": "terminate_failed"})
                    continue
                if kernel32.WaitForSingleObject(handle, wait_ms) != WAIT_OBJECT_0:
                    failed.append({"pid": pid, "reason": "wait_timeout"})
                    continue
                terminated.append(pid)
            finally:
                kernel32.CloseHandle(handle)
        return {
            "status": "terminated" if terminated and not failed else ("partial" if terminated else "failed"),
            "desktop": desktop_name,
            "terminated_pids": terminated,
            "failed_pids": failed,
            "default_pids": [],
        }


def wait_for_desktop_attach(desktop, process, hold_ms=5000, poll_ms=100):
    """Hold the isolated desktop handle open until the child attaches or exits early.

    Win32 destroys a newly created desktop object when the last handle closes.
    Chromium/Electron launchers can fail DLL initialization (e.g. error 0x54F)
    if CloseDesktop() runs before the child process loads user32.dll and opens
    its own desktop reference.
    """
    _, kernel32 = _apis()
    deadline = time.monotonic() + max(0, hold_ms) / 1000.0
    while True:
        try:
            if desktop.inspect():
                return {"attached": True, "exited_early": False, "exit_code": None}
        except OSError:
            pass
        remaining_ms = int((deadline - time.monotonic()) * 1000)
        wait_ms = max(0, min(poll_ms, remaining_ms))
        res = kernel32.WaitForSingleObject(process.handle, wait_ms)
        if res == WAIT_OBJECT_0:
            code = wintypes.DWORD()
            exit_code = int(code.value) if kernel32.GetExitCodeProcess(process.handle, ctypes.byref(code)) else -1
            return {"attached": False, "exited_early": True, "exit_code": exit_code}
        if time.monotonic() >= deadline:
            return {"attached": False, "exited_early": False, "exit_code": None}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--desktop", required=True)
    parser.add_argument("--cwd")
    parser.add_argument("--command-json")
    parser.add_argument("--hold-ms", type=int, default=5000, help="Hold isolated desktop open up to N ms until child attaches (0 disables).")
    parser.add_argument("--inspect", action="store_true")
    parser.add_argument("--inspect-default", action="store_true")
    parser.add_argument("--terminate-isolated", action="store_true")
    parser.add_argument("--executable", help="Comma-separated executable basenames for --terminate-isolated.")
    args = parser.parse_args()
    if args.terminate_isolated:
        if not args.executable:
            parser.error("--executable is required when --terminate-isolated is passed.")
        names = [part.strip() for part in args.executable.split(",") if part.strip()]
        result = terminate_isolated_processes(args.desktop, names)
    elif args.inspect:
        with IsolatedDesktop(args.desktop) as desktop:
            result = {"desktop": args.desktop, "input_desktop": input_desktop_name(), "windows": desktop.inspect()}
            if args.inspect_default:
                result["default_windows"] = inspect_desktop_windows("Default")
    elif args.inspect_default:
        result = {"desktop": "Default", "input_desktop": input_desktop_name(), "windows": inspect_desktop_windows("Default")}
    else:
        if not args.command_json:
            parser.error("--command-json is required unless --inspect or --inspect-default is passed.")
        with IsolatedDesktop(args.desktop) as desktop:
            command = json.loads(args.command_json)
            cwd = args.cwd
            if not cwd and command and Path(str(command[0])).is_file():
                cwd = str(Path(str(command[0])).resolve().parent)
            process = desktop.launch(command, cwd)
            attach = wait_for_desktop_attach(desktop, process, hold_ms=args.hold_ms) if args.hold_ms > 0 else {"attached": False, "exited_early": False, "exit_code": None}
            result = {
                "pid": process.pid,
                "desktop": args.desktop,
                "input_desktop": input_desktop_name(),
                "launch_method": process.launch_method,
                "attached": attach["attached"],
            }
            if attach["exited_early"]:
                result["exited_early"] = True
                result["exit_code"] = attach["exit_code"]
            process.close()
    print(json.dumps(result, ensure_ascii=True))


if __name__ == "__main__":
    main()



