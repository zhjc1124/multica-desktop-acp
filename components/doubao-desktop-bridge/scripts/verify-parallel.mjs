#!/usr/bin/env node
// Real-client parallel capability probe for the Doubao Work ACP adapter.
//
// Experiment A: two ACP harness processes run at once (current locked path).
// Experiment B: two independent CDP page targets run a task at once, in cloud
// and local mode, sampling both pages for simultaneous busy/overlap and
// checking that replies and output files stay isolated.
// --runtime-parallel adds the entry-point segment: one runtime process
// (harness/acp-runtime.mjs, --driver doubao --adapter none --mode cloud
// --concurrency 2) opens two sessions on two working directories that carry
// different task ids, sends both prompts at once and checks that the turns
// overlap on two leased pages with isolated replies and warm follow-ups.
// --skip-probe leaves out the default runs so that segment can run alone.
//
// The verdict is reported from observed signals, never inferred: PASS needs
// both busy at the same instant, a positive overlap window, no errors, clean
// isolation, a follow-up on each conversation and a surviving desktop window.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { fileURLToPath } from "node:url"
import { CLOUD, Doubao, STATE, READ, READ_AUTH, READ_CONFIRM, SEND, SEND_COUNT, STOP, conversationIdOf, ensureFreshTask, fill, pickModel, readAfter, resolveModel, waitPageReady } from "../src/doubao.mjs"
import { LOCAL, attachProject } from "../src/local-project.mjs"
import { browserCall, Page, sleep, targets } from "../src/cdp.mjs"
import { NEW_PAGE_URL, workKeyOf } from "../src/page-pool.mjs"
import { isChat } from "../src/chat-url.mjs"
import { listProjectPaths } from "../src/cwd-project.mjs"
import { composeTextPrompt } from "../src/prompt-hygiene.mjs"
import { buildTextReply, resolveTextModeOptions } from "../src/doubao-harness.mjs"
import { readVerifiedFile } from "../src/verified-file.mjs"
import { checkPermitCompliance } from "../src/confirm.mjs"
import { MAX_CONCURRENCY } from "../src/concurrency.mjs"

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const PERMIT_VALUES = new Set(["ask", "auto", "full"])
const PERMIT_MISMATCH_RE = /doubao_permit_mismatch|权限核验失败|permit_exceeds_requested/i

export function parseVerifyArgs(argv = []) {
  const opt = (name, fallback) => {
    const index = argv.indexOf(`--${name}`)
    return index >= 0 && argv[index + 1] && !argv[index + 1].startsWith("--") ? argv[index + 1] : fallback
  }
  const mode = ["both", "cloud", "local"].includes(opt("mode", "both")) ? opt("mode", "both") : "both"
  const rounds = Math.min(5, Math.max(1, Number(opt("rounds", "2")) || 2))
  const project = opt("project", "multica")
  const model = opt("model", "glm-5.4")
  const asJson = opt("output", "json") === "json"
  const harnessParallel = argv.includes("--harness-parallel")
  const runtimeParallel = argv.includes("--runtime-parallel")
  const cancelMidTurn = argv.includes("--cancel-mid-turn")
  const crossProject = opt("cross-project", "")
  const projectDirBOpt = opt("project-dir-b", "")
  const crossPermit = opt("cross-permit", "")
  const permitAOpt = opt("permit-a", "")
  const skipProbe = argv.includes("--skip-probe")
  const runtimeMode = opt("runtime-mode", "cloud")
  const runtimeDefault = argv.includes("--runtime-default")
  const runtimeConcurrency = runtimeDefault ? MAX_CONCURRENCY : 2
  const projectDirOpt = opt("project-dir", "")
  const manifestDirOpt = opt("manifest-dir", "")
  const cleanup = !argv.includes("--no-cleanup")
  const hasRuntimeSegment = runtimeParallel || cancelMidTurn || Boolean(crossProject) || Boolean(crossPermit)

  if (skipProbe && !hasRuntimeSegment) {
    throw Object.assign(new Error("--skip-probe requires --runtime-parallel, --cancel-mid-turn, --cross-project, or --cross-permit"), { code: "parallel_probe_failed" })
  }
  if (!["cloud", "local"].includes(runtimeMode)) {
    throw Object.assign(new Error("--runtime-mode must be cloud or local"), { code: "parallel_probe_failed" })
  }
  if (crossProject && crossProject === project) {
    throw Object.assign(new Error("--cross-project must differ from --project"), { code: "parallel_probe_failed" })
  }
  if (crossPermit && !PERMIT_VALUES.has(crossPermit)) {
    throw Object.assign(new Error("--cross-permit must be ask, auto, or full"), { code: "parallel_probe_failed" })
  }
  if (permitAOpt && !PERMIT_VALUES.has(permitAOpt)) {
    throw Object.assign(new Error("--permit-a must be ask, auto, or full"), { code: "parallel_probe_failed" })
  }
  if (crossPermit && permitAOpt && crossPermit === permitAOpt) {
    throw Object.assign(new Error("--cross-permit must differ from --permit-a"), { code: "parallel_probe_failed" })
  }
  return {
    mode, rounds, project, model, asJson, harnessParallel, runtimeParallel,
    cancelMidTurn, crossProject, projectDirBOpt, crossPermit, permitAOpt,
    skipProbe, runtimeMode, runtimeDefault, runtimeConcurrency, projectDirOpt,
    manifestDirOpt, cleanup, hasRuntimeSegment,
  }
}

export function evaluateCancelVerdict(record) {
  const checks = record?.checks ?? {}
  const unexpectedErrors = Array.isArray(record?.errors) ? record.errors : []
  const ok = unexpectedErrors.length === 0
    && checks.cancelledA === true
    && checks.completedB === true
    && checks.isolatedB === true
    && checks.followUpB === true
    && checks.cleanAfter === true
  return ok ? "PASS" : "FAIL"
}

export function evaluateCrossProjectVerdict(record) {
  const checks = record?.checks ?? {}
  const errors = Array.isArray(record?.errors) ? record.errors : []
  const ok = errors.length === 0
    && checks.endTurn === true
    && checks.twoBusyPages === true
    && checks.overlap === true
    && checks.isolated === true
    && checks.fileIsolation === true
    && checks.distinctDialogs === true
    && checks.cleanAfter === true
    && checks.projectManifests === true
  return ok ? "PASS" : "FAIL"
}

export function evaluateCrossPermitVerdict(record) {
  const checks = record?.checks ?? {}
  const errors = Array.isArray(record?.errors) ? record.errors : []
  if (
    errors.length === 0
    && checks.endTurn === true
    && checks.isolated === true
    && checks.cleanAfter === true
  ) {
    return "PASS"
  }
  if (
    record?.permitMismatchObserved === true
    && checks.cleanAfter === true
    && record?.crossReplyLeak !== true
  ) {
    return "CONFLICT_DETECTED"
  }
  return "FAIL"
}

const isMain = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
let parsedArgs = {
  mode: "both", rounds: 2, project: "multica", model: "glm-5.4", asJson: true,
  harnessParallel: false, runtimeParallel: false, cancelMidTurn: false,
  crossProject: "", projectDirBOpt: "", crossPermit: "", permitAOpt: "",
  skipProbe: false, runtimeMode: "cloud", runtimeDefault: false,
  runtimeConcurrency: 2, projectDirOpt: "", manifestDirOpt: "", cleanup: true,
  hasRuntimeSegment: false,
}
if (isMain) {
  try {
    parsedArgs = parseVerifyArgs(process.argv.slice(2))
  } catch (cause) {
    const msg = String(cause?.message ?? cause)
    process.stdout.write(JSON.stringify({ ok: false, code: cause?.code || "parallel_probe_failed", error: msg, summary: "并行实测未能完成，" + msg }, null, 2) + "\n")
    process.exit(1)
  }
}
const {
  mode, rounds, project, model, asJson, harnessParallel, runtimeParallel,
  cancelMidTurn, crossProject, projectDirBOpt, crossPermit, permitAOpt,
  skipProbe, runtimeMode, runtimeDefault, runtimeConcurrency, projectDirOpt,
  manifestDirOpt, cleanup,
} = parsedArgs
const stamp = () => `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`

let db
let main
let port = 0
let modelLabel
let permit
let outputBase

function mappingId(scope) {
  const key = workKeyOf(scope)
  const file = path.join(db.app.dataDir, "work-conversations", key)
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"))
    return String(data.conversationId || "").match(/^\d+$/)?.[0] || ""
  } catch {
    return ""
  }
}

