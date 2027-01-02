import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { App, launchDetachedWin32, win32LaunchScript } from "../src/cdp.mjs"

const fakeRun = (out) => (cmd, args) => {
  assert.equal(cmd, "powershell.exe")
  assert.equal(args.at(-1).endsWith(".out"), true)
  fs.writeFileSync(args.at(-1), out)
  return ""
}
const tmpDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cdp-launch-"))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}
const fakeFetch = async () => ({
  ok: true,
  json: async () => [{ type: "page", url: "chrome://doubaowork-chat/chat", webSocketDebuggerUrl: "ws://127.0.0.1:1" }],
})

test("win32 launch script asks for job breakaway and keeps a shell fallback", () => {
  const script = win32LaunchScript("C:\\Program Files\\App\\DoubaoWork.exe", ["--remote-debugging-port=37055", "--user-data-dir=C:\\tmp\\profile"])
  assert.match(script, /0x01000000/)
  assert.match(script, /0x00000200/)
  assert.match(script, /CreateProcessW/)
  assert.match(script, /ExactSpelling=true/)
  assert.match(script, /Start-Process/)
  assert.match(script, /--remote-debugging-port=37055/)
  assert.match(win32LaunchScript("node", [], "C:\\tmp\\x.out"), /Set-Content -Path 'C:\\tmp\\x.out'/)
})

test("launchDetachedWin32 reports breakaway when CreateProcessW succeeds", () => {
  const r = launchDetachedWin32("node", ["-e", "1"], { run: fakeRun("OK=1234\n"), stamp: () => "a1" })
  assert.deepEqual(r, { method: "breakaway", pid: 1234 })
})

test("launchDetachedWin32 falls back to the shell when breakaway is denied", () => {
  const r = launchDetachedWin32("node", ["-e", "1"], { run: fakeRun("BREAKAWAY_FAILED=5\nSHELL_OK=99\n"), stamp: () => "a2" })
  assert.deepEqual(r, { method: "shell", pid: 99, warning: "breakaway_fallback:shell" })
})

test("launchDetachedWin32 falls back to spawn when both paths fail or PowerShell throws", () => {
  const both = launchDetachedWin32("node", [], { run: fakeRun("BREAKAWAY_FAILED=5\nSHELL_FAILED\n"), stamp: () => "a3" })
  assert.deepEqual(both, { method: "spawn", warning: "breakaway_fallback:spawn" })
  const thrown = launchDetachedWin32("node", [], { run: () => { throw new Error("blocked") }, stamp: () => "a4" })
  assert.deepEqual(thrown, { method: "spawn", warning: "breakaway_fallback:spawn" })
})

test("isolated launch failures never request the spawn fallback", () => {
  const both = launchDetachedWin32("node", [], {
    desktopName: "CodexProbe",
    run: fakeRun("BREAKAWAY_FAILED=5\n"),
    stamp: () => "isolated",
  })
  assert.equal(both.method, "failed")
  assert.match(both.error, /refusing the default desktop/)
  const thrown = launchDetachedWin32("node", [], {
    desktopName: "CodexProbe", run: () => { throw new Error("blocked") }, stamp: () => "isolated-throw",
  })
  assert.equal(thrown.method, "failed")
})

test("isolated launch requires the shared helper", (t) => {
  const previousHelper = process.env.DOUBAO_ACP_DESKTOP_HELPER
  delete process.env.DOUBAO_ACP_DESKTOP_HELPER
  t.after(() => {
    if (previousHelper !== undefined) process.env.DOUBAO_ACP_DESKTOP_HELPER = previousHelper
  })
  const result = launchDetachedWin32("probe.exe", [], { desktopName: "CodexProbe" })
  assert.equal(result.method, "failed")
  assert.match(result.error, /DOUBAO_ACP_DESKTOP_HELPER is required/)
})

test("isolated launch uses the shared Python Win32 helper and validates its desktop", (t) => {
  const previousHelper = process.env.DOUBAO_ACP_DESKTOP_HELPER
  const previousPython = process.env.DOUBAO_ACP_PYTHON
  process.env.DOUBAO_ACP_DESKTOP_HELPER = "C:\\tools\\desktop\\win32.py"
  delete process.env.DOUBAO_ACP_PYTHON
  t.after(() => {
    if (previousHelper === undefined) delete process.env.DOUBAO_ACP_DESKTOP_HELPER
    else process.env.DOUBAO_ACP_DESKTOP_HELPER = previousHelper
    if (previousPython === undefined) delete process.env.DOUBAO_ACP_PYTHON
    else process.env.DOUBAO_ACP_PYTHON = previousPython
  })
  let command
  const launched = launchDetachedWin32("probe.exe", ["--sample"], {
    desktopName: "CodexProbe",
    run: (executable, args) => {
      command = [executable, ...args]
      return JSON.stringify({ pid: 3456, desktop: "CodexProbe", input_desktop: "Default", launch_method: "breakaway" })
    },
  })
  assert.equal(command[0], "py.exe")
  assert.equal(command[1], "-3")
  assert.ok(command.includes("C:\\tools\\desktop\\win32.py"))
  assert.deepEqual(launched, { method: "breakaway", pid: 3456, desktop: "CodexProbe", inputDesktop: "Default" })

  process.env.DOUBAO_ACP_PYTHON = "C:\\Python310\\python.exe"
  let directCommand
  const noBreakaway = launchDetachedWin32("probe.exe", ["--sample"], {
    desktopName: "CodexProbe",
    run: (executable, args) => {
      directCommand = [executable, ...args]
      return JSON.stringify({ pid: 7890, desktop: "CodexProbe", input_desktop: "Default", launch_method: "isolated_no_breakaway" })
    },
  })
  assert.equal(directCommand[0], "C:\\Python310\\python.exe")
  assert.equal(directCommand[1], "C:\\tools\\desktop\\win32.py")
  assert.deepEqual(noBreakaway, { method: "isolated_no_breakaway", pid: 7890, desktop: "CodexProbe", inputDesktop: "Default" })
})

