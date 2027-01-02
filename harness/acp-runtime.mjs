#!/usr/bin/env node
// 自定义 ACP Runtime：Multica (hermes/ACP family) -> Desktop Agent Harness -> Doubao/Gemini Driver.
// All diagnostics go strictly to stderr; stdout carries NDJSON JSON-RPC 2.0 only.
import readline from "node:readline"
import path from "node:path"
import os from "node:os"
import fs from "node:fs"
import { fileURLToPath } from "node:url"
import { createDesktopHarness, resolveContextDeltaEnabled } from "./desktop-harness.mjs"
import { createDoubaoDriver } from "./drivers/doubao-driver.mjs"
import { createGeminiDriver } from "./drivers/gemini-driver.mjs"
import { createGeminiQuotaGuardLoader } from "./gemini-quota-guard.mjs"
import { createGeminiAssistConfigLoader } from "./gemini-assist.mjs"
import { createMulticaAdapter } from "../adapters/multica/index.mjs"
import { MAX_CONCURRENCY } from "../components/doubao-desktop-bridge/src/concurrency.mjs"

export function parseRuntimeArgs(argv = []) {
  let driver = ""
  let adapter = "multica"
  let model = ""
  let effort = ""
  let mode = ""
  let project = ""
  let permit = ""
  let defaultFolder = ""
  // No fixed total deadline by default: long but progressing turns rely on the
  // driver idle watchdog and manual cancel. --timeout-ms > 0 opts into a cap.
  let timeoutMs = 0
  // Parallel by default: the queue admits up to 4 turns at once, and the
  // same default is passed to the adapter (see buildDoubaoArgs). Clamped so
  // the queue can never exceed the range createTaskManager accepts.
  let concurrency = Math.min(4, MAX_CONCURRENCY)
  let concurrencyExplicit = false
  let maxFiveHourPercent = null
  let maxWeeklyPercent = null
  let quotaPauseFile = ""
  let geminiAssistEnabled = null
  // Incremental context is off unless asked for; the environment can still
  // force it off (see resolveContextDeltaEnabled).
  let contextDelta = false
  const passthrough = []

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    const next = () => argv[++i]
    if (token === "--driver") driver = next() || ""
    else if (token === "--adapter") adapter = (next() || "none").toLowerCase()
    else if (token === "--model") model = next() || ""
    else if (token === "--effort") effort = next() || ""
    else if (token === "--mode") mode = next() || ""
    else if (token === "--project") project = next() || ""
    else if (token === "--permit") permit = next() || ""
    else if (token === "--default-folder") defaultFolder = next() || ""
    else if (token === "--max-5h-percent") {
      const n = Number(next())
      if (Number.isFinite(n) && n > 0 && n <= 100) maxFiveHourPercent = n
    } else if (token === "--max-weekly-percent") {
      const n = Number(next())
      if (Number.isFinite(n) && n > 0 && n <= 100) maxWeeklyPercent = n
    } else if (token === "--quota-pause-file") {
      quotaPauseFile = next() || ""
    } else if (token === "--no-gemini-assist") {
      geminiAssistEnabled = false
    } else if (token === "--context-delta") {
      contextDelta = true
    } else if (token === "--no-context-delta") {
      contextDelta = false
    } else if (token === "--timeout-ms") {
      const n = Number(next())
      if (Number.isFinite(n) && n >= 0) timeoutMs = n
    } else if (token === "--concurrency") {
      // Reject an invalid value before anything starts, with the same range
      // and wording the adapter uses for the same mistake.
      const raw = next()
      const n = Number(raw)
      if (!Number.isInteger(n) || n < 1 || n > MAX_CONCURRENCY) {
        throw new Error(`Invalid argument: --concurrency must be an integer 1..${MAX_CONCURRENCY}, received ${raw}`)
      }
      concurrency = n
      concurrencyExplicit = true
    } else if (token === "acp") {
      // Multica's hermes protocol family appends positional `acp` on launch; ignore gracefully.
      continue
    } else {
      passthrough.push(token)
    }
  }
  return {
    driver,
    adapter,
    model,
    effort,
    mode,
    project,
    permit,
    defaultFolder,
    timeoutMs,
    concurrency,
    concurrencyExplicit,
    maxFiveHourPercent,
    maxWeeklyPercent,
    quotaPauseFile,
    geminiAssistEnabled,
    contextDelta,
    passthrough,
  }
}

