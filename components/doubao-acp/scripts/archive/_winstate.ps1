$names = @('DoubaoWork')
Add-Type -TypeDefinition @"
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
public class WinState {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int idx);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  public static string Check(string[] names) {
    var pids = new System.Collections.Generic.HashSet<int>();
    foreach (var p in Process.GetProcesses()) if (Array.IndexOf(names, p.ProcessName) >= 0) pids.Add(p.Id);
    int vis = 0, mini = 0, tool = 0;
    EnumWindows((h, l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (pids.Contains((int)pid) && IsWindowVisible(h)) {
        vis++;
        if (IsIconic(h)) mini++;
        int ex = GetWindowLong(h, -20);
        if ((ex & 0x80) != 0 && (ex & 0x40000) == 0) tool++;
      }
      return true;
    }, IntPtr.Zero);
    return "vis=" + vis + " min=" + mini + " toolwindow=" + tool;
  }
}
"@
try { [WinState]::Check($names) } catch { "pserr: $_" }
