from __future__ import annotations

import argparse
import ctypes
import json
import os
import subprocess
import time
from ctypes import wintypes
from pathlib import Path


DESKTOP_READOBJECTS = 0x0001
DESKTOP_CREATEWINDOW = 0x0002
DESKTOP_CREATEMENU = 0x0004
DESKTOP_ENUMERATE = 0x0040
DESKTOP_WRITEOBJECTS = 0x0080
DESKTOP_ACCESS = (
    DESKTOP_READOBJECTS
    | DESKTOP_CREATEWINDOW
    | DESKTOP_CREATEMENU
    | DESKTOP_ENUMERATE
    | DESKTOP_WRITEOBJECTS
)
DESKTOP_READ_ENUMERATE = DESKTOP_READOBJECTS | DESKTOP_ENUMERATE
CREATE_NO_WINDOW = 0x08000000
CREATE_NEW_PROCESS_GROUP = 0x00000200
CREATE_BREAKAWAY_FROM_JOB = 0x01000000
STARTF_USESTDHANDLES = 0x00000100
EXTENDED_STARTUPINFO_PRESENT = 0x00080000
PROC_THREAD_ATTRIBUTE_PARENT_PROCESS = 0x00020000
PROC_THREAD_ATTRIBUTE_HANDLE_LIST = 0x00020002
PROCESS_CREATE_PROCESS = 0x0080
PROCESS_DUP_HANDLE = 0x0040
DUPLICATE_CLOSE_SOURCE = 0x00000001
DUPLICATE_SAME_ACCESS = 0x00000002
TH32CS_SNAPPROCESS = 0x00000002
GENERIC_READ = 0x80000000
GENERIC_WRITE = 0x40000000
FILE_SHARE_READ = 0x00000001
FILE_SHARE_WRITE = 0x00000002
OPEN_EXISTING = 3
FILE_ATTRIBUTE_NORMAL = 0x80
INVALID_HANDLE_VALUE = wintypes.HANDLE(-1).value
SIZE_T = ctypes.c_size_t
ERROR_ACCESS_DENIED = 5
UOI_NAME = 2
WAIT_OBJECT_0 = 0
WAIT_TIMEOUT = 258
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
PROCESS_TERMINATE = 0x0001
SYNCHRONIZE = 0x00100000


class SecurityAttributes(ctypes.Structure):
    _fields_ = [
        ("nLength", wintypes.DWORD),
        ("lpSecurityDescriptor", ctypes.c_void_p),
        ("bInheritHandle", wintypes.BOOL),
    ]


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


class StartupInfoEx(ctypes.Structure):
    _fields_ = [
        ("StartupInfo", StartupInfo),
        ("lpAttributeList", ctypes.c_void_p),
    ]


class ProcessInformation(ctypes.Structure):
    _fields_ = [
        ("hProcess", wintypes.HANDLE), ("hThread", wintypes.HANDLE),
        ("dwProcessId", wintypes.DWORD), ("dwThreadId", wintypes.DWORD),
    ]


