#!/usr/bin/env node
import { spawn } from "node:child_process"
import { readFile, readdir, unlink } from "node:fs/promises"
import { existsSync } from "node:fs"
import path from "node:path"
import { pathToFileURL, fileURLToPath } from "node:url"
import { scrubMulticaEnv } from "./desktop-harness.mjs"
import { killProcessTree } from "./process-utils.mjs"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const DEFAULT_GEMINI_BRIDGE_DIR = path.join(REPO_ROOT, "components", "gemini-desktop-bridge", "plugins", "gemini-desktop-bridge")
const DEFAULT_WIN32_HELPER = path.join(REPO_ROOT, "desktop_isolation", "win32.py")
const DEFAULT_DOUBAO_EXECUTABLES = ["DoubaoWork.exe", "Doubao.exe"]

function isDesktopInaccessibleError(text) {
  return /WinError 5|Access is denied|拒绝访问|OpenInputDesktop/i.test(String(text ?? ""))
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function defaultRunPython(args, { timeoutMs = 30000, cwd = REPO_ROOT } = {}) {
  return new Promise((resolve, reject) => {
    const configuredPython = process.env.GEMINI_BRIDGE_PYTHON || process.env.DOUBAO_ACP_PYTHON || "py.exe"
    const isPyLauncher = /^py(?:\.exe)?$/i.test(path.basename(configuredPython))
    const spawnArgs = [...(isPyLauncher ? ["-3"] : []), "-X", "utf8", ...args.map(String)]
    const child = spawn(configuredPython, spawnArgs, {
      cwd,
      env: {
        ...scrubMulticaEnv(process.env),
        PYTHONUTF8: "1",
        PYTHONIOENCODING: "utf-8",
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
    })
    const stdoutChunks = []
    const stderrChunks = []
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      killProcessTree(child)
      reject(new Error(`Command timed out after ${timeoutMs}ms.`))
    }, timeoutMs)
    child.stdout.on("data", (d) => stdoutChunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)))
    child.stderr.on("data", (d) => stderrChunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)))
    child.on("error", (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })
    child.on("exit", (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const stdout = Buffer.concat(stdoutChunks).toString("utf8")
      const stderr = Buffer.concat(stderrChunks).toString("utf8")
      const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
      if (lines.length === 0) {
        return reject(new Error(stderr.trim() || `exit code ${code}`))
      }
      try {
        resolve({ code, data: JSON.parse(lines.at(-1)), stderr: stderr.trim() })
      } catch {
        reject(new Error(`Invalid JSON output (exit ${code}): ${lines.at(-1)}`))
      }
    })
  })
}

function defaultRunGeminiBridge(bridgeDir, args, opts) {
  const serverPy = path.join(bridgeDir, "server.py")
  return defaultRunPython([serverPy, ...args], { ...opts, cwd: bridgeDir }).then((r) => r.data)
}

async function defaultResolveDoubaoDataDir() {
  const doubaoModule = path.join(REPO_ROOT, "components", "doubao-desktop-bridge", "src", "doubao.mjs")
  const mod = await import(pathToFileURL(doubaoModule).href)
  return mod.choose().dataDir
}

function matchingWindowPids(windows, executableNames) {
  const targets = new Set(executableNames.map((n) => n.toLowerCase()))
  const seen = new Set()
  const pids = []
  for (const win of Array.isArray(windows) ? windows : []) {
    const exe = path.win32.basename(String(win?.executable ?? "")).toLowerCase()
    const pid = Number(win?.pid)
    if (!pid || seen.has(pid)) continue
    if (targets.has(exe)) {
      seen.add(pid)
      pids.push(pid)
    }
  }
  return pids
}

