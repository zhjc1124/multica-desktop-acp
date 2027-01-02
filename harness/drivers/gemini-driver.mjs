import { spawn } from "node:child_process"
import { writeFile, readFile, unlink, mkdir, readdir } from "node:fs/promises"
import { existsSync, readFileSync } from "node:fs"
import readline from "node:readline"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { fileURLToPath } from "node:url"
import { scrubMulticaEnv } from "../desktop-harness.mjs"
import {
  createGeminiQuotaGuard,
  loadGeminiQuotaGuardConfig,
  normalizeQuotaGuardConfig,
} from "../gemini-quota-guard.mjs"
import {
  buildCommandProxyInstructions,
  captureRepoFingerprint,
  collectDiffSummary,
  collectGitSnapshot,
  computeTurnTouchedFiles,
  executeProxyRequests,
  formatVerificationFooter,
  hasRepoChanged,
  buildUnchangedSnapshotLine,
  isDocOnlyTouchList,
  isPriorSnapshotUnchanged,
  repoFingerprintKey,
  loadGeminiAssistConfig,
  normalizeGeminiAssistConfig,
  parseProxyRequests,
  resolveAssistRepoDir,
  resolveVerifyCommands,
  runVerificationSuite,
  stripProxyBlocks,
} from "../gemini-assist.mjs"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const DEFAULT_BRIDGE_DIR = path.join(REPO_ROOT, "components", "gemini-desktop-bridge", "plugins", "gemini-desktop-bridge")
const TERMINAL_STATES = new Set(["completed", "failed", "cancelled", "detached"])
// Exact card bodies (normalized) that mean Gemini asked to search device folders.
// Whole-text equality only; a normal answer merely mentioning the phrase never matches.
const FOLDER_SEARCH_PROMPTS = [
  "Search Folders\nAllow Gemini to search file and folder names on your device to find relevant folders?",
  "搜索文件夹\n要允许 Gemini 在你的设备上搜索文件和文件夹名称以查找相关文件夹吗？",
]

function normalizeCardText(text) {
  if (typeof text !== "string") return null
  let s = text.replace(/[\u200B\uFEFF\uFFFC]/g, "").replace(/\u00A0/g, " ")
  s = s.replace(/\r\n/g, "\n").replace(/\r/g, "\n")
  return s
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").replace(/^[ \t]+|[ \t]+$/g, "").replace(/^#{1,6} ?/, ""))
    .filter((line) => line.length > 0)
    .join("\n")
}

export function isFolderSearchCardAnswer(answer) {
  const normalized = normalizeCardText(answer)
  if (normalized === null) return false
  return FOLDER_SEARCH_PROMPTS.some((entry) => normalizeCardText(entry) === normalized)
}
const VALID_MODELS = new Set(["auto", "helium", "neon", "carbon"])
const VALID_EFFORTS = new Set(["auto", "everyday", "deep", "complex"])
const QUOTA_HINT_RE = /限额|上限|达到限制|用量已满|重置时间|每周限额|当前用量|quota|limit reached|usage limit|resets?\s+(?:at|in|on)|try again (?:at|in)/i

function pad2(n) {
  return String(n).padStart(2, "0")
}

function formatUtc8(date) {
  const shifted = new Date(date.getTime() + 8 * 60 * 60 * 1000)
  return `${shifted.getUTCFullYear()}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())} ${pad2(shifted.getUTCHours())}:${pad2(shifted.getUTCMinutes())}`
}

function utc8Parts(date) {
  const shifted = new Date(date.getTime() + 8 * 60 * 60 * 1000)
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
  }
}

function fromUtc8Parts(year, month, day, hour, minute) {
  return new Date(Date.UTC(year, month - 1, day, hour - 8, minute, 0, 0))
}

const EN_MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 }

export function parseGeminiQuotaNotice(text, now = new Date()) {
  const raw = String(text ?? "").trim()
  if (!raw || !QUOTA_HINT_RE.test(raw)) return null

  const window = /每周|weekly|week/i.test(raw)
    ? "weekly"
    : /当前用量|5\s*小时|5[-\s]?hour|session limit|five.?hour/i.test(raw)
      ? "5h"
      : "unknown"

  const usedMatch = raw.match(/(\d{1,3})\s*%/)
  const usedPercent = usedMatch ? Number(usedMatch[1]) : null
  const base = utc8Parts(now)
  let resetDate = null

  // Relative Chinese/English: "3 小时 20 分钟后" / "in 2 hours 15 minutes"
  const relZh = raw.match(/(?:(\d+)\s*(?:天|日))?\s*(?:(\d+)\s*小?时)?\s*(?:(\d+)\s*分钟?)?\s*后/)
  const relEn = raw.match(/\bin\s+(?:(\d+)\s*d(?:ays?)?)?\s*(?:(\d+)\s*h(?:ours?|rs?)?)?\s*(?:(\d+)\s*m(?:in(?:ute)?s?)?)?/i)
  const rel = relZh && (relZh[1] || relZh[2] || relZh[3]) ? relZh : relEn && (relEn[1] || relEn[2] || relEn[3]) ? relEn : null
  if (rel) {
    const ms = ((Number(rel[1] || 0) * 24 + Number(rel[2] || 0)) * 60 + Number(rel[3] || 0)) * 60 * 1000
    if (ms > 0) resetDate = new Date(now.getTime() + ms)
  }

  // Chinese date+time: "12月29日15:20" / "12月29日 15:20"
  if (!resetDate) {
    const zhDt = raw.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*(\d{1,2}):(\d{2})/)
    if (zhDt) {
      let year = base.year
      const month = Number(zhDt[1])
      const day = Number(zhDt[2])
      const hour = Number(zhDt[3])
      const minute = Number(zhDt[4])
      resetDate = fromUtc8Parts(year, month, day, hour, minute)
      if (resetDate.getTime() < now.getTime() - 24 * 60 * 60 * 1000) {
        resetDate = fromUtc8Parts(year + 1, month, day, hour, minute)
      }
    }
  }

  // English date+time: "Dec 29, 3:20 PM" / "Dec 29, 15:20"
  if (!resetDate) {
    const enDt = raw.match(/(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+(\d{1,2}),?\s+(\d{1,2}):(\d{2})(?:\s*(AM|PM))?/i)
    if (enDt) {
      const month = EN_MONTHS[enDt[1].slice(0, 3).toLowerCase()]
      const day = Number(enDt[2])
      let hour = Number(enDt[3])
      const minute = Number(enDt[4])
      const ampm = enDt[5]?.toUpperCase()
      if (ampm === "PM" && hour < 12) hour += 12
      if (ampm === "AM" && hour === 12) hour = 0
      resetDate = fromUtc8Parts(base.year, month, day, hour, minute)
      if (resetDate.getTime() < now.getTime() - 24 * 60 * 60 * 1000) {
        resetDate = fromUtc8Parts(base.year + 1, month, day, hour, minute)
      }
    }
  }

  // Time only: "重置时间：2:20" / "at 14:30" / "at 2:20 PM"
  if (!resetDate) {
    const tm = raw.match(/(?:重置时间[:：]\s*|at\s+|重置于\s*)(\d{1,2}):(\d{2})(?:\s*(AM|PM))?/i)
    if (tm) {
      let hour = Number(tm[1])
      const minute = Number(tm[2])
      const ampm = tm[3]?.toUpperCase()
      if (ampm === "PM" && hour < 12) hour += 12
      if (ampm === "AM" && hour === 12) hour = 0
      resetDate = fromUtc8Parts(base.year, base.month, base.day, hour, minute)
      if (resetDate.getTime() <= now.getTime()) {
        resetDate = new Date(resetDate.getTime() + 24 * 60 * 60 * 1000)
      }
    }
  }

  return {
    window,
    usedPercent,
    resetUtc8: resetDate ? formatUtc8(resetDate) : "unknown",
    raw: raw.replace(/\s+/g, " ").slice(0, 180),
  }
}