export function buildDoubaoArgs(options = {}) {
  const effectiveMode = options.mode || "local"
  const effectivePermit = options.permit || "full"
  const rawProject = String(options.project || "").trim()
  const autoProject = /^auto$/i.test(rawProject)
  const effectiveProject = autoProject ? "" : (rawProject || (effectiveMode === "local" ? "multica" : ""))
  const extraArgs = [...(options.passthrough ?? [])]
  extraArgs.push("--mode", effectiveMode)
  if (effectiveMode === "local" && effectiveProject) extraArgs.push("--project", effectiveProject)
  extraArgs.push("--permit", effectivePermit)
  if (!extraArgs.includes("--on-resume-missing")) extraArgs.push("--on-resume-missing", "recreate")
  if (options.model) extraArgs.push("--model", options.model)
  if (options.effort) extraArgs.push("--effort", options.effort)
  // Pass --concurrency to the adapter in two cases: an explicit value of 2 or
  // more, and no flag at all (the default). An explicit 1 must not reach the
  // adapter: it selects a lease-less serial path that a pooled adapter
  // process cannot see (the page pool treats unleased pages as idle), so the
  // two could drive one chat page at the same time. A caller that passes a
  // number without saying whether the flag was given gets nothing passed on.
  const explicit = options.concurrencyExplicit === true
  const byDefault = options.concurrencyExplicit === false
  const passedConcurrency = (explicit || byDefault) ? options.concurrency : 0
  if (
    Number.isInteger(passedConcurrency) &&
    passedConcurrency >= 2 &&
    passedConcurrency <= MAX_CONCURRENCY
  ) {
    extraArgs.push("--concurrency", String(passedConcurrency))
  }
  return extraArgs
}

// Environment for the Doubao adapter child process. Local-mode turns may use
// secondary chat pages by default; an explicit DOUBAO_LOCAL_PARALLEL=0 in the
// environment keeps every local turn on the primary window (the rollback
// switch). The adapter component itself is unchanged.
export function buildDoubaoEnv(env = process.env) {
  return { ...env, DOUBAO_LOCAL_PARALLEL: env.DOUBAO_LOCAL_PARALLEL === "0" ? "0" : "1" }
}

// Hard ceiling on Gemini bridge turns driven at once. The bridge runs one turn
// at a time unless it is told otherwise, and it refuses anything outside 1..4.
export const GEMINI_BRIDGE_CAPACITY_LIMIT = 4

// Reads a GEMINI_BRIDGE_MAX_RUNNING value: an integer 1..4. null means the
// variable is absent, which is not an error.
export function parseGeminiBridgeCapacity(raw) {
  if (raw === undefined || raw === null || raw === "") return null
  const text = String(raw)
  if (!/^[0-9]+$/.test(text) || Number(text) < 1 || Number(text) > GEMINI_BRIDGE_CAPACITY_LIMIT) {
    throw new Error(`Invalid argument: GEMINI_BRIDGE_MAX_RUNNING must be an integer 1..${GEMINI_BRIDGE_CAPACITY_LIMIT}, received ${raw}`)
  }
  return Number(text)
}

// Environment for the Gemini bridge child process. A usable value already in
// the environment is replaced by --concurrency so the queue and the bridge
// never admit a different number of turns; an unusable one throws, so the
// runtime can stop before any child starts.
export function buildGeminiBridgeEnv(env = process.env, concurrency = undefined) {
  parseGeminiBridgeCapacity(env?.GEMINI_BRIDGE_MAX_RUNNING)
  const requested = Number.isInteger(concurrency) ? concurrency : 1
  const capacity = Math.min(Math.max(1, requested), GEMINI_BRIDGE_CAPACITY_LIMIT)
  return { ...env, GEMINI_BRIDGE_MAX_RUNNING: String(capacity) }
}