test("App.start on Windows uses the detached launcher and still saves the port and marker", async (t) => {
  const dataDir = tmpDir(t)
  const binary = path.join(dataDir, "Fake.exe")
  fs.writeFileSync(binary, "")
  let launched = 0
  const app = new App({
    binary, dataDir, platform: "win32", owns: () => true, others: () => [],
    launchWin32: async (command, argv) => {
      launched++
      assert.match(argv.join(" "), /--remote-debugging-port=/)
      return { method: "breakaway", pid: 4242 }
    },
    fetchImpl: fakeFetch,
  })
  const port = await app.start()
  assert.equal(launched, 1)
  assert.ok(port > 0)
  assert.equal(app.savedPort(), port)
  assert.match(app.marker(), /^spawn \d+$/)
})

test("App.start fails closed when an isolated desktop launch fails", async (t) => {
  const dataDir = tmpDir(t)
  const binary = path.join(dataDir, "Fake.exe")
  fs.writeFileSync(binary, "")
  const previous = process.env.DOUBAO_ACP_DESKTOP
  process.env.DOUBAO_ACP_DESKTOP = "CodexProbe"
  t.after(() => {
    if (previous === undefined) delete process.env.DOUBAO_ACP_DESKTOP
    else process.env.DOUBAO_ACP_DESKTOP = previous
  })
  const app = new App({
    binary, dataDir, platform: "win32", owns: () => true, others: () => [],
    launchWin32: async () => ({ method: "failed", error: "desktop denied" }),
    fetchImpl: fakeFetch,
  })
  await assert.rejects(app.start(), (error) => error.code === "isolated_launch_failed")
})

test("App.start refuses a saved ordinary desktop instance in isolated mode", async (t) => {
  const dataDir = tmpDir(t)
  const binary = path.join(dataDir, "Fake.exe")
  fs.writeFileSync(binary, "")
  const previous = process.env.DOUBAO_ACP_DESKTOP
  process.env.DOUBAO_ACP_DESKTOP = "CodexProbe"
  t.after(() => {
    if (previous === undefined) delete process.env.DOUBAO_ACP_DESKTOP
    else process.env.DOUBAO_ACP_DESKTOP = previous
  })
  fs.writeFileSync(path.join(dataDir, "port"), "37055")
  fs.writeFileSync(path.join(dataDir, "launched"), "spawn 37055")
  const app = new App({ binary, dataDir, platform: "win32", owns: () => true, others: () => [], fetchImpl: fakeFetch })
  await assert.rejects(app.start(), (error) => error.code === "isolated_instance_unverified")
})

test("isolated launch marker records the desktop and can be reused only there", async (t) => {
  const dataDir = tmpDir(t)
  const binary = path.join(dataDir, "Fake.exe")
  fs.writeFileSync(binary, "")
  const previous = process.env.DOUBAO_ACP_DESKTOP
  process.env.DOUBAO_ACP_DESKTOP = "CodexProbe"
  t.after(() => {
    if (previous === undefined) delete process.env.DOUBAO_ACP_DESKTOP
    else process.env.DOUBAO_ACP_DESKTOP = previous
  })
  const app = new App({
    binary, dataDir, platform: "win32", owns: () => true, others: () => [],
    launchWin32: async () => ({ method: "breakaway", pid: 4242 }), fetchImpl: fakeFetch,
  })
  const port = await app.start()
  assert.equal(app.marker(), `desktop=CodexProbe spawn ${port}`)
  assert.equal(await app.start(), port)
})

test("App.start on a non-Windows platform never calls the Windows launcher", async (t) => {
  const dataDir = tmpDir(t)
  const binary = path.join(dataDir, "Fake.exe")
  fs.writeFileSync(binary, "")
  let launched = 0
  const app = new App({
    binary, dataDir, platform: "linux", owns: () => true, others: () => [],
    launchWin32: async () => { launched++; return { method: "breakaway", pid: 1 } },
    spawn: () => ({ unref() {} }),
    fetchImpl: fakeFetch,
  })
  await app.start()
  assert.equal(launched, 0)
})