function runHarness(workId, marker, { concurrency = 1, follow = false } = {}) {
  return new Promise((resolve) => {
    const startAt = Date.now()
    const prompt = follow
      ? "请仅凭对话上下文，原样回复我上一条消息里的完整测试标记。只给标记，无需调用工具。"
      : marker + "：请记住这个测试标记，先思考几秒，再只回复该标记。"
    const flags = ["--concurrency", String(concurrency)]
    const child = spawn(process.execPath, [
      path.join(repo, "bin", "doubao-harness.mjs"),
      "--mode", "cloud", "--permit", permit, "--confirm", "fail", "--work-id", workId, "--output", "json", ...flags,
      "--model", model, "--prompt", prompt,
    ], { stdio: ["ignore", "pipe", "pipe"] })
    let stdout = "", stderr = ""
    child.stdout.on("data", (d) => { stdout += d })
    child.stderr.on("data", (d) => { stderr += d })
    child.on("error", (cause) => resolve({ workId, exitCode: 1, startAt, endAt: Date.now(), text: "", error: String(cause.message || cause) }))
    child.on("close", (code) => {
      let body
      try { body = JSON.parse(stdout.trim()) } catch { body = { message: "missing harness JSON" } }
      const error = body.ok ? stderr : body.message || stderr || "harness failed"
      resolve({ workId, exitCode: code ?? 1, startAt, endAt: Date.now(), text: body.text?.trim() || "",
        error: redact(error.trim()).slice(0, 300), dialog: mappingId(["cloud", workId]) })
    })
  })
}

// The process lifetimes overlap even while one adapter waits for the other.
// Sample the two successive owners of the same exclusive lock instead.
async function observeQueue(lock, tasks) {
  const owners = []
  const timer = setInterval(() => {
    try {
      const { pid } = JSON.parse(fs.readFileSync(lock, "utf8"))
      if (pid && owners.at(-1) !== pid) owners.push(pid)
    } catch { /* The lock is absent between holders. */ }
  }, 80)
  try {
    const results = await Promise.all(tasks)
    const serialized = owners.length === 2 && results.every(r => r.exitCode === 0 && r.dialog)
    return { results, serialized, ownerCount: owners.length }
  } finally {
    clearInterval(timer)
  }
}

async function baseline() {
  const tag = stamp()
  const a = "PAR-BASE-A-" + tag, b = "PAR-BASE-B-" + tag
  const lock = path.join(db.app.dataDir, "run.lock")
  const { results: [ra, rb], serialized, ownerCount } = await observeQueue(lock, [runHarness(a, a), runHarness(b, b)])
  return {
    serialized, ownerCount,
    workA: { workId: a, exitCode: ra.exitCode, ms: ra.endAt - ra.startAt, conversationId: ra.dialog, isolated: ra.text === a },
    workB: { workId: b, exitCode: rb.exitCode, ms: rb.endAt - rb.startAt, conversationId: rb.dialog, isolated: rb.text === b },
    totalMs: Math.max(ra.endAt, rb.endAt) - Math.min(ra.startAt, rb.startAt),
    errors: [ra.error, rb.error].filter(Boolean),
  }
}

// parallelHarness is the two-process harness path with --concurrency 2: two
// different works must overlap on two pages with isolated replies, their
// second turns must stay on their first dialog (warm follow-up), and two
// processes on one work must queue instead of colliding.
async function parallelHarness() {
  const tag = stamp()
  const a = `PAR-HA-${tag}`, b = `PAR-HB-${tag}`
  const first = await Promise.all([runHarness(a, a, { concurrency: 2 }), runHarness(b, b, { concurrency: 2 })])
  const overlapMs = Math.min(first[0].endAt, first[1].endAt) - Math.max(first[0].startAt, first[1].startAt)
  const dialogs = first.map((r) => mappingId(["cloud", r.workId]))
  const second = await Promise.all([a, b].map(id => runHarness(id, "", { concurrency: 2, follow: true })))
  const same = "PAR-SAME-" + tag
  const lock = path.join(db.app.dataDir, "locks", "work-" + workKeyOf(["cloud", same]) + ".lock")
  const { results: queued, serialized, ownerCount } = await observeQueue(lock, [
    runHarness(same, same + "-1", { concurrency: 2 }),
    runHarness(same, same + "-2", { concurrency: 2 }),
  ])
  const queuedOverlap = Math.min(queued[0].endAt, queued[1].endAt) - Math.max(queued[0].startAt, queued[1].startAt)
  const sameDialog = !!queued[0].dialog && queued[0].dialog === queued[1].dialog
  const repliesOk = queued.every((r, i) => r.text === same + "-" + (i + 1))
  return {
    differentWorks: {
      exitCodes: first.map((r) => r.exitCode), overlapMs,
      isolated: first[0].text.includes(a) && !first[0].text.includes(b) && first[1].text.includes(b) && !first[1].text.includes(a),
      conversationIds: dialogs, distinctDialogs: !!dialogs[0] && !!dialogs[1] && dialogs[0] !== dialogs[1],
      errors: first.map((r) => r.error).filter(Boolean),
    },
    followUps: {
      exitCodes: second.map((r) => r.exitCode),
      sameDialogs: second.every((r, i) => mappingId(["cloud", r.workId]) === dialogs[i] && !!dialogs[i]),
      recalledMarker: second.map((r, i) => r.text === [a, b][i]),
      errors: second.map((r) => r.error).filter(Boolean),
    },
    sameWork: {
      exitCodes: queued.map((r) => r.exitCode), overlapMs: queuedOverlap, serialized, ownerCount, sameDialog, repliesOk,
      errors: queued.map((r) => r.error).filter(Boolean),
    },
  }
}

// leaseStates reads the page pool's lease files; a file being renamed right
// now is skipped, the next sample sees it.
function leaseStates() {
  const dir = path.join(db.app.dataDir, "page-leases")
  let names = []
  try { names = fs.readdirSync(dir).filter((name) => name.endsWith(".json")) } catch { return [] }
  const leases = []
  for (const name of names) {
    try {
      const lease = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"))
      if (lease && typeof lease === "object") leases.push(lease)
    } catch { /* mid-rename */ }
  }
  return leases
}

const chatTargets = async () => (await targets(port).catch(() => null))?.filter((t) => t.type === "page" && isChat(t.url)) ?? []

// electPrimary mirrors the page pool's own election rule, read-only: the
// recorded primary counts only when the pool file matches this port and the
// id is still live; otherwise the first live chat page is the primary. A
// stale file (old port, or a tab id that no longer exists) never decides the
// answer on its own.
function electPrimary(chatList) {
  let recorded = ""
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(db.app.dataDir, "page-pool.json"), "utf8"))
    if (meta?.v === 1 && meta.port === port) recorded = String(meta.primaryTargetId || "")
  } catch { /* no pool file yet */ }
  const liveRecorded = recorded && chatList.some((t) => t.id === recorded) ? recorded : ""
  return { primary: liveRecorded || chatList[0]?.id || "", recorded }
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
// answers and session/update notifications, stderr carries the task log.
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

// projectManifest lists every path under a folder, sorted, so a local-mode
// run can be compared before and after and only the two session folders are
// expected to appear and disappear.
function projectManifest(root) {
  const out = []
  const walk = (dir, rel) => {
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const child = rel ? rel + "/" + entry.name : entry.name
      out.push(entry.isDirectory() ? child + "/" : child)
      if (entry.isDirectory()) walk(path.join(dir, entry.name), child)
    }
  }
  walk(root, "")
  out.sort()
  return out
}

function relativeFiles(dir, rel = "") {
  const out = []
  let entries = []
  try { entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true }) } catch { return out }
  for (const entry of entries) {
    const child = rel ? rel + "/" + entry.name : entry.name
    if (entry.isDirectory()) out.push(...relativeFiles(dir, child))
    else out.push(child)
  }
  return out
}

