"""Launch local workers on an invisible Win32 desktop without switching input desktops.

Delegates Win32 constants, structs, API bindings, parent-reparented breakaway,
and isolated-desktop process creation to the shared `desktop_isolation.win32` module.
"""

import ctypes
from ctypes import wintypes
from pathlib import Path
import sys

_REPO_ROOT = str(Path(__file__).resolve().parents[4])
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)

from desktop_isolation import win32  # noqa: E402
from desktop_isolation.win32 import (  # noqa: E402, F401
    CREATE_BREAKAWAY_FROM_JOB,
    CREATE_NEW_PROCESS_GROUP,
    CREATE_NO_WINDOW,
    DESKTOP_ACCESS,
    DESKTOP_CREATEMENU,
    DESKTOP_CREATEWINDOW,
    DESKTOP_ENUMERATE,
    DESKTOP_READOBJECTS,
    DESKTOP_WRITEOBJECTS,
    DUPLICATE_CLOSE_SOURCE,
    DUPLICATE_SAME_ACCESS,
    ERROR_ACCESS_DENIED,
    EXTENDED_STARTUPINFO_PRESENT,
    FILE_ATTRIBUTE_NORMAL,
    FILE_SHARE_READ,
    FILE_SHARE_WRITE,
    GENERIC_READ,
    GENERIC_WRITE,
    INVALID_HANDLE_VALUE,
    OPEN_EXISTING,
    PROCESS_CREATE_PROCESS,
    PROCESS_DUP_HANDLE,
    PROCESS_QUERY_LIMITED_INFORMATION,
    PROCESS_TERMINATE,
    PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
    PROC_THREAD_ATTRIBUTE_PARENT_PROCESS,
    SIZE_T,
    STARTF_USESTDHANDLES,
    SYNCHRONIZE,
    TH32CS_SNAPPROCESS,
    UOI_NAME,
    WAIT_OBJECT_0,
    WAIT_TIMEOUT,
    ProcessEntry32W,
    ProcessInformation,
    SecurityAttributes,
    StartupInfo,
    StartupInfoEx,
)

DESKTOP_NAME = "MulticaGemini"
user32, kernel32 = win32._apis()
WindowCallback = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)


def _find_shell_parent_pid():
    return win32._find_shell_parent_pid(user32, kernel32)


def _launch_via_parent_process(command, cwd, desktop_name, nul_handle=None):
    return win32._launch_via_parent_process(
        user32,
        kernel32,
        command,
        str(Path(cwd).resolve()) if cwd else None,
        desktop_name,
        nul_handle=nul_handle,
        process_factory=lambda handle, pid, _method: IsolatedProcess(handle, pid),
    )


def object_name(handle):
    return win32._object_name(user32, handle)


def input_desktop_name():
    return win32.input_desktop_name(user32)


def gemini_windows(desktop_name):
    handle = user32.OpenDesktopW(desktop_name, 0, False, DESKTOP_READOBJECTS | DESKTOP_ENUMERATE)
    if not handle:
        if ctypes.get_last_error() in (2, 6, 87):
            return []
        raise ctypes.WinError(ctypes.get_last_error())
    windows = []

    @WindowCallback
    def inspect(window, unused):
        text = ctypes.create_unicode_buffer(256)
        user32.GetWindowTextW(window, text, len(text))
        if text.value != "Gemini":
            return True
        pid = wintypes.DWORD()
        user32.GetWindowThreadProcessId(window, ctypes.byref(pid))
        process = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid.value)
        if process:
            try:
                path = ctypes.create_unicode_buffer(32768)
                size = wintypes.DWORD(len(path))
                if kernel32.QueryFullProcessImageNameW(process, 0, path, ctypes.byref(size)):
                    if Path(path.value).name.casefold() == "gemini.exe":
                        windows.append({"pid": pid.value, "window": int(window)})
            finally:
                kernel32.CloseHandle(process)
        return True

    try:
        user32.EnumDesktopWindows(handle, inspect, 0)
        return windows
    finally:
        user32.CloseDesktop(handle)


def terminate_isolated_gemini(expected_pid):
    """Terminate only an explicitly selected Gemini process on the hidden desktop."""
    windows = gemini_windows(DESKTOP_NAME)
    if len(windows) != 1 or windows[0]["pid"] != expected_pid or gemini_windows("Default"):
        raise RuntimeError("The isolated Gemini process changed; refusing termination.")
    process = kernel32.OpenProcess(PROCESS_TERMINATE | SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION,
                                    False, expected_pid)
    if not process:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        if not kernel32.TerminateProcess(process, 1):
            raise ctypes.WinError(ctypes.get_last_error())
        if kernel32.WaitForSingleObject(process, 5000) != WAIT_OBJECT_0:
            raise RuntimeError("The selected Gemini process did not stop within five seconds.")
    finally:
        kernel32.CloseHandle(process)


class IsolatedDesktop:
    def __init__(self, name=DESKTOP_NAME):
        if not name.startswith("MulticaGemini"):
            raise ValueError("Invalid isolated desktop name.")
        self.name = name
        self.handle = user32.OpenDesktopW(name, 0, False, DESKTOP_ACCESS)
        if not self.handle:
            self.handle = user32.CreateDesktopW(name, None, None, 0, DESKTOP_ACCESS, None)
        if not self.handle:
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            if object_name(self.handle) != name or input_desktop_name() == name:
                raise RuntimeError("The isolated desktop does not pass the no-input-desktop check.")
        except Exception:
            self.close()
            raise

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, traceback):
        self.close()

    def close(self):
        if self.handle:
            user32.CloseDesktop(self.handle)
            self.handle = None

    def launch(self, command, cwd, breakaway=False):
        if not self.handle:
            raise RuntimeError("Refusing to launch on the visible input desktop.")
        return win32.launch_on_desktop(
            user32,
            kernel32,
            self.name,
            command,
            cwd,
            breakaway=breakaway,
            check_input_desktop=lambda: input_desktop_name(),
            launch_via_parent=lambda cmd, wd, dn, nul_handle=None: _launch_via_parent_process(
                cmd, wd, dn, nul_handle=nul_handle
            ),
            process_factory=lambda handle, pid, _method: IsolatedProcess(handle, pid),
        )


class IsolatedProcess:
    def __init__(self, handle, pid):
        self.handle = handle
        self.pid = pid

    def is_alive(self):
        return bool(self.handle) and kernel32.WaitForSingleObject(self.handle, 0) == WAIT_TIMEOUT

    def wait(self, timeout):
        result = kernel32.WaitForSingleObject(self.handle, int(timeout * 1000))
        if result == WAIT_TIMEOUT:
            raise TimeoutError("Isolated worker timed out.")
        if result != WAIT_OBJECT_0:
            raise ctypes.WinError(ctypes.get_last_error())
        code = wintypes.DWORD()
        if not kernel32.GetExitCodeProcess(self.handle, ctypes.byref(code)):
            raise ctypes.WinError(ctypes.get_last_error())
        return code.value

    def terminate(self):
        kernel32.TerminateProcess(self.handle, 1)

    def close(self):
        if self.handle:
            kernel32.CloseHandle(self.handle)
            self.handle = None