export function formatQuotaTag(notice) {
  if (!notice) return ""
  return `[GEMINI_QUOTA window=${notice.window} reset_utc8=${notice.resetUtc8} raw=${notice.raw}]`
}

export function buildQuotaSummary(res, now = new Date()) {
  if (!res || res.status !== "ready") return res
  const normalizeCycle = (cycle, windowName) => {
    if (!cycle || typeof cycle !== "object") return null
    const raw = String(cycle.raw ?? "").trim()
    const resetRaw = String(cycle.reset_raw ?? "").trim()
    const parsed = parseGeminiQuotaNotice(raw || resetRaw, now)
    const usedPercent = typeof cycle.used_percent === "number" ? cycle.used_percent : (parsed?.usedPercent ?? null)
    const resetUtc8 = parsed?.resetUtc8 ?? "unknown"
    const exhausted = usedPercent !== null && usedPercent >= 100
    return {
      ...cycle,
      used_percent: usedPercent,
      reset_raw: resetRaw,
      reset_utc8: resetUtc8,
      raw,
      exhausted,
      tag: formatQuotaTag({
        window: windowName,
        usedPercent,
        resetUtc8,
        raw: (raw || resetRaw || `${windowName} ${usedPercent ?? "?"}%`).replace(/\s+/g, " ").slice(0, 180),
      }),
    }
  }
  const fiveHour = normalizeCycle(res.five_hour, "5h")
  const weekly = normalizeCycle(res.weekly, "weekly")
  const exhaustedCycles = [weekly, fiveHour].filter((c) => c?.exhausted)
  return {
    ...res,
    five_hour: fiveHour ? (({ tag, ...rest }) => rest)(fiveHour) : null,
    weekly: weekly ? (({ tag, ...rest }) => rest)(weekly) : null,
    available: exhaustedCycles.length === 0,
    quota_tags: exhaustedCycles.map((c) => c.tag),
  }
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

export function geminiConfigOptions(session) {
  return [
    {
      id: "model",
      name: "Gemini model",
      category: "model",
      type: "select",
      currentValue: session.model,
      options: [
        { value: "auto", name: "Automatic" },
        { value: "helium", name: "Everyday" },
        { value: "neon", name: "Deep" },
        { value: "carbon", name: "Complex" },
      ],
    },
    {
      id: "effort",
      name: "Reasoning mode",
      category: "thought_level",
      type: "select",
      currentValue: session.effort,
      options: [
        { value: "auto", name: "Automatic" },
        { value: "everyday", name: "Everyday" },
        { value: "deep", name: "Deep" },
        { value: "complex", name: "Complex" },
      ],
    },
  ]
}

export function resolveGeminiFolder(cwd, defaultFolder = "") {
  const rawCwd = cwd ? path.resolve(cwd) : ""
  const root = defaultFolder ? path.resolve(defaultFolder) : ""
  if (!rawCwd) {
    return { attachFolder: root, taskCwd: "" }
  }
  if (root) {
    const isWin = process.platform === "win32" || /^[a-zA-Z]:\\/.test(root)
    const rel = isWin
      ? path.win32.relative(root.toLowerCase(), rawCwd.toLowerCase())
      : path.relative(root, rawCwd)
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel) && !path.win32.isAbsolute(rel))) {
      return { attachFolder: root, taskCwd: rawCwd }
    }
  }
  return { attachFolder: rawCwd, taskCwd: rawCwd }
}

// resolveBridgeStateDir is the directory the bridge keeps its state in, resolved
// the way the bridge itself resolves it: GEMINI_DESKTOP_BRIDGE_STATE_DIR, else
// %LOCALAPPDATA%/GeminiDesktopBridge/state. "" when neither is set.
export function resolveBridgeStateDir(env = process.env) {
  const explicit = env?.GEMINI_DESKTOP_BRIDGE_STATE_DIR
  if (typeof explicit === "string" && explicit) return path.resolve(explicit)
  const local = env?.LOCALAPPDATA
  if (typeof local === "string" && local) return path.join(local, "GeminiDesktopBridge", "state")
  return ""
}

const JOB_ID = /^gd-[0-9a-f]{32}$/

// readJobConversation reads the conversation a completed job ran in from that
// job's own record; the bridge's job reply does not carry it. Read-only: a
// missing, unreadable, unfinished or foreign record is null.
export function readJobConversation(stateDir, jobId) {
  if (!stateDir || typeof jobId !== "string" || !JOB_ID.test(jobId)) return null
  let raw
  try { raw = readFileSync(path.join(stateDir, `${jobId}.json`), "utf8") } catch { return null }
  let job
  try { job = JSON.parse(raw) } catch { return null }
  if (!job || typeof job !== "object" || Array.isArray(job)) return null
  if (job.job_id !== jobId || job.status !== "completed") return null
  return typeof job.conversation === "string" && job.conversation ? job.conversation : null
}