// parallelRuntime starts one runtime process from the entry point of this
// repository and runs two works at once. Two temporary working directories
// carry task-context files with different task ids, so the harness derives two
// scopes and the adapter leases two chat pages. In local mode the temporary
// directories sit inside the bound project folder; the prompts ask each turn
// for one file of its own and the reply to name its own working directory.
// The checks of the acceptance criteria are computed from observed signals:
// replies, task-start log lines, lease files, /json/list and turn timings.
async function parallelRuntime() {
  const tag = stamp()
  const markers = [`RT-A-${tag}`, `RT-B-${tag}`]
  const fileNames = ["par-out-a.txt", "par-out-b.txt"]
  const issueIds = [randomUUID(), randomUUID()]
  const scopes = issueIds.map((id) => `doubao:issue:${id}`)
  const record = {
    mode: runtimeMode, launch: null, scopes, maxBusyLeases: 0, chatPagesAtPeak: 0, overlapMs: 0, isolated: false,
    followUps: { ok: false, recalledMarker: [false, false], sameDialogs: false },
    primaryAliveAfter: false, busyLeasesAfter: 0, primaryBefore: "", primaryRecordedAfter: "",
    bothBusyObserved: false, taskStartScopes: [], stopReasons: ["", ""], conversationIds: ["", ""],
    adapterConcurrency: null, exitCode: null, notes: [], errors: [],
  }
  // Preconditions: the isolated-desktop launcher environment, no concurrency
  // overrides, and no turn already holding or opening a page.
  if (!process.env.DOUBAO_ACP_DESKTOP) {
    throw Object.assign(Error("DOUBAO_ACP_DESKTOP is not set; run this segment from the isolated-desktop launcher environment"), { code: "runtime_desktop_missing" })
  }
  for (const name of ["DOUBAO_LOCAL_PARALLEL", "DOUBAO_MAX_CONCURRENCY"]) {
    if (process.env[name] !== undefined) {
      throw Object.assign(Error(`${name} is set; unset it so the runtime and adapter start from their defaults`), { code: "runtime_env_preset" })
    }
  }
  if (leaseStates().some((l) => l.state === "busy" || l.state === "creating")) {
    throw Object.assign(Error("a page lease is busy or creating; run this segment while no turn is running"), { code: "runtime_busy" })
  }
  // In local mode the adapter binds project and only writes under its bound
  // folder, so the two session directories live inside that folder.
  let projectDir = ""
  if (runtimeMode === "local") {
    if (projectDirOpt) {
      projectDir = path.resolve(projectDirOpt)
    } else {
      const rows = await listProjectPaths(db, { signal: AbortSignal.timeout(60000) }).catch(() => [])
      const binding = rows.find((row) => row.name === project)
      if (binding?.path) projectDir = path.resolve(binding.path)
    }
    if (!projectDir || !fs.existsSync(projectDir) || !fs.statSync(projectDir).isDirectory()) {
      throw Object.assign(Error("bound project folder unavailable for project " + project + "; pass --project-dir with the folder bound to it"), { code: "runtime_project_missing" })
    }
    projectDir = fs.realpathSync(projectDir)
  }
  const manifestBefore = runtimeMode === "local" ? projectManifest(projectDir) : null
  // Capture the live primary page before the run; the post-run check compares
  // against this id, not against a pool file that may predate the run.
  const primaryBefore = electPrimary(await chatTargets()).primary || main?.target?.id || ""
  const dirs = issueIds.map((id) => {
    const dir = runtimeMode === "local"
      ? fs.mkdtempSync(path.join(projectDir, "par-rt-"))
      : fs.mkdtempSync(path.join(os.tmpdir(), "par-rt-"))
    fs.mkdirSync(path.join(dir, ".multica"), { recursive: true })
    fs.writeFileSync(path.join(dir, ".multica", "daemon_task_context.json"), JSON.stringify({ issue_id: id }))
    return dir
  })
  const runtimeArgs = ["--driver", "doubao", "--adapter", "none", "--mode", runtimeMode]
  if (runtimeMode === "local") runtimeArgs.push("--project", project)
  if (!runtimeDefault) runtimeArgs.push("--concurrency", String(runtimeConcurrency))
  record.launch = { mode: runtimeMode, concurrency: runtimeDefault ? "default" : String(runtimeConcurrency), args: runtimeArgs }
  const child = spawn(process.execPath, [
    path.resolve(repo, "..", "..", "harness", "acp-runtime.mjs"),
    ...runtimeArgs,
  ], { stdio: ["pipe", "pipe", "pipe"] })
  let stderr = ""
  child.stderr.on("data", (d) => { stderr += d })
  child.on("error", (cause) => { record.errors.push(redact(cause.message || String(cause))) })
  // A write to a runtime that already exited must not crash this script.
  child.stdin.on("error", () => {})
  const exited = new Promise((resolve) => {
    child.once("exit", (code) => resolve(code ?? -1))
    child.once("error", () => resolve(-1))
  })
  const rpc = runtimeClient(child)
  const sessionIds = []
  const sentAt = [0, 0], replyAt = [0, 0], firstDone = [false, false]
  let stopSampling = false
  let sampling = null
  try {
    await withTimeout(rpc.request("initialize", { protocolVersion: 1, clientCapabilities: {} }), 120000, "runtime initialize timed out")
    for (const dir of dirs) {
      const res = await withTimeout(rpc.request("session/new", { cwd: dir }), 120000, "runtime session/new timed out")
      sessionIds.push(res.sessionId)
    }
    // Sample the lease files and the page list every 250 ms while the first
    // two turns run; both busy on two chat pages at one instant is the peak.
    sampling = (async () => {
      while (!stopSampling && (!firstDone[0] || !firstDone[1])) {
        const busy = leaseStates().filter((l) => l.state === "busy").length
        const chat = (await chatTargets()).length
        record.maxBusyLeases = Math.max(record.maxBusyLeases, busy)
        record.chatPagesAtPeak = Math.max(record.chatPagesAtPeak, chat)
        if (busy >= 2 && chat >= 2) record.bothBusyObserved = true
        await sleep(250)
      }
    })()
    const promptOf = (i) => {
      if (runtimeMode !== "local") return markers[i] + "：请记住这个测试标记，先思考几秒，再只回复该标记。"
      return `请使用本地文件写入工具，仅在本会话工作目录 ${dirs[i]} 中创建一个新的纯文本文件 ${fileNames[i]}，内容为一行测试标记 ${markers[i]}。不要操作其他文件或目录，不要使用终端。成功后回复：第一行只写测试标记 ${markers[i]}，第二行写 WORKDIR: ${dirs[i]}，第三行写 OUTPUT_FILE: ${fileNames[i]}。若无法写入，请只说明原因。`
    }
    const first = [0, 1].map((i) => {
      sentAt[i] = Date.now()
      return withTimeout(
        rpc.request("session/prompt", { sessionId: sessionIds[i], prompt: [{ type: "text", text: promptOf(i) }] }),
        300000, `runtime turn ${i + 1} timed out`,
      ).then((result) => { replyAt[i] = Date.now(); firstDone[i] = true; return result },
        (error) => { firstDone[i] = true; throw error })
    })
    const settled = await Promise.allSettled(first)
    const results = settled.map((s) => {
      if (s.status === "fulfilled") return s.value
      record.errors.push(redact(s.reason?.message ?? s.reason))
      return null
    })
    record.stopReasons = results.map((r) => r?.stopReason || "")
    record.overlapMs = replyAt[0] && replyAt[1] ? Math.min(replyAt[0], replyAt[1]) - Math.max(sentAt[0], sentAt[1]) : 0
    const texts = results.map((r) => String(r?.finalText ?? ""))
    record.isolated = texts[0].includes(markers[0]) && !texts[0].includes(markers[1]) && texts[1].includes(markers[1]) && !texts[1].includes(markers[0])
    record.replyExcerpt = texts.map((text) => redact(text).slice(0, 400))
    if (runtimeMode === "local") {
      const normPath = (value) => String(value).replaceAll("\\", "/").toLowerCase()
      const lowerDirs = dirs.map(normPath)
      record.fileChecks = dirs.map((dir, i) => {
        const other = 1 - i
        const files = relativeFiles(dir).filter((name) => !name.startsWith(".multica/"))
        let own = null
        try { own = fs.readFileSync(path.join(dir, fileNames[i]), "utf8").trim() } catch { own = null }
        const otherFilePresent = fs.existsSync(path.join(dir, fileNames[other]))
        let crossMarker = false
        for (const name of files) {
          if (name === fileNames[i]) continue
          try { if (fs.readFileSync(path.join(dir, name), "utf8").includes(markers[other])) crossMarker = true } catch { /* unreadable extra file */ }
        }
        return {
          dir: redact(dir), files: files.map(redact), ownFile: own !== null, ownMarker: own === markers[i],
          otherFilePresent, crossMarker,
        }
      })
      record.fileIsolation = record.fileChecks.every((c) => c.ownFile && c.ownMarker && !c.otherFilePresent && !c.crossMarker)
      record.replyNames = texts.map((text, i) => {
        const lower = normPath(text)
        return { own: lower.includes(lowerDirs[i]), other: lower.includes(lowerDirs[1 - i]) }
      })
      record.replyNamesOwnDir = record.replyNames.every((r) => r.own && !r.other)
    }
    const workScopeOf = (scope) => runtimeMode === "local" ? ["local", scope, project] : ["cloud", scope]
    const dialogs = scopes.map((scope) => mappingId(workScopeOf(scope)))
    record.conversationIds = dialogs
    if (results.every((r) => r?.stopReason === "end_turn")) {
      const follow = [0, 1].map((i) => withTimeout(
        rpc.request("session/prompt", { sessionId: sessionIds[i], prompt: [{ type: "text", text: "请仅凭对话上下文，原样回复我上一条消息里的完整测试标记。只给标记，无需调用工具。" }] }),
        180000, `runtime follow-up ${i + 1} timed out`,
      ))
      const followSettled = await Promise.allSettled(follow)
      const followResults = followSettled.map((s) => {
        if (s.status === "fulfilled") return s.value
        record.errors.push(redact(s.reason?.message ?? s.reason))
        return null
      })
      record.followUps.recalledMarker = followResults.map((r, i) => String(r?.finalText ?? "").trim() === markers[i])
      record.followUps.sameDialogs = scopes.every((scope, i) => !!dialogs[i] && mappingId(workScopeOf(scope)) === dialogs[i])
      record.followUps.ok = record.followUps.recalledMarker.every(Boolean) && record.followUps.sameDialogs
    }
  } catch (cause) {
    record.errors.push(redact(cause?.message ?? cause))
  } finally {
    stopSampling = true
    if (sampling) await sampling.catch(() => {})
    for (const sessionId of sessionIds) rpc.notify("session/cancel", { sessionId })
    try { child.stdin.end() } catch { /* already closed */ }
    // The runtime shuts down when its stdin closes; kill it if it lingers.
    const killTimer = setTimeout(() => { try { child.kill() } catch { /* already gone */ } }, 60000)
    killTimer.unref?.()
    record.exitCode = await exited
    clearTimeout(killTimer)
    // Read the adapter child's own ready line, not the runtime's ready line:
    // only the adapter line proves which concurrency the adapter started with.
    const adapterReady = [...stderr.matchAll(/\[doubao-acp\][^\n]*ready[^\n]*concurrency=(\d+)/g)]
    record.adapterConcurrency = Number(adapterReady.at(-1)?.[1]) || null
    if (stderr.trim()) {
      record.runtimeStderr = redact(stderr).trim().slice(-8000)
      process.stderr.write("[runtime stderr]\n" + record.runtimeStderr + "\n")
    }
  }
  // After the run: the primary chat page survives and no lease stays busy.
  // Alive means the pre-run primary is still listed, or the pool's current
  // port-matched recorded primary is listed (the tab was legitimately
  // re-elected during the run). A stale id from an old session alone can
  // neither prove nor disprove survival.
  const chatAfter = await chatTargets()
  const recordedAfter = electPrimary(chatAfter).recorded
  record.primaryBefore = primaryBefore
  record.primaryRecordedAfter = recordedAfter
  record.primaryAliveAfter = chatAfter.some((t) => t.id === primaryBefore || (!!recordedAfter && t.id === recordedAfter))
  record.busyLeasesAfter = leaseStates().filter((l) => l.state === "busy" || l.state === "creating").length
  record.taskStartScopes = [...stderr.matchAll(/task start [^\n]*scope=(\S+)/g)].map((m) => m[1])
  const scopesOk = record.taskStartScopes.length >= 2
    && scopes.every((scope) => record.taskStartScopes.includes(scope))
    && record.taskStartScopes.every((scope) => scopes.includes(scope))
  record.checks = {
    endTurn: record.stopReasons.every((reason) => reason === "end_turn"),
    scopes: scopesOk,
    twoBusyPages: record.bothBusyObserved,
    overlap: record.overlapMs > 5000,
    isolated: record.isolated,
    followUps: record.followUps.ok,
    cleanAfter: record.primaryAliveAfter && record.busyLeasesAfter === 0,
    adapterConcurrency: record.adapterConcurrency === runtimeConcurrency,
  }
  if (runtimeMode === "local") {
    record.checks.fileIsolation = record.fileIsolation === true
    record.checks.replyNamesOwnDir = record.replyNamesOwnDir === true
  }
  for (const dir of dirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { record.notes.push("temporary work folder was not removed: " + redact(dir)) }
  }
  if (runtimeMode === "local") {
    const manifestAfter = projectManifest(projectDir)
    const beforeSet = new Set(manifestBefore)
    const afterSet = new Set(manifestAfter)
    const added = manifestAfter.filter((name) => !beforeSet.has(name))
    const removed = manifestBefore.filter((name) => !afterSet.has(name))
    record.manifest = {
      projectDir: redact(projectDir), beforeCount: manifestBefore.length, afterCount: manifestAfter.length,
      addedCount: added.length, removedCount: removed.length,
      added: added.slice(0, 200).map(redact), removed: removed.slice(0, 200).map(redact),
      unchanged: !added.length && !removed.length,
    }
    if (manifestDirOpt) {
      try {
        fs.mkdirSync(manifestDirOpt, { recursive: true })
        fs.writeFileSync(path.join(manifestDirOpt, "manifest-before.txt"), manifestBefore.join("\n") + "\n")
        fs.writeFileSync(path.join(manifestDirOpt, "manifest-after.txt"), manifestAfter.join("\n") + "\n")
      } catch (cause) {
        record.notes.push("manifest files were not written: " + redact(cause?.message ?? cause))
      }
    }
    record.checks.projectManifest = record.manifest.unchanged
  }
  record.verdict = !record.errors.length && Object.values(record.checks).every(Boolean) ? "PASS" : "FAIL"
  return record
}

