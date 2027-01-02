// A small Chrome DevTools Protocol driver for desktop apps built on
// Chromium. It knows nothing about any one app: an adapter (doubao.mjs)
// says which binary to start, which page to drive and what to do there.
//
// The app runs from a profile of its own (a user-data-dir under the
// plugin's folder), so it never touches the user's everyday copy of the
// app, and Chromium allows remote debugging only for such a profile. The
// debugging port is one this driver picked and saved beside the profile,
// so a later request finds the same running app instead of starting
// another.
import { execFile, execFileSync, spawn as nodeSpawn } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { writeFileAtomicSync } from "./lock.mjs"

const execFileAsync = (cmd, args, opts) =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, opts, (err, stdout, stderr) => {
      if (err) return reject(err)
      resolve(stdout ?? "")
    })
  })

// sleep waits ms, or rejects at once when signal is (or becomes) aborted.
const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? Error("aborted"))
    const stop = () => { clearTimeout(t); reject(signal.reason ?? Error("aborted")) }
    const t = setTimeout(() => { signal?.removeEventListener("abort", stop); resolve() }, ms)
    signal?.addEventListener("abort", stop, { once: true })
  })

// freePort asks the system for a port no one holds, then lets it go. The
// app is started on it a moment later.
export function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.unref()
    s.on("error", reject)
    s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)) })
  })
}

async function getJSON(url, ms = 1500, fetchImpl = fetch) {
  const r = await fetchImpl(url, { signal: AbortSignal.timeout(ms) })
  if (!r.ok) throw Error(`${url}: HTTP ${r.status}`)
  return r.json()
}

// targets lists the pages of the app on port, or null when nothing (or
// something that isn't a DevTools endpoint) answers there.
export async function targets(port, fetchImpl = fetch) {
  try {
    const list = await getJSON(`http://127.0.0.1:${port}/json/list`, 3000, fetchImpl)
    return Array.isArray(list) ? list : null
  } catch {
    return null
  }
}

// copies lists the command lines of the processes running binary itself
// (not its helpers), or none where they can't be read. On Windows they come
// from WMI (#1117): there Chromium keeps one copy per profile, so a copy
// the user opened doesn't keep this one from starting, but the plugin's
// own copy, still up on its profile, must be found rather than started
// again.
export function copies(binary, platform = process.platform, run = execFileSync) {
  if (platform === "win32") {
    const exe = path.win32.basename(binary).replace(/'/g, "''")
    let out = ""
    try {
      out = run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-CimInstance Win32_Process -Filter "Name='${exe}'" -ErrorAction SilentlyContinue | ForEach-Object { $_.CommandLine }`], { encoding: "utf8", timeout: 15000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] })
    } catch {
      return []
    }
    return String(out).split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.includes("--type="))
  }
  let out = ""
  try {
    out = run("ps", ["-axww", "-o", "command="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
  } catch {
    return []
  }
  return String(out).split("\n").map((l) => l.trim()).filter((l) => l === binary || l.startsWith(binary + " "))
}

export async function copiesAsync(binary, platform = process.platform, run = execFileAsync) {
  if (platform === "win32") {
    const exe = path.win32.basename(binary).replace(/'/g, "''")
    let out = ""
    try {
      out = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-CimInstance Win32_Process -Filter "Name='${exe}'" -ErrorAction SilentlyContinue | ForEach-Object { $_.CommandLine }`], { encoding: "utf8", timeout: 15000, windowsHide: true })
    } catch {
      return []
    }
    return String(out).split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.includes("--type="))
  }
  let out = ""
  try {
    out = await run("ps", ["-axww", "-o", "command="], { encoding: "utf8" })
  } catch {
    return []
  }
  return String(out).split("\n").map((l) => l.trim()).filter((l) => l === binary || l.startsWith(binary + " "))
}

// bundleOf gives the .app folder a macOS binary lives in, or "" when it is
// not inside one (the innermost one, when bundles nest). Only a binary at
// <bundle>.app/Contents/MacOS/ counts: open -a runs the bundle's
// CFBundleExecutable, not any folder named *.app a path happens to hold.
export function bundleOf(binary) {
  const s = String(binary)
  const i = s.lastIndexOf(".app/Contents/MacOS/")
  return i < 0 ? "" : s.slice(0, i + 4)
}

