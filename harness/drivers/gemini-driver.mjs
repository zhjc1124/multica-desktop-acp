import { spawn } from "node:child_process"
import { writeFile, unlink, mkdir } from "node:fs/promises"
import { existsSync } from "node:fs"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { fileURLToPath } from "node:url"
import { scrubMulticaEnv } from "../desktop-harness.mjs"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const DEFAULT_BRIDGE_DIR = path.join(REPO_ROOT, "components", "gemini-desktop-bridge", "plugins", "gemini-desktop-bridge")
const TERMINAL_STATES = new Set(["completed", "failed", "cancelled", "detached"])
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

function defaultRunBridge(bridgeDir, bridgeCmd, args, { timeoutMs = 90000 } = {}) {
  return new Promise((resolve, reject) => {
    const serverPy = path.join(bridgeDir, "server.py")
    const useDirectPython = existsSync(serverPy)
    const configuredPython = process.env.GEMINI_BRIDGE_PYTHON || "py.exe"
    const isPyLauncher = /^py(?:\.exe)?$/i.test(path.basename(configuredPython))
    const command = useDirectPython ? configuredPython : "cmd.exe"
    const spawnArgs = useDirectPython
      ? [...(isPyLauncher ? ["-3"] : []), "-X", "utf8", serverPy, ...args.map(String)]
      : ["/d", "/c", bridgeCmd, ...args.map(String)]
    const child = spawn(command, spawnArgs, {
      cwd: bridgeDir,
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

export function createGeminiDriver({
  bridgeDir = process.env.GEMINI_DESKTOP_BRIDGE_DIR || DEFAULT_BRIDGE_DIR,
  defaultFolder = "",
  defaultModel = "auto",
  defaultEffort = "auto",
  pollIntervalMs = 1200,
  maxTransientErrors = 5,
  workDir = path.join(REPO_ROOT, "work"),
  runBridge,
  log = () => {},
} = {}) {
  const bridgeCmd = path.join(bridgeDir, "gemini-desktop.cmd")
  const callBridge = runBridge ?? ((args, opts) => defaultRunBridge(bridgeDir, bridgeCmd, args, opts))
  const activeJobs = new Map()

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
    async runTurn({ sessionId, session, prompt, cwd, scopeKey, signal, onChunk }) {
      await mkdir(workDir, { recursive: true })
      const promptFile = path.join(workDir, `gemini-${randomUUID().replace(/-/g, "")}.txt`)
      const { attachFolder, taskCwd } = resolveGeminiFolder(cwd, defaultFolder)
      const isDefaultRoot =
        defaultFolder &&
        attachFolder &&
        path.resolve(attachFolder).toLowerCase() === path.resolve(defaultFolder).toLowerCase()
      const effectivePrompt = isDefaultRoot
        ? prompt
        : attachFolder
          ? `Use this local workspace folder for file operations: ${attachFolder}\n\n${prompt}`
          : prompt
      await writeFile(promptFile, effectivePrompt, "utf8")

      let state
      try {
        const args = ["task", "--prompt-file", promptFile]
        if (attachFolder) args.push("--folder", attachFolder)
        if (scopeKey) args.push("--scope", scopeKey)
        if (session.model && session.model !== "auto") args.push("--model", session.model)
        if (session.effort && session.effort !== "auto") args.push("--reasoning-effort", session.effort)
        log(`gemini submit folder=${attachFolder || "(none)"} scope=${scopeKey || "(none)"} taskCwd=${taskCwd || "(none)"} model=${session.model} effort=${session.effort}`)
        state = await callBridge(args, { timeoutMs: 90000 })
      } finally {
        await unlink(promptFile).catch(() => {})
      }

      const jobId = state?.job_id
      if (!jobId) {
        throw new Error(`Gemini task did not return a job ID: ${JSON.stringify(state)}`)
      }
      activeJobs.set(sessionId, jobId)
      let transientErrors = 0

      try {
        if (signal?.aborted) {
          state = await callBridge(["stop", jobId], { timeoutMs: 60000 }).catch(() => ({ status: "cancelled" }))
        }
        while (!TERMINAL_STATES.has(state?.status)) {
          if (state?.status === "needs_confirmation") {
            throw new Error(
              `Gemini Task ${jobId} requires confirmation. Review the request in Gemini. ` +
              `For first-use onboarding only, run 'gemini-desktop.cmd confirm-task-onboarding ${jobId}'.`,
            )
          }
          if (signal?.aborted) {
            state = await callBridge(["stop", jobId], { timeoutMs: 60000 }).catch(() => ({ status: "cancelled" }))
            if (TERMINAL_STATES.has(state?.status)) break
          }
          await sleep(pollIntervalMs, signal)
          try {
            state = await callBridge(["get", jobId], { timeoutMs: 60000 })
            transientErrors = 0
          } catch (err) {
            transientErrors += 1
            log(`gemini poll retry ${transientErrors}/${maxTransientErrors} job=${jobId}: ${err?.message ?? err}`)
            if (transientErrors >= maxTransientErrors) throw err
          }
        }

        if (state?.status === "cancelled") {
          return { stopReason: "cancelled", finalText: "" }
        }
        if (state?.status !== "completed") {
          const detail = state?.quota_notice || state?.message || state?.reason || state?.status || "unknown"
          let parsed = parseGeminiQuotaNotice(String(detail))
          if (parsed && (parsed.resetUtc8 === "unknown" || parsed.window === "unknown")) {
            const quotaRes = await callBridge(["quota"], { timeoutMs: 25000 }).catch(() => null)
            if (quotaRes?.status === "ready") {
              const summary = buildQuotaSummary(quotaRes)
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
        onChunk?.({ sessionUpdate: "agent_message_chunk", text: answer })
        return { stopReason: "end_turn", finalText: answer }
      } finally {
        activeJobs.delete(sessionId)
      }
    },
    async getQuota() {
      const res = await callBridge(["quota"], { timeoutMs: 30000 })
      return buildQuotaSummary(res)
    },
    async cancel({ sessionId }) {
      const jobId = activeJobs.get(sessionId)
      if (!jobId) return
      await callBridge(["stop", jobId], { timeoutMs: 60000 }).catch(() => {})
    },
  }
}