function assertRuntimePreconditions() {
  if (!process.env.DOUBAO_ACP_DESKTOP) {
    throw Object.assign(Error("DOUBAO_ACP_DESKTOP is not set; run this segment from the isolated-desktop launcher environment"), { code: "runtime_desktop_missing" })
  }
  for (const name of ["DOUBAO_LOCAL_PARALLEL", "DOUBAO_MAX_CONCURRENCY"]) {
    if (process.env[name] !== undefined) {
      throw Object.assign(Error(`${name} is set; unset it so the runtime and adapter start from their defaults`), { code: "runtime_env_preset" })
    }
  }
  if (leaseStates().some((l) => l.state === "busy" || l.state === "creating")) {
    throw Object.assign(Error("a page lease is busy or creating; run this segment while no turn is running"), { code: "runtime_busy" })
  }
}

async function resolveBoundProjectDir(projectName, explicitDir = "") {
  let dir = ""
  if (explicitDir) {
    dir = path.resolve(explicitDir)
  } else {
    const rows = await listProjectPaths(db, { signal: AbortSignal.timeout(60000) }).catch(() => [])
    const binding = rows.find((row) => row.name === projectName)
    if (binding?.path) dir = path.resolve(binding.path)
  }
  if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw Object.assign(Error("bound project folder unavailable for project " + projectName + "; pass --project-dir / --project-dir-b with the bound folder"), { code: "runtime_project_missing" })
  }
  return fs.realpathSync(dir)
}

function spawnRuntime(runtimeArgs) {
  const child = spawn(process.execPath, [
    path.resolve(repo, "..", "..", "harness", "acp-runtime.mjs"),
    ...runtimeArgs,
  ], { stdio: ["pipe", "pipe", "pipe"] })
  let stderr = ""
  child.stderr.on("data", (d) => { stderr += d })
  child.stdin.on("error", () => {})
  const exited = new Promise((resolve) => {
    child.once("exit", (code) => resolve(code ?? -1))
    child.once("error", () => resolve(-1))
  })
  return { child, rpc: runtimeClient(child), exited, getStderr: () => stderr }
}

async function closeRuntime(handle, sessionIds = []) {
  for (const sessionId of sessionIds) handle.rpc.notify("session/cancel", { sessionId })
  try { handle.child.stdin.end() } catch { /* already closed */ }
  const killTimer = setTimeout(() => { try { handle.child.kill() } catch { /* already gone */ } }, 60000)
  killTimer.unref?.()
  const exitCode = await handle.exited
  clearTimeout(killTimer)
  const stderr = handle.getStderr()
  if (stderr.trim()) {
    process.stderr.write("[runtime stderr]\n" + redact(stderr).trim().slice(-8000) + "\n")
  }
  return { exitCode, stderr }
}