// openSettled waits for /usr/bin/open to close, within the start's own
// deadline and signal. It returns at once with a non-zero status when
// LaunchServices refuses the bundle (damaged, quarantined, or no GUI
// session), and what it printed is the only clue; waiting on a debugging
// port instead would sit out the whole timeout and say only that nothing
// answered. open can also outlive the deadline — a launch waiting on
// Gatekeeper's first-launch prompt — and then the caller keeps the marker,
// because the copy may still come up on the port. The app it starts runs on
// its own: only open itself is waited for.
function openSettled(child, { until, startedAt, what, signal } = {}) {
  return new Promise((resolve, reject) => {
    let message = ""
    let done = false
    let timer = null
    const finish = (fn, value) => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal?.removeEventListener?.("abort", onAbort)
      child.removeListener?.("close", onClose)
      child.removeListener?.("error", onError)
      fn(value)
    }
    const onError = (e) => finish(reject, Object.assign(Error(`open: ${e?.message ?? e}`), { code: "app_launch_failed" }))
    // close, not exit: it comes once stderr is drained, so the message open
    // printed is here
    const onClose = (code, signalName) => {
      if (code === 0) return finish(resolve)
      const why = message.trim() || (signalName ? `open was killed by ${signalName}` : `open exited with status ${code}`)
      finish(reject, Object.assign(Error(why), { code: "app_launch_failed" }))
    }
    const onAbort = () => finish(reject, signal.reason ?? Object.assign(Error("aborted"), { name: "AbortError" }))
    timer = until ? setTimeout(() => finish(reject, Object.assign(Error(`${what} did not open its debugging port in ${Math.round((until - startedAt) / 1000)}s`), { code: "app_start_timeout" })), Math.max(0, until - Date.now())) : null
    child.stderr?.on?.("data", (b) => { message += String(b) })
    child.once("error", onError)
    child.once("close", onClose)
    if (signal?.aborted) onAbort()
    else signal?.addEventListener?.("abort", onAbort, { once: true })
  })
}

// portIn is the --remote-debugging-port a command line names, else 0
export function portIn(line) {
  const m = /--remote-debugging-port=(\d+)/.exec(line)
  const n = m ? Number(m[1]) : 0
  return n > 0 && n < 65536 ? n : 0
}