// readScopeConversation reads the conversation a scope is bound to, the way
// the bridge itself reads it before continuing one: the scope's entry in
// scope-conversations.json, and only when it was saved for the same folder
// (compared case-insensitively, and not compared when either side has none).
// A missing, unreadable or mismatched entry is null.
export function readScopeConversation(stateDir, scope, folder = null) {
  if (!stateDir || typeof scope !== "string" || !scope) return null
  let raw
  try { raw = readFileSync(path.join(stateDir, "scope-conversations.json"), "utf8") } catch { return null }
  let data
  try { data = JSON.parse(raw) } catch { return null }
  if (!data || typeof data !== "object" || Array.isArray(data)) return null
  if (!Object.hasOwn(data, scope)) return null
  const entry = data[scope]
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null
  const url = entry.conversation
  if (typeof url !== "string" || !url.startsWith("https://gemini.google.com/")) return null
  const savedFolder = entry.folder
  if (folder !== null && folder !== undefined && savedFolder !== null && savedFolder !== undefined
    && String(savedFolder).toLowerCase() !== String(folder).toLowerCase()) return null
  return url
}

function defaultRunBridge(bridgeDir, bridgeCmd, args, { timeoutMs = 90000, env = process.env, spawnImpl = spawn } = {}) {
  return new Promise((resolve, reject) => {
    const serverPy = path.join(bridgeDir, "server.py")
    const useDirectPython = existsSync(serverPy)
    const configuredPython = process.env.GEMINI_BRIDGE_PYTHON || "py.exe"
    const isPyLauncher = /^py(?:\.exe)?$/i.test(path.basename(configuredPython))
    const command = useDirectPython ? configuredPython : "cmd.exe"
    const spawnArgs = useDirectPython
      ? [...(isPyLauncher ? ["-3"] : []), "-X", "utf8", serverPy, ...args.map(String)]
      : ["/d", "/c", bridgeCmd, ...args.map(String)]
    const child = spawnImpl(command, spawnArgs, {
      cwd: bridgeDir,
      env: {
        ...scrubMulticaEnv(env),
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
      try { child.kill() } catch {}
      reject(new Error(`Gemini bridge command timed out after ${timeoutMs}ms.`))
    }, timeoutMs)
    child.stdout.on("data", (d) => { stdoutChunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)) })
    child.stderr.on("data", (d) => { stderrChunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)) })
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
      if (code !== 0 || lines.length === 0) {
        const reason = stderr.trim() || stdout.trim() || `exit code ${code}`
        return reject(new Error(`Gemini bridge failed: ${reason}`))
      }
      try {
        const parsed = JSON.parse(lines.at(-1))
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return reject(new Error("Gemini bridge returned an invalid result."))
        }
        resolve(parsed)
      } catch {
        reject(new Error("Gemini bridge returned invalid JSON."))
      }
    })
  })
}

function getArgValue(args, flag) {
  const idx = args.indexOf(flag)
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined
}

async function translateBridgeArgsToTool(args) {
  const cmd = String(args?.[0] ?? "")
  if (cmd === "task") {
    const promptFile = getArgValue(args, "--prompt-file")
    const promptInline = getArgValue(args, "--prompt")
    const prompt = promptInline !== undefined
      ? String(promptInline)
      : promptFile
        ? (await readFile(promptFile, "utf8")).replace(/^\uFEFF/, "")
        : ""
    const toolArgs = { prompt }
    const folder = getArgValue(args, "--folder")
    const scope = getArgValue(args, "--scope")
    const model = getArgValue(args, "--model")
    const effort = getArgValue(args, "--reasoning-effort")
    if (folder) toolArgs.folder = folder
    if (scope) toolArgs.scope = scope
    if (model) toolArgs.model = model
    if (effort) toolArgs.reasoning_effort = effort
    return { name: "start_task", arguments: toolArgs }
  }
  if (cmd === "chat") {
    const promptFile = getArgValue(args, "--prompt-file")
    const promptInline = getArgValue(args, "--prompt")
    const prompt = promptInline !== undefined
      ? String(promptInline)
      : promptFile
        ? (await readFile(promptFile, "utf8")).replace(/^\uFEFF/, "")
        : ""
    const toolArgs = { prompt, timeout_seconds: 0 }
    const model = getArgValue(args, "--model")
    const effort = getArgValue(args, "--reasoning-effort")
    if (model) toolArgs.model = model
    if (effort) toolArgs.reasoning_effort = effort
    if (toolArgs.folder) delete toolArgs.folder
    return { name: "chat", arguments: toolArgs }
  }
  if (cmd === "get") {
    return { name: "get_job", arguments: { job_id: String(args[1] ?? "") } }
  }
  if (cmd === "stop") {
    return { name: "stop_job", arguments: { job_id: String(args[1] ?? "") } }
  }
  if (cmd === "detach") {
    return { name: "detach_job", arguments: { job_id: String(args[1] ?? "") } }
  }
  if (cmd === "quota") {
    return { name: "get_quota", arguments: {} }
  }
  if (cmd === "status") {
    return { name: "status", arguments: {} }
  }
  throw new Error(`Unsupported persistent Gemini bridge command: ${cmd}`)
}