async function parallelRuntimeCancel() {
  const tag = stamp()
  const markers = [`RTC-A-${tag}`, `RTC-B-${tag}`]
  const issueIds = [randomUUID(), randomUUID()]
  const scopes = issueIds.map((id) => `doubao:issue:${id}`)
  const record = {
    scenario: "cancel-mid-turn", mode: runtimeMode, scopes, cancelSentAt: 0,
    busyBeforeCancel: 0, stopReasons: ["", ""], isolatedB: false,
    followUpB: { ok: false, recalledMarker: false, sameDialog: false },
    primaryAliveAfter: false, busyLeasesAfter: 0, exitCode: null,
    checks: {}, errors: [], notes: [],
  }
  assertRuntimePreconditions()
  let projectDir = ""
  if (runtimeMode === "local") projectDir = await resolveBoundProjectDir(project, projectDirOpt)
  const primaryBefore = electPrimary(await chatTargets()).primary || main?.target?.id || ""
  const dirs = issueIds.map((id) => {
    const dir = runtimeMode === "local"
      ? fs.mkdtempSync(path.join(projectDir, "par-cancel-"))
      : fs.mkdtempSync(path.join(os.tmpdir(), "par-cancel-"))
    fs.mkdirSync(path.join(dir, ".multica"), { recursive: true })
    fs.writeFileSync(path.join(dir, ".multica", "daemon_task_context.json"), JSON.stringify({ issue_id: id }))
    return dir
  })
  const runtimeArgs = ["--driver", "doubao", "--adapter", "none", "--mode", runtimeMode, "--concurrency", "2"]
  if (runtimeMode === "local") runtimeArgs.push("--project", project)
  record.launch = { args: runtimeArgs }
  const handle = spawnRuntime(runtimeArgs)
  handle.child.on("error", (cause) => record.errors.push(redact(cause.message || String(cause))))
  const sessionIds = []
  try {
    await withTimeout(handle.rpc.request("initialize", { protocolVersion: 1, clientCapabilities: {} }), 120000, "runtime initialize timed out")
    for (const dir of dirs) {
      const res = await withTimeout(handle.rpc.request("session/new", { cwd: dir }), 120000, "runtime session/new timed out")
      sessionIds.push(res.sessionId)
    }
    const promptA = `${markers[0]}：请先依次详细分析以下 6 个主题（并发锁、连接池、重试退避、幂等性、超时控制、日志观测），每个主题写 3 句，最后再单独一行回复标记 ${markers[0]}。`
    const promptB = `${markers[1]}：请记住这个测试标记，先思考几秒，再只回复该标记。`
    const sentAt = Date.now()
    const turnA = withTimeout(handle.rpc.request("session/prompt", { sessionId: sessionIds[0], prompt: [{ type: "text", text: promptA }] }), 240000, "cancel turn A timed out")
    const turnB = withTimeout(handle.rpc.request("session/prompt", { sessionId: sessionIds[1], prompt: [{ type: "text", text: promptB }] }), 300000, "cancel turn B timed out")
    let busy = 0
    while (Date.now() - sentAt < 8000) {
      busy = leaseStates().filter((l) => l.state === "busy").length
      if (busy >= 2) break
      if (busy >= 1 && Date.now() - sentAt >= 3000) break
      await sleep(200)
    }
    record.busyBeforeCancel = busy
    record.cancelSentAt = Date.now()
    handle.rpc.notify("session/cancel", { sessionId: sessionIds[0] })
    const [settledA, settledB] = await Promise.allSettled([turnA, turnB])
    const resA = settledA.status === "fulfilled" ? settledA.value : null
    const resB = settledB.status === "fulfilled" ? settledB.value : null
    if (settledA.status === "rejected") record.errors.push("turnA: " + redact(settledA.reason?.message ?? settledA.reason))
    if (settledB.status === "rejected") record.errors.push("turnB: " + redact(settledB.reason?.message ?? settledB.reason))
    record.stopReasons = [resA?.stopReason || "", resB?.stopReason || ""]
    const textB = String(resB?.finalText ?? "")
    record.isolatedB = textB.includes(markers[1]) && !textB.includes(markers[0])
    record.replyExcerptB = redact(textB).slice(0, 400)
    const workScopeB = runtimeMode === "local" ? ["local", scopes[1], project] : ["cloud", scopes[1]]
    const dialogB = mappingId(workScopeB)
    record.dialogB = dialogB
    if (resB?.stopReason === "end_turn") {
      const followRes = await withTimeout(
        handle.rpc.request("session/prompt", { sessionId: sessionIds[1], prompt: [{ type: "text", text: "请仅凭对话上下文，原样回复我上一条消息里的完整测试标记。只给标记，无需调用工具。" }] }),
        180000, "cancel follow-up B timed out",
      ).catch((cause) => { record.errors.push("followUpB: " + redact(cause?.message ?? cause)); return null })
      record.followUpB.recalledMarker = String(followRes?.finalText ?? "").trim() === markers[1]
      record.followUpB.sameDialog = Boolean(dialogB) && mappingId(workScopeB) === dialogB
      record.followUpB.ok = record.followUpB.recalledMarker && record.followUpB.sameDialog
    }
  } catch (cause) {
    record.errors.push(redact(cause?.message ?? cause))
  } finally {
    const closed = await closeRuntime(handle, sessionIds)
    record.exitCode = closed.exitCode
    for (const dir of dirs) {
      try { fs.rmSync(dir, { recursive: true, force: true }) } catch { record.notes.push("temporary work folder was not removed: " + redact(dir)) }
    }
  }
  const chatAfter = await chatTargets()
  const recordedAfter = electPrimary(chatAfter).recorded
  record.primaryAliveAfter = chatAfter.some((t) => t.id === primaryBefore || (!!recordedAfter && t.id === recordedAfter))
  record.busyLeasesAfter = leaseStates().filter((l) => l.state === "busy" || l.state === "creating").length
  record.checks = {
    cancelledA: record.stopReasons[0] === "cancelled",
    completedB: record.stopReasons[1] === "end_turn",
    isolatedB: record.isolatedB,
    followUpB: record.followUpB.ok,
    cleanAfter: record.primaryAliveAfter && record.busyLeasesAfter === 0,
  }
  record.verdict = evaluateCancelVerdict(record)
  return record
}

