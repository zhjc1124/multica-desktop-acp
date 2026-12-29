"""Launch local workers on an invisible Win32 desktop without switching input desktops."""

import ctypes
from ctypes import wintypes
from pathlib import Path
import subprocess


DESKTOP_NAME = "MulticaGemini"
DESKTOP_READOBJECTS = 0x0001
DESKTOP_CREATEWINDOW = 0x0002
DESKTOP_CREATEMENU = 0x0004
DESKTOP_ENUMERATE = 0x0040
DESKTOP_WRITEOBJECTS = 0x0080
DESKTOP_ACCESS = (DESKTOP_READOBJECTS | DESKTOP_CREATEWINDOW | DESKTOP_CREATEMENU |
                  DESKTOP_ENUMERATE | DESKTOP_WRITEOBJECTS)
UOI_NAME = 2
CREATE_NO_WINDOW = 0x08000000
CREATE_NEW_PROCESS_GROUP = 0x00000200
CREATE_BREAKAWAY_FROM_JOB = 0x01000000
STARTF_USESTDHANDLES = 0x00000100
EXTENDED_STARTUPINFO_PRESENT = 0x00080000
PROC_THREAD_ATTRIBUTE_HANDLE_LIST = 0x00020002
GENERIC_READ = 0x80000000
GENERIC_WRITE = 0x40000000
FILE_SHARE_READ = 0x00000001
FILE_SHARE_WRITE = 0x00000002
OPEN_EXISTING = 3
FILE_ATTRIBUTE_NORMAL = 0x80
INVALID_HANDLE_VALUE = wintypes.HANDLE(-1).value
SIZE_T = ctypes.c_size_t
ERROR_ACCESS_DENIED = 5
WAIT_OBJECT_0 = 0
WAIT_TIMEOUT = 258
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
PROCESS_TERMINATE = 0x0001
SYNCHRONIZE = 0x00100000

user32 = ctypes.WinDLL("user32", use_last_error=True)
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)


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
    _fields_ = [("hProcess", wintypes.HANDLE), ("hThread", wintypes.HANDLE),
                ("dwProcessId", wintypes.DWORD), ("dwThreadId", wintypes.DWORD)]


user32.OpenDesktopW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
user32.OpenDesktopW.restype = wintypes.HANDLE
user32.CreateDesktopW.argtypes = [wintypes.LPCWSTR, wintypes.LPCWSTR, ctypes.c_void_p,
                                  wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p]
user32.CreateDesktopW.restype = wintypes.HANDLE
user32.CloseDesktop.argtypes = [wintypes.HANDLE]
user32.CloseDesktop.restype = wintypes.BOOL
user32.OpenInputDesktop.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
user32.OpenInputDesktop.restype = wintypes.HANDLE
user32.GetUserObjectInformationW.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p,
                                             wintypes.DWORD, ctypes.POINTER(wintypes.DWORD)]
user32.GetUserObjectInformationW.restype = wintypes.BOOL
kernel32.CreateProcessW.argtypes = [wintypes.LPCWSTR, wintypes.LPWSTR, ctypes.c_void_p,
                                    ctypes.c_void_p, wintypes.BOOL, wintypes.DWORD,
                                    ctypes.c_void_p, wintypes.LPCWSTR,
                                    ctypes.POINTER(StartupInfoEx), ctypes.POINTER(ProcessInformation)]
kernel32.CreateProcessW.restype = wintypes.BOOL
kernel32.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD,
                                 ctypes.POINTER(SecurityAttributes), wintypes.DWORD,
                                 wintypes.DWORD, wintypes.HANDLE]
kernel32.CreateFileW.restype = wintypes.HANDLE
kernel32.InitializeProcThreadAttributeList.argtypes = [ctypes.c_void_p, wintypes.DWORD,
                                                       wintypes.DWORD, ctypes.POINTER(SIZE_T)]
kernel32.InitializeProcThreadAttributeList.restype = wintypes.BOOL
kernel32.UpdateProcThreadAttribute.argtypes = [ctypes.c_void_p, wintypes.DWORD, SIZE_T,
                                               ctypes.c_void_p, SIZE_T, ctypes.c_void_p, ctypes.c_void_p]