class ProcessEntry32W(ctypes.Structure):
    _fields_ = [
        ("dwSize", wintypes.DWORD),
        ("cntUsage", wintypes.DWORD),
        ("th32ProcessID", wintypes.DWORD),
        ("th32DefaultHeapID", ctypes.c_void_p),
        ("th32ModuleID", wintypes.DWORD),
        ("cntThreads", wintypes.DWORD),
        ("th32ParentProcessID", wintypes.DWORD),
        ("pcPriClassBase", wintypes.LONG),
        ("dwFlags", wintypes.DWORD),
        ("szExeFile", wintypes.WCHAR * 260),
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
    user32.GetShellWindow.argtypes = []
    user32.GetShellWindow.restype = wintypes.HWND
    kernel32.CreateProcessW.argtypes = [wintypes.LPCWSTR, wintypes.LPWSTR, ctypes.c_void_p, ctypes.c_void_p, wintypes.BOOL, wintypes.DWORD, ctypes.c_void_p, wintypes.LPCWSTR, ctypes.POINTER(StartupInfoEx), ctypes.POINTER(ProcessInformation)]
    kernel32.CreateProcessW.restype = wintypes.BOOL
    kernel32.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.POINTER(SecurityAttributes), wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
    kernel32.CreateFileW.restype = wintypes.HANDLE
    kernel32.InitializeProcThreadAttributeList.argtypes = [ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD, ctypes.POINTER(SIZE_T)]
    kernel32.InitializeProcThreadAttributeList.restype = wintypes.BOOL
    kernel32.UpdateProcThreadAttribute.argtypes = [ctypes.c_void_p, wintypes.DWORD, SIZE_T, ctypes.c_void_p, SIZE_T, ctypes.c_void_p, ctypes.c_void_p]
    kernel32.UpdateProcThreadAttribute.restype = wintypes.BOOL
    kernel32.DeleteProcThreadAttributeList.argtypes = [ctypes.c_void_p]
    kernel32.DeleteProcThreadAttributeList.restype = None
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
    kernel32.GetCurrentProcess.argtypes = []
    kernel32.GetCurrentProcess.restype = wintypes.HANDLE
    kernel32.DuplicateHandle.argtypes = [
        wintypes.HANDLE, wintypes.HANDLE, wintypes.HANDLE,
        ctypes.POINTER(wintypes.HANDLE), wintypes.DWORD, wintypes.BOOL, wintypes.DWORD,
    ]
    kernel32.DuplicateHandle.restype = wintypes.BOOL
    kernel32.GetCurrentProcessId.argtypes = []
    kernel32.GetCurrentProcessId.restype = wintypes.DWORD
    kernel32.ProcessIdToSessionId.argtypes = [wintypes.DWORD, ctypes.POINTER(wintypes.DWORD)]
    kernel32.ProcessIdToSessionId.restype = wintypes.BOOL
    kernel32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
    kernel32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    kernel32.Process32FirstW.argtypes = [wintypes.HANDLE, ctypes.POINTER(ProcessEntry32W)]
    kernel32.Process32FirstW.restype = wintypes.BOOL
    kernel32.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.POINTER(ProcessEntry32W)]
    kernel32.Process32NextW.restype = wintypes.BOOL
    return user32, kernel32


def _find_shell_parent_pid(user32, kernel32):
    """Find same-session explorer.exe PID to inherit its jobless parent context."""
    hwnd = user32.GetShellWindow()
    if hwnd:
        pid = wintypes.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        if pid.value:
            return int(pid.value)
    my_session = wintypes.DWORD()
    if not kernel32.ProcessIdToSessionId(kernel32.GetCurrentProcessId(), ctypes.byref(my_session)):
        return 0
    snap = kernel32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    if not snap or snap == INVALID_HANDLE_VALUE:
        return 0
    try:
        entry = ProcessEntry32W()
        entry.dwSize = ctypes.sizeof(ProcessEntry32W)
        ok = kernel32.Process32FirstW(snap, ctypes.byref(entry))
        while ok:
            if str(entry.szExeFile).casefold() == "explorer.exe":
                sess = wintypes.DWORD()
                if kernel32.ProcessIdToSessionId(entry.th32ProcessID, ctypes.byref(sess)) and sess.value == my_session.value:
                    return int(entry.th32ProcessID)
            ok = kernel32.Process32NextW(snap, ctypes.byref(entry))
    finally:
        kernel32.CloseHandle(snap)
    return 0