test("App.start does not write launched marker when detached waitOn times out", async (t) => {
  const dataDir = tmpDir(t)
  const binary = path.join(dataDir, "Fake.exe")
  fs.writeFileSync(binary, "")
  const previous = process.env.DOUBAO_ACP_DESKTOP
  process.env.DOUBAO_ACP_DESKTOP = "CodexProbe"
  t.after(() => {
    if (previous === undefined) delete process.env.DOUBAO_ACP_DESKTOP
    else process.env.DOUBAO_ACP_DESKTOP = previous
  })
  const app = new App({
    binary, dataDir, platform: "win32", owns: () => true, others: () => [],
    launchWin32: async () => ({ method: "breakaway_parent", pid: 4242 }),
    fetchImpl: async () => { throw new Error("not listening") },
  })
  await assert.rejects(app.start({ timeout: 500 }), (error) => error.code === "app_start_timeout")
  assert.equal(app.marker(), "")
  assert.equal(app.savedPort(), 0)
})

test("App.start fails closed instead of launching when start.lock is held past timeout", async (t) => {
  const dataDir = tmpDir(t)
  const binary = path.join(dataDir, "Fake.exe")
  fs.writeFileSync(binary, "")
  const lockFile = path.join(dataDir, "start.lock")
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: Date.now() }))
  let launched = 0
  const app = new App({
    binary, dataDir, platform: "win32", owns: () => true, others: () => [],
    launchWin32: async () => { launched++; return { method: "breakaway_parent", pid: 4242 } },
    fetchImpl: async () => { throw new Error("not listening") },
  })
  await assert.rejects(app.start({ timeout: 300 }), (error) => error.code === "app_start_timeout")
  assert.equal(launched, 0)
  assert.equal(fs.existsSync(lockFile), true)
})

test("App.start writes launched marker before port file during waitOn", async (t) => {
  const dataDir = tmpDir(t)
  const binary = path.join(dataDir, "Fake.exe")
  fs.writeFileSync(binary, "")
  const previous = process.env.DOUBAO_ACP_DESKTOP
  process.env.DOUBAO_ACP_DESKTOP = "CodexProbe"
  t.after(() => {
    if (previous === undefined) delete process.env.DOUBAO_ACP_DESKTOP
    else process.env.DOUBAO_ACP_DESKTOP = previous
  })
  const events = []
  const origRenameSync = fs.renameSync
  t.mock.method(fs, "renameSync", (from, to) => {
    if (String(to) === path.join(dataDir, "launched")) events.push("launched")
    if (String(to) === path.join(dataDir, "port")) events.push("port")
    return origRenameSync.call(fs, from, to)
  })
  const app = new App({
    binary, dataDir, platform: "win32", owns: () => true, others: () => [],
    launchWin32: async () => ({ method: "breakaway_parent", pid: 4242 }),
    fetchImpl: fakeFetch,
  })
  const port = await app.start()
  assert.ok(port > 0)
  assert.deepEqual(events, ["launched", "port"])
})

test("App.start isolates caller AbortSignal across concurrent start callers", async (t) => {
  const dataDir = tmpDir(t)
  const binary = path.join(dataDir, "Fake.exe")
  fs.writeFileSync(binary, "")
  let releaseLaunch
  const app = new App({
    binary, dataDir, platform: "linux", owns: () => true, others: () => [],
    spawn: () => ({ unref() {} }),
    fetchImpl: async () => {
      if (releaseLaunch) await releaseLaunch
      return { ok: true, json: async () => [{ type: "page", url: "chrome://doubaowork-chat/chat", webSocketDebuggerUrl: "ws://127.0.0.1:1" }] }
    },
  })
  let resolveGate
  releaseLaunch = new Promise((r) => { resolveGate = r })
  const acA = new AbortController()
  const acB = new AbortController()
  const startA = app.start({ signal: acA.signal, timeout: 5000 })
  const startB = app.start({ signal: acB.signal, timeout: 5000 })
  await new Promise((r) => setTimeout(r, 40))
  acA.abort(new Error("caller A aborted"))
  await assert.rejects(startA, /caller A aborted/)
  resolveGate()
  const portB = await startB
  assert.ok(portB > 0)
})

// Real Windows smoke test, opt-in so the offline suite never depends on
// PowerShell Add-Type availability. Verifies the launch really detaches and
// the returned PID is a live, killable process.
test("win32: a real detached probe launches and stays alive", {
  skip: process.platform !== "win32" || process.env.DOUBAO_LAUNCH_REAL !== "1",
}, async () => {
  const r = launchDetachedWin32(process.execPath, ["-e", "setTimeout(function(){}, 5000)"])
  assert.equal(r.method, "breakaway")
  assert.ok(r.pid > 0)
  assert.doesNotThrow(() => process.kill(r.pid, 0))
  process.kill(r.pid)
})
