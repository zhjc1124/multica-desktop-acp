#!/usr/bin/env node
// Real-entry-point parallel capability probe for the Gemini Desktop bridge.
//
// One runtime process (harness/acp-runtime.mjs, --driver gemini --adapter none
// --concurrency 2) opens two sessions on two temporary working directories
// that carry different task ids, sends both marker prompts at once, and
// observes whether the two turns run at the same time or queue behind each
// other. The verdict is computed only from observed signals:
//
//   * job records sampled read-only from the bridge state directory
//     (gd-*.json for submitted jobs, pending-gd-*.json for queued jobs);
//   * the runtime's own task-start log lines on stderr;
//   * the read-only window inventory (scripts/probe_windows.py) before and
//     after the run.
//
// The sampler never calls the bridge API: polling a job through the bridge
// would advance the queue and change the very behaviour being measured.
//
// PARALLEL needs maxRunning >= 2 and overlapMs > 5000 (two records in status
// "running" at the same sampling instant, accumulated over the run); anything
// else is SERIAL. With the current one-active-job bridge the expected result
// is SERIAL with queuedWhileOtherRunning = true.
//
// Usage:
//   node components/gemini-desktop-bridge/scripts/verify-parallel.mjs \
//     --runtime-parallel --output json
//
//   --runtime-default     start the runtime without --concurrency (defaults)
//   --concurrency N       runtime queue size for this run (1..4, default 2)
//   --report-file PATH    also write the JSON report to PATH
//   --work-root DIR       parent directory for temporary session dirs (defaults
//                         to GEMINI_DEFAULT_FOLDER or ~/Documents/multica if it
//                         exists, else os.tmpdir())
//   --turn-timeout-ms N   per-turn timeout (default 420000)
//   --keep-dirs           keep the temporary working directories for debugging
//
// Preconditions (refused with exit code 2 before anything is launched):
//   * the bridge state directory holds no unfinished job;
//   * the isolated desktop is not the visible input desktop;
//   * a signed-in Gemini window exists on the isolated desktop (the probe
//     script reports it); the main desktop must not run Gemini (the bridge
//     itself refuses that at the first action).
// Run from a plain shell while no Gemini turn is in progress.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { fileURLToPath } from "node:url"

const componentRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const repoRoot = path.dirname(path.dirname(componentRoot))

export function parseGeminiVerifyArgs(argv = []) {
  const opt = (name, fallback) => {
    const index = argv.indexOf(`--${name}`)
    return index >= 0 && argv[index + 1] && !argv[index + 1].startsWith("--") ? argv[index + 1] : fallback
  }
  const runtimeParallel = argv.includes("--runtime-parallel")
  const cancelMidTurn = argv.includes("--cancel-mid-turn")
  const runtimeDefault = argv.includes("--runtime-default")
  const asJson = opt("output", "json") === "json"
  const reportFile = opt("report-file", "")
  const workRoot = opt("work-root", "")
  const keepDirs = argv.includes("--keep-dirs")
  const concurrency = Number(opt("concurrency", "2"))
  const turnTimeoutMs = Math.max(30000, Number(opt("turn-timeout-ms", "420000")) || 420000)
  if (!runtimeParallel && !cancelMidTurn) {
    throw Object.assign(new Error("pass --runtime-parallel and/or --cancel-mid-turn"), { code: "usage" })
  }
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 4) {
    throw Object.assign(new Error(`--concurrency must be an integer 1..4, received ${opt("concurrency", "2")}`), { code: "usage" })
  }
  return { runtimeParallel, cancelMidTurn, runtimeDefault, asJson, reportFile, workRoot, keepDirs, concurrency, turnTimeoutMs }
}

function resolveWorkRoot(explicitRoot = "") {
  if (explicitRoot) {
    const resolved = path.resolve(explicitRoot)
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw Object.assign(new Error(`--work-root is not an existing directory: ${redact(resolved)}`), { code: "usage" })
    }
    return { root: resolved, explicit: true }
  }
  const candidate = process.env.GEMINI_DEFAULT_FOLDER || path.join(os.homedir(), "Documents", "multica")
  if (candidate) {
    try {
      if (fs.statSync(candidate).isDirectory()) {
        return { root: path.resolve(candidate), explicit: false }
      }
    } catch { /* fall back to tmpdir */ }
  }
  return { root: os.tmpdir(), explicit: false }
}