async function parallelRuntimeCrossProject() {
  const tag = stamp()
  const markers = [`RTXP-A-${tag}`, `RTXP-B-${tag}`]
  const fileNames = ["par-cross-a.txt", "par-cross-b.txt"]
  const projects = [project, crossProject]
  const issueIds = [randomUUID(), randomUUID()]
  const scopes = issueIds.map((id) => `doubao:issue:${id}`)
  const record = {
    scenario: "cross-project", projects, scopes, maxBusyLeases: 0, chatPagesAtPeak: 0,
    bothBusyObserved: false, overlapMs: 0, isolated: false, fileIsolation: false,
    conversationIds: ["", ""], stopReasons: ["", ""], primaryAliveAfter: false,
    busyLeasesAfter: 0, exitCode: null, checks: {}, errors: [], notes: [],
  }
  assertRuntimePreconditions()
  const projectDirA = await resolveBoundProjectDir(project, projectDirOpt)
  const projectDirB = await resolveBoundProjectDir(crossProject, projectDirBOpt)
  if (projectDirA.toLowerCase() === projectDirB.toLowerCase()) {
    throw Object.assign(Error("cross-project folders must be distinct directories"), { code: "runtime_project_same" })
  }
  const projectDirs = [projectDirA, projectDirB]
  const manifestsBefore = projectDirs.map(projectManifest)
  const primaryBefore = electPrimary(await chatTargets()).primary || main?.target?.id || ""
  const dirs = issueIds.map((id, i) => {
    const dir = fs.mkdtempSync(path.join(projectDirs[i], `par-xp-${i}-`))
    fs.mkdirSync(path.join(dir, ".multica"), { recursive: true })
    fs.writeFileSync(path.join(dir, ".multica", "daemon_task_context.json"), JSON.stringify({ issue_id: id }))
    return dir
  })
  const runtimeArgs = ["--driver", "doubao", "--adapter", "none", "--mode", "local", "--project", "auto", "--concurrency", "2"]
  record.launch = { args: runtimeArgs }
  const handle = spawnRuntime(runtimeArgs)
  handle.child.on("error", (cause) => record.errors.push(redact(cause.message || String(cause))))
  const sessionIds = []
  const sentAt = [0, 0], replyAt = [0, 0], done = [false, false]
  let stopSampling = false
  let sampling = null
  try {
    await withTimeout(handle.rpc.request("initialize", { protocolVersion: 1, clientCapabilities: {} }), 120000, "runtime initialize timed out")
    for (const dir of dirs) {
      const res = await withTimeout(handle.rpc.request("session/new", { cwd: dir }), 120000, "runtime session/new timed out")
      sessionIds.push(res.sessionId)
    }
    sampling = (async () => {
      while (!stopSampling && (!done[0] || !done[1])) {
        const busy = leaseStates().filter((l) => l.state === "busy").length
        const chat = (await chatTargets()).length
        record.maxBusyLeases = Math.max(record.maxBusyLeases, busy)
        record.chatPagesAtPeak = Math.max(record.chatPagesAtPeak, chat)
        if (busy >= 2 && chat >= 2) record.bothBusyObserved = true
        await sleep(250)
      }
    })()
    const turns = [0, 1].map((i) => {
      sentAt[i] = Date.now()
      const text = `请使用本地文件写入工具，仅在本会话工作目录 ${dirs[i]} 中创建一个新的纯文本文件 ${fileNames[i]}，内容为一行测试标记 ${markers[i]}。不要操作其他文件或目录，不要使用终端。成功后回复测试标记 ${markers[i]} 和目录 ${dirs[i]}。`
      return withTimeout(
        handle.rpc.request("session/prompt", { sessionId: sessionIds[i], prompt: [{ type: "text", text }] }),
        300000, `cross-project turn ${i + 1} timed out`,
      ).then((res) => { replyAt[i] = Date.now(); done[i] = true; return res }, (err) => { done[i] = true; throw err })
    })
    const settled = await Promise.allSettled(turns)
    const results = settled.map((s) => {
      if (s.status === "fulfilled") return s.value
      record.errors.push(redact(s.reason?.message ?? s.reason))
      return null
    })
    record.stopReasons = results.map((r) => r?.stopReason || "")
    record.overlapMs = replyAt[0] && replyAt[1] ? Math.min(replyAt[0], replyAt[1]) - Math.max(sentAt[0], sentAt[1]) : 0
    const texts = results.map((r) => String(r?.finalText ?? ""))
    record.isolated = texts[0].includes(markers[0]) && !texts[0].includes(markers[1]) && texts[1].includes(markers[1]) && !texts[1].includes(markers[0])
    record.fileChecks = dirs.map((dir, i) => {
      const other = 1 - i
      let own = null
      try { own = fs.readFileSync(path.join(dir, fileNames[i]), "utf8").trim() } catch { own = null }
      const otherFilePresent = fs.existsSync(path.join(dir, fileNames[other]))
      return { dir: redact(dir), ownFile: own !== null, ownMarker: own === markers[i], otherFilePresent }
    })
    record.fileIsolation = record.fileChecks.every((c) => c.ownFile && c.ownMarker && !c.otherFilePresent)
    record.conversationIds = scopes.map((scope, i) => mappingId(["local", scope, projects[i]]))
  } catch (cause) {
    record.errors.push(redact(cause?.message ?? cause))
  } finally {
    stopSampling = true
    if (sampling) await sampling.catch(() => {})
    const closed = await closeRuntime(handle, sessionIds)
    record.exitCode = closed.exitCode
    for (const dir of dirs) {
      try { fs.rmSync(dir, { recursive: true, force: true }) } catch { record.notes.push("temporary work folder was not removed: " + redact(dir)) }
    }
  }
  const manifestsAfter = projectDirs.map(projectManifest)
  const manifestsUnchanged = manifestsAfter.map((after, i) => {
    const beforeSet = new Set(manifestsBefore[i])
    const afterSet = new Set(after)
    return after.every((x) => beforeSet.has(x)) && manifestsBefore[i].every((x) => afterSet.has(x))
  })
  record.manifestsUnchanged = manifestsUnchanged
  const chatAfter = await chatTargets()
  const recordedAfter = electPrimary(chatAfter).recorded
  record.primaryAliveAfter = chatAfter.some((t) => t.id === primaryBefore || (!!recordedAfter && t.id === recordedAfter))
  record.busyLeasesAfter = leaseStates().filter((l) => l.state === "busy" || l.state === "creating").length
  record.checks = {
    endTurn: record.stopReasons.every((r) => r === "end_turn"),
    twoBusyPages: record.bothBusyObserved,
    overlap: record.overlapMs > 0,
    isolated: record.isolated,
    fileIsolation: record.fileIsolation,
    distinctDialogs: Boolean(record.conversationIds[0] && record.conversationIds[1] && record.conversationIds[0] !== record.conversationIds[1]),
    cleanAfter: record.primaryAliveAfter && record.busyLeasesAfter === 0,
    projectManifests: manifestsUnchanged.every(Boolean),
  }
  record.verdict = evaluateCrossProjectVerdict(record)
  return record
}

async function parallelRuntimeCrossPermit() {
  const tag = stamp()
  const effectivePermitA = permitAOpt || permit
  if (effectivePermitA === crossPermit) {
    throw Object.assign(Error(`cross-permit (${crossPermit}) matches permitA (${effectivePermitA}); pass --permit-a with a different value`), { code: "parallel_probe_failed" })
  }
  const permits = [effectivePermitA, crossPermit]
  const markers = [`RTXM-A-${tag}`, `RTXM-B-${tag}`]
  const issueIds = [randomUUID(), randomUUID()]
  const scopes = issueIds.map((id) => `doubao:issue:${id}`)
  const record = {
    scenario: "cross-permit", mode: runtimeMode, permits, scopes,
    maxBusyLeases: 0, bothBusyObserved: false, stopReasons: ["", ""],
    isolated: false, crossReplyLeak: false, permitMismatchObserved: false,
    primaryAliveAfter: false, busyLeasesAfter: 0, exitCode: null,
    checks: {}, errors: [], notes: [],
  }
  assertRuntimePreconditions()
  let projectDir = ""
  if (runtimeMode === "local") projectDir = await resolveBoundProjectDir(project, projectDirOpt)
  const primaryBefore = electPrimary(await chatTargets()).primary || main?.target?.id || ""
  const dirs = issueIds.map((id) => {
    const dir = runtimeMode === "local"
      ? fs.mkdtempSync(path.join(projectDir, "par-xperm-"))
      : fs.mkdtempSync(path.join(os.tmpdir(), "par-xperm-"))
    fs.mkdirSync(path.join(dir, ".multica"), { recursive: true })
    fs.writeFileSync(path.join(dir, ".multica", "daemon_task_context.json"), JSON.stringify({ issue_id: id }))
    return dir
  })
  const runtimeArgs = ["--driver", "doubao", "--adapter", "none", "--mode", runtimeMode, "--concurrency", "2"]
  if (runtimeMode === "local") runtimeArgs.push("--project", project)
  record.launch = { args: runtimeArgs }
  const handle = spawnRuntime(runtimeArgs)
  handle.child.on("error", (cause) => record.errors.push(redact(cause.message || String(cause))))
  const sessionIds = []
  const done = [false, false]
  let stopSampling = false
  let sampling = null
  try {
    await withTimeout(handle.rpc.request("initialize", { protocolVersion: 1, clientCapabilities: {} }), 120000, "runtime initialize timed out")
    for (let i = 0; i < 2; i++) {
      const res = await withTimeout(handle.rpc.request("session/new", { cwd: dirs[i] }), 120000, "runtime session/new timed out")
      sessionIds.push(res.sessionId)
      await withTimeout(
        handle.rpc.request("session/set_config_option", { sessionId: res.sessionId, configId: "permit", value: permits[i] }),
        30000, `set permit ${permits[i]} timed out`,
      )
    }
    sampling = (async () => {
      while (!stopSampling && (!done[0] || !done[1])) {
        const busy = leaseStates().filter((l) => l.state === "busy").length
        record.maxBusyLeases = Math.max(record.maxBusyLeases, busy)
        if (busy >= 2) record.bothBusyObserved = true
        await sleep(250)
      }
    })()
    const turns = [0, 1].map((i) =>
      withTimeout(
        handle.rpc.request("session/prompt", { sessionId: sessionIds[i], prompt: [{ type: "text", text: `${markers[i]}：请记住这个测试标记，先思考几秒，再只回复该标记。` }] }),
        240000, `cross-permit turn ${i + 1} timed out`,
      ).then((res) => { done[i] = true; return res }, (err) => { done[i] = true; throw err }),
    )
    const settled = await Promise.allSettled(turns)
    const results = settled.map((s) => {
      if (s.status === "fulfilled") return s.value
      const msg = redact(s.reason?.message ?? s.reason)
      record.errors.push(msg)
      if (PERMIT_MISMATCH_RE.test(msg)) record.permitMismatchObserved = true
      return null
    })
    record.stopReasons = results.map((r) => r?.stopReason || "")
    const texts = results.map((r) => String(r?.finalText ?? ""))
    record.crossReplyLeak = (texts[0].includes(markers[1]) || texts[1].includes(markers[0]))
    record.isolated = texts[0].includes(markers[0]) && !texts[0].includes(markers[1]) && texts[1].includes(markers[1]) && !texts[1].includes(markers[0])
    record.replyExcerpt = texts.map((t) => redact(t).slice(0, 400))
  } catch (cause) {
    const msg = redact(cause?.message ?? cause)
    record.errors.push(msg)
    if (PERMIT_MISMATCH_RE.test(msg)) record.permitMismatchObserved = true
  } finally {
    stopSampling = true
    if (sampling) await sampling.catch(() => {})
    const closed = await closeRuntime(handle, sessionIds)
    record.exitCode = closed.exitCode
    if (PERMIT_MISMATCH_RE.test(closed.stderr)) record.permitMismatchObserved = true
    for (const dir of dirs) {
      try { fs.rmSync(dir, { recursive: true, force: true }) } catch { record.notes.push("temporary work folder was not removed: " + redact(dir)) }
    }
  }
  const chatAfter = await chatTargets()
  const recordedAfter = electPrimary(chatAfter).recorded
  record.primaryAliveAfter = chatAfter.some((t) => t.id === primaryBefore || (!!recordedAfter && t.id === recordedAfter))
  record.busyLeasesAfter = leaseStates().filter((l) => l.state === "busy" || l.state === "creating").length
  record.checks = {
    endTurn: record.stopReasons.every((r) => r === "end_turn"),
    isolated: record.isolated,
    cleanAfter: record.primaryAliveAfter && record.busyLeasesAfter === 0,
  }
  record.verdict = evaluateCrossPermitVerdict(record)
  return record
}