async function probeCdp(port, fetchImpl, timeoutMs = 1500) {
  if (!Number.isInteger(port) || port <= 0 || port >= 65536) return false
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetchImpl(`http://127.0.0.1:${port}/json/version`, { signal: ctrl.signal })
    if (!res?.ok) return false
    const json = await res.json()
    return Boolean(json?.webSocketDebuggerUrl)
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

export async function checkGeminiHealth({
  bridgeDir = process.env.GEMINI_DESKTOP_BRIDGE_DIR || DEFAULT_GEMINI_BRIDGE_DIR,
  repair = false,
  restart = false,
  waitMs = 800,
  runBridge,
} = {}) {
  const callBridge = runBridge ?? ((args, opts) => defaultRunGeminiBridge(bridgeDir, args, opts))

  const classify = (res, errMessage = "") => {
    const rawMsg = errMessage || String(res?.message ?? "")
    if (isDesktopInaccessibleError(rawMsg)) {
      return { status: "desktop_inaccessible", ok: false, detail: rawMsg, action_needed: "unlock_desktop" }
    }
    if (errMessage) {
      return { status: "unhealthy", ok: false, detail: errMessage, action_needed: "restart" }
    }
    const rawStatus = String(res?.status ?? "unknown")
    const msg = String(res?.message ?? "")
    if (rawStatus === "ready") return { status: "ready", ok: true, detail: msg || "ready" }
    if (rawStatus === "busy") return { status: "busy", ok: true, detail: msg || "active job running" }
    if (rawStatus === "needs_login" || rawStatus === "authorization_pending") {
      return { status: rawStatus, ok: false, detail: msg || rawStatus, action_needed: "login" }
    }
    if (/Gemini is open on the main desktop|main desktop conflict|close that instance/i.test(msg)) {
      return { status: "main_desktop_conflict", ok: false, detail: msg, action_needed: "close_main_desktop" }
    }
    return { status: "unhealthy", ok: false, detail: msg || rawStatus, action_needed: "restart" }
  }

  let initial
  try {
    const res = await callBridge(["status"], { timeoutMs: 30000 })
    initial = classify(res)
  } catch (err) {
    initial = classify(null, err?.message ?? String(err))
  }

  const protectedStates = new Set(["busy", "main_desktop_conflict", "needs_login", "authorization_pending", "desktop_inaccessible"])
  const shouldRepair =
    (repair && initial.status === "unhealthy") ||
    (restart && !protectedStates.has(initial.status))

  if (!shouldRepair) {
    return { app: "gemini", ...initial, repaired: false }
  }

  let shutdownResult = null
  try {
    shutdownResult = await callBridge(["shutdown", "--force"], { timeoutMs: 25000 })
  } catch (err) {
    shutdownResult = { status: "error", message: err?.message ?? String(err) }
  }
  if (waitMs > 0) await sleep(waitMs)

  let post
  try {
    const res = await callBridge(["status"], { timeoutMs: 45000 })
    post = classify(res)
  } catch (err) {
    post = classify(null, err?.message ?? String(err))
  }

  return {
    app: "gemini",
    ...post,
    repaired: true,
    previous_status: initial.status,
    shutdown_status: shutdownResult?.status ?? "unknown",
  }
}

export async function checkDoubaoHealth({
  desktopName = process.env.DOUBAO_ACP_DESKTOP || "MulticaDoubao",
  desktopHelper = process.env.DOUBAO_ACP_DESKTOP_HELPER || DEFAULT_WIN32_HELPER,
  executableNames = DEFAULT_DOUBAO_EXECUTABLES,
  dataDir,
  repair = false,
  restart = false,
  force = false,
  runHelper,
  fetchImpl = fetch,
  readFileImpl = (p) => readFile(p, "utf8"),
  unlinkImpl = (p) => unlink(p),
  existsImpl = existsSync,
  isPidAlive = (pid) => {
    try { process.kill(pid, 0); return true } catch (err) { return err?.code === "EPERM" }
  },
} = {}) {
  const execHelper = runHelper ?? ((args, opts) => defaultRunPython([desktopHelper, ...args], opts).then((r) => r.data))
  const resolvedDataDir = dataDir ?? await defaultResolveDoubaoDataDir()

  let inspect
  try {
    inspect = await execHelper(
      ["--desktop", desktopName, "--inspect", "--inspect-default"],
      { timeoutMs: 20000 },
    )
  } catch (err) {
    const msg = err?.message ?? String(err)
    if (isDesktopInaccessibleError(msg)) {
      return {
        app: "doubao",
        status: "desktop_inaccessible",
        ok: false,
        detail: msg,
        action_needed: "unlock_desktop",
        repaired: false,
      }
    }
    return {
      app: "doubao",
      status: "unhealthy",
      ok: false,
      detail: msg,
      repaired: false,
    }
  }

  const defaultPids = matchingWindowPids(inspect?.default_windows, executableNames)
  const isolatedPids = matchingWindowPids(inspect?.windows, executableNames)

  if (defaultPids.length > 0) {
    return {
      app: "doubao",
      status: "main_desktop_conflict",
      ok: false,
      detail: `Doubao is open on the visible Default desktop (PID: ${defaultPids.join(", ")}). Refusing to touch it.`,
      default_pids: defaultPids,
      isolated_pids: isolatedPids,
      action_needed: "close_main_desktop",
      repaired: false,
    }
  }

  let port = 0
  let marker = ""
  const portFile = path.join(resolvedDataDir, "port")
  const launchedFile = path.join(resolvedDataDir, "launched")
  try {
    const rawPort = Number((await readFileImpl(portFile)).trim())
    if (Number.isInteger(rawPort) && rawPort > 0 && rawPort < 65536) port = rawPort
  } catch {}
  try {
    marker = (await readFileImpl(launchedFile)).trim()
  } catch {}

  const cdpReady = port ? await probeCdp(port, fetchImpl) : false
  const expectedMarker = `desktop=${desktopName} spawn ${port}`
  const markerMatches = Boolean(port && marker === expectedMarker)

  let status
  let ok
  let detail
  if (cdpReady && markerMatches) {
    status = "ready"
    ok = true
    detail = `Isolated CDP ready on 127.0.0.1:${port}`
  } else if (isolatedPids.length === 0 && !cdpReady) {
    status = "stopped"
    ok = true
    detail = "No isolated Doubao process running (will launch cleanly on next task)."
  } else {
    status = "stale_process"
    ok = false
    detail = cdpReady && !markerMatches
      ? `CDP port ${port} responded with unexpected desktop marker.`
      : `Isolated Doubao process(es) running without healthy CDP (PID: ${isolatedPids.join(", ") || "unknown"}).`
  }

  const shouldRepair = (repair && status === "stale_process") || restart
  if (!shouldRepair) {
    return {
      app: "doubao",
      status,
      ok,
      detail,
      port: port || null,
      isolated_pids: isolatedPids,
      repaired: false,
    }
  }

  if (!force && status === "ready") {
    const leaseDir = path.join(resolvedDataDir, "page-leases")
    const busyTargets = []
    if (existsImpl(leaseDir)) {
      try {
        const names = await readdir(leaseDir)
        const nowMs = Date.now()
        for (const name of names) {
          if (!name.endsWith(".json")) continue
          try {
            const lease = JSON.parse(await readFileImpl(path.join(leaseDir, name)))
            const pid = Number(lease?.pid)
            const heartbeatAt = Number(lease?.heartbeatAt) || 0
            if (lease?.state === "busy" && Number.isInteger(pid) && pid > 0 && nowMs - heartbeatAt < 5 * 60 * 1000 && isPidAlive(pid)) {
              busyTargets.push(lease.targetId || name)
            }
          } catch {}
        }
      } catch {}
    }
    if (busyTargets.length > 0) {
      return {
        app: "doubao",
        status: "busy",
        ok: true,
        detail: `Refusing to restart Doubao while ${busyTargets.length} page lease(s) are busy.`,
        port: port || null,
        busy_targets: busyTargets,
        repaired: false,
      }
    }
  }

  let killResult
  try {
    killResult = await execHelper(
      ["--desktop", desktopName, "--terminate-isolated", "--executable", executableNames.join(",")],
      { timeoutMs: 25000 },
    )
  } catch (err) {
    return {
      app: "doubao",
      status: "unhealthy",
      ok: false,
      detail: `Failed to terminate isolated Doubao process: ${err?.message ?? err}`,
      repaired: false,
    }
  }

  if (killResult?.status === "refused") {
    return {
      app: "doubao",
      status: "main_desktop_conflict",
      ok: false,
      detail: "Termination refused because Doubao is open on the Default desktop.",
      default_pids: killResult.default_pids ?? [],
      repaired: false,
    }
  }

  if (killResult?.status === "failed" || killResult?.status === "partial") {
    return {
      app: "doubao",
      status: "unhealthy",
      ok: false,
      detail: `Isolated termination incomplete: ${JSON.stringify(killResult)}`,
      terminated_pids: killResult.terminated_pids ?? [],
      failed_pids: killResult.failed_pids ?? [],
      repaired: false,
    }
  }

  // Only clear stale port & marker files; never touch profile/.
  for (const staleFile of [portFile, launchedFile]) {
    if (existsImpl(staleFile)) {
      await unlinkImpl(staleFile).catch(() => {})
    }
  }

  return {
    app: "doubao",
    status: "restarted_idle",
    ok: true,
    detail: "Cleaned stale isolated process and port/marker files; ready for clean launch on next task.",
    previous_status: status,
    terminated_pids: killResult?.terminated_pids ?? [],
    repaired: true,
  }
}

export async function runDesktopHealth({
  target = "all",
  repair = false,
  restart = false,
  doubaoOptions = {},
  geminiOptions = {},
} = {}) {
  const results = {}
  if (target === "all" || target === "doubao") {
    results.doubao = await checkDoubaoHealth({ repair, restart, ...doubaoOptions })
  }
  if (target === "all" || target === "gemini") {
    results.gemini = await checkGeminiHealth({ repair, restart, ...geminiOptions })
  }
  const ok = Object.values(results).every((r) => Boolean(r?.ok))
  return {
    ok,
    timestamp: new Date().toISOString(),
    results,
  }
}

function parseArgs(argv) {
  let target = "all"
  let repair = false
  let restart = false
  let compact = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--target") target = argv[++i] || "all"
    else if (a === "--repair") repair = true
    else if (a === "--restart") restart = true
    else if (a === "--compact") compact = true
    else throw new Error(`Unknown flag: ${a}`)
  }
  if (!["all", "doubao", "gemini"].includes(target)) {
    throw new Error(`Invalid --target: ${target} (expected all|doubao|gemini)`)
  }
  return { target, repair, restart, compact }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const opts = parseArgs(process.argv.slice(2))
  runDesktopHealth(opts)
    .then((report) => {
      process.stdout.write(`${opts.compact ? JSON.stringify(report) : JSON.stringify(report, null, 2)}\n`)
      process.exitCode = report.ok ? 0 : 1
    })
    .catch((err) => {
      const payload = { ok: false, error: err?.message ?? String(err) }
      process.stdout.write(`${opts.compact ? JSON.stringify(payload) : JSON.stringify(payload, null, 2)}\n`)
      process.exitCode = 1
    })
}