def _launch_via_parent_process(user32, kernel32, command, workdir, desktop_name, nul_handle=None, process_factory=None):
    """Spawn on the isolated desktop under explorer.exe so nested KILL_ON_JOB_CLOSE jobs never kill the app."""
    parent_pid = _find_shell_parent_pid(user32, kernel32)
    if not parent_pid:
        return None
    can_dup = True
    parent_handle = kernel32.OpenProcess(PROCESS_CREATE_PROCESS | PROCESS_DUP_HANDLE, False, parent_pid)
    if not parent_handle:
        can_dup = False
        parent_handle = kernel32.OpenProcess(PROCESS_CREATE_PROCESS, False, parent_pid)
    if not parent_handle:
        return None
    attr_buf = None
    attr_initialized = False
    remote_nul = wintypes.HANDLE()
    has_remote_nul = False
    handle_list = None
    info = ProcessInformation()
    try:
        if nul_handle and can_dup:
            cur_proc = kernel32.GetCurrentProcess()
            if kernel32.DuplicateHandle(
                cur_proc, nul_handle, parent_handle, ctypes.byref(remote_nul),
                0, True, DUPLICATE_SAME_ACCESS,
            ) and remote_nul.value:
                has_remote_nul = True
        attr_count = 2 if has_remote_nul else 1
        attr_size = SIZE_T(0)
        kernel32.InitializeProcThreadAttributeList(None, attr_count, 0, ctypes.byref(attr_size))
        if attr_size.value == 0:
            return None
        attr_buf = ctypes.create_string_buffer(attr_size.value)
        if not kernel32.InitializeProcThreadAttributeList(attr_buf, attr_count, 0, ctypes.byref(attr_size)):
            return None
        attr_initialized = True
        parent_val = wintypes.HANDLE(parent_handle)
        if not kernel32.UpdateProcThreadAttribute(
            attr_buf,
            0,
            PROC_THREAD_ATTRIBUTE_PARENT_PROCESS,
            ctypes.byref(parent_val),
            ctypes.sizeof(parent_val),
            None,
            None,
        ):
            return None
        startup_ex = StartupInfoEx()
        startup_ex.StartupInfo.cb = ctypes.sizeof(StartupInfoEx)
        startup_ex.StartupInfo.lpDesktop = "WinSta0\\" + desktop_name
        inherit_handles = False
        if has_remote_nul:
            handle_list = (wintypes.HANDLE * 1)(remote_nul.value)
            if not kernel32.UpdateProcThreadAttribute(
                attr_buf,
                0,
                PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                handle_list,
                ctypes.sizeof(handle_list),
                None,
                None,
            ):
                return None
            startup_ex.StartupInfo.dwFlags = STARTF_USESTDHANDLES
            startup_ex.StartupInfo.hStdInput = remote_nul.value
            startup_ex.StartupInfo.hStdOutput = remote_nul.value
            startup_ex.StartupInfo.hStdError = remote_nul.value
            inherit_handles = True
        startup_ex.lpAttributeList = ctypes.cast(attr_buf, ctypes.c_void_p)
        line = ctypes.create_unicode_buffer(subprocess.list2cmdline(command))
        flags = CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP | EXTENDED_STARTUPINFO_PRESENT
        if not kernel32.CreateProcessW(
            command[0], line, None, None, inherit_handles, flags, None, workdir,
            ctypes.byref(startup_ex), ctypes.byref(info),
        ):
            return None
        kernel32.CloseHandle(info.hThread)
        if process_factory is not None:
            return process_factory(info.hProcess, info.dwProcessId, "breakaway_parent")
        return IsolatedProcess(kernel32, info.hProcess, info.dwProcessId, launch_method="breakaway_parent")
    finally:
        if has_remote_nul:
            kernel32.DuplicateHandle(parent_handle, remote_nul.value, None, None, 0, False, DUPLICATE_CLOSE_SOURCE)
        if attr_initialized:
            kernel32.DeleteProcThreadAttributeList(attr_buf)
        kernel32.CloseHandle(parent_handle)


def _object_name(user32, handle):
    buffer = ctypes.create_unicode_buffer(256)
    needed = wintypes.DWORD()
    if not user32.GetUserObjectInformationW(handle, UOI_NAME, buffer, ctypes.sizeof(buffer), ctypes.byref(needed)):
        raise ctypes.WinError(ctypes.get_last_error())
    return buffer.value


def input_desktop_name(user32=None):
    if user32 is None:
        user32, _ = _apis()
    handle = user32.OpenInputDesktop(0, False, DESKTOP_READOBJECTS)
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