async function openTarget(ids, pages) {
  const { targetId } = await browserCall(port, "Target.createTarget", { url: NEW_PAGE_URL })
  if (!targetId || targetId === main.target.id) throw Error("expected a new page")
  ids.add(targetId)
  let page
  for (let i = 0; i < 100; i++) {
    if (!page) {
      page = await Page.openById(port, targetId)
      if (page) pages.push(page)
    }
    if (page) {
      const state = await page.eval(STATE).catch(() => null)
      if (state?.input && state.signedIn) return page
    }
    await sleep(200)
  }
  throw Error("target never became ready: " + targetId)
}

// Let both operations settle before closing either page on error.
async function both(jobs) {
  const results = await Promise.allSettled(jobs)
  const failed = results.find(r => r.status === "rejected")
  if (failed) throw failed.reason
  return results.map(r => r.value)
}

async function prepare(page, modeName, notes) {
  for (let attempt = 0; ; attempt++) {
    try {
      const whyNew = await ensureFreshTask(page, { isPrimary: false })
      if (whyNew) throw Error("new task failed: " + whyNew)
      const whyMode = await page.eval(modeName === "local" ? LOCAL : CLOUD)
      if (whyMode) throw Error(modeName + " mode switch failed: " + whyMode)
      if (modeName === "local") {
        await attachProject(page, project, true)
        await sleep(400)
      }
      const whyModel = await page.eval(pickModel(modelLabel))
      if (whyModel) throw Error("model selection failed: " + whyModel)
      if (modeName === "local") {
        const auth = await page.eval(READ_AUTH)
        const result = checkPermitCompliance({ requested: permit, ...auth })
        if (!result.ok) throw Error("local permission check failed: " + result.reason)
      }
      if (await page.eval(SEND_COUNT) !== 0) throw Error("page contains an earlier turn")
      return
    } catch (cause) {
      if (attempt >= 2 || !/Promise was collected|Execution context was destroyed/.test(cause.message)) throw cause
      notes.push("retrying preparation before send: " + cause.message)
      await sleep(1000)
    }
  }
}

function localTask(workId, filename, marker) {
  const { cwd } = resolveTextModeOptions({ workId, project, mode: "local", cwd: outputBase })
  fs.mkdirSync(cwd)
  const prompt = "请使用本地文件写入工具，仅在工作区信息所列的交付目录创建一个新的纯文本文件 " + filename +
    "，内容为一行测试标记 " + marker + "。不要操作其他文件，不要使用终端。请实际写入并核实，成功后回复该标记并在末尾另起一行写 OUTPUT_FILE: " + filename + "。若无法写入，请只说明原因。"
  return { cwd, filename, workId, marker, prompt: composeTextPrompt({ prompt, outputDir: cwd }) }
}

function checkFiles(tasks, replies, record) {
  const contents = tasks.map(({ cwd, filename }) => {
    if (fs.lstatSync(cwd).isSymbolicLink() || path.dirname(fs.realpathSync(cwd)) !== fs.realpathSync(outputBase)) throw Error("redirected work folder")
    if (!fs.existsSync(path.join(cwd, filename))) return null
    return readVerifiedFile(filename, { cwd, allowedRoots: [cwd], noSymlink: true, maxBytes: 2048 }).toString("utf8").trim()
  })
  record.outputFiles = tasks.map((t, i) => contents[i] === null ? "" : path.posix.join("DoubaoWork", t.workId, t.filename))
  record.fileWritten = contents.map((content, i) => content === tasks[i].marker)
  record.sameFolder = fs.realpathSync(tasks[0].cwd) === fs.realpathSync(tasks[1].cwd)
  record.documentVerified = tasks.map(({ cwd, filename }, i) => {
    const { documents } = buildTextReply(replies[i].text, { allowedRoots: [cwd] })
    return documents.length === 1 && documents[0].verified && path.resolve(cwd, documents[0].reportedPath) === path.join(cwd, filename)
  })
  const crossed = tasks.some(({ cwd }, i) => fs.existsSync(path.join(cwd, tasks[1 - i].filename)) || contents[i]?.includes(tasks[1 - i].marker))
  if (record.sameFolder || crossed || contents.some((content, i) => content !== null && !record.fileWritten[i])) {
    record.fileIsolated = false
    record.errors.push("wrong folder, cross-write or unexpected file content")
  } else if (contents.includes(null)) {
    record.fileIsolated = null
    record.notes.push("missing output file, isolation unverified")
  } else {
    record.fileIsolated = true
    if (!record.documentVerified.every(Boolean)) record.notes.push("file handoff could not be verified")
  }
}

async function sendPrompt(page, prompt) {
  const baseline = await page.eval(SEND_COUNT)
  if (await page.eval(fill(prompt)) < 0) throw Error("chat input unavailable")
  if (!(await page.eval(SEND))) await page.key("Enter", { keyCode: 13, text: "\r" })
  return { baseline, sentAt: Date.now() }
}

const completed = (reply, baseline) => reply.sends > baseline && reply.id && reply.text && reply.finished && !reply.busy && !reply.error && !reply.refused && (!reply.status || reply.status === "Success")

async function checkFollowUp(page, previous, id, marker) {
  const { baseline } = await sendPrompt(page, "请仅凭对话上下文，原样回复上一条消息中的完整测试标记。只给标记，无需调用工具或附上路径。")
  const expression = readAfter(previous.id)
  for (let i = 0; i < 300; i++) {
    const reply = await page.eval(expression)
    if (reply.error || await page.eval(READ_CONFIRM)) throw Error("follow-up error or confirmation required")
    if (completed(reply, baseline)) {
      const state = await page.eval(STATE)
      return conversationIdOf(state.url) === id && reply.text.trim() === marker
    }
    await sleep(200)
  }
  return false
}