// win32LaunchScript builds the PowerShell program that starts an app outside
// the caller's Windows job object. A plain Node spawn(detached:true) still
// belongs to the caller's job; when that job has KILL_ON_JOB_CLOSE the app is
// killed the moment the caller's turn ends and its job handle closes. The main
// path asks CreateProcessW for CREATE_BREAKAWAY_FROM_JOB; when the job forbids
// breakaway, Start-Process hands the launch to the shell (explorer.exe), which
// runs outside the job. All marshalling lives in C# — passing a STARTUPINFO
// struct through PowerShell's [ref] produced ERROR_INVALID_PARAMETER (123).
export function win32LaunchScript(command, argv, outFile = "") {
  const quote = (s) => "'" + String(s).replace(/'/g, "''") + "'"
  // With the caller's stdio ignored, the launched app must not hold a pipe
  // open; the result is written to a file the caller polls instead.
  const emit = (value) => outFile ? `Set-Content -Path ${quote(outFile)} -Value ${value}` : `Write-Output ${value}`
  const winArg = (s) => {
    const t = String(s)
    return /[\s"]/.test(t) ? `"${t.replace(/"/g, '\\"')}"` : t
  }
  const line = [command, ...argv].map(winArg).join(" ")
  return `# CREATE_BREAKAWAY_FROM_JOB (0x01000000) | CREATE_NEW_PROCESS_GROUP (0x00000200)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class DoubaoWorkLaunch {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct STARTUPINFO {
    public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
    public int dwX; public int dwY; public int dwXSize; public int dwYSize;
    public int dwXCountChars; public int dwYCountChars; public int dwFillAttribute; public int dwFlags;
    public short wShowWindow; public short cbReserved2; public IntPtr lpReserved2;
    public IntPtr hStdInput; public IntPtr hStdOutput; public IntPtr hStdError;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct SECURITY_ATTRIBUTES { public int nLength; public IntPtr lpSecurityDescriptor; public bool bInheritHandle; }
  [StructLayout(LayoutKind.Sequential)]
  public struct PROCESS_INFORMATION { public IntPtr hProcess; public IntPtr hThread; public int dwProcessId; public int dwThreadId; }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true, ExactSpelling=true)]
  public static extern bool CreateProcessW(string app, string cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string dir, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true, ExactSpelling=true)]
  public static extern IntPtr CreateFileW(string name, uint access, uint share, ref SECURITY_ATTRIBUTES sa, uint creation, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError=true, ExactSpelling=true)]
  public static extern bool CloseHandle(IntPtr handle);
  public static string Launch(string cmd, uint flags) {
    // Give the child NUL for all three standard handles. Otherwise it keeps
    // the captured PowerShell stdout pipe open, and the caller waits for the
    // app to exit instead of returning as soon as it is launched.
    SECURITY_ATTRIBUTES sa = new SECURITY_ATTRIBUTES();
    sa.nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES));
    sa.bInheritHandle = true;
    IntPtr nul = CreateFileW("NUL", 0xC0000000, 3, ref sa, 3, 0x80, IntPtr.Zero);
    STARTUPINFO si = new STARTUPINFO();
    si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
    si.dwFlags = 0x00000100 | 0x00000001; // STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW
    si.wShowWindow = 1;
    si.hStdInput = nul; si.hStdOutput = nul; si.hStdError = nul;
    PROCESS_INFORMATION pi;
    bool ok = CreateProcessW(null, cmd, IntPtr.Zero, IntPtr.Zero, true, flags, IntPtr.Zero, null, ref si, out pi);
    int error = ok ? 0 : Marshal.GetLastWin32Error();
    if (nul != IntPtr.Zero) CloseHandle(nul);
    if (!ok) return "ERR=" + error;
    CloseHandle(pi.hProcess); CloseHandle(pi.hThread);
    return "OK=" + pi.dwProcessId;
  }
}
'@
$flags = [uint32](0x01000000 -bor 0x00000200)
$result = [DoubaoWorkLaunch]::Launch(${quote(line)}, $flags)
if ($result -like 'OK=*') { ${emit("$result")}; exit 0 }
${emit('("BREAKAWAY_FAILED=" + $result)')}
try {
  $p = Start-Process -FilePath ${quote(command)} -ArgumentList @(${argv.map((a) => quote(a)).join(", ")}) -PassThru -ErrorAction Stop
  ${emit('("SHELL_OK=" + $p.Id)')}
  exit 0
} catch {
  ${emit('"SHELL_FAILED"')}
  exit 1
}
`
}

// launchDetachedWin32 starts command/argv detached from the caller's job.
// Returns { method: "breakaway"|"shell"|"spawn", pid?, warning? }; "spawn"
// tells the caller to use the original Node spawn as the last fallback.
export function launchDetachedWin32(command, argv, { desktopName = "", run = execFileSync, fsImpl = fs, tmp = os.tmpdir, stamp = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}` } = {}) {
  const helper = process.env.DOUBAO_ACP_DESKTOP_HELPER || ""
  if (desktopName && helper) {
    const python = process.env.DOUBAO_ACP_PYTHON || "py.exe"
    const pythonBase = path.win32.basename(python).toLowerCase()
    const pyArgs = (pythonBase === "py" || pythonBase === "py.exe")
      ? ["-3", helper, "--desktop", desktopName, "--command-json", JSON.stringify([command, ...argv])]
      : [helper, "--desktop", desktopName, "--command-json", JSON.stringify([command, ...argv])]
    try {
      const output = run(python, pyArgs, {
        encoding: "utf8", timeout: 25000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
      })
      const result = JSON.parse(String(output).trim().split(/\r?\n/).at(-1))
      const validMethod = result.launch_method === "breakaway" || result.launch_method === "breakaway_parent" || result.launch_method === "isolated_no_breakaway"
      if (!Number.isInteger(result.pid) || result.desktop !== desktopName || result.input_desktop === desktopName || !validMethod) {
        return { method: "failed", error: "Desktop helper returned an invalid launch result." }
      }
      if (result.exited_early) {
        return { method: "failed", error: `Isolated process exited early (code ${result.exit_code}); refusing the default desktop.` }
      }
      return { method: result.launch_method, pid: result.pid, desktop: result.desktop, inputDesktop: result.input_desktop }
    } catch (error) {
      return { method: "failed", error: `Isolated desktop helper failed (${error?.message ?? error}); refusing the default desktop.` }
    }
  }
  if (desktopName) return { method: "failed", error: "DOUBAO_ACP_DESKTOP_HELPER is required; refusing the default desktop." }
  const id = `doubao-launch-${stamp()}`
  const file = path.join(tmp(), `${id}.ps1`)
  const outFile = path.join(tmp(), `${id}.out`)
  const script = win32LaunchScript(command, argv, outFile)
  let out = ""
  try {
    fsImpl.writeFileSync(file, script, "utf8")
    // All stdio ignored: the app must not keep this caller's pipes open, or
    // the launch would block until the app exits. The script writes its own
    // result file, passed as an extra argument PowerShell ignores.
    run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file, outFile], {
      timeout: 20000, windowsHide: true, stdio: "ignore",
    })
    out = String(fsImpl.readFileSync(outFile, "utf8") ?? "")
  } catch (error) {
    return desktopName
      ? { method: "failed", error: `Isolated desktop launcher failed (${error?.message ?? error}); refusing the default desktop.` }
      : { method: "spawn", warning: "breakaway_fallback:spawn" }
  } finally {
    for (const f of [file, outFile]) { try { fsImpl.unlinkSync(f) } catch {} }
  }
  const breakaway = /^OK=(\d+)$/m.exec(out)
  if (breakaway) return { method: "breakaway", pid: Number(breakaway[1]) }
  const shell = /^SHELL_OK=(\d+)$/m.exec(out)
  if (shell) return { method: "shell", pid: Number(shell[1]), warning: "breakaway_fallback:shell" }
  const isolatedFailure = /^ISOLATED_LAUNCH_FAILED=(.+)$/m.exec(out)
  if (isolatedFailure) return { method: "failed", error: isolatedFailure[1] }
  if (desktopName) return { method: "failed", error: "Isolated desktop launch failed; refusing the default desktop." }
  return { method: "spawn", warning: "breakaway_fallback:spawn" }
}

export async function launchDetachedWin32Async(command, argv, { desktopName = "", run = execFileAsync, fsImpl = fs, tmp = os.tmpdir, stamp = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}` } = {}) {
  const helper = process.env.DOUBAO_ACP_DESKTOP_HELPER || ""
  if (desktopName && helper) {
    const python = process.env.DOUBAO_ACP_PYTHON || "py.exe"
    const pythonBase = path.win32.basename(python).toLowerCase()
    const pyArgs = (pythonBase === "py" || pythonBase === "py.exe")
      ? ["-3", helper, "--desktop", desktopName, "--command-json", JSON.stringify([command, ...argv])]
      : [helper, "--desktop", desktopName, "--command-json", JSON.stringify([command, ...argv])]
    try {
      const output = await run(python, pyArgs, {
        encoding: "utf8", timeout: 25000, windowsHide: true,
      })
      const result = JSON.parse(String(output).trim().split(/\r?\n/).at(-1))
      const validMethod = result.launch_method === "breakaway" || result.launch_method === "breakaway_parent" || result.launch_method === "isolated_no_breakaway"
      if (!Number.isInteger(result.pid) || result.desktop !== desktopName || result.input_desktop === desktopName || !validMethod) {
        return { method: "failed", error: "Desktop helper returned an invalid launch result." }
      }
      if (result.exited_early) {
        return { method: "failed", error: `Isolated process exited early (code ${result.exit_code}); refusing the default desktop.` }
      }
      return { method: result.launch_method, pid: result.pid, desktop: result.desktop, inputDesktop: result.input_desktop }
    } catch (error) {
      return { method: "failed", error: `Isolated desktop helper failed (${error?.message ?? error}); refusing the default desktop.` }
    }
  }
  if (desktopName) return { method: "failed", error: "DOUBAO_ACP_DESKTOP_HELPER is required; refusing the default desktop." }
  const id = `doubao-launch-${stamp()}`
  const file = path.join(tmp(), `${id}.ps1`)
  const outFile = path.join(tmp(), `${id}.out`)
  const script = win32LaunchScript(command, argv, outFile)
  let out = ""
  try {
    fsImpl.writeFileSync(file, script, "utf8")
    await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file, outFile], {
      timeout: 20000, windowsHide: true,
    })
    out = String(fsImpl.readFileSync(outFile, "utf8") ?? "")
  } catch (error) {
    return desktopName
      ? { method: "failed", error: `Isolated desktop launcher failed (${error?.message ?? error}); refusing the default desktop.` }
      : { method: "spawn", warning: "breakaway_fallback:spawn" }
  } finally {
    for (const f of [file, outFile]) { try { fsImpl.unlinkSync(f) } catch {} }
  }
  const breakaway = /^OK=(\d+)$/m.exec(out)
  if (breakaway) return { method: "breakaway", pid: Number(breakaway[1]) }
  const shell = /^SHELL_OK=(\d+)$/m.exec(out)
  if (shell) return { method: "shell", pid: Number(shell[1]), warning: "breakaway_fallback:shell" }
  const isolatedFailure = /^ISOLATED_LAUNCH_FAILED=(.+)$/m.exec(out)
  if (isolatedFailure) return { method: "failed", error: isolatedFailure[1] }
  if (desktopName) return { method: "failed", error: "Isolated desktop launch failed; refusing the default desktop." }
  return { method: "spawn", warning: "breakaway_fallback:spawn" }
}

// App starts and finds one Chromium-based desktop app run from its own
// profile.
//   binary   the executable
//   dataDir  the plugin's folder for this app: profile/ and port live here
//   owns     (targets) => true when the pages on a port are this app's,
//            so a port another program took since is never driven
//   args     more command-line switches
//   others   () => the command lines of the app's running copies; one
//            that isn't on this profile keeps a single-instance app (as
//            Doubao is) from starting a second copy at all
export class App {
  constructor({ binary, dataDir, owns, args = [], spawn = nodeSpawn, fetchImpl = fetch, others, platform = process.platform, launchWin32 }) {
    Object.assign(this, { binary, dataDir, owns, args, spawn, fetchImpl, platform })
    this.launchWin32 = launchWin32 ?? launchDetachedWin32Async
    this.desktopName = process.env.DOUBAO_ACP_DESKTOP || ""
    this.others = others ?? (() => copiesAsync(binary, platform))
    this.profile = path.join(dataDir, "profile")
    this.portFile = path.join(dataDir, "port")
    this.launchedFile = path.join(dataDir, "launched")
    this.startLockFile = path.join(dataDir, "start.lock")
    this._startInFlight = null
  }

  savedPort() {
    try {
      const n = Number(fs.readFileSync(this.portFile, "utf8").trim())
      return Number.isInteger(n) && n > 0 && n < 65536 ? n : 0
    } catch {
      return 0
    }
  }

  // running gives the port of this app when it is up, else 0.
  async running() {
    const port = this.savedPort()
    if (!port) return 0
    const list = await targets(port, this.fetchImpl)
    if (!list || !this.owns(list)) return 0
    this.assertDesktop(port)
    return port
  }

  // bundle is the .app this app starts from on macOS, else "".
  bundle() {
    return this.platform === "darwin" ? bundleOf(this.binary) : ""
  }

  // marker is the file that says how this plugin started the copy on this
  // profile: "open <port>" through LaunchServices on macOS, "spawn <port>"
  // by running the binary. "" is a copy this version did not start — one
  // started before it, or by another program — so how it was started, and
  // where macOS attributes its TCC checks, is unknown.
  marker() {
    try {
      return fs.readFileSync(this.launchedFile, "utf8").trim()
    } catch {
      return ""
    }
  }

  assertDesktop(port) {
    if (!this.desktopName) return
    const expected = `desktop=${this.desktopName} spawn ${port}`
    if (this.marker() !== expected) {
      throw Object.assign(Error(`Doubao is running on an unverified desktop for profile ${this.profile}; refusing to reuse it in isolated mode.`), { code: "isolated_instance_unverified" })
    }
  }

  // startedHow is the word the marker names: "open", "spawn", or "".
  startedHow() {
    return this.marker().split(/\s+/)[0] || ""
  }

  // startedOn is the port the marker names, 0 when it names none: a marker
  // from before ports were kept, or none at all.
  startedOn() {
    const n = Number(this.marker().split(/\s+/)[1] ?? NaN)
    return Number.isInteger(n) && n > 0 && n < 65536 ? n : 0
  }

  // staleCopy is a copy on this profile that this version did not start
  // through LaunchServices: another program (or an older version) started
  // it, and macOS attributes such a copy's TCC checks (辅助功能, so
  // Doubao's 划词) to that process, not to the app. Reusing it would keep
  // 划词 broken after the user granted it to the app. The marker names the
  // port, so a copy a later update starts on another port is stale too.
  staleCopy(port) {
    return !!this.bundle() && (this.startedHow() !== "open" || this.startedOn() !== port)
  }

  // waitOn waits until the pages on port are this app's, then saves port.
  // When onReady is provided, it runs right before portFile is written so the
  // launch marker is always visible before any peer discovers the saved port.
  async waitOn(port, until, signal, onReady = null) {
    while (Date.now() < until) {
      await sleep(400, signal)
      const list = await targets(port, this.fetchImpl)
      if (list && this.owns(list)) {
        if (typeof onReady === "function") onReady()
        writeFileAtomicSync(this.portFile, String(port))
        return port
      }
    }
    throw Object.assign(Error(`${path.basename(this.binary)} did not open its debugging port in ${Math.round((until - this.startedAt) / 1000)}s`), { code: "app_start_timeout" })
  }

  // start runs the app when it isn't running yet and waits until its pages
  // answer. It never stops or kills anything: a port someone else holds is
  // left to them and the app is started on another. A copy already up on
  // this profile is waited for on its own port, never started again: a
  // single-instance app hands a second launch to it and keeps the old port
  // (#1117), and the port file is written only once a port is seen to be
  // this app's.
  async _acquireStartLock(until, signal) {
    fs.mkdirSync(this.dataDir, { recursive: true })
    const lockFile = this.startLockFile
    for (;;) {
      try {
        const fd = fs.openSync(lockFile, "wx")
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }))
        fs.closeSync(fd)
        return () => {
          try {
            const j = JSON.parse(fs.readFileSync(lockFile, "utf8"))
            if (j?.pid === process.pid) fs.unlinkSync(lockFile)
          } catch {}
        }
      } catch (e) {
        if (e.code !== "EEXIST") return () => {}
        let stale = false
        try {
          const j = JSON.parse(fs.readFileSync(lockFile, "utf8"))
          if (j?.pid && j.pid !== process.pid) {
            try { process.kill(j.pid, 0) } catch { stale = true }
          }
          if (!stale && Date.now() - fs.statSync(lockFile).mtimeMs > 60000) stale = true
        } catch {
          try { if (Date.now() - fs.statSync(lockFile).mtimeMs > 60000) stale = true } catch { stale = true }
        }
        if (stale) {
          try { fs.unlinkSync(lockFile) } catch {}
          continue
        }
      }
      signal?.throwIfAborted()
      if (Date.now() >= until) return null
      await sleep(250, signal)
    }
  }

  async start({ timeout = 45000, signal } = {}) {
    signal?.throwIfAborted()
    const up = await this.running()
    if (up) {
      if (this.staleCopy(up)) throw this.staleError()
      return up
    }
    if (!this._startInFlight) {
      const task = this._startSerialized({ timeout })
      this._startInFlight = task
      task.finally(() => {
        if (this._startInFlight === task) this._startInFlight = null
      }).catch(() => {})
    }
    const shared = this._startInFlight
    if (!signal) return shared
    return await new Promise((resolve, reject) => {
      const onAbort = () => reject(signal.reason ?? Object.assign(Error("aborted"), { name: "AbortError" }))
      if (signal.aborted) return onAbort()
      signal.addEventListener("abort", onAbort, { once: true })
      shared.then(
        (val) => { signal.removeEventListener("abort", onAbort); resolve(val) },
        (err) => { signal.removeEventListener("abort", onAbort); reject(err) },
      )
    })
  }

  async _startSerialized({ timeout = 45000, signal } = {}) {
    this.startedAt = Date.now()
    const until = this.startedAt + timeout
    const releaseLock = await this._acquireStartLock(until, signal)
    if (!releaseLock) {
      const up = await this.running()
      if (up) {
        if (this.staleCopy(up)) throw this.staleError()
        return up
      }
      throw Object.assign(Error(`${path.basename(this.binary)} did not open its debugging port in ${Math.round((until - this.startedAt) / 1000)}s`), { code: "app_start_timeout" })
    }
    try {
      const up = await this.running()
      if (up) {
        if (this.staleCopy(up)) throw this.staleError()
        return up
      }
      if (!fs.existsSync(this.binary)) throw Object.assign(Error(`${this.binary} is not installed`), { code: "app_missing" })
      const mine = `--user-data-dir=${this.profile}`
      const others = await this.others()
      const own = others.map(portIn).find((n, i) => n && others[i].includes(mine))
      if (own) {
        this.assertDesktop(own)
        if (this.staleCopy(own)) throw this.staleError()
        return await this.waitOn(own, until, signal)
      }
      // A copy the user opened themselves takes the new one's launch and
      // the new one quits: there would be nothing to wait for. Its profile
      // can't be driven either (Chromium allows debugging only off the
      // default profile), so the user has to quit it. Windows keeps a copy
      // per profile, so there it is no hindrance.
      if (this.platform !== "win32" && others.some((c) => !c.includes(mine)))
        throw Object.assign(Error(`${path.basename(this.binary)} is already running from another profile`), { code: "app_busy" })
      fs.mkdirSync(this.profile, { recursive: true })
      const port = await freePort()
      const args = [`--remote-debugging-port=${port}`, `--user-data-dir=${this.profile}`, ...this.args]
      const [command, argv] = this.launch(args)
      const bundle = this.bundle()
      const mark = () => {
        // the copy is started the way launch() says, whether or not it comes
        // up: a later start may reuse it, and the port says which copy it is
        try { writeFileAtomicSync(this.launchedFile, `${this.desktopName ? `desktop=${this.desktopName} ` : ""}${bundle ? "open" : "spawn"} ${port}`) } catch {}
      }
      // On Windows the app must leave the caller's job object: a job with
      // KILL_ON_JOB_CLOSE would otherwise kill the window the moment this turn
      // ends. An injected spawn (unit tests, custom callers) keeps the old path.
      let detached = null
      if (this.platform === "win32" && !bundle && this.spawn === nodeSpawn) {
        try {
          detached = await this.launchWin32(command, argv, this.desktopName ? { desktopName: this.desktopName } : undefined)
        } catch {
          detached = { method: "spawn", warning: "breakaway_fallback:spawn" }
        }
        if (this.desktopName && (!detached || detached.method === "spawn" || detached.method === "failed")) {
          throw Object.assign(Error(detached?.error || "Isolated desktop launch failed; refusing the default desktop."), { code: "isolated_launch_failed" })
        }
        if (detached?.warning) process.stderr.write(`[doubao-acp] warning: ${detached.warning}\n`)
        if (detached && detached.method !== "spawn") {
          return await this.waitOn(port, until, signal, mark)
        }
      }
      const child = this.spawn(command, argv, {
        detached: true,
        stdio: bundle ? ["ignore", "ignore", "pipe"] : "ignore",
      })
      child.unref?.()
      if (bundle) {
        try {
          await openSettled(child, { until, startedAt: this.startedAt, what: path.basename(this.binary), signal })
        } catch (e) {
          // a refused bundle is over, and gets no marker; one still starting
          // when the deadline or the signal came may still come up on port,
          // so it is marked as this version's and the next start reuses it
          if (e?.code !== "app_launch_failed") mark()
          throw e
        }
      }
      mark()
      return await this.waitOn(port, until, signal)
    } finally {
      releaseLock()
    }
  }

  // staleError says to quit a copy started another way: it can't be
  // started right from here without stopping a window the user may be in.
  staleError() {
    return Object.assign(Error(`${path.basename(this.binary)} is running from a window this version did not start: quit it (⌘Q) and try again, so macOS gives it its own 辅助功能 grant`), { code: "app_stale" })
  }

  // launch gives the command and arguments that start the app. On macOS the
  // executable is started through LaunchServices (`open -n -a <bundle>
  // --args …`). Started directly, the app's responsible process is this one
  // (magpie), so macOS attributes its TCC checks (辅助功能) to magpie: the
  // app reports the permission as off even after the user granted it to
  // the app itself. LaunchServices starts it as its own responsible
  // process, and the grant applies.
  launch(args) {
    const bundle = this.bundle()
    return bundle ? ["/usr/bin/open", ["-n", "-a", bundle, "--args", ...args]] : [this.binary, args]
  }
}