kernel32.UpdateProcThreadAttribute.restype = wintypes.BOOL
kernel32.DeleteProcThreadAttributeList.argtypes = [ctypes.c_void_p]
kernel32.DeleteProcThreadAttributeList.restype = None
kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
kernel32.CloseHandle.restype = wintypes.BOOL
kernel32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
kernel32.WaitForSingleObject.restype = wintypes.DWORD
kernel32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
kernel32.GetExitCodeProcess.restype = wintypes.BOOL
kernel32.TerminateProcess.argtypes = [wintypes.HANDLE, wintypes.UINT]
kernel32.TerminateProcess.restype = wintypes.BOOL
WindowCallback = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
user32.EnumDesktopWindows.argtypes = [wintypes.HANDLE, WindowCallback, wintypes.LPARAM]
user32.EnumDesktopWindows.restype = wintypes.BOOL
user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
user32.GetWindowTextW.restype = ctypes.c_int
user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
user32.GetWindowThreadProcessId.restype = wintypes.DWORD
kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
kernel32.OpenProcess.restype = wintypes.HANDLE
kernel32.QueryFullProcessImageNameW.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD)]
kernel32.QueryFullProcessImageNameW.restype = wintypes.BOOL


def object_name(handle):
    buffer = ctypes.create_unicode_buffer(256)
    needed = wintypes.DWORD()
    if not user32.GetUserObjectInformationW(handle, UOI_NAME, buffer, ctypes.sizeof(buffer), ctypes.byref(needed)):
        raise ctypes.WinError(ctypes.get_last_error())
    return buffer.value


def input_desktop_name():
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
        return object_name(handle)
    finally:
        user32.CloseDesktop(handle)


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
        if not self.handle or input_desktop_name() == self.name:
            raise RuntimeError("Refusing to launch on the visible input desktop.")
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
        try:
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
            startup_ex.StartupInfo.lpDesktop = "WinSta0\\" + self.name
            startup_ex.StartupInfo.dwFlags = STARTF_USESTDHANDLES
            startup_ex.StartupInfo.hStdInput = nul_handle
            startup_ex.StartupInfo.hStdOutput = nul_handle
            startup_ex.StartupInfo.hStdError = nul_handle
            startup_ex.lpAttributeList = ctypes.cast(attr_buf, ctypes.c_void_p)
            command_line = ctypes.create_unicode_buffer(subprocess.list2cmdline([str(arg) for arg in command]))
            flags = (CREATE_NO_WINDOW | CREATE_BREAKAWAY_FROM_JOB) if breakaway else CREATE_NO_WINDOW
            flags |= EXTENDED_STARTUPINFO_PRESENT
            if not kernel32.CreateProcessW(str(command[0]), command_line, None, None, True,
                                           flags, None, str(Path(cwd).resolve()),
                                           ctypes.byref(startup_ex), ctypes.byref(info)):
                err = ctypes.get_last_error()
                if not (breakaway and err == ERROR_ACCESS_DENIED):
                    raise ctypes.WinError(err)
                if input_desktop_name() == self.name:
                    raise RuntimeError("Refusing to launch on the visible input desktop.")
                command_line = ctypes.create_unicode_buffer(subprocess.list2cmdline([str(arg) for arg in command]))
                retry_flags = CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP | EXTENDED_STARTUPINFO_PRESENT
                if not kernel32.CreateProcessW(str(command[0]), command_line, None, None, True,
                                               retry_flags, None,
                                               str(Path(cwd).resolve()), ctypes.byref(startup_ex), ctypes.byref(info)):
                    raise ctypes.WinError(ctypes.get_last_error())
        finally:
            if attr_initialized:
                kernel32.DeleteProcThreadAttributeList(attr_buf)
            kernel32.CloseHandle(nul_handle)
        kernel32.CloseHandle(info.hThread)
        return IsolatedProcess(info.hProcess, info.dwProcessId)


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
