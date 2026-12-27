// 启动豆包窗口后把它最小化并从任务栏隐藏——纯后台运行。
// 依据：应用已固化 --disable-background-timer-throttling /
// --disable-renderer-backgrounding / --disable-backgrounding-occluded-windows，
// 窗口最小化/隐藏后渲染照常（实测单任务 ~9s 正常完成）。
// 开关：默认关闭（Win32 风格修改在 Electron 上会被应用覆盖/重建，且隐藏轮询
// 会与正在执行的任务互相干扰）；需要时设 DOUBAO_HIDE_WINDOW=1 显式开启。
// 只在"由适配器拉起"时执行一次。
import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"

// 把 PS 脚本写到临时文件，用 -File 执行（-Command 传多行脚本不可靠）
function runPS(script, timeoutMs = 30000) {
  return new Promise((resolve) => {
    try {
      const file = path.join(os.tmpdir(), `doubao-win-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.ps1`)
      fs.writeFileSync(file, script, "utf8")
      const ps = spawn(
        "powershell",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file],
        { windowsHide: true },
      )
      let out = "", err = ""
      const timer = setTimeout(() => { try { ps.kill() } catch {}; resolve({ out: out.trim(), err: err.trim(), timeout: true }) }, timeoutMs)
      ps.stdout.on("data", (d) => { out += d.toString() })
      ps.stderr.on("data", (d) => { err += d.toString() })
      ps.on("exit", (code) => { clearTimeout(timer); try { fs.unlinkSync(file) } catch {}; resolve({ out: out.trim(), err: err.trim(), code }) })
      ps.on("error", (e) => { clearTimeout(timer); resolve({ out: out.trim(), err: String(e?.message || e) }) })
    } catch (e) { resolve({ out: "", err: String(e?.message || e) }) }
  })
}

const PS_SCRIPT = (namesJson) => `
$names = @(${namesJson})
Add-Type -TypeDefinition @"
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
public class WinHide {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int idx);
  [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr h, int idx, int val);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  public static string Hide(string[] names) {
    var pids = new System.Collections.Generic.HashSet<int>();
    foreach (var p in Process.GetProcesses()) if (Array.IndexOf(names, p.ProcessName) >= 0) pids.Add(p.Id);
    int hit = 0;
    EnumWindows((h, l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (pids.Contains((int)pid) && IsWindowVisible(h)) {
        int ex = GetWindowLong(h, -20);
        SetWindowLong(h, -20, (ex | 0x80) & ~0x40000); // +TOOLWINDOW, -APPWINDOW → 不进任务栏
        ShowWindow(h, 0);                              // SW_HIDE 完全隐藏（渲染由禁节流参数保障）
        hit++;
      }
      return true;
    }, IntPtr.Zero);
    return "hidden=" + hit;
  }
}
"@
try { [WinHide]::Hide($names) } catch { Write-Output "pserr: $_" }
`

let scheduled = false

// binaryPath：可执行文件路径（取文件名匹配进程名）。每次进程只排一次。
export function scheduleHideWindow(binaryPath, { delayMs = 4000, maxWaitMs = 90000 } = {}) {
  // 默认关闭：Win32 风格修改在 Electron 上会被应用覆盖/重建，且隐藏轮询会与
  // 正在执行的任务互相干扰（实测）。需要时设 DOUBAO_HIDE_WINDOW=1 显式开启。
  if (process.env.DOUBAO_HIDE_WINDOW !== "1") return
  if (scheduled) return
  scheduled = true
  const name = String(binaryPath || "").split(/[\\/]/).pop().replace(/\.exe$/i, "")
  if (!name) return
  const script = PS_SCRIPT(JSON.stringify(name))
  const check = `
$names = @('${name}')
Add-Type -TypeDefinition @"
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
public class WinCheck2 {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int idx);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  public static string Check(string[] names) {
    var pids = new System.Collections.Generic.HashSet<int>();
    foreach (var p in Process.GetProcesses()) if (Array.IndexOf(names, p.ProcessName) >= 0) pids.Add(p.Id);
    int vis = 0, mini = 0, hidden = 0;
    EnumWindows((h, l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (pids.Contains((int)pid)) {
        int ex = GetWindowLong(h, -20);
        bool isTool = (ex & 0x80) != 0 && (ex & 0x40000) == 0;
        if (IsWindowVisible(h)) { vis++; if (IsIconic(h)) mini++; }
        else if (isTool) hidden++;
      }
      return true;
    }, IntPtr.Zero);
    return vis + "/" + mini + "/" + hidden;
  }
}
"@
try { [WinCheck2]::Check($names) } catch { "err" }
`
  const start = Date.now()
  setTimeout(async () => {
    try {
      while (Date.now() - start < maxWaitMs) {
        const st = (await runPS(check, 20000)).out.trim() // "vis/mini"
        const mini = Number(String(st).split("/")[1])
        if (mini > 0) return
        await runPS(script, 45000)
        await new Promise((r) => setTimeout(r, 4000))
      }
    } catch {}
  }, delayMs)
}

// 主动查询窗口状态（用于验证）：返回 minimized / taskbarHidden 等
export function windowState(binaryName, { timeoutMs = 20000 } = {}) {
  const script = `
$names = @('${binaryName}')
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
`
  return new Promise(async (resolve) => {
    const r = await runPS(script, timeoutMs)
    resolve(r.out.trim() || (r.err ? "pserr: " + r.err.slice(0, 120) : "empty"))
  })
}