async function probeMode(modeName, round) {
  const tag = `${modeName}-${round}-${stamp()}`
  const markerA = `ALPHA-${tag}`, markerB = `BETA-${tag}`
  const record = {
    round,
    mode: modeName,
    targetIds: [], conversationIds: ["", ""], sendAt: [0, 0], firstBusyAt: [0, 0], finishAt: [0, 0],
    bothBusyObserved: false, overlapMs: 0, isolated: false, fileIsolated: modeName === "local" ? false : null,
    followUpOk: false, notes: [], errors: [],
  }
  const ids = new Set()
  const pages = []
  try {
    const [pageA, pageB] = await both([openTarget(ids, pages), openTarget(ids, pages)])
    record.targetIds = [pageA.target.id, pageB.target.id]
    if (ids.size !== 2) throw Error("the two probes share one target")
    await sleep(3000)
    await both([pageA, pageB].map(page => prepare(page, modeName, record.notes)))
    const tasks = modeName === "local"
      ? [localTask("par-mp-a-" + tag, "out-a.txt", markerA), localTask("par-mp-b-" + tag, "out-b.txt", markerB)]
      : [markerA, markerB].map(marker => ({ prompt: marker + "：请记住这个测试标记，先思考几秒，再只回复该标记。" }))
    const sends = await both([sendPrompt(pageA, tasks[0].prompt), sendPrompt(pageB, tasks[1].prompt)])
    record.sendAt = sends.map(({ sentAt }) => sentAt)
    const first = [0, 0], finish = [0, 0]
    let overlapStart = null
    let replyA = null, replyB = null
    for (let i = 0; i < 300; i++) {
      const [readA, readB] = await Promise.all([pageA.eval(READ), pageB.eval(READ)])
      if (readA.error || readB.error) throw Error("client reported a failed reply")
      if (modeName === "local" && i % 4 === 0) {
        const cards = await Promise.all([pageA.eval(READ_CONFIRM), pageB.eval(READ_CONFIRM)])
        if (cards.some(Boolean)) throw Error("local confirmation required")
      }
      const now = Date.now()
      const busyA = readA.sends > sends[0].baseline && readA.busy
      const busyB = readB.sends > sends[1].baseline && readB.busy
      if (busyA && !first[0]) first[0] = now
      if (busyB && !first[1]) first[1] = now
      if (busyA && busyB) {
        record.bothBusyObserved = true
        overlapStart ??= now
        record.overlapMs = Math.max(record.overlapMs, now - overlapStart)
      } else {
        overlapStart = null
      }
      if (completed(readA, sends[0].baseline) && !finish[0]) finish[0] = now
      if (completed(readB, sends[1].baseline) && !finish[1]) finish[1] = now
      replyA = readA; replyB = readB
      if (finish[0] && finish[1] && !readA.busy && !readB.busy) break
      await sleep(200)
    }
    record.firstBusyAt = first
    record.finishAt = finish
    record.observedModes = [replyA?.mode, replyB?.mode]
    const expectedMode = modeName === "local" ? "本地" : "云"
    if (record.observedModes.some(name => !name?.includes(expectedMode))) record.errors.push("mode unconfirmed")
    record.replyMeta = [replyA, replyB].map((r) => ({ reply: !!r?.reply, textLen: String(r?.text || "").length, reasoningLen: String(r?.reasoning || "").length, finished: !!r?.finished, status: r?.status || "", busy: !!r?.busy, sends: r?.sends }))
    const states = await Promise.all([pageA.eval(STATE), pageB.eval(STATE)])
    record.conversationIds = states.map((state) => conversationIdOf(state.url))
    if (finish.includes(0)) record.errors.push("one or both initial replies did not complete")
    const textA = `${replyA?.text || ""}`, textB = `${replyB?.text || ""}`
    record.isolated = textA.includes(markerA) && !textA.includes(markerB) && textB.includes(markerB) && !textB.includes(markerA)
    // Keep a short excerpt of each reply so a failed isolation check can be
    // attributed (model echoed the other marker vs. a page read wrong).
    record.replyExcerpt = [textA, textB].map(value => redact(value).slice(0, 400))
    record.isolationDetail = [
      { own: textA.includes(markerA), other: textA.includes(markerB) },
      { own: textB.includes(markerB), other: textB.includes(markerA) },
    ]
    if (modeName === "local" && !finish.includes(0)) checkFiles(tasks, [replyA, replyB], record)
    const [idA, idB] = record.conversationIds
    if (idA && idB && idA !== idB && !finish.includes(0)) {
      record.followUps = await both([
        checkFollowUp(pageA, replyA, idA, markerA),
        checkFollowUp(pageB, replyB, idB, markerB),
      ])
      record.followUpOk = record.followUps.every(Boolean)
    }
  } catch (cause) {
    record.errors.push(redact(cause?.message ?? cause))
  } finally {
    for (const page of pages) {
      if (record.errors.length) await page.eval(STOP).catch(() => {})
      page.close()
    }
    if (cleanup) {
      for (const targetId of ids) {
        try { await browserCall(port, "Target.closeTarget", { targetId }) }
        catch (cause) { record.errors.push(redact(cause.message)) }
      }
    }
  }
  return record
}

function verdict(rounds) {
  if (!rounds.length || rounds.some((r) => r.errors.length || !r.conversationIds[0] || !r.conversationIds[1] || r.conversationIds[0] === r.conversationIds[1] || !r.isolated || !r.followUpOk || r.fileIsolated === false)) return "FAIL"
  if (rounds.every((r) => r.bothBusyObserved && r.overlapMs > 0 && (r.mode !== "local" || (r.fileIsolated === true && r.fileWritten?.every(Boolean) && r.documentVerified?.every(Boolean))))) return "PASS"
  return "PARTIAL"
}

function report(body) {
  if (asJson) process.stdout.write(JSON.stringify(body, null, 2) + "\n")
  else process.stdout.write(`${body.summary}\n${JSON.stringify(body.multiPage?.verdict ?? body.runtime?.verdict ?? {})}\n`)
}

function redact(value) {
  return String(value).replaceAll(os.homedir(), "<home>").replaceAll(os.homedir().replaceAll("\\", "/"), "<home>")
}

if (isMain) try {
  db = new Doubao()
  const signal = AbortSignal.timeout(120000)
  port = await db.app.start({ signal })
  if (mode !== "cloud" && !skipProbe) {
    const projects = await listProjectPaths(db, { signal })
    const binding = projects.find(row => row.name === project)
    if (!binding || !path.isAbsolute(binding.path) || !fs.statSync(binding.path).isDirectory()) throw Error("local project directory unavailable")
    outputBase = path.join(fs.realpathSync(binding.path), "DoubaoWork")
    if (!fs.existsSync(outputBase)) fs.mkdirSync(outputBase)
    if (fs.lstatSync(outputBase).isSymbolicLink()) throw Error("redirected output directory")
  }
  main = await db.connect(signal)
  // A cold window answers before its chat page finishes loading; wait for the
  // signed-in editor instead of failing on the first read.
  const state = await waitPageReady(main, { timeoutMs: 60000, pollMs: 1000 })
  if (!state.signedIn) throw Object.assign(Error("豆包工作未登录"), { code: "not_signed_in" })
  if ((await main.eval(READ)).busy) throw Error("client is busy")
  permit = (await main.eval(READ_AUTH)).storedPermit
  if (!["ask", "auto", "full"].includes(permit)) throw Error("cannot determine current permissions")
  const base = skipProbe ? null : await baseline()
  const harness = harnessParallel && !skipProbe ? await parallelHarness() : undefined
  const runtime = runtimeParallel ? await parallelRuntime() : undefined
  const cancelResult = cancelMidTurn ? await parallelRuntimeCancel() : undefined
  const crossProjectResult = crossProject ? await parallelRuntimeCrossProject() : undefined
  const crossPermitResult = crossPermit ? await parallelRuntimeCrossPermit() : undefined
  const perMode = {}
  if (!skipProbe) {
    modelLabel = (await resolveModel(db, model, { signal: AbortSignal.timeout(60000) })).label
    const modes = mode === "both" ? ["cloud", "local"] : [mode]
    for (const name of modes) {
      const results = []
      for (let round = 1; round <= rounds; round++) {
        const result = await probeMode(name, round)
        results.push(result)
        process.stderr.write(name + " round " + round + " " + verdict([result]) + "\n")
      }
      perMode[name] = { verdict: verdict(results), rounds: results }
    }
  }
  const after = await main.eval(STATE).catch(() => null)
  const windowAliveAfter = !!after && !!(await db.app.running())
  const signedInAfter = !!after?.signedIn
  const segmentVerdicts = [
    runtime?.verdict,
    cancelResult?.verdict,
    crossProjectResult?.verdict,
    crossPermitResult?.verdict,
  ].filter(Boolean)
  const overall = skipProbe
    ? (segmentVerdicts.length > 0 && segmentVerdicts.every((v) => v === "PASS") && windowAliveAfter && signedInAfter
        ? "PASS"
        : segmentVerdicts.includes("CONFLICT_DETECTED") && !segmentVerdicts.includes("FAIL") && windowAliveAfter && signedInAfter
          ? "CONFLICT_DETECTED"
          : "FAIL")
    : (windowAliveAfter && signedInAfter ? verdict(Object.values(perMode).flatMap(m => m.rounds)) : "FAIL")
  report({
    ok: true,
    client: { port, app: "豆包工作", signedIn: true, model, permit },
    ...(base && { baseline: base }),
    ...(harnessParallel && !skipProbe && { harness }),
    ...(runtimeParallel && { runtime }),
    ...(cancelMidTurn && { cancelMidTurn: cancelResult }),
    ...(crossProject && { crossProject: crossProjectResult }),
    ...(crossPermit && { crossPermit: crossPermitResult }),
    ...(!skipProbe && { multiPage: { verdict: overall, modes: perMode } }),
    windowAliveAfter, signedInAfter,
    summary: skipProbe
      ? "入口并行判定 " + overall + "，窗口存活 " + windowAliveAfter
      : "多页面判定 " + overall + "，窗口存活 " + windowAliveAfter + "，基线锁串行 " + base.serialized,
  })
} catch (cause) {
  const error = redact(cause?.message ?? cause)
  report({ ok: false, code: cause?.code || "parallel_probe_failed", error, summary: "并行实测未能完成，" + error })
  process.exitCode = 1
} finally {
  main?.close()
}