def launch_on_desktop(
    user32,
    kernel32,
    desktop_name,
    command,
    cwd=None,
    *,
    breakaway=True,
    check_input_desktop=None,
    launch_via_parent=None,
    process_factory=None,
):
    """Launch a command on a non-input Win32 desktop with NUL handles and optional job breakaway."""
    get_input = check_input_desktop or (lambda: input_desktop_name(user32))
    if get_input() == desktop_name:
        raise RuntimeError("Refusing to launch on the visible input desktop.")
    if not isinstance(command, (list, tuple)) or not command:
        raise ValueError("Command must contain an executable and optional arguments.")
    command = [str(item) for item in command]
    sa = SecurityAttributes()
    sa.nLength = ctypes.sizeof(sa)
    sa.lpSecurityDescriptor = None
    sa.bInheritHandle = True
    nul_handle = kernel32.CreateFileW(
        "NUL",
        GENERIC_READ | GENERIC_WRITE,
        FILE_SHARE_READ | FILE_SHARE_WRITE,
        ctypes.byref(sa),
        OPEN_EXISTING,
        FILE_ATTRIBUTE_NORMAL,
        None,
    )
    if not nul_handle or nul_handle == INVALID_HANDLE_VALUE:
        raise ctypes.WinError(ctypes.get_last_error())
    attr_buf = None
    attr_initialized = False
    handle_list = None
    info = ProcessInformation()
    workdir = str(Path(cwd).resolve()) if cwd else None
    launch_method = "breakaway" if breakaway else "isolated"
    parent_launcher = launch_via_parent or (
        lambda cmd, wd, dn, nul_handle=None: _launch_via_parent_process(
            user32, kernel32, cmd, wd, dn, nul_handle=nul_handle, process_factory=process_factory
        )
    )
    try:
        if breakaway:
            # Prefer reparenting under same-session explorer.exe FIRST: under nested
            # Windows Job Objects (outer KILL_ON_JOB_CLOSE without breakaway + inner
            # SILENT_BREAKAWAY_OK), CREATE_BREAKAWAY_FROM_JOB succeeds while leaving
            # the child trapped in the outer job.
            parent_proc = parent_launcher(command, workdir, desktop_name, nul_handle=nul_handle)
            if parent_proc is not None:
                return parent_proc
        attr_size = SIZE_T(0)
        kernel32.InitializeProcThreadAttributeList(None, 1, 0, ctypes.byref(attr_size))
        if attr_size.value == 0:
            raise ctypes.WinError(ctypes.get_last_error())
        attr_buf = ctypes.create_string_buffer(attr_size.value)
        if not kernel32.InitializeProcThreadAttributeList(attr_buf, 1, 0, ctypes.byref(attr_size)):
            raise ctypes.WinError(ctypes.get_last_error())
        attr_initialized = True
        handle_list = (wintypes.HANDLE * 1)(nul_handle)
        if not kernel32.UpdateProcThreadAttribute(
            attr_buf,
            0,
            PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
            handle_list,
            ctypes.sizeof(handle_list),
            None,
            None,
        ):
            raise ctypes.WinError(ctypes.get_last_error())
        startup_ex = StartupInfoEx()
        startup_ex.StartupInfo.cb = ctypes.sizeof(StartupInfoEx)
        startup_ex.StartupInfo.lpDesktop = "WinSta0\\" + desktop_name
        startup_ex.StartupInfo.dwFlags = STARTF_USESTDHANDLES
        startup_ex.StartupInfo.hStdInput = nul_handle
        startup_ex.StartupInfo.hStdOutput = nul_handle
        startup_ex.StartupInfo.hStdError = nul_handle
        startup_ex.lpAttributeList = ctypes.cast(attr_buf, ctypes.c_void_p)
        line = ctypes.create_unicode_buffer(subprocess.list2cmdline(command))
        flags = (CREATE_NO_WINDOW | CREATE_BREAKAWAY_FROM_JOB) if breakaway else CREATE_NO_WINDOW
        flags |= EXTENDED_STARTUPINFO_PRESENT
        if not kernel32.CreateProcessW(command[0], line, None, None, True, flags, None, workdir, ctypes.byref(startup_ex), ctypes.byref(info)):
            err = ctypes.get_last_error()
            if not (breakaway and err == ERROR_ACCESS_DENIED):
                raise ctypes.WinError(err)
            # Parent Job Object forbids breakaway (e.g. Multica daemon per-task job with
            # KILL_ON_JOB_CLOSE). Reparent under same-session explorer.exe so the isolated app
            # survives when this task exits, while still binding strictly to desktop_name.
            if get_input() == desktop_name:
                raise RuntimeError("Refusing to launch on the visible input desktop.")
            parent_proc = parent_launcher(command, workdir, desktop_name)
            if parent_proc is not None:
                return parent_proc
            retry_flags = CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP | EXTENDED_STARTUPINFO_PRESENT
            line = ctypes.create_unicode_buffer(subprocess.list2cmdline(command))
            if not kernel32.CreateProcessW(command[0], line, None, None, True, retry_flags, None, workdir, ctypes.byref(startup_ex), ctypes.byref(info)):
                raise ctypes.WinError(ctypes.get_last_error())
            launch_method = "isolated_no_breakaway"
    finally:
        if attr_initialized:
            kernel32.DeleteProcThreadAttributeList(attr_buf)
        kernel32.CloseHandle(nul_handle)
    kernel32.CloseHandle(info.hThread)
    if process_factory is not None:
        return process_factory(info.hProcess, info.dwProcessId, launch_method)
    return IsolatedProcess(kernel32, info.hProcess, info.dwProcessId, launch_method=launch_method)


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
        if not self.handle:
            raise RuntimeError("Refusing to launch on the visible input desktop.")
        _, kernel32 = _apis()
        return launch_on_desktop(
            self._user32,
            kernel32,
            self.name,
            command,
            cwd,
            breakaway=True,
            check_input_desktop=input_desktop_name,
            launch_via_parent=lambda cmd, wd, dn, nul_handle=None: _launch_via_parent_process(
                self._user32, kernel32, cmd, wd, dn, nul_handle=nul_handle
            ),
        )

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