// browserCall runs one command on the browser-level endpoint of the app on
// port (Target.createTarget, Target.closeTarget, ...): the page sessions
// below only reach one page, these reach the browser. The websocket is opened
// for the single command and closed afterwards; a command that answers later
// than timeoutMs, or not at all, is an error.
export async function browserCall(port, method, params = {}, { fetchImpl = fetch, WebSocketImpl = globalThis.WebSocket, timeoutMs = 15000 } = {}) {
  const info = await getJSON(`http://127.0.0.1:${port}/json/version`, timeoutMs, fetchImpl)
  if (!info?.webSocketDebuggerUrl) throw Object.assign(Error(`no browser websocket on port ${port}`), { code: "browser_unavailable" })
  const ws = new WebSocketImpl(info.webSocketDebuggerUrl)
  try {
    return await new Promise((resolve, reject) => {
      const finish = (fn, value) => { clearTimeout(timer); fn(value) }
      const timer = setTimeout(() => finish(reject, Object.assign(Error(`${method}: CDP 调用超时（> ${Math.round(timeoutMs / 1000)}s）`), { code: "cdp_timeout" })), timeoutMs)
      ws.onerror = (e) => finish(reject, Error("DevTools connection failed: " + (e?.message ?? "error")))
      ws.onclose = () => finish(reject, Error("DevTools connection closed"))
      ws.onmessage = (m) => {
        let d
        try { d = JSON.parse(typeof m.data === "string" ? m.data : String(m.data)) } catch { return }
        if (d.id !== 1) return
        if (d.error) finish(reject, Error(`${method}: ${d.error.message}`))
        else finish(resolve, d.result)
      }
      ws.onopen = () => ws.send(JSON.stringify({ id: 1, method, params }))
    })
  } finally {
    try { ws.close() } catch {}
  }
}