export function evaluateGeminiCancelVerdict(record) {
  const checks = record?.checks ?? {}
  const errors = Array.isArray(record?.errors) ? record.errors : []
  const ok = errors.length === 0
    && checks.cancelledA === true
    && checks.completedB === true
    && checks.isolatedB === true
    && checks.cleanAfter === true
  return ok ? "PASS" : "FAIL"
}

const isMain = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
let parsedArgs = {
  runtimeParallel: false, cancelMidTurn: false, runtimeDefault: false,
  asJson: true, reportFile: "", workRoot: "", keepDirs: false, concurrency: 2, turnTimeoutMs: 420000,
}
const stamp = () => `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const redact = (value) => String(value).replaceAll(os.homedir(), "<home>").replaceAll(os.homedir().replaceAll("\\", "/"), "<home>")

const STATE = process.env.GEMINI_DESKTOP_BRIDGE_STATE_DIR
  || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "GeminiDesktopBridge", "state")
const TERMINAL = new Set(["completed", "failed", "cancelled", "detached"])
const JOB_FILE = /^gd-[0-9a-f]{32}\.json$/
const PENDING_FILE = /^pending-gd-[0-9a-f]{32}\.json$/

function report(body) {
  const text = JSON.stringify(body, null, 2)
  if (parsedArgs.asJson) process.stdout.write(text + "\n")
  else process.stdout.write(`${body.verdict ?? body.code ?? "DONE"}\n${text}\n`)
  if (parsedArgs.reportFile) {
    try { fs.writeFileSync(parsedArgs.reportFile, text + "\n", "utf8") } catch (cause) {
      process.stderr.write(`report file was not written: ${redact(cause?.message ?? cause)}\n`)
    }
  }
}

function refuse(code, message) {
  report({ ok: false, code, error: message, verdict: "REFUSED" })
  process.exit(2)
}

// readJobs samples the state directory read-only. A record being replaced is
// skipped; the next sample sees it. Only files matching the bridge's own
// naming are read, and parsing never writes anything back.
function readJobs() {
  let names = []
  try { names = fs.readdirSync(STATE) } catch { return [] }
  const jobs = []
  for (const name of names) {
    if (!JOB_FILE.test(name) && !PENDING_FILE.test(name)) continue
    try {
      const job = JSON.parse(fs.readFileSync(path.join(STATE, name), "utf8"))
      if (job && typeof job === "object" && typeof job.job_id === "string" && typeof job.status === "string") {
        jobs.push({ file: name, queued: PENDING_FILE.test(name), ...job })
      }
    } catch { /* mid-replace or unreadable; the next sample retries */ }
  }
  return jobs
}

function unfinishedJobs() {
  return readJobs().filter((job) => job.queued || !TERMINAL.has(job.status))
}

// probeWindows runs the read-only window inventory. It refuses (exit 2) when
// the isolated desktop is visible or a job is unfinished, and reports exit 3
// when no window was found. It never clicks, navigates or starts the app.
function probeWindows(outputPath) {
  return new Promise((resolve) => {
    const python = process.env.GEMINI_BRIDGE_PYTHON || "py.exe"
    const isPyLauncher = /^py(?:\.exe)?$/i.test(path.basename(python))
    const child = spawn(python, [
      ...(isPyLauncher ? ["-3"] : []), "-X", "utf8",
      path.join(componentRoot, "scripts", "probe_windows.py"), "--output", outputPath,
    ], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
    let stderr = ""
    child.stderr.on("data", (d) => { stderr += d })
    child.on("error", (cause) => resolve({ exitCode: -1, stderr: String(cause.message || cause), windows: null }))
    child.on("close", (code) => {
      let windows = null
      try { windows = JSON.parse(fs.readFileSync(outputPath, "utf8")) } catch { /* no output on refusal */ }
      resolve({ exitCode: code ?? -1, stderr: redact(stderr.trim()).slice(0, 500), windows })
    })
  })
}

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(Object.assign(new Error(label), { code: "runtime_timeout" })), ms)
      timer.unref?.()
    }),
  ])
}

// Minimal JSON-RPC client over the runtime's stdio: stdout carries NDJSON
// answers, stderr carries the task log.
function runtimeClient(child) {
  const waiting = new Map()
  let nextId = 1
  let buffer = ""
  child.stdout.on("data", (chunk) => {
    buffer += chunk
    let index
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (!line) continue
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      const entry = msg.id !== undefined ? waiting.get(msg.id) : undefined
      if (!entry) continue
      waiting.delete(msg.id)
      if (msg.error) entry.reject(Object.assign(new Error(msg.error.message || "runtime request failed"), { code: msg.error.code }))
      else entry.resolve(msg.result)
    }
  })
  const failAll = (error) => {
    for (const entry of waiting.values()) entry.reject(error)
    waiting.clear()
  }
  child.once("exit", (code) => failAll(Object.assign(new Error(`runtime exited early (code ${code})`), { code: "runtime_exit" })))
  return {
    request(method, params) {
      const id = nextId++
      return new Promise((resolve, reject) => {
        waiting.set(id, { resolve, reject })
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
      })
    },
    notify(method, params) {
      try { child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n") } catch { /* already closed */ }
    },
  }
}

async function parallelRuntime() {
  const { runtimeDefault, workRoot, concurrency, turnTimeoutMs, keepDirs } = parsedArgs
  const resolvedWork = resolveWorkRoot(workRoot)
  const tag = stamp()
  const markers = [`GPAR-A-${tag}`, `GPAR-B-${tag}`]
  const issueIds = [randomUUID(), randomUUID()]
  // The context files deliberately carry no agent id, so the harness derives
  // the scope from the driver name: gemini:issue:<id>.
  const scopes = issueIds.map((id) => `gemini:issue:${id}`)
  const record = {
    launch: null, workRoot: redact(resolvedWork.root), scopes, maxRunning: 0, overlapMs: 0, queuedWhileOtherRunning: false,
    bothRunningObserved: false, conversationAddresses: ["", ""], distinctConversations: false,
    isolated: false, followUps: { ok: false, recalledMarker: [false, false], sameConversations: false },
    activeAfter: [], windowAliveAfter: false, bridgeWindowBefore: null, bridgeWindowAfter: null,
    taskStartScopes: [], stopReasons: ["", ""], runtimeConcurrency: null, exitCode: null,
    jobTimeline: {}, replyExcerpt: ["", ""], verdict: "SERIAL", checks: {}, notes: [], errors: [],
  }

  const dirs = issueIds.map((id) => {
    const dir = fs.mkdtempSync(path.join(resolvedWork.root, "gemini-par-"))
    fs.mkdirSync(path.join(dir, ".multica"), { recursive: true })
    fs.writeFileSync(path.join(dir, ".multica", "daemon_task_context.json"), JSON.stringify({ issue_id: id }))
    return dir
  })

  const runtimeArgs = ["--driver", "gemini", "--adapter", "none"]
  if (resolvedWork.explicit) runtimeArgs.push("--default-folder", resolvedWork.root)
  if (!runtimeDefault) runtimeArgs.push("--concurrency", String(concurrency))
  record.launch = { concurrency: runtimeDefault ? "default" : String(concurrency), args: runtimeArgs }
  const child = spawn(process.execPath, [path.join(repoRoot, "harness", "acp-runtime.mjs"), ...runtimeArgs],
    { stdio: ["pipe", "pipe", "pipe"] })
  let stderr = ""
  child.stderr.on("data", (d) => { stderr += d })
  child.on("error", (cause) => { record.errors.push(redact(cause.message || String(cause))) })
  child.stdin.on("error", () => {})
  const exited = new Promise((resolve) => {
    child.once("exit", (code) => resolve(code ?? -1))
    child.once("error", () => resolve(-1))
  })
  const rpc = runtimeClient(child)
  const sessionIds = []
  const sentAt = [0, 0], replyAt = [0, 0]
  let stopSampling = false
  let sampling = null

  // The sampler watches only this run's two scopes. Running overlap is
  // accumulated from sample deltas while two records are "running" at once;
  // a stalled loop never contributes more than one second per gap.
  const timeline = new Map()
  const conversationOf = new Map()
  let lastSampleAt = Date.now()
  const sampleOnce = () => {
    const now = Date.now()
    const dt = Math.min(1000, Math.max(0, now - lastSampleAt))
    lastSampleAt = now
    const ours = readJobs().filter((job) => scopes.includes(job.scope))
    const running = ours.filter((job) => !job.queued && job.status === "running")
    record.maxRunning = Math.max(record.maxRunning, running.length)
    if (running.length >= 2) {
      record.overlapMs += dt
      const addresses = running.map((job) => String(job.conversation || ""))
      if (addresses.every(Boolean) && new Set(addresses).size >= 2) {
        record.bothRunningObserved = true
        record.conversationAddresses = addresses.slice(0, 2)
      }
    }
    if (running.length >= 1 && ours.some((job) => job.queued)) record.queuedWhileOtherRunning = true
    for (const job of ours) {
      const entry = timeline.get(job.job_id) || { scope: job.scope, transitions: [] }
      if (entry.transitions.at(-1)?.status !== job.status) entry.transitions.push({ status: job.status, at: now })
      timeline.set(job.job_id, entry)
      if (job.conversation) conversationOf.set(job.scope, String(job.conversation))
    }
  }

  try {
    await withTimeout(rpc.request("initialize", { protocolVersion: 1, clientCapabilities: {} }), 120000, "runtime initialize timed out")
    for (const dir of dirs) {
      const res = await withTimeout(rpc.request("session/new", { cwd: dir }), 120000, "runtime session/new timed out")
      sessionIds.push(res.sessionId)
    }
    // Keep sampling through the follow-up round as well: conversation
    // addresses and queued/running transitions of the follow-up jobs are
    // part of the evidence (session stickiness is checked after them).
    sampling = (async () => {
      while (!stopSampling) {
        try { sampleOnce() } catch (cause) { record.notes.push("sampler: " + redact(cause?.message ?? cause)) }
        await sleep(250)
      }
    })()
    const promptOf = (i) => markers[i] + "：请记住这个测试标记，先思考几秒，再只回复该标记。"
    const first = [0, 1].map((i) => {
      sentAt[i] = Date.now()
      return withTimeout(
        rpc.request("session/prompt", { sessionId: sessionIds[i], prompt: [{ type: "text", text: promptOf(i) }] }),
        turnTimeoutMs, `runtime turn ${i + 1} timed out`,
      ).then((result) => { replyAt[i] = Date.now(); return result })
    })
    const settled = await Promise.allSettled(first)
    const results = settled.map((s) => {
      if (s.status === "fulfilled") return s.value
      record.errors.push(redact(s.reason?.message ?? s.reason))
      return null
    })
    record.stopReasons = results.map((r) => r?.stopReason || "")
    const texts = results.map((r) => String(r?.finalText ?? ""))
    record.isolated = texts[0].includes(markers[0]) && !texts[0].includes(markers[1])
      && texts[1].includes(markers[1]) && !texts[1].includes(markers[0])
    record.replyExcerpt = texts.map((text) => redact(text).slice(0, 400))
    record.turnMs = [0, 1].map((i) => sentAt[i] && replyAt[i] ? replyAt[i] - sentAt[i] : null)
    // Sample once more so the terminal transitions land in the timeline.
    try { sampleOnce() } catch { /* sampler notes already cover read errors */ }
    const conversationsBeforeFollow = scopes.map((scope) => conversationOf.get(scope) || "")
    if (!record.bothRunningObserved) record.conversationAddresses = conversationsBeforeFollow.slice()
    if (results.every((r) => r?.stopReason === "end_turn")) {
      const follow = [0, 1].map((i) => withTimeout(
        rpc.request("session/prompt", { sessionId: sessionIds[i], prompt: [{ type: "text", text: "请仅凭对话上下文，原样回复我上一条消息里的完整测试标记。只给标记，无需调用工具。" }] }),
        turnTimeoutMs, `runtime follow-up ${i + 1} timed out`,
      ))
      const followSettled = await Promise.allSettled(follow)
      const followResults = followSettled.map((s) => {
        if (s.status === "fulfilled") return s.value
        record.errors.push(redact(s.reason?.message ?? s.reason))
        return null
      })
      record.followUps.recalledMarker = followResults.map((r, i) => String(r?.finalText ?? "").trim() === markers[i])
      // Job-record writes can lag the RPC resolution by a poll cycle (the
      // conversation address may still be the pre-follow-up one). Sample a
      // few more times so the final addresses land before comparing them.
      for (let k = 0; k < 8; k++) {
        try { sampleOnce() } catch { /* sampler notes already cover read errors */ }
        await sleep(400)
      }
      const conversationsAfterFollow = scopes.map((scope) => conversationOf.get(scope) || "")
      record.followUps.sameConversations = scopes.every((scope, i) =>
        !!conversationsBeforeFollow[i] && conversationsAfterFollow[i] === conversationsBeforeFollow[i])
      record.followUps.conversations = { before: conversationsBeforeFollow, after: conversationsAfterFollow }
      record.followUps.ok = record.followUps.recalledMarker.every(Boolean) && record.followUps.sameConversations
    }
  } catch (cause) {
    record.errors.push(redact(cause?.message ?? cause))
  } finally {
    stopSampling = true
    if (sampling) await sampling.catch(() => {})
    for (const sessionId of sessionIds) rpc.notify("session/cancel", { sessionId })
    try { child.stdin.end() } catch { /* already closed */ }
    const killTimer = setTimeout(() => { try { child.kill() } catch { /* already gone */ } }, 60000)
    killTimer.unref?.()
    record.exitCode = await exited
    clearTimeout(killTimer)
    const ready = [...stderr.matchAll(/ready driver=gemini concurrency=(\d+)/g)]
    record.runtimeConcurrency = Number(ready.at(-1)?.[1]) || null
    if (stderr.trim()) {
      record.runtimeStderr = redact(stderr).trim().slice(-8000)
      process.stderr.write("[runtime stderr]\n" + record.runtimeStderr + "\n")
    }
  }
  record.taskStartScopes = [...stderr.matchAll(/task start [^\n]*scope=(\S+)/g)].map((m) => m[1])
  record.jobTimeline = Object.fromEntries(timeline)
  const [addrA, addrB] = record.conversationAddresses
  record.distinctConversations = !!addrA && !!addrB && addrA !== addrB

  // After the run: no record of this run stays unfinished, and the bridge
  // window survives. The window inventory is read-only and refuses to run
  // while any job is unfinished, so a refusal here is itself a signal.
  record.activeAfter = unfinishedJobs().filter((job) => scopes.includes(job.scope))
    .map((job) => ({ job_id: job.job_id, status: job.status }))
  const probeAfter = await probeWindows(path.join(os.tmpdir(), `gemini-par-probe-after-${tag}.json`))
  record.probeAfter = { exitCode: probeAfter.exitCode, stderr: probeAfter.stderr }
  const bridgeAfter = probeAfter.windows?.windows?.find((w) => w.bridge_window) || null
  record.bridgeWindowAfter = bridgeAfter ? { handle: bridgeAfter.handle, pid: bridgeAfter.pid } : null
  record.windowAliveAfter = probeAfter.exitCode === 0 && !!bridgeAfter
  try { fs.rmSync(path.join(os.tmpdir(), `gemini-par-probe-after-${tag}.json`), { force: true }) } catch { /* best effort */ }

  const scopesOk = record.taskStartScopes.length >= 2
    && scopes.every((scope) => record.taskStartScopes.includes(scope))
    && record.taskStartScopes.every((scope) => scopes.includes(scope))
  record.checks = {
    endTurn: record.stopReasons.every((reason) => reason === "end_turn"),
    scopes: scopesOk,
    isolated: record.isolated,
    followUps: record.followUps.ok,
    cleanAfter: record.activeAfter.length === 0 && record.windowAliveAfter,
    runtimeConcurrency: runtimeDefault ? record.runtimeConcurrency === 4 : record.runtimeConcurrency === concurrency,
  }
  record.verdict = record.maxRunning >= 2 && record.overlapMs > 5000 ? "PARALLEL" : "SERIAL"
  record.ok = !record.errors.length && record.checks.endTurn && record.checks.scopes && record.checks.isolated
  if (!keepDirs) {
    for (const dir of dirs) {
      try { fs.rmSync(dir, { recursive: true, force: true }) } catch { record.notes.push("temporary work folder was not removed: " + redact(dir)) }
    }
  } else {
    record.notes.push("temporary work folders kept: " + dirs.map(redact).join(", "))
  }
  return record
}

async function parallelRuntimeCancel() {
  const { runtimeDefault, workRoot, concurrency, turnTimeoutMs, keepDirs } = parsedArgs
  const resolvedWork = resolveWorkRoot(workRoot)
  const tag = stamp()
  const markers = [`GPARC-A-${tag}`, `GPARC-B-${tag}`]
  const issueIds = [randomUUID(), randomUUID()]
  const scopes = issueIds.map((id) => `gemini:issue:${id}`)
  const record = {
    scenario: "cancel-mid-turn", workRoot: redact(resolvedWork.root), scopes, cancelSentAt: 0, sawRunningA: false,
    stopReasons: ["", ""], isolatedB: false, activeAfter: [], windowAliveAfter: false,
    exitCode: null, checks: {}, verdict: "FAIL", ok: false, notes: [], errors: [],
  }
  const dirs = issueIds.map((id) => {
    const dir = fs.mkdtempSync(path.join(resolvedWork.root, "gemini-par-cancel-"))
    fs.mkdirSync(path.join(dir, ".multica"), { recursive: true })
    fs.writeFileSync(path.join(dir, ".multica", "daemon_task_context.json"), JSON.stringify({ issue_id: id }))
    return dir
  })
  const runtimeArgs = ["--driver", "gemini", "--adapter", "none"]
  if (resolvedWork.explicit) runtimeArgs.push("--default-folder", resolvedWork.root)
  if (!runtimeDefault) runtimeArgs.push("--concurrency", String(concurrency))
  record.launch = { concurrency: runtimeDefault ? "default" : String(concurrency), args: runtimeArgs }
  const child = spawn(process.execPath, [path.join(repoRoot, "harness", "acp-runtime.mjs"), ...runtimeArgs],
    { stdio: ["pipe", "pipe", "pipe"] })
  let stderr = ""
  child.stderr.on("data", (d) => { stderr += d })
  child.on("error", (cause) => { record.errors.push(redact(cause.message || String(cause))) })
  child.stdin.on("error", () => {})
  const exited = new Promise((resolve) => {
    child.once("exit", (code) => resolve(code ?? -1))
    child.once("error", () => resolve(-1))
  })
  const rpc = runtimeClient(child)
  const sessionIds = []
  try {
    await withTimeout(rpc.request("initialize", { protocolVersion: 1, clientCapabilities: {} }), 120000, "runtime initialize timed out")
    for (const dir of dirs) {
      const res = await withTimeout(rpc.request("session/new", { cwd: dir }), 120000, "runtime session/new timed out")
      sessionIds.push(res.sessionId)
    }
    const promptA = `${markers[0]}：请先分点详细分析 6 个工程主题（锁竞争、池化复用、超时退避、幂等性、隔离桌面、日志观测），每点写 3 句，最后单独回复标记 ${markers[0]}。`
    const promptB = `${markers[1]}：请记住这个测试标记，先思考几秒，再只回复该标记。`
    const sentAt = Date.now()
    const turnA = withTimeout(rpc.request("session/prompt", { sessionId: sessionIds[0], prompt: [{ type: "text", text: promptA }] }), turnTimeoutMs, "cancel turn A timed out")
    const turnB = withTimeout(rpc.request("session/prompt", { sessionId: sessionIds[1], prompt: [{ type: "text", text: promptB }] }), turnTimeoutMs, "cancel turn B timed out")
    while (Date.now() - sentAt < 45000) {
      const jobA = readJobs().find((j) => j.scope === scopes[0])
      if (jobA && !jobA.queued && jobA.status === "running") {
        record.sawRunningA = true
        break
      }
      if (jobA && !jobA.queued && TERMINAL.has(jobA.status)) break
      await sleep(250)
    }
    record.cancelSentAt = Date.now()
    rpc.notify("session/cancel", { sessionId: sessionIds[0] })
    const [settledA, settledB] = await Promise.allSettled([turnA, turnB])
    const resA = settledA.status === "fulfilled" ? settledA.value : null
    const resB = settledB.status === "fulfilled" ? settledB.value : null
    if (settledA.status === "rejected") record.errors.push("turnA: " + redact(settledA.reason?.message ?? settledA.reason))
    if (settledB.status === "rejected") record.errors.push("turnB: " + redact(settledB.reason?.message ?? settledB.reason))
    record.stopReasons = [resA?.stopReason || "", resB?.stopReason || ""]
    const textB = String(resB?.finalText ?? "")
    record.isolatedB = textB.includes(markers[1]) && !textB.includes(markers[0])
    record.replyExcerptB = redact(textB).slice(0, 400)
  } catch (cause) {
    record.errors.push(redact(cause?.message ?? cause))
  } finally {
    for (const sessionId of sessionIds) rpc.notify("session/cancel", { sessionId })
    try { child.stdin.end() } catch { /* already closed */ }
    const killTimer = setTimeout(() => { try { child.kill() } catch { /* already gone */ } }, 60000)
    killTimer.unref?.()
    record.exitCode = await exited
    clearTimeout(killTimer)
    if (stderr.trim()) {
      record.runtimeStderr = redact(stderr).trim().slice(-8000)
      process.stderr.write("[runtime stderr]\n" + record.runtimeStderr + "\n")
    }
  }
  record.activeAfter = unfinishedJobs().filter((job) => scopes.includes(job.scope))
    .map((job) => ({ job_id: job.job_id, status: job.status }))
  const probeAfter = await probeWindows(path.join(os.tmpdir(), `gemini-par-cancel-after-${tag}.json`))
  record.probeAfter = { exitCode: probeAfter.exitCode, stderr: probeAfter.stderr }
  const bridgeAfter = probeAfter.windows?.windows?.find((w) => w.bridge_window) || null
  record.windowAliveAfter = probeAfter.exitCode === 0 && !!bridgeAfter
  try { fs.rmSync(path.join(os.tmpdir(), `gemini-par-cancel-after-${tag}.json`), { force: true }) } catch { /* best effort */ }
  record.checks = {
    cancelledA: record.stopReasons[0] === "cancelled",
    completedB: record.stopReasons[1] === "end_turn",
    isolatedB: record.isolatedB,
    cleanAfter: record.activeAfter.length === 0 && record.windowAliveAfter,
  }
  record.verdict = evaluateGeminiCancelVerdict(record)
  record.ok = record.verdict === "PASS"
  if (!keepDirs) {
    for (const dir of dirs) {
      try { fs.rmSync(dir, { recursive: true, force: true }) } catch { record.notes.push("temporary work folder was not removed: " + redact(dir)) }
    }
  } else {
    record.notes.push("temporary work folders kept: " + dirs.map(redact).join(", "))
  }
  return record
}

if (isMain) {
  try {
    parsedArgs = parseGeminiVerifyArgs(process.argv.slice(2))
  } catch (cause) {
    refuse(cause?.code || "usage", cause?.message ?? String(cause))
  }
  // Refuse before launching anything when the bridge is not idle.
  const busy = unfinishedJobs()
  if (busy.length) {
    refuse("bridge_busy", `the bridge state directory holds ${busy.length} unfinished job(s); run this probe while no turn is running`)
  }
  const probeBeforePath = path.join(os.tmpdir(), `gemini-par-probe-before-${stamp()}.json`)
  const probeBefore = await probeWindows(probeBeforePath)
  try { fs.rmSync(probeBeforePath, { force: true }) } catch { /* best effort */ }
  if (probeBefore.exitCode === 2) {
    refuse("probe_refused", `window probe refused before the run: ${probeBefore.stderr || "isolated desktop visible or a job is unfinished"}`)
  }
  if (probeBefore.exitCode !== 0) {
    refuse("no_window", `no signed-in Gemini window on the isolated desktop (probe exit ${probeBefore.exitCode}); start it before running this probe`)
  }
  const bridgeBefore = probeBefore.windows?.windows?.find((w) => w.bridge_window) || null
  const output = parsedArgs.runtimeParallel ? await parallelRuntime() : { ok: true, notes: [] }
  if (parsedArgs.runtimeParallel) {
    output.bridgeWindowBefore = bridgeBefore ? { handle: bridgeBefore.handle, pid: bridgeBefore.pid } : null
  }
  if (parsedArgs.cancelMidTurn) {
    const cancelRecord = await parallelRuntimeCancel()
    cancelRecord.bridgeWindowBefore = bridgeBefore ? { handle: bridgeBefore.handle, pid: bridgeBefore.pid } : null
    if (!parsedArgs.runtimeParallel) {
      report(cancelRecord)
      process.exit(cancelRecord.ok ? 0 : 1)
    }
    output.cancelMidTurn = cancelRecord
    output.ok = Boolean(output.ok && cancelRecord.ok)
  }
  report(output)
  process.exit(output.ok ? 0 : 1)
}