function resolveDefaultGeminiFolder(explicitFolder = "") {
  const candidate = explicitFolder || process.env.GEMINI_DEFAULT_FOLDER || path.join(os.homedir(), "Documents", "multica")
  if (!candidate) return ""
  try {
    return fs.statSync(candidate).isDirectory() ? path.resolve(candidate) : ""
  } catch {
    return ""
  }
}

function buildDriver(options, log, geminiBridgeEnv = null) {
  if (options.driver === "doubao") {
    return createDoubaoDriver({ args: buildDoubaoArgs(options), env: buildDoubaoEnv(process.env), log })
  }
  if (options.driver === "gemini") {
    const defaultFolder = resolveDefaultGeminiFolder(options.defaultFolder)
    const quotaGuard = createGeminiQuotaGuardLoader({
      env: process.env,
      cliOverrides: {
        maxFiveHourPercent: options.maxFiveHourPercent,
        maxWeeklyPercent: options.maxWeeklyPercent,
        pauseFile: options.quotaPauseFile,
      },
      log,
    })
    const assistConfig = createGeminiAssistConfigLoader({
      env: process.env,
      cliOverrides: options.geminiAssistEnabled === false ? { enabled: false } : {},
      log,
    })
    return createGeminiDriver({
      defaultFolder,
      defaultModel: options.model || "auto",
      defaultEffort: options.effort || "auto",
      quotaGuard,
      assistConfig,
      bridgeEnv: geminiBridgeEnv ?? process.env,
      log,
    })
  }
  throw new Error(`Unsupported --driver value: "${options.driver}". Use "doubao" or "gemini".`)
}

async function main() {
  let options
  try {
    options = parseRuntimeArgs(process.argv.slice(2))
  } catch (err) {
    // Invalid command line: report and stop before any driver or adapter starts.
    process.stderr.write(`${err?.message ?? err}\n`)
    process.exit(2)
  }
  let geminiBridgeEnv = null
  if (options.driver === "gemini") {
    try {
      geminiBridgeEnv = buildGeminiBridgeEnv(process.env, options.concurrency)
    } catch (err) {
      // An unusable bridge capacity in the environment: stop before any child starts.
      process.stderr.write(`${err?.message ?? err}\n`)
      process.exit(2)
    }
  }
  const log = (...parts) =>
    process.stderr.write(`[acp-runtime:${options.driver || "unknown"} ${new Date().toISOString()}] ${parts.join(" ")}\n`)

  const driver = buildDriver(options, log, geminiBridgeEnv)
  const adapter =
    options.adapter === "multica"
      ? createMulticaAdapter({ env: process.env, log, driverName: options.driver })
      : options.adapter === "none"
        ? null
        : (() => {
            throw new Error(`Unsupported --adapter value: "${options.adapter}". Use "multica" or "none".`)
          })()
  const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`)
  const harness = createDesktopHarness({
    driver,
    send,
    log,
    maxConcurrency: options.concurrency,
    timeoutMs: options.timeoutMs,
    requireExistingCwd: options.driver === "gemini",
    sanitizeMulticaCli: Boolean(adapter),
    issueBridge: adapter?.issueBridge ?? null,
    contextDelta: options.contextDelta,
  })

  const rl = readline.createInterface({ input: process.stdin })
  rl.on("line", (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    let msg
    try {
      msg = JSON.parse(trimmed)
    } catch {
      return log("Ignored invalid JSON line on stdin.")
    }
    Promise.resolve(harness.handleMessage(msg)).catch((err) => log("Unhandled error:", String(err?.message ?? err)))
  })
  rl.on("close", () => {
    const force = setTimeout(() => process.exit(0), 45000)
    force.unref?.()
    harness.shutdown().finally(() => process.exit(0))
  })

  log(`ready driver=${options.driver} concurrency=${options.concurrency} timeoutMs=${options.timeoutMs > 0 ? options.timeoutMs : "disabled"} contextDelta=${resolveContextDeltaEnabled({ contextDelta: options.contextDelta }) ? "on" : "off"}`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(new URL(import.meta.url))) {
  main().catch((err) => {
    process.stderr.write(`[acp-runtime] fatal: ${err?.message ?? err}\n`)
    process.exit(1)
  })
}