export function createPersistentGeminiBridge({
  bridgeDir = DEFAULT_BRIDGE_DIR,
  python = process.env.GEMINI_BRIDGE_PYTHON || "py.exe",
  env = process.env,
  spawnImpl = spawn,
  log = () => {},
} = {}) {
  let child = null
  let rl = null
  let initPromise = null
  let nextId = 1
  const pending = new Map()

  function failAll(reason) {
    for (const entry of pending.values()) {
      if (entry.timer) clearTimeout(entry.timer)
      entry.reject(reason)
    }
    pending.clear()
  }

  function resetIfCurrent(target) {
    if (child === target) {
      child = null
      rl = null
      initPromise = null
    }
  }

  function ensureStarted() {
    if (child && child.exitCode === null) return child
    const serverPy = path.join(bridgeDir, "server.py")
    const isPyLauncher = /^py(?:\.exe)?$/i.test(path.basename(python))
    const spawnArgs = [...(isPyLauncher ? ["-3"] : []), "-X", "utf8", serverPy]
    const spawned = spawnImpl(python, spawnArgs, {
      cwd: bridgeDir,
      env: {
        ...scrubMulticaEnv(env),
        PYTHONUTF8: "1",
        PYTHONIOENCODING: "utf-8",
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
    })
    child = spawned
    const reader = readline.createInterface({ input: spawned.stdout })
    rl = reader
    spawned.stderr?.on("data", (chunk) => {
      const text = chunk.toString()
      for (const line of text.split(/\r?\n/)) {
        if (line.trim()) log(`[gemini-bridge] ${line}`)
      }
    })
    reader.on("line", (line) => {
      const trimmed = line.trim()
      if (!trimmed) return
      let msg
      try {
        msg = JSON.parse(trimmed)
      } catch {
        return
      }
      const entry = pending.get(msg.id)
      if (!entry) return
      pending.delete(msg.id)
      if (entry.timer) clearTimeout(entry.timer)
      if (msg.error) {
        entry.reject(new Error(`Gemini bridge failed: ${msg.error.message || entry.method}`))
      } else {
        entry.resolve(msg.result)
      }
    })
    spawned.on("error", (err) => {
      resetIfCurrent(spawned)
      failAll(err instanceof Error ? err : new Error(String(err)))
    })
    spawned.on("exit", (code) => {
      resetIfCurrent(spawned)
      failAll(new Error(`Gemini bridge failed: exited with code ${code}`))
    })
    return spawned
  }

  function request(method, params = {}, timeoutMs = 60000) {
    const proc = ensureStarted()
    const id = nextId++
    return new Promise((resolve, reject) => {
      let timer = null
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          const entry = pending.get(id)
          if (!entry) return
          pending.delete(id)
          try {
            proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } })}\n`)
          } catch {}
          reject(new Error(`Gemini bridge command timed out after ${timeoutMs}ms.`))
        }, timeoutMs)
        timer.unref?.()
      }
      pending.set(id, { method, resolve, reject, timer })
      try {
        proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
      } catch (err) {
        pending.delete(id)
        if (timer) clearTimeout(timer)
        reject(err)
      }
    })
  }

  async function ensureInitialized() {
    if (!initPromise) {
      initPromise = request(
        "initialize",
        {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "multica-desktop-acp", version: "0.2.0" },
        },
        15000,
      ).catch((err) => {
        initPromise = null
        throw err
      })
    }
    return initPromise
  }

  return {
    async call(args, { timeoutMs = 90000 } = {}) {
      const tool = await translateBridgeArgsToTool(args)
      await ensureInitialized()
      const res = await request("tools/call", tool, timeoutMs)
      const text = res?.content?.[0]?.text
      if (typeof text !== "string" || !text.trim()) {
        throw new Error("Gemini bridge returned an invalid result.")
      }
      let parsed
      try {
        parsed = JSON.parse(text)
      } catch {
        throw new Error("Gemini bridge returned invalid JSON.")
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Gemini bridge returned an invalid result.")
      }
      if (parsed.status === "error" || (!parsed.job_id && parsed.status === "failed")) {
        throw new Error(`Gemini bridge failed: ${parsed.message || parsed.reason || parsed.status}`)
      }
      return parsed
    },
    async close() {
      const proc = child
      const reader = rl
      child = null
      rl = null
      initPromise = null
      failAll(new Error("Gemini bridge closed."))
      try { reader?.close() } catch {}
      if (!proc) return
      try { proc.stdin.end() } catch {}
      await new Promise((resolve) => {
        if (proc.exitCode !== null) return resolve()
        const timer = setTimeout(() => {
          try { proc.kill() } catch {}
          resolve()
        }, 5000)
        timer.unref?.()
        proc.once("exit", () => {
          clearTimeout(timer)
          resolve()
        })
      })
    },
  }
}

export function createGeminiDriver({
  bridgeDir = process.env.GEMINI_DESKTOP_BRIDGE_DIR || DEFAULT_BRIDGE_DIR,
  defaultFolder = "",
  defaultModel = "auto",
  defaultEffort = "auto",
  pollIntervalMs = 1200,
  submitTimeoutMs = 150000,
  maxTransientErrors = 5,
  workDir = path.join(REPO_ROOT, "work"),
  persistentBridge = true,
  quotaGuard = null,
  quotaCacheFile = undefined,
  assistConfig = null,
  assistExecImpl = undefined,
  nowImpl = () => new Date(),
  // Where the bridge keeps its state; the bridge's own resolution when unset.
  stateDir,
  spawnImpl = spawn,
  bridgeEnv = process.env,
  runBridge,
  log = () => {},
} = {}) {
  const bridgeCmd = path.join(bridgeDir, "gemini-desktop.cmd")
  const usePersistent = !runBridge && persistentBridge && (spawnImpl !== spawn || existsSync(path.join(bridgeDir, "server.py")))
  const persistentClient = usePersistent
    ? createPersistentGeminiBridge({ bridgeDir, spawnImpl, log, env: bridgeEnv })
    : null
  const callBridge = runBridge
    ?? (persistentClient
      ? (args, opts) => persistentClient.call(args, opts)
      : (args, opts) => defaultRunBridge(bridgeDir, bridgeCmd, args, { ...opts, env: bridgeEnv, spawnImpl }))
  const resolvedStateDir = stateDir !== undefined
    ? (stateDir ? path.resolve(stateDir) : "")
    : resolveBridgeStateDir(bridgeEnv)
  const activeJobs = new Map()
  const repoChains = new Map()

  async function runSerializedByRepo(repoDir, signal, fn) {
    const key = path.resolve(repoDir).toLowerCase()
    const prev = repoChains.get(key) || Promise.resolve()
    let releaseCurrent
    const current = new Promise((resolve) => { releaseCurrent = resolve })
    const tail = prev.then(() => current, () => current)
    repoChains.set(key, tail)
    try {
      if (signal?.aborted) return { stopReason: "cancelled", finalText: "" }
      if (signal) {
        await new Promise((resolve, reject) => {
          const onAbort = () => reject(signal.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" }))
          signal.addEventListener("abort", onAbort, { once: true })
          prev.then(
            () => { signal.removeEventListener("abort", onAbort); resolve() },
            () => { signal.removeEventListener("abort", onAbort); resolve() },
          )
        })
      } else {
        await prev
      }
      if (signal?.aborted) return { stopReason: "cancelled", finalText: "" }
      return await fn()
    } catch (err) {
      if (signal?.aborted) return { stopReason: "cancelled", finalText: "" }
      throw err
    } finally {
      releaseCurrent()
      if (repoChains.get(key) === tail) repoChains.delete(key)
    }
  }

  async function findGhostJobId({ scopeKey, submitStartedNs }) {
    if (!resolvedStateDir || !existsSync(resolvedStateDir)) return ""
    let entries
    try {
      entries = await readdir(resolvedStateDir)
    } catch {
      return ""
    }
    const minQueuedNs = submitStartedNs - 5_000_000_000n
    let best = null
    for (const name of entries) {
      if (!/^(?:pending-)?gd-[0-9a-f]{32}\.json$/.test(name)) continue
      try {
        const raw = JSON.parse(await readFile(path.join(resolvedStateDir, name), "utf8"))
        if (!raw || typeof raw !== "object" || TERMINAL_STATES.has(raw.status)) continue
        const queuedNs = typeof raw.queued_ns === "number" && Number.isFinite(raw.queued_ns)
          ? BigInt(Math.trunc(raw.queued_ns))
          : typeof raw.queued_ns === "string" && /^\d+$/.test(raw.queued_ns)
            ? BigInt(raw.queued_ns)
            : 0n
        if (queuedNs < minQueuedNs) continue
        if (scopeKey && raw.scope !== scopeKey) continue
        if (!best || queuedNs > best.queuedNs) {
          best = { jobId: raw.job_id || name.replace(/^pending-/, "").replace(/\.json$/, ""), queuedNs }
        }
      } catch {
        // skip unreadable or mid-write record
      }
    }
    return best?.jobId || ""
  }

  // A folder-search permission card is never approved. Entries that see a live
  // needs_confirmation job release local tracking first; terminal entries only log.
  async function rejectFolderSearch(jobId, source, { detach }) {
    let detachState = "skipped"
    if (detach) {
      try {
        await callBridge(["detach", jobId], { timeoutMs: 45000 })
        detachState = "ok"
      } catch {
        detachState = "failed"
      }
    }
    log(`folder-search-permission job=${jobId} source=${source} detach=${detachState}`)
    throw new Error(`Gemini Task ${jobId} requested folder-search permission; the harness does not approve it. Review the attached folder against the target path in the task.`)
  }

  const fetchQuotaRaw = async () => {
    const res = await callBridge(["quota"], { timeoutMs: 30000 })
    return buildQuotaSummary(res, nowImpl())
  }
  const guardConfigLoader = typeof quotaGuard === "function" ? quotaGuard : null
  const guardConfig = guardConfigLoader
    ? null
    : quotaGuard && typeof quotaGuard === "object"
      ? normalizeQuotaGuardConfig(quotaGuard)
      : loadGeminiQuotaGuardConfig({ explicitConfig: {}, env: process.env, log })
  const resolvedCacheFile = quotaCacheFile !== undefined
    ? quotaCacheFile
    : quotaGuard && typeof quotaGuard === "object" && Object.hasOwn(quotaGuard, "cacheFile")
      ? quotaGuard.cacheFile
      : runBridge
        ? null
        : undefined
  const guard = createGeminiQuotaGuard({
    config: guardConfig,
    configLoader: guardConfigLoader,
    fetchQuota: fetchQuotaRaw,
    cacheFile: resolvedCacheFile,
    nowImpl,
    log,
  })
  const assistConfigLoader = typeof assistConfig === "function" ? assistConfig : null
  const staticAssistConfig = assistConfigLoader
    ? null
    : assistConfig && typeof assistConfig === "object"
      ? normalizeGeminiAssistConfig(assistConfig)
      : runBridge
        ? normalizeGeminiAssistConfig({})
        : loadGeminiAssistConfig({ env: process.env, log })

  function getAssistConfig() {
    if (assistConfigLoader) return assistConfigLoader()
    return staticAssistConfig || normalizeGeminiAssistConfig({})
  }

  async function executeSingleBridgeTurn({ effectivePrompt, attachFolder, taskCwd, scopeKey, session, sessionId, signal }) {
    await mkdir(workDir, { recursive: true })
    const promptFile = path.join(workDir, `gemini-${randomUUID().replace(/-/g, "")}.txt`)
    await writeFile(promptFile, effectivePrompt, "utf8")

    let state
    const submitStartedNs = BigInt(Date.now()) * 1_000_000n
    try {
      const args = ["task", "--prompt-file", promptFile]
      if (attachFolder) args.push("--folder", attachFolder)
      if (scopeKey) args.push("--scope", scopeKey)
      if (session.model && session.model !== "auto") args.push("--model", session.model)
      if (session.effort && session.effort !== "auto") args.push("--reasoning-effort", session.effort)
      log(`gemini submit folder=${attachFolder || "(none)"} scope=${scopeKey || "(none)"} taskCwd=${taskCwd || "(none)"} model=${session.model} effort=${session.effort}`)
      state = await callBridge(args, { timeoutMs: submitTimeoutMs })
    } catch (err) {
      const msg = String(err?.message ?? err)
      if (/timed out/i.test(msg)) {
        const ghostJobId = await findGhostJobId({ scopeKey, submitStartedNs })
        if (ghostJobId) {
          log(`gemini submit timeout recovered ghost job=${ghostJobId} aborted=${Boolean(signal?.aborted)}`)
          if (signal?.aborted) {
            await callBridge(["stop", ghostJobId], { timeoutMs: 30000 }).catch(() => {})
            return { stopReason: "cancelled", answer: "" }
          }
          state = { job_id: ghostJobId, status: "running" }
        } else {
          throw err
        }
      } else {
        throw err
      }
    } finally {
      await unlink(promptFile).catch(() => {})
    }

    const jobId = state?.job_id
    if (!jobId) {
      throw new Error(`Gemini task did not return a job ID: ${JSON.stringify(state)}`)
    }
    activeJobs.set(sessionId, jobId)
    let transientErrors = 0
    let pollCount = 0
    let stateSource = "submit"

    try {
      let stopAttempts = 0
      if (signal?.aborted) {
        stopAttempts += 1
        state = await callBridge(["stop", jobId], { timeoutMs: 60000 }).catch(() => ({ status: "cancelled" }))
        stateSource = "poll"
      }
      while (!TERMINAL_STATES.has(state?.status)) {
        if (state?.status === "needs_confirmation") {
          if (state?.reason === "folder_search_permission") {
            await rejectFolderSearch(jobId, stateSource, { detach: true })
          }
          throw new Error(
            `Gemini Task ${jobId} requires confirmation. Review the request in Gemini. ` +
            `For first-use onboarding only, run 'gemini-desktop.cmd confirm-task-onboarding ${jobId}'.`,
          )
        }
        if (signal?.aborted) {
          stopAttempts += 1
          state = await callBridge(["stop", jobId], { timeoutMs: 60000 }).catch(() => ({ status: "cancelled" }))
          stateSource = "poll"
          if (TERMINAL_STATES.has(state?.status)) break
          if (stopAttempts >= 5) {
            state = { status: "cancelled" }
            break
          }
          await new Promise((resolve) => setTimeout(resolve, Math.min(Math.max(pollIntervalMs, 250), 1000)))
          continue
        }
        pollCount += 1
        const baseDelay = pollIntervalMs >= 500
          ? (pollCount <= 5 ? Math.min(pollIntervalMs, 1000) : pollCount <= 20 ? Math.max(pollIntervalMs, 1500) : Math.max(pollIntervalMs, 2500))
          : pollIntervalMs
        const scale = pollIntervalMs >= 500 && activeJobs.size > 1
          ? Math.min(2.5, 1 + (activeJobs.size - 1) * 0.5)
          : 1
        const delay = Math.round(baseDelay * scale)
        await sleep(delay, signal)
        if (signal?.aborted) continue
        try {
          state = await callBridge(["get", jobId], { timeoutMs: 60000 })
          stateSource = "poll"
          transientErrors = 0
        } catch (err) {
          transientErrors += 1
          log(`gemini poll retry ${transientErrors}/${maxTransientErrors} job=${jobId}: ${err?.message ?? err}`)
          if (transientErrors >= maxTransientErrors) throw err
        }
      }

      if (state?.status === "cancelled") {
        return { stopReason: "cancelled", answer: "" }
      }
      if (state?.status !== "completed") {
        if (state?.status === "detached" && state?.reason === "folder_search_permission") {
          await rejectFolderSearch(jobId, "released", { detach: false })
        }
        const detail = state?.quota_notice || state?.message || state?.reason || state?.status || "unknown"
        let parsed = parseGeminiQuotaNotice(String(detail))
        if (parsed && (parsed.resetUtc8 === "unknown" || parsed.window === "unknown")) {
          const quotaRes = await callBridge(["quota"], { timeoutMs: 25000 }).catch(() => null)
          if (quotaRes?.status === "ready") {
            const summary = buildQuotaSummary(quotaRes, nowImpl())
            guard.recordSummary(summary)
            const candidate =
              summary.weekly?.exhausted ? { window: "weekly", cycle: summary.weekly }
                : summary.five_hour?.exhausted ? { window: "5h", cycle: summary.five_hour }
                  : summary.weekly?.reset_utc8 && summary.weekly.reset_utc8 !== "unknown" ? { window: "weekly", cycle: summary.weekly }
                    : summary.five_hour?.reset_utc8 && summary.five_hour.reset_utc8 !== "unknown" ? { window: "5h", cycle: summary.five_hour }
                      : null
            if (candidate) {
              parsed = {
                window: parsed.window !== "unknown" ? parsed.window : candidate.window,
                usedPercent: candidate.cycle.used_percent ?? parsed.usedPercent,
                resetUtc8: candidate.cycle.reset_utc8 !== "unknown" ? candidate.cycle.reset_utc8 : parsed.resetUtc8,
                raw: candidate.cycle.raw || parsed.raw,
              }
            }
          }
        }
        const suffix = parsed ? ` ${formatQuotaTag(parsed)}` : ""
        if (parsed) log(formatQuotaTag(parsed))
        throw new Error(`Gemini task ended without a completed answer: ${detail}${suffix}`)
      }
      const answer = state.answer
      if (typeof answer !== "string" || !answer.trim()) {
        throw new Error("Gemini completed without a text answer.")
      }
      if (isFolderSearchCardAnswer(answer)) {
        await rejectFolderSearch(jobId, "completed_fallback", { detach: false })
      }
      // Which conversation this completed job ran in: the bridge's own reply
      // when it carries one, else the job's record. Unknown means no id.
      const conversationId = (typeof state.conversation === "string" && state.conversation)
        || readJobConversation(resolvedStateDir, jobId)
      return { stopReason: "end_turn", answer, ...(conversationId ? { conversationId } : {}) }
    } finally {
      activeJobs.delete(sessionId)
    }
  }

  return {
    name: "gemini",
    agentInfo: { name: "gemini-desktop-acp", version: "0.2.0" },
    async createSession() {
      const model = VALID_MODELS.has(defaultModel) ? defaultModel : "auto"
      const effort = VALID_EFFORTS.has(defaultEffort) ? defaultEffort : "auto"
      return {
        model,
        effort,
        configOptions: geminiConfigOptions({ model, effort }),
      }
    },
    async setConfigOption({ session, configId, value }) {
      if (configId === "model" && VALID_MODELS.has(value)) {
        session.model = value
      } else if ((configId === "effort" || configId === "reasoning_effort") && VALID_EFFORTS.has(value)) {
        session.effort = value
      } else {
        throw new Error(`Unsupported Gemini config option: ${configId}=${value}`)
      }
      return {
        model: session.model,
        effort: session.effort,
        configOptions: geminiConfigOptions(session),
      }
    },
    async setModel({ session, modelId }) {
      if (!VALID_MODELS.has(modelId)) {
        throw new Error(`Unsupported Gemini model: ${modelId}`)
      }
      session.model = modelId
      return { model: modelId, configOptions: geminiConfigOptions(session) }
    },
    async setMode() {
      return {}
    },
    // runTurn({ sessionId, session, prompt, cwd, scopeKey, projectPaths,
    //           signal, onChunk, priorGitSnapshot? })
    // -> { stopReason, finalText, conversationId?, gitSnapshot? }.
    // conversationId is the conversation the delivered turn ran in (absent when
    // it could not be read). priorGitSnapshot is the { repoDir, fingerprint }
    // the ledger recorded for this conversation's previous turn: when it still
    // describes the repository, the full git snapshot is replaced by a one-line
    // note and the model keeps using the snapshot it already has. gitSnapshot
    // reports the state the snapshot was built from so the harness may record it
    // once the turn is delivered; the driver caches nothing itself. A cancelled
    // turn reports no snapshot, and an unreadable repository reports none.
    async runTurn({ sessionId, session, prompt, cwd, scopeKey, projectPaths = [], signal, onChunk, priorGitSnapshot }) {
      await guard.checkBeforeTurn()
      const { attachFolder, taskCwd } = resolveGeminiFolder(cwd, defaultFolder)
      const isDefaultRoot =
        defaultFolder &&
        attachFolder &&
        path.resolve(attachFolder).toLowerCase() === path.resolve(defaultFolder).toLowerCase()
      const baseGuard = "Never run PowerShell, shell commands, tests, builds, or any other local execution. You may read and write files inside the attached folder only; executing commands is forbidden, and execution-dependent results must be reported as unverified. Do not search for files or folders on this device, do not connect additional folders, and do not request permission to do either. A path outside the attached folder is inaccessible: say so in your reply instead of searching for it."
      const folderHeader = isDefaultRoot
        ? ""
        : attachFolder
          ? `Use this local workspace folder for file operations: ${attachFolder}`
          : ""

      // Only the driver knows the attached folder, so the out-of-scope check
      // lives here. Sub-turns continue the same conversation and never repeat
      // the notice; the baseGuard prohibition travels with every sub-turn.
      const outsidePaths = []
      if (attachFolder && Array.isArray(projectPaths)) {
        for (const p of projectPaths) {
          if (typeof p !== "string" || !p) continue
          const rel = path.win32.relative(attachFolder.toLowerCase(), p.toLowerCase())
          const inside = rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel) && !path.win32.isAbsolute(rel))
          if (!inside) outsidePaths.push(p)
        }
      }
      const scopeNotice = outsidePaths.length > 0
        ? `The task below names local paths outside the attached folder. They cannot be accessed in this session: do not read, search for, or request access to them, and do not guess their contents. If they are needed, say so in your reply and list them.\n${outsidePaths.map((p) => `- ${p}`).join("\n")}`
        : ""
      if (scopeNotice) {
        log(`folder-scope-mismatch attachFolder=${attachFolder} paths=${outsidePaths.join(";")}`)
      }

      const assistCfg = getAssistConfig()
      if (signal?.aborted) {
        return { stopReason: "cancelled", finalText: "" }
      }
      const repoDir = assistCfg.enabled
        ? resolveAssistRepoDir({
          cwd,
          prompt,
          attachFolder,
          extraCandidates: [priorGitSnapshot?.repoDir, ...(Array.isArray(projectPaths) ? projectPaths : [])],
          env: process.env,
        })
        : ""

      // Zero extra prompt lines or subprocesses for casual chat / non-git directories.
      if (!repoDir) {
        const effectivePrompt = [baseGuard, folderHeader, scopeNotice, prompt].filter(Boolean).join("\n\n")
        const single = await executeSingleBridgeTurn({
          effectivePrompt,
          attachFolder,
          taskCwd,
          scopeKey,
          session,
          sessionId,
          signal,
        })
        if (single.stopReason === "cancelled") {
          return { stopReason: "cancelled", finalText: "" }
        }
        onChunk?.({ sessionUpdate: "agent_message_chunk", text: single.answer })
        return {
          stopReason: "end_turn",
          finalText: single.answer,
          ...(single.conversationId ? { conversationId: single.conversationId } : {}),
        }
      }

      return runSerializedByRepo(repoDir, signal, async () => {
      const beforeFp = await captureRepoFingerprint(repoDir, { execImpl: assistExecImpl, signal })
      // The snapshot describes the state captured in beforeFp. When the ledger
      // says this conversation already received a snapshot of exactly that
      // state, only a one-line note goes out; otherwise the full snapshot is
      // collected as before. preSnapshot off means no snapshot either way.
      const snapshotUnchanged = assistCfg.preSnapshot && isPriorSnapshotUnchanged(priorGitSnapshot, beforeFp, repoDir)
      if (snapshotUnchanged) {
        log(`gemini-assist snapshot unchanged repo=${repoDir} head=${String(beforeFp.headSha ?? "").slice(0, 12)}`)
      }
      const snapshotText = !assistCfg.preSnapshot
        ? ""
        : snapshotUnchanged
          ? buildUnchangedSnapshotLine(repoDir, beforeFp)
          : await collectGitSnapshot(repoDir, { prompt, config: assistCfg, execImpl: assistExecImpl, signal, fingerprint: beforeFp })
      const verifyTargets = resolveVerifyCommands(repoDir, assistCfg).map((c) => c.name)
      const proxyGuide = assistCfg.commandProxy && assistCfg.maxProxyRounds > 0
        ? buildCommandProxyInstructions({
          repoDir,
          verifyTargets,
          maxProxyRounds: assistCfg.maxProxyRounds,
          maxCommandsPerRound: assistCfg.maxCommandsPerRound,
        })
        : ""

      let currentPrompt = [baseGuard, folderHeader, scopeNotice, snapshotText, proxyGuide, prompt].filter(Boolean).join("\n\n")
      let proxyRounds = 0
      let selfHealRounds = 0
      let proxyRanVerify = false
      let lastVerifyResult = null
      let touched = false
      let touchedFiles = []
      let diffStat = ""
      let docOnlySkipped = false
      let finalAnswer = ""
      // The conversation the turn that is finally delivered ran in.
      let lastConversationId = ""
      const maxTotalSubTurns = 1 + (assistCfg.commandProxy ? assistCfg.maxProxyRounds : 0) + (assistCfg.postVerify && assistCfg.autoSelfHeal ? assistCfg.maxSelfHealRounds : 0)

      for (let subTurn = 0; subTurn < maxTotalSubTurns; subTurn++) {
        if (signal?.aborted) {
          return { stopReason: "cancelled", finalText: "" }
        }
        const turnResult = await executeSingleBridgeTurn({
          effectivePrompt: currentPrompt,
          attachFolder,
          taskCwd,
          scopeKey,
          session,
          sessionId,
          signal,
        })
        if (turnResult.stopReason === "cancelled") {
          return { stopReason: "cancelled", finalText: "" }
        }
        finalAnswer = turnResult.answer
        if (turnResult.conversationId) lastConversationId = turnResult.conversationId

        // Direction 3: Whitelisted command proxy loop.
        if (assistCfg.commandProxy && proxyRounds < assistCfg.maxProxyRounds) {
          const parsedProxy = parseProxyRequests(finalAnswer, assistCfg.maxCommandsPerRound)
          if (parsedProxy.found) {
            if (parsedProxy.error && parsedProxy.requests.length === 0) {
              proxyRounds += 1
              await guard.checkBeforeTurn()
              const isLast = proxyRounds >= assistCfg.maxProxyRounds
              currentPrompt = [
                baseGuard,
                `[Harness 代理错误]\n${parsedProxy.error}`,
                isLast
                  ? "本轮代理次数已达上限，请直接输出最终答复（不要再包含 [[HARNESS_EXEC]]）。"
                  : "请修正 JSON 格式后重试，或直接输出最终答复（不要包含 [[HARNESS_EXEC]]）。",
              ].join("\n\n")
              continue
            }
            if (parsedProxy.requests.length > 0) {
              log(`gemini-assist proxy round=${proxyRounds + 1}/${assistCfg.maxProxyRounds} repo=${repoDir} count=${parsedProxy.requests.length}`)
              const execOut = await executeProxyRequests(parsedProxy.requests, {
                repoDir,
                config: assistCfg,
                execImpl: assistExecImpl,
                signal,
              })
              if (signal?.aborted) {
                return { stopReason: "cancelled", finalText: "" }
              }
              if (execOut.ranVerify) {
                proxyRanVerify = true
                lastVerifyResult = execOut.verifyResult
              }
              proxyRounds += 1
              await guard.checkBeforeTurn()
              const isLast = proxyRounds >= assistCfg.maxProxyRounds
              currentPrompt = [
                baseGuard,
                `[Harness 代理执行结果（第 ${proxyRounds}/${assistCfg.maxProxyRounds} 轮，仓库 ${repoDir}）]\n${execOut.outputText}`,
                isLast
                  ? "已达本轮命令代理上限。请基于以上结果与现有文件直接输出最终完整答复，不要再包含 [[HARNESS_EXEC]]。"
                  : "请基于以上真实输出继续完成任务；如仍缺必要证据可继续发出 [[HARNESS_EXEC]]，否则直接输出最终完整答复（不要包含 [[HARNESS_EXEC]]）。",
              ].join("\n\n")
              continue
            }
          }
        }

        // Direction 2b: Post-turn diff check & auto self-heal loop (only if files changed this turn).
        if (assistCfg.postVerify) {
          const afterFp = await captureRepoFingerprint(repoDir, { execImpl: assistExecImpl, signal })
          if (signal?.aborted) {
            return { stopReason: "cancelled", finalText: "" }
          }
          touched = hasRepoChanged(beforeFp, afterFp)
          if (touched) {
            touchedFiles = computeTurnTouchedFiles(beforeFp, afterFp)
            docOnlySkipped = isDocOnlyTouchList(touchedFiles)
            const verifyResult = await runVerificationSuite({
              repoDir,
              config: assistCfg,
              touchedFiles,
              execImpl: assistExecImpl,
              signal,
            })
            if (signal?.aborted) {
              return { stopReason: "cancelled", finalText: "" }
            }
            lastVerifyResult = verifyResult
            if (
              verifyResult.ran &&
              !verifyResult.allPassed &&
              assistCfg.autoSelfHeal &&
              selfHealRounds < assistCfg.maxSelfHealRounds
            ) {
              selfHealRounds += 1
              log(`gemini-assist self-heal round=${selfHealRounds}/${assistCfg.maxSelfHealRounds} repo=${repoDir}`)
              await guard.checkBeforeTurn()
              const failureDetails = verifyResult.results
                .filter((r) => !r.ok)
                .map((r) => `### ${r.name} (\`${r.displayCmd}\`) — exit=${r.code}${r.timedOut ? " (timeout)" : ""}\n\`\`\`\n${r.outputTail || "(no output)"}\n\`\`\``)
                .join("\n\n")
              currentPrompt = [
                baseGuard,
                folderHeader,
                `[Harness 自动校验未通过（第 ${selfHealRounds}/${assistCfg.maxSelfHealRounds} 轮自修）]\n你刚才修改了仓库 ${repoDir} 中的文件，但本地校验失败：\n\n${failureDetails}`,
                "请直接分析以上真实报错并修正本地文件（不要在客户端内执行 PowerShell）；改好后简述修改内容与原因，Harness 会自动重新校验。",
              ].filter(Boolean).join("\n\n")
              continue
            }
            diffStat = await collectDiffSummary(repoDir, { execImpl: assistExecImpl, signal })
          }
        }
        break
      }

      let cleanedAnswer = stripProxyBlocks(finalAnswer)
      if (!cleanedAnswer) cleanedAnswer = finalAnswer.trim()
      if (assistCfg.appendSummaryFooter && (touched || proxyRanVerify)) {
        cleanedAnswer += formatVerificationFooter({
          repoDir,
          diffStat,
          touchedFiles,
          verifyResult: lastVerifyResult,
          proxyRounds,
          selfHealRounds,
          docOnlySkipped,
        })
      }
      onChunk?.({ sessionUpdate: "agent_message_chunk", text: cleanedAnswer })
      // Only record a snapshot when preSnapshot actually delivered (or confirmed
      // unchanged) a snapshot of this readable repository; the key is the state
      // before the turn, so a turn that changed files makes the next turn's
      // state differ and the full snapshot is sent again.
      const turnGitSnapshot = assistCfg.preSnapshot && snapshotText ? repoFingerprintKey(beforeFp) : ""
      return {
        stopReason: "end_turn",
        finalText: cleanedAnswer,
        ...(lastConversationId ? { conversationId: lastConversationId } : {}),
        ...(turnGitSnapshot ? { gitSnapshot: { repoDir, fingerprint: turnGitSnapshot } } : {}),
      }
      })
    },
    // peekConversation reads which conversation a scope is currently bound to,
    // without starting or driving anything: the conversation URL, or null when
    // the scope has none, the state cannot be read, or the entry was saved for
    // a different folder. prior is not needed here — the scope's own entry is
    // the source.
    async peekConversation({ scopeKey, cwd } = {}) {
      const { attachFolder } = resolveGeminiFolder(cwd, defaultFolder)
      return readScopeConversation(resolvedStateDir, scopeKey, attachFolder || null)
    },
    // resolveAttachFolder tells the harness which folder runTurn will attach
    // for this cwd, so the bridge can place skill files where the agent can read
    // them. It resolves the same way runTurn does and never touches the bridge.
    resolveAttachFolder({ cwd } = {}) {
      const { attachFolder } = resolveGeminiFolder(cwd, defaultFolder)
      return attachFolder || ""
    },
    async getQuota() {
      const summary = await fetchQuotaRaw()
      if (summary?.status === "ready") guard.recordSummary(summary)
      return summary
    },
    inspectQuotaGuard(summary = null) {
      return guard.inspect(summary)
    },
    async cancel({ sessionId }) {
      const jobId = activeJobs.get(sessionId)
      if (!jobId) return
      await callBridge(["stop", jobId], { timeoutMs: 60000 }).catch(() => {})
    },
    async close() {
      await persistentClient?.close()
    },
  }
}