// Page is one CDP session on a page target.
export class Page {
  static async open(port, pick, { fetchImpl = fetch, WebSocketImpl = globalThis.WebSocket, timeoutMs = 15000, signal } = {}) {
    const list = (await targets(port, fetchImpl)) ?? []
    const t = list.find((x) => x.type === "page" && pick(x))
    if (!t?.webSocketDebuggerUrl) return null
    const page = new Page(t, WebSocketImpl, { timeoutMs, signal })
    await page.ready
    return page
  }

  // openById opens the page whose target id is exactly targetId, or null
  // when no such page answers on port.
  static async openById(port, targetId, { fetchImpl = fetch, WebSocketImpl = globalThis.WebSocket, timeoutMs = 15000, signal } = {}) {
    const list = (await targets(port, fetchImpl)) ?? []
    const t = list.find((x) => x.id === targetId && x.webSocketDebuggerUrl)
    if (!t) return null
    const page = new Page(t, WebSocketImpl, { timeoutMs, signal })
    await page.ready
    return page
  }

  constructor(target, WebSocketImpl, { timeoutMs = 15000, signal } = {}) {
    this.target = target
    this.id = 0
    this.pending = new Map()
    this.closed = false
    this.ws = new WebSocketImpl(target.webSocketDebuggerUrl)
    let readySettled = false
    let readyReject = null
    this.ready = new Promise((resolve, reject) => {
      let timer = null
      const finish = (fn, value) => {
        if (readySettled) return
        readySettled = true
        if (timer) clearTimeout(timer)
        signal?.removeEventListener?.("abort", onAbort)
        fn(value)
      }
      const onAbort = () => {
        this.closed = true
        try { this.ws.close() } catch {}
        finish(reject, signal.reason ?? Object.assign(Error("aborted"), { name: "AbortError" }))
      }
      readyReject = (err) => finish(reject, err)
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          this.closed = true
          try { this.ws.close() } catch {}
          finish(reject, Object.assign(Error(`DevTools connection timed out (> ${Math.round(timeoutMs / 1000)}s)`), { code: "cdp_timeout" }))
        }, timeoutMs)
        timer.unref?.()
      }
      if (signal?.aborted) {
        onAbort()
        return
      }
      signal?.addEventListener?.("abort", onAbort, { once: true })
      this.ws.onopen = () => finish(resolve)
      this.ws.onerror = (e) => finish(reject, Error("DevTools connection failed: " + (e?.message ?? "error")))
    })
    this.ws.onmessage = (m) => {
      let d
      try { d = JSON.parse(typeof m.data === "string" ? m.data : String(m.data)) } catch { return }
      const p = this.pending.get(d.id)
      if (!p) return
      this.pending.delete(d.id)
      clearTimeout(p.timer)
      if (d.error) p.reject(Error(`${p.method}: ${d.error.message}`))
      else p.resolve(d.result)
    }
    this.ws.onclose = () => {
      this.closed = true
      if (!readySettled) readyReject?.(Error("DevTools connection closed before open"))
      for (const p of this.pending.values()) {
        clearTimeout(p.timer)
        p.reject(Error("DevTools connection closed"))
      }
      this.pending.clear()
    }
  }

  call(method, params = {}, { timeoutMs = 30000 } = {}) {
    if (this.closed) return Promise.reject(Error("DevTools connection closed"))
    return new Promise((resolve, reject) => {
      const id = ++this.id
      // 每次 CDP 调用都有超时：渲染进程卡死时不能让整个 turn 挂死
      // （轮询循环里的 idle 兜底依赖 eval 能返回）。
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(Error(`${method}: CDP 调用超时（> ${Math.round(timeoutMs / 1000)}s）`))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve, reject, method, timer })
      try {
        this.ws.send(JSON.stringify({ id, method, params }))
      } catch (err) {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(err)
      }
    })
  }

  // eval runs an expression in the page and gives back its value (awaited
  // when it is a promise). A page-side exception becomes an Error here.
  async eval(expression, { timeoutMs = 60000 } = {}) {
    const r = await this.call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, { timeoutMs })
    if (r?.exceptionDetails) {
      const d = r.exceptionDetails
      throw Error("page: " + (d.exception?.description ?? d.text ?? "exception").split("\n")[0])
    }
    return r?.result?.value
  }

  // key presses one key the way a user's keyboard does.
  async key(key, { code = key, keyCode = 0, text, modifiers = 0 } = {}) {
    await this.call("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: keyCode, text, modifiers })
    await this.call("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: keyCode, modifiers })
  }

  close() {
    this.closed = true
    try { this.ws.close() } catch {}
  }
}

export { sleep }
