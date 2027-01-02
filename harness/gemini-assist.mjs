import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { scrubMulticaEnv } from "./desktop-harness.mjs"
import { killProcessTree } from "./process-utils.mjs"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const IS_WIN = process.platform === "win32"

const DEFAULT_MAX_SNAPSHOT_CHARS = 12000
const DEFAULT_MAX_DIFF_CHARS = 8000
const DEFAULT_MAX_PROXY_ROUNDS = 3
const DEFAULT_MAX_COMMANDS_PER_ROUND = 3
const DEFAULT_COMMAND_TIMEOUT_MS = 60000
const DEFAULT_MAX_COMMAND_OUTPUT_CHARS = 8000
const DEFAULT_MAX_SELF_HEAL_ROUNDS = 2
const MAX_UNTRACKED_FINGERPRINT_FILES = 100
const MAX_UNTRACKED_HASH_BYTES = 256 * 1024
const SKIP_DIRS = new Set([".git", "node_modules", "__pycache__", ".venv", "venv", ".mypy_cache", ".pytest_cache", "dist", "build"])
const DOC_ONLY_EXTS = new Set([".md", ".txt", ".rst", ".adoc", ".markdown"])
const REVIEW_CUE_RE = /review|diff|\bsha\b|\bmr\b|\bpr\b|审查|复核|草案/i
const GIT_REF_RE = /^[A-Za-z0-9._/~^@-]{1,120}$/
const RG_GLOB_RE = /^[A-Za-z0-9.*?_/-]{1,80}$/
const ALLOWED_PROXY_ACTIONS = new Set([
  "git_status",
  "git_diff",
  "git_show",
  "git_log",
  "rg_search",
  "list_files",
  "run_verify",
])

function normalizeBoolean(value, fallback = false) {
  if (typeof value === "boolean") return value
  if (typeof value === "string") {
    const lower = value.trim().toLowerCase()
    if (lower === "true" || lower === "1" || lower === "yes") return true
    if (lower === "false" || lower === "0" || lower === "no") return false
  }
  return fallback
}

function clampInt(value, fallback, min, max) {
  if (value === null || value === undefined || value === "") return fallback
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

function sha256(input) {
  return createHash("sha256").update(input).digest("hex")
}

function truncateText(text, maxChars, { fromEnd = false, marker = "\n...(truncated)" } = {}) {
  const s = String(text ?? "")
  if (!maxChars || s.length <= maxChars) return s
  const budget = Math.max(0, maxChars - marker.length)
  if (budget === 0) return s.slice(0, maxChars)
  return fromEnd ? `${marker}${s.slice(-budget)}` : `${s.slice(0, budget)}${marker}`
}

function normalizeVerifyCommandEntry(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null
  const command = typeof entry.command === "string" ? entry.command.trim() : ""
  if (!command) return null
  const args = Array.isArray(entry.args) ? entry.args.filter((a) => typeof a === "string") : null
  if (!args) return null
  const name = typeof entry.name === "string" && entry.name.trim()
    ? entry.name.trim()
    : path.basename(command)
  const timeoutMs = entry.timeoutMs !== undefined
    ? clampInt(entry.timeoutMs, DEFAULT_COMMAND_TIMEOUT_MS, 1000, 600000)
    : undefined
  const extensions = Array.isArray(entry.extensions)
    ? entry.extensions
      .filter((e) => typeof e === "string" && e.trim())
      .map((e) => (e.startsWith(".") ? e.toLowerCase() : `.${e.toLowerCase()}`))
    : undefined
  return {
    name,
    command,
    args,
    ...(timeoutMs ? { timeoutMs } : {}),
    ...(extensions && extensions.length > 0 ? { extensions } : {}),
  }
}

function normalizeVerifyCommandsMap(raw) {
  const out = {}
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out
  for (const [key, list] of Object.entries(raw)) {
    const trimmedKey = String(key ?? "").trim()
    if (!trimmedKey || !Array.isArray(list)) continue
    const normalized = list.map(normalizeVerifyCommandEntry).filter(Boolean)
    if (normalized.length > 0) out[trimmedKey] = normalized
  }
  return out
}

export function normalizeGeminiAssistConfig(raw = {}) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}
  return {
    enabled: normalizeBoolean(src.enabled, true),
    preSnapshot: normalizeBoolean(src.preSnapshot, true),
    maxSnapshotChars: clampInt(src.maxSnapshotChars, DEFAULT_MAX_SNAPSHOT_CHARS, 500, 100000),
    maxDiffChars: clampInt(src.maxDiffChars, DEFAULT_MAX_DIFF_CHARS, 500, 80000),
    commandProxy: normalizeBoolean(src.commandProxy, true),
    maxProxyRounds: clampInt(src.maxProxyRounds, DEFAULT_MAX_PROXY_ROUNDS, 0, 6),
    maxCommandsPerRound: clampInt(src.maxCommandsPerRound, DEFAULT_MAX_COMMANDS_PER_ROUND, 1, 5),
    commandTimeoutMs: clampInt(src.commandTimeoutMs, DEFAULT_COMMAND_TIMEOUT_MS, 1000, 600000),
    maxCommandOutputChars: clampInt(src.maxCommandOutputChars, DEFAULT_MAX_COMMAND_OUTPUT_CHARS, 500, 80000),
    postVerify: normalizeBoolean(src.postVerify, true),
    autoSelfHeal: normalizeBoolean(src.autoSelfHeal, true),
    maxSelfHealRounds: clampInt(src.maxSelfHealRounds, DEFAULT_MAX_SELF_HEAL_ROUNDS, 0, 4),
    appendSummaryFooter: normalizeBoolean(src.appendSummaryFooter, true),
    verifyCommands: normalizeVerifyCommandsMap(src.verifyCommands),
  }
}

function configCandidates(env = process.env, configPath = "") {
  const homeDir = env?.USERPROFILE || env?.HOME || os.homedir()
  return [
    configPath || "",
    env?.DESKTOP_ACP_BRIDGE_CONFIG || "",
    path.join(REPO_ROOT, "config", "multica-bridge.local.json"),
    homeDir ? path.join(homeDir, ".config", "multica-desktop-acp", "multica-bridge.json") : "",
  ].filter(Boolean)
}

function applyAssistOverrides(base, env = {}, cliOverrides = {}) {
  const merged = { ...(base && typeof base === "object" ? base : {}) }
  if (env?.GEMINI_ASSIST_ENABLED !== undefined && env.GEMINI_ASSIST_ENABLED !== "") {
    merged.enabled = env.GEMINI_ASSIST_ENABLED
  }
  if (env?.GEMINI_ASSIST_PRE_SNAPSHOT !== undefined && env.GEMINI_ASSIST_PRE_SNAPSHOT !== "") {
    merged.preSnapshot = env.GEMINI_ASSIST_PRE_SNAPSHOT
  }
  if (env?.GEMINI_ASSIST_COMMAND_PROXY !== undefined && env.GEMINI_ASSIST_COMMAND_PROXY !== "") {
    merged.commandProxy = env.GEMINI_ASSIST_COMMAND_PROXY
  }
  if (env?.GEMINI_ASSIST_POST_VERIFY !== undefined && env.GEMINI_ASSIST_POST_VERIFY !== "") {
    merged.postVerify = env.GEMINI_ASSIST_POST_VERIFY
  }
  if (env?.GEMINI_ASSIST_AUTO_SELF_HEAL !== undefined && env.GEMINI_ASSIST_AUTO_SELF_HEAL !== "") {
    merged.autoSelfHeal = env.GEMINI_ASSIST_AUTO_SELF_HEAL
  }
  if (cliOverrides && typeof cliOverrides === "object") {
    for (const [k, v] of Object.entries(cliOverrides)) {
      if (v !== undefined && v !== null) merged[k] = v
    }
  }
  return normalizeGeminiAssistConfig(merged)
}

export function loadGeminiAssistConfig({
  env = process.env,
  configPath = "",
  cliOverrides = {},
  explicitConfig = null,
  log = () => {},
} = {}) {
  let rawSection = {}
  if (explicitConfig !== null && explicitConfig !== undefined) {
    rawSection = explicitConfig
  } else {
    for (const candidate of configCandidates(env, configPath)) {
      try {
        const rawText = fs.readFileSync(candidate, "utf8")
        const parsed = JSON.parse(rawText.replace(/^\uFEFF/, ""))
        if (parsed && typeof parsed === "object") {
          rawSection = parsed.geminiAssist && typeof parsed.geminiAssist === "object"
            ? parsed.geminiAssist
            : {}
          break
        }
      } catch (err) {
        if (err?.code !== "ENOENT") {
          log(`gemini-assist warn: failed to load config ${candidate}: ${err?.message ?? err}`)
        }
      }
    }
  }
  return applyAssistOverrides(rawSection, env, cliOverrides)
}

export function createGeminiAssistConfigLoader({
  env = process.env,
  configPath = "",
  cliOverrides = {},
  log = () => {},
} = {}) {
  let cachedPath = ""
  let cachedMtimeMs = -1
  let cachedConfig = null

  return function load() {
    let foundPath = ""
    let foundMtimeMs = -1
    for (const candidate of configCandidates(env, configPath)) {
      try {
        const stat = fs.statSync(candidate)
        if (stat.isFile()) {
          foundPath = candidate
          foundMtimeMs = stat.mtimeMs
          break
        }
      } catch {
        // continue
      }
    }
    if (cachedConfig && foundPath === cachedPath && foundMtimeMs === cachedMtimeMs) {
      return cachedConfig
    }
    cachedPath = foundPath
    cachedMtimeMs = foundMtimeMs
    cachedConfig = loadGeminiAssistConfig({ env, configPath, cliOverrides, log })
    return cachedConfig
  }
}

export function isPathInside(childPath, parentPath) {
  if (!childPath || !parentPath) return false
  const resolvedChild = path.resolve(childPath)
  const resolvedParent = path.resolve(parentPath)
  const isWinPath = IS_WIN || /^[a-zA-Z]:\\/.test(resolvedParent)
  const rel = isWinPath
    ? path.win32.relative(resolvedParent.toLowerCase(), resolvedChild.toLowerCase())
    : path.relative(resolvedParent, resolvedChild)
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel) && !path.win32.isAbsolute(rel))
}

function isInsideAnyRoot(candidatePath, allowedRoots) {
  if (!allowedRoots || allowedRoots.length === 0) return true
  return allowedRoots.some((root) => isPathInside(candidatePath, root))
}

function hasGitMarker(dirPath) {
  try {
    const marker = path.join(dirPath, ".git")
    const stat = fs.statSync(marker)
    return stat.isDirectory() || stat.isFile()
  } catch {
    return false
  }
}

function findGitRootWithin(candidatePath, allowedRoots) {
  if (!candidatePath || typeof candidatePath !== "string") return ""
  const trimmed = candidatePath.trim().replace(/^["'`]+|["'`]+$/g, "").replace(/[。，；：）】\],;:]+$/g, "")
  if (!trimmed) return ""
  if (!(path.isAbsolute(trimmed) || path.win32.isAbsolute(trimmed))) return ""
  let current
  try {
    current = path.resolve(trimmed)
    const stat = fs.statSync(current)
    if (!stat.isDirectory()) current = path.dirname(current)
  } catch {
    return ""
  }
  if (!isInsideAnyRoot(current, allowedRoots)) return ""
  while (isInsideAnyRoot(current, allowedRoots)) {
    if (hasGitMarker(current)) return current
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return ""
}

function extractPromptPathCandidates(prompt) {
  const src = String(prompt ?? "")
  const highPriority = []
  const normalPriority = []

  for (const m of src.matchAll(/-\s*工作树[：:]\s*(.+)/g)) {
    highPriority.push(m[1])
  }
  for (const m of src.matchAll(/\bworktree[：:\s]+([A-Za-z]:\\[^\r\n"'`<>|]+)/gi)) {
    highPriority.push(m[1])
  }
  for (const m of src.matchAll(/-\s*仓库[：:]\s*(.+)/g)) {
    normalPriority.push(m[1])
  }
  for (const m of src.matchAll(/([A-Za-z]:\\[^\r\n"'`<>|]+)/g)) {
    normalPriority.push(m[1])
  }
  return { highPriority, normalPriority }
}

export function resolveAssistRepoDir({ cwd = "", prompt = "", attachFolder = "", extraCandidates = [], env = process.env } = {}) {
  const allowedRoots = [
    cwd,
    attachFolder,
    env?.GEMINI_DEFAULT_FOLDER,
    env?.DESKTOP_WORKSPACE_ROOT,
  ]
    .filter((p) => typeof p === "string" && p.trim())
    .map((p) => path.resolve(p))

  if (cwd) {
    const direct = findGitRootWithin(cwd, allowedRoots)
    if (direct) return direct
  }

  const { highPriority, normalPriority } = extractPromptPathCandidates(prompt)
  for (const candidate of highPriority) {
    const root = findGitRootWithin(candidate, allowedRoots)
    if (root) return root
  }
  for (const candidate of normalPriority) {
    const root = findGitRootWithin(candidate, allowedRoots)
    if (root) return root
  }
  for (const candidate of Array.isArray(extraCandidates) ? extraCandidates : []) {
    if (typeof candidate !== "string" || !candidate.trim()) continue
    const root = findGitRootWithin(candidate, allowedRoots)
    if (root) return root
  }
  return ""
}

function defaultExecSafe(command, args, { cwd, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS, signal, maxChars = DEFAULT_MAX_COMMAND_OUTPUT_CHARS } = {}) {
  const startedAt = Date.now()
  return new Promise((resolve) => {
    let stdoutBufs = []
    let stderrBufs = []
    let settled = false
    let timedOut = false
    let aborted = false
    let timer = null

    const finish = (code, err = null) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      const stdoutRaw = Buffer.concat(stdoutBufs).toString("utf8")
      const stderrRaw = Buffer.concat(stderrBufs).toString("utf8")
      const stdout = maxChars ? truncateText(stdoutRaw, maxChars) : stdoutRaw
      const stderr = maxChars ? truncateText(stderrRaw, maxChars) : stderrRaw
      const ok = !err && !timedOut && !aborted && code === 0
      resolve({
        ok,
        code: typeof code === "number" ? code : -1,
        stdout,
        stderr,
        timedOut,
        aborted,
        durationMs: Date.now() - startedAt,
        ...(err ? { errorCode: err.code || "spawn_error", errorMessage: String(err.message ?? err) } : {}),
      })
    }

    let child
    try {
      child = spawn(command, args, {
        cwd: cwd || undefined,
        env: scrubMulticaEnv(process.env),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        shell: false,
      })
    } catch (err) {
      return finish(-1, err)
    }

    const onAbort = () => {
      aborted = true
      killProcessTree(child)
    }
    if (signal?.aborted) {
      aborted = true
      killProcessTree(child)
      return finish(-1)
    }
    signal?.addEventListener("abort", onAbort, { once: true })

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true
        killProcessTree(child)
      }, timeoutMs)
      timer.unref?.()
    }

    child.stdout?.on("data", (d) => stdoutBufs.push(Buffer.isBuffer(d) ? d : Buffer.from(d)))
    child.stderr?.on("data", (d) => stderrBufs.push(Buffer.isBuffer(d) ? d : Buffer.from(d)))
    child.on("error", (err) => finish(-1, err))
    child.on("close", (code) => finish(code))
  })
}

async function execSafe(command, args, opts = {}) {
  const effectiveArgs =
    command === "git" && opts.cwd && !args.includes("safe.directory=")
      ? ["-c", `safe.directory=${String(opts.cwd).replace(/\\/g, "/")}`, ...args]
      : args
  if (typeof opts.execImpl === "function") {
    return opts.execImpl(command, effectiveArgs, {
      cwd: opts.cwd,
      timeoutMs: opts.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
      signal: opts.signal,
      maxChars: opts.maxChars ?? DEFAULT_MAX_COMMAND_OUTPUT_CHARS,
    })
  }
  return defaultExecSafe(command, effectiveArgs, opts)
}

function unquoteGitPath(rawPath) {
  let p = String(rawPath ?? "").trim()
  if (p.startsWith('"') && p.endsWith('"') && p.length >= 2) {
    p = p.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\")
  }
  return p
}

function parsePorcelainStatus(statusText) {
  const entries = []
  const lines = String(statusText ?? "").split(/\r?\n/).filter((l) => l.length >= 4)
  for (const line of lines) {
    const code = line.slice(0, 2)
    let filePart = line.slice(3)
    if (filePart.includes(" -> ")) {
      filePart = filePart.split(" -> ").pop()
    }
    const relPath = unquoteGitPath(filePart)
    if (relPath) entries.push({ code, path: relPath, isUntracked: code === "??" })
  }
  return entries
}

function hashUntrackedFile(repoDir, relPath) {
  try {
    const full = path.join(repoDir, relPath)
    const stat = fs.statSync(full)
    if (!stat.isFile()) return `${relPath}:nonfile:${stat.mtimeMs}`
    if (stat.size > MAX_UNTRACKED_HASH_BYTES) {
      return `${relPath}:size=${stat.size}:mtime=${stat.mtimeMs}`
    }
    const content = fs.readFileSync(full)
    return `${relPath}:size=${stat.size}:sha=${sha256(content).slice(0, 16)}`
  } catch {
    return `${relPath}:missing`
  }
}

export async function captureRepoFingerprint(repoDir, { execImpl, signal } = {}) {
  if (!repoDir) {
    return {
      available: false,
      headSha: "",
      statusText: "",
      statusHash: "",
      diffHash: "",
      stagedHash: "",
      untrackedSig: "",
      untrackedMap: {},
      changedFiles: [],
    }
  }
  const [headRes, statusRes, diffRes, stagedRes] = await Promise.all([
    execSafe("git", ["rev-parse", "HEAD"], { cwd: repoDir, timeoutMs: 10000, maxChars: 0, execImpl, signal }),
    execSafe("git", ["status", "--porcelain=v1", "-uall"], { cwd: repoDir, timeoutMs: 15000, maxChars: 0, execImpl, signal }),
    execSafe("git", ["diff"], { cwd: repoDir, timeoutMs: 15000, maxChars: 0, execImpl, signal }),
    execSafe("git", ["diff", "--cached"], { cwd: repoDir, timeoutMs: 15000, maxChars: 0, execImpl, signal }),
  ])
  if (!statusRes.ok && !diffRes.ok) {
    return {
      available: false,
      headSha: "",
      statusText: "",
      statusHash: "",
      diffHash: "",
      stagedHash: "",
      untrackedSig: "",
      untrackedMap: {},
      changedFiles: [],
    }
  }
  const statusText = statusRes.stdout || ""
  const entries = parsePorcelainStatus(statusText)
  const untrackedFiles = entries.filter((e) => e.isUntracked).slice(0, MAX_UNTRACKED_FINGERPRINT_FILES)
  const untrackedMap = {}
  const untrackedRows = []
  for (const entry of untrackedFiles) {
    const sig = hashUntrackedFile(repoDir, entry.path)
    untrackedMap[entry.path] = sig
    untrackedRows.push(sig)
  }
  untrackedRows.sort()
  return {
    available: true,
    headSha: headRes.ok ? headRes.stdout.trim() : "",
    statusText,
    statusHash: sha256(statusText),
    diffHash: sha256(diffRes.stdout || ""),
    stagedHash: sha256(stagedRes.stdout || ""),
    untrackedSig: sha256(untrackedRows.join("\n")),
    untrackedMap,
    changedFiles: [...new Set(entries.map((e) => e.path))],
  }
}

export function hasRepoChanged(beforeFp, afterFp) {
  if (!beforeFp?.available || !afterFp?.available) return false
  return (
    beforeFp.headSha !== afterFp.headSha ||
    beforeFp.statusHash !== afterFp.statusHash ||
    beforeFp.diffHash !== afterFp.diffHash ||
    beforeFp.stagedHash !== afterFp.stagedHash ||
    beforeFp.untrackedSig !== afterFp.untrackedSig
  )
}

// repoFingerprintKey folds the fields hasRepoChanged compares into one string
// the context ledger can keep as { repoDir, fingerprint }. It is "" when the
// repository could not be read, so an unreadable state is never mistaken for
// "unchanged". The key describes the state the snapshot text was built from;
// nothing here caches it.
export function repoFingerprintKey(fp) {
  if (!fp?.available) return ""
  return sha256(
    JSON.stringify({
      headSha: String(fp.headSha ?? ""),
      statusHash: String(fp.statusHash ?? ""),
      diffHash: String(fp.diffHash ?? ""),
      stagedHash: String(fp.stagedHash ?? ""),
      untrackedSig: String(fp.untrackedSig ?? ""),
    }),
  )
}

// isPriorSnapshotUnchanged says whether the snapshot recorded for the previous
// turn of this conversation still describes the repository exactly: same
// repository directory (compared case-insensitively, as Windows paths are)
// and the same fingerprint key. A missing or half-formed prior snapshot, or an
// unreadable current state, is never "unchanged".
export function isPriorSnapshotUnchanged(priorGitSnapshot, fp, repoDir) {
  if (!priorGitSnapshot || typeof priorGitSnapshot !== "object") return false
  const priorDir = typeof priorGitSnapshot.repoDir === "string" ? priorGitSnapshot.repoDir : ""
  const priorKey = typeof priorGitSnapshot.fingerprint === "string" ? priorGitSnapshot.fingerprint : ""
  if (!priorDir || !priorKey || !repoDir) return false
  if (priorDir.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() !== repoDir.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()) {
    return false
  }
  const currentKey = repoFingerprintKey(fp)
  return Boolean(currentKey) && currentKey === priorKey
}

// buildUnchangedSnapshotLine is the one-line replacement for the full git
// snapshot when the repository state is identical to what the conversation
// already received.
export function buildUnchangedSnapshotLine(repoDir, fp) {
  const head = String(fp?.headSha ?? "").trim()
  return [
    "[本地 Git 快照（由 Harness 自动预取，供直接参考）]",
    `- 仓库目录：${repoDir}`,
    `- Git 状态同上一轮（HEAD ${head ? head.slice(0, 12) : "unknown"}）：分支、工作区状态、未暂存/已暂存差异与未跟踪文件均未变化，沿用本会话前文已送达的完整快照。`,
  ].join("\n")
}

export function computeTurnTouchedFiles(beforeFp, afterFp) {
  if (!beforeFp?.available || !afterFp?.available) return []
  const touched = new Set()
  const beforeEntries = new Map(parsePorcelainStatus(beforeFp.statusText).map((e) => [e.path, e.code]))
  const afterEntries = new Map(parsePorcelainStatus(afterFp.statusText).map((e) => [e.path, e.code]))

  for (const [p, code] of afterEntries.entries()) {
    if (!beforeEntries.has(p) || beforeEntries.get(p) !== code) {
      touched.add(p)
    }
  }
  for (const p of beforeEntries.keys()) {
    if (!afterEntries.has(p)) {
      touched.add(p)
    }
  }
  const beforeUntracked = beforeFp.untrackedMap || {}
  const afterUntracked = afterFp.untrackedMap || {}
  for (const [p, sig] of Object.entries(afterUntracked)) {
    if (beforeUntracked[p] !== sig) touched.add(p)
  }
  for (const p of Object.keys(beforeUntracked)) {
    if (!(p in afterUntracked)) touched.add(p)
  }
  if (touched.size === 0 && (beforeFp.diffHash !== afterFp.diffHash || beforeFp.stagedHash !== afterFp.stagedHash)) {
    for (const p of afterFp.changedFiles || []) touched.add(p)
  }
  return [...touched]
}

export async function collectGitSnapshot(repoDir, { prompt = "", config = normalizeGeminiAssistConfig(), execImpl, signal, fingerprint = null } = {}) {
  if (!repoDir) return ""
  const maxSnapshotChars = config.maxSnapshotChars || DEFAULT_MAX_SNAPSHOT_CHARS
  const maxDiffChars = config.maxDiffChars || DEFAULT_MAX_DIFF_CHARS

  const reuseFp = Boolean(fingerprint?.available)
  const [branchRes, headRes, statusRes, logRes, diffStatRes, stagedStatRes] = await Promise.all([
    execSafe("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repoDir, timeoutMs: 10000, maxChars: 200, execImpl, signal }),
    reuseFp
      ? Promise.resolve({ ok: true, stdout: fingerprint.headSha ? fingerprint.headSha.slice(0, 7) : "" })
      : execSafe("git", ["rev-parse", "--short", "HEAD"], { cwd: repoDir, timeoutMs: 10000, maxChars: 100, execImpl, signal }),
    reuseFp
      ? Promise.resolve({ ok: true, stdout: fingerprint.statusText || "" })
      : execSafe("git", ["status", "--short"], { cwd: repoDir, timeoutMs: 15000, maxChars: 3000, execImpl, signal }),
    execSafe("git", ["log", "-n", "8", "--oneline"], { cwd: repoDir, timeoutMs: 15000, maxChars: 2000, execImpl, signal }),
    execSafe("git", ["diff", "--stat"], { cwd: repoDir, timeoutMs: 15000, maxChars: 2000, execImpl, signal }),
    execSafe("git", ["diff", "--cached", "--stat"], { cwd: repoDir, timeoutMs: 15000, maxChars: 2000, execImpl, signal }),
  ])
  if (!headRes.ok && !branchRes.ok && !statusRes.ok) return ""

  const lines = [
    "[本地 Git 快照（由 Harness 自动预取，供直接参考）]",
    `- 仓库目录：${repoDir}`,
  ]
  const branch = branchRes.ok ? branchRes.stdout.trim() : ""
  const head = headRes.ok ? headRes.stdout.trim() : ""
  if (branch || head) lines.push(`- 分支 / HEAD：${branch || "(detached)"} @ ${head || "unknown"}`)

  const statusText = statusRes.ok ? statusRes.stdout.trim() : ""
  lines.push(statusText ? `\n工作区状态（git status --short）：\n\`\`\`\n${statusText}\n\`\`\`` : "\n工作区状态：clean")

  const logText = logRes.ok ? logRes.stdout.trim() : ""
  if (logText) lines.push(`\n近期提交（git log -n 8 --oneline）：\n\`\`\`\n${logText}\n\`\`\``)

  const diffStat = diffStatRes.ok ? diffStatRes.stdout.trim() : ""
  const stagedStat = stagedStatRes.ok ? stagedStatRes.stdout.trim() : ""
  let usedDiffChars = 0

  if (diffStat) {
    lines.push(`\n未暂存改动摘要（git diff --stat）：\n\`\`\`\n${diffStat}\n\`\`\``)
    const diffRes = await execSafe("git", ["diff"], { cwd: repoDir, timeoutMs: 15000, maxChars: maxDiffChars, execImpl, signal })
    if (diffRes.ok && diffRes.stdout.trim()) {
      const diffBody = truncateText(diffRes.stdout.trim(), maxDiffChars)
      lines.push(`\n未暂存差异（git diff）：\n\`\`\`diff\n${diffBody}\n\`\`\``)
      usedDiffChars += diffBody.length
    }
  }

  if (stagedStat) {
    lines.push(`\n已暂存改动摘要（git diff --cached --stat）：\n\`\`\`\n${stagedStat}\n\`\`\``)
    const remainDiff = Math.max(500, maxDiffChars - usedDiffChars)
    if (usedDiffChars < maxDiffChars) {
      const stagedRes = await execSafe("git", ["diff", "--cached"], { cwd: repoDir, timeoutMs: 15000, maxChars: remainDiff, execImpl, signal })
      if (stagedRes.ok && stagedRes.stdout.trim()) {
        const stagedBody = truncateText(stagedRes.stdout.trim(), remainDiff)
        lines.push(`\n已暂存差异（git diff --cached）：\n\`\`\`diff\n${stagedBody}\n\`\`\``)
        usedDiffChars += stagedBody.length
      }
    }
  }

  const isClean = !statusText && !diffStat && !stagedStat
  if (isClean && REVIEW_CUE_RE.test(String(prompt ?? ""))) {
    const [showStatRes, showFullRes] = await Promise.all([
      execSafe("git", ["show", "--stat", "--format=medium", "HEAD"], { cwd: repoDir, timeoutMs: 15000, maxChars: 2000, execImpl, signal }),
      execSafe("git", ["show", "--format=medium", "HEAD"], { cwd: repoDir, timeoutMs: 15000, maxChars: maxDiffChars, execImpl, signal }),
    ])
    if (showStatRes.ok && showStatRes.stdout.trim()) {
      lines.push(`\n最新提交摘要（git show --stat HEAD）：\n\`\`\`\n${showStatRes.stdout.trim()}\n\`\`\``)
    }
    if (showFullRes.ok && showFullRes.stdout.trim()) {
      const body = truncateText(showFullRes.stdout.trim(), maxDiffChars)
      lines.push(`\n最新提交详情（git show HEAD）：\n\`\`\`diff\n${body}\n\`\`\``)
    }
  }

  return truncateText(lines.join("\n"), maxSnapshotChars)
}

function detectAutoVerifyCommands(repoDir) {
  const detected = []
  const pkgPath = path.join(repoDir, "package.json")
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8").replace(/^\uFEFF/, ""))
      const testScript = typeof pkg?.scripts?.test === "string" ? pkg.scripts.test : ""
      if (testScript.trim() && !/no test specified/i.test(testScript)) {
        detected.push({
          name: "npm_test",
          command: IS_WIN ? "cmd.exe" : "npm",
          args: IS_WIN ? ["/d", "/c", "npm", "test"] : ["test"],
          extensions: [".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".json"],
        })
      }
    } catch {
      // ignore invalid package.json
    }
  }

  const testsDir = path.join(repoDir, "tests")
  try {
    if (fs.existsSync(testsDir) && fs.statSync(testsDir).isDirectory()) {
      const hasPyTests = fs.readdirSync(testsDir).some((name) => /^test_.*\.py$/i.test(name))
      if (hasPyTests) {
        detected.push({
          name: "py_unittest",
          command: IS_WIN ? "py.exe" : "python3",
          args: IS_WIN
            ? ["-3", "-m", "unittest", "discover", "-s", "tests", "-v"]
            : ["-m", "unittest", "discover", "-s", "tests", "-v"],
          extensions: [".py"],
        })
      }
    }
  } catch {
    // ignore unreadable tests dir
  }

  const tsconfigPath = path.join(repoDir, "tsconfig.json")
  const localTsc = path.join(repoDir, "node_modules", ".bin", IS_WIN ? "tsc.cmd" : "tsc")
  if (fs.existsSync(tsconfigPath) && fs.existsSync(localTsc)) {
    detected.push({
      name: "tsc",
      command: IS_WIN ? "cmd.exe" : localTsc,
      args: IS_WIN ? ["/d", "/c", localTsc, "--noEmit"] : ["--noEmit"],
      extensions: [".ts", ".tsx", ".mts", ".cts"],
    })
  }

  if (fs.existsSync(path.join(repoDir, "go.mod"))) {
    detected.push({
      name: "go_test",
      command: "go",
      args: ["test", "./..."],
      extensions: [".go"],
    })
  }

  if (fs.existsSync(path.join(repoDir, "Cargo.toml"))) {
    detected.push({
      name: "cargo_test",
      command: "cargo",
      args: ["test"],
      extensions: [".rs", ".toml"],
    })
  }

  return detected
}

export function resolveVerifyCommands(repoDir, config = normalizeGeminiAssistConfig(), { touchedFiles = [], target = "" } = {}) {
  if (!repoDir) return []
  const map = config?.verifyCommands || {}
  const baseName = path.basename(repoDir).toLowerCase()
  const lowerDir = repoDir.toLowerCase()

  let candidates = null
  for (const [key, list] of Object.entries(map)) {
    if (key === "*") continue
    if (key.toLowerCase() === baseName) {
      candidates = list
      break
    }
  }
  if (!candidates) {
    for (const [key, list] of Object.entries(map)) {
      if (key === "*") continue
      if (lowerDir.includes(key.toLowerCase())) {
        candidates = list
        break
      }
    }
  }
  if (!candidates && Array.isArray(map["*"])) {
    candidates = map["*"]
  }
  if (!candidates) {
    candidates = detectAutoVerifyCommands(repoDir)
  }

  const normalizedTarget = String(target ?? "").trim().toLowerCase()
  if (normalizedTarget && normalizedTarget !== "default" && normalizedTarget !== "all") {
    return candidates
      .filter((c) => c.name.toLowerCase() === normalizedTarget)
      .slice(0, 2)
  }

  if (Array.isArray(touchedFiles) && touchedFiles.length > 0) {
    const exts = touchedFiles.map((f) => path.extname(f).toLowerCase()).filter(Boolean)
    const allDocs = exts.length === touchedFiles.length && exts.every((e) => DOC_ONLY_EXTS.has(e))
    if (allDocs) return []

    const matching = candidates.filter((c) => {
      if (!Array.isArray(c.extensions) || c.extensions.length === 0) return true
      return exts.some((e) => c.extensions.includes(e))
    })
    if (matching.length > 0) return matching.slice(0, 2)
  }

  return candidates.slice(0, 2)
}

export function buildCommandProxyInstructions({
  repoDir,
  verifyTargets = [],
  maxProxyRounds = DEFAULT_MAX_PROXY_ROUNDS,
  maxCommandsPerRound = DEFAULT_MAX_COMMANDS_PER_ROUND,
} = {}) {
  if (!repoDir || maxProxyRounds <= 0) return ""
  const targetList = verifyTargets.length > 0 ? ["default", ...verifyTargets] : ["default"]
  return [
    "[Harness 白名单只读查码与单测代理]",
    "严禁在 Gemini 客户端内自行运行 PowerShell；但如确需只读查询 Git/搜索代码或触发本地白名单校验，可在回复末尾输出以下结构化请求块（本轮最多代理 " + maxProxyRounds + " 轮，每轮最多 " + maxCommandsPerRound + " 条）：",
    "[[HARNESS_EXEC]]",
    '{"requests":[{"action":"rg_search","query":"关键词","path":"子目录"}]}',
    "[[/HARNESS_EXEC]]",
    "可用白名单 action：",
    "- git_status: {}",
    '- git_diff: {"path"?: "rel/path", "staged"?: false, "ref"?: "HEAD~1..HEAD"}',
    '- git_show: {"ref"?: "HEAD", "path"?: "rel/path", "statOnly"?: false}',
    '- git_log: {"count"?: 10, "path"?: "rel/path", "ref"?: "HEAD"}',
    '- rg_search: {"query": "text", "path"?: "rel/dir", "glob"?: "*.mjs"}',
    '- list_files: {"path"?: "rel/dir", "maxDepth"?: 2}',
    `- run_verify: {"target"?: "default"}（可选 target: ${targetList.join(", ")}；不接受任意 shell 命令）`,
    "仅当缺少必要证据时才发出 [[HARNESS_EXEC]]；已有足够信息时请直接输出最终答复，不要包含该标签。",
  ].join("\n")
}

function normalizeRequestsPayload(parsed, maxCommands) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { error: "Proxy payload must be a JSON object." }
  }
  const rawList = Array.isArray(parsed.requests)
    ? parsed.requests
    : typeof parsed.action === "string"
      ? [parsed]
      : null
  if (!rawList) {
    return { error: "Proxy payload must contain a 'requests' array or an 'action' field." }
  }
  const requests = rawList
    .filter((item) => item && typeof item === "object" && !Array.isArray(item))
    .slice(0, maxCommands)
  return { requests, error: "" }
}

export function parseProxyRequests(text, maxCommands = DEFAULT_MAX_COMMANDS_PER_ROUND) {
  const src = String(text ?? "")
  const cap = clampInt(maxCommands, DEFAULT_MAX_COMMANDS_PER_ROUND, 1, 5)

  // Format 1: [[HARNESS_EXEC]] ... [[/HARNESS_EXEC]]
  const tagMatch = src.match(/\[\[HARNESS_EXEC\]\]([\s\S]*?)\[\[\/HARNESS_EXEC\]\]/i)
  if (tagMatch) {
    const inner = tagMatch[1].trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim()
    try {
      const parsed = JSON.parse(inner)
      const normalized = normalizeRequestsPayload(parsed, cap)
      return { found: true, requests: normalized.requests || [], error: normalized.error }
    } catch (err) {
      return { found: true, requests: [], error: `Invalid JSON in [[HARNESS_EXEC]]: ${err?.message ?? err}` }
    }
  }

  // Format 2: ```gemini-harness-exec ... ```
  const fenceMatch = src.match(/```gemini-harness-exec\s*\r?\n([\s\S]*?)```/i)
  if (fenceMatch) {
    try {
      const parsed = JSON.parse(fenceMatch[1].trim())
      const normalized = normalizeRequestsPayload(parsed, cap)
      return { found: true, requests: normalized.requests || [], error: normalized.error }
    } catch (err) {
      return { found: true, requests: [], error: `Invalid JSON in gemini-harness-exec block: ${err?.message ?? err}` }
    }
  }

  // Format 3: ```json ... ``` with "harness_exec": true and Array.isArray(requests)
  for (const m of src.matchAll(/```json\s*\r?\n([\s\S]*?)```/gi)) {
    try {
      const parsed = JSON.parse(m[1].trim())
      if (parsed && typeof parsed === "object" && parsed.harness_exec === true && Array.isArray(parsed.requests)) {
        const normalized = normalizeRequestsPayload(parsed, cap)
        return { found: true, requests: normalized.requests || [], error: normalized.error }
      }
    } catch {
      // ignore unrelated json blocks
    }
  }

  return { found: false, requests: [], error: "" }
}

export function stripProxyBlocks(text) {
  let out = String(text ?? "")
  // Remove fenced blocks wrapping [[HARNESS_EXEC]]...[[/HARNESS_EXEC]]
  out = out.replace(/```[a-zA-Z0-9_-]*\s*\r?\n\s*\[\[HARNESS_EXEC\]\][\s\S]*?\[\[\/HARNESS_EXEC\]\]\s*\r?\n?```/gi, "")
  out = out.replace(/\[\[HARNESS_EXEC\]\][\s\S]*?\[\[\/HARNESS_EXEC\]\]/gi, "")
  out = out.replace(/```gemini-harness-exec\s*\r?\n[\s\S]*?```/gi, "")
  out = out.replace(/```json\s*\r?\n([\s\S]*?)```/gi, (full, body) => {
    try {
      const parsed = JSON.parse(body.trim())
      if (parsed && typeof parsed === "object" && parsed.harness_exec === true && Array.isArray(parsed.requests)) {
        return ""
      }
    } catch {
      // keep normal json blocks
    }
    return full
  })
  return out.replace(/\n{3,}/g, "\n\n").trim()
}

function validateSafeRelPath(repoDir, rawPath) {
  if (rawPath === undefined || rawPath === null || rawPath === "") {
    return { ok: true, rel: ".", abs: repoDir }
  }
  if (typeof rawPath !== "string") return { ok: false, error: "Path must be a string." }
  const trimmed = rawPath.trim()
  if (!trimmed) return { ok: true, rel: ".", abs: repoDir }
  if (trimmed.startsWith("-")) return { ok: false, error: `Invalid path starting with '-': ${trimmed}` }
  if (trimmed.includes("\0")) return { ok: false, error: "Path contains NUL byte." }
  if (path.isAbsolute(trimmed) || path.win32.isAbsolute(trimmed)) {
    return { ok: false, error: `Absolute path is not allowed: ${trimmed}` }
  }
  if (trimmed.split(/[\\/]+/).includes("..")) {
    return { ok: false, error: `Path traversal ('..') is not allowed: ${trimmed}` }
  }
  const abs = path.resolve(repoDir, trimmed)
  if (!isPathInside(abs, repoDir)) {
    return { ok: false, error: `Path escapes repository root: ${trimmed}` }
  }
  const rel = path.relative(repoDir, abs).replace(/\\/g, "/") || "."
  return { ok: true, rel, abs }
}

function validateSafeGitRef(rawRef, fallback = "") {
  if (rawRef === undefined || rawRef === null || rawRef === "") {
    return { ok: true, ref: fallback }
  }
  if (typeof rawRef !== "string") return { ok: false, error: "Git ref must be a string." }
  const trimmed = rawRef.trim()
  if (!trimmed) return { ok: true, ref: fallback }
  if (trimmed.startsWith("-") || !GIT_REF_RE.test(trimmed)) {
    return { ok: false, error: `Invalid git ref: ${trimmed}` }
  }
  return { ok: true, ref: trimmed }
}

function validateSafeGlob(rawGlob) {
  if (rawGlob === undefined || rawGlob === null || rawGlob === "") return { ok: true, glob: "" }
  if (typeof rawGlob !== "string") return { ok: false, error: "Glob must be a string." }
  const trimmed = rawGlob.trim()
  if (!trimmed) return { ok: true, glob: "" }
  if (trimmed.startsWith("-") || !RG_GLOB_RE.test(trimmed)) {
    return { ok: false, error: `Invalid glob pattern: ${trimmed}` }
  }
  return { ok: true, glob: trimmed }
}

function globToRegExp(glob) {
  if (!glob) return null
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".")
  return new RegExp(`^${escaped}$`, "i")
}

function nodeFallbackSearch(repoDir, targetAbs, query, globPattern, maxMatches = 50) {
  const matches = []
  const needle = query.toLowerCase()
  const globRe = globToRegExp(globPattern)

  function walk(dir) {
    if (matches.length >= maxMatches) return
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (matches.length >= maxMatches) return
      if (SKIP_DIRS.has(entry.name)) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile()) {
        if (globRe && !globRe.test(entry.name)) continue
        try {
          const stat = fs.statSync(full)
          if (stat.size > 1024 * 1024) continue
          const buf = fs.readFileSync(full)
          if (buf.subarray(0, Math.min(buf.length, 4096)).includes(0)) continue
          const lines = buf.toString("utf8").split(/\r?\n/)
          const rel = path.relative(repoDir, full).replace(/\\/g, "/")
          for (let i = 0; i < lines.length && matches.length < maxMatches; i++) {
            if (lines[i].toLowerCase().includes(needle)) {
              matches.push(`${rel}:${i + 1}:${lines[i].slice(0, 200)}`)
            }
          }
        } catch {
          // skip unreadable file
        }
      }
    }
  }

  let stat
  try {
    stat = fs.statSync(targetAbs)
  } catch {
    return { ok: false, output: `Path not found: ${path.relative(repoDir, targetAbs)}` }
  }
  if (stat.isFile()) {
    try {
      const buf = fs.readFileSync(targetAbs)
      const lines = buf.toString("utf8").split(/\r?\n/)
      const rel = path.relative(repoDir, targetAbs).replace(/\\/g, "/")
      for (let i = 0; i < lines.length && matches.length < maxMatches; i++) {
        if (lines[i].toLowerCase().includes(needle)) {
          matches.push(`${rel}:${i + 1}:${lines[i].slice(0, 200)}`)
        }
      }
    } catch (err) {
      return { ok: false, output: String(err?.message ?? err) }
    }
  } else {
    walk(targetAbs)
  }
  return { ok: true, output: matches.length > 0 ? matches.join("\n") : "(no matches)" }
}

function listFilesSafe(repoDir, targetAbs, maxDepth = 2, maxEntries = 200) {
  const results = []
  const depthCap = clampInt(maxDepth, 2, 1, 4)

  function walk(dir, depth) {
    if (results.length >= maxEntries || depth > depthCap) return
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (results.length >= maxEntries) return
      if (SKIP_DIRS.has(entry.name)) continue
      const full = path.join(dir, entry.name)
      const rel = path.relative(repoDir, full).replace(/\\/g, "/")
      if (entry.isDirectory()) {
        results.push(`${rel}/`)
        if (depth < depthCap) walk(full, depth + 1)
      } else {
        results.push(rel)
      }
    }
  }

  let stat
  try {
    stat = fs.statSync(targetAbs)
  } catch {
    return { ok: false, output: `Path not found: ${path.relative(repoDir, targetAbs)}` }
  }
  if (!stat.isDirectory()) {
    return { ok: true, output: path.relative(repoDir, targetAbs).replace(/\\/g, "/") }
  }
  walk(targetAbs, 1)
  return { ok: true, output: results.length > 0 ? results.join("\n") : "(empty directory)" }
}

function formatVerifyDisplayCmd(entry) {
  if (IS_WIN && entry.command.toLowerCase() === "cmd.exe" && entry.args[0] === "/d" && entry.args[1] === "/c") {
    return entry.args.slice(2).join(" ")
  }
  return [entry.command, ...entry.args].join(" ")
}

export async function runVerificationSuite({
  repoDir,
  config = normalizeGeminiAssistConfig(),
  touchedFiles = [],
  target = "",
  execImpl,
  signal,
} = {}) {
  const cmds = resolveVerifyCommands(repoDir, config, { touchedFiles, target })
  if (cmds.length === 0) {
    return { ran: false, allPassed: true, results: [] }
  }
  const results = []
  let allPassed = true
  for (const cmd of cmds) {
    const res = await execSafe(cmd.command, cmd.args, {
      cwd: repoDir,
      timeoutMs: cmd.timeoutMs || config.commandTimeoutMs || DEFAULT_COMMAND_TIMEOUT_MS,
      maxChars: Math.max(config.maxCommandOutputChars || DEFAULT_MAX_COMMAND_OUTPUT_CHARS, 4000),
      execImpl,
      signal,
    })
    const combined = [res.stdout, res.stderr].filter((s) => s && s.trim()).join("\n").trim()
    const outputTail = truncateText(combined, 3000, { fromEnd: true, marker: "...(earlier output truncated)\n" })
    if (!res.ok) allPassed = false
    results.push({
      name: cmd.name,
      displayCmd: formatVerifyDisplayCmd(cmd),
      ok: res.ok,
      code: res.code,
      timedOut: Boolean(res.timedOut),
      durationMs: res.durationMs ?? 0,
      outputTail,
    })
  }
  return { ran: true, allPassed, results }
}

export async function executeProxyRequests(requests, { repoDir, config = normalizeGeminiAssistConfig(), execImpl, signal } = {}) {
  const list = Array.isArray(requests) ? requests.slice(0, config.maxCommandsPerRound || DEFAULT_MAX_COMMANDS_PER_ROUND) : []
  const maxTotal = config.maxCommandOutputChars || DEFAULT_MAX_COMMAND_OUTPUT_CHARS
  const perCmdBudget = Math.max(500, Math.floor(maxTotal / Math.max(1, list.length)))
  const blocks = []
  let ranVerify = false
  let verifyResult = null

  for (let i = 0; i < list.length; i++) {
    const req = list[i]
    const action = typeof req?.action === "string" ? req.action.trim() : ""
    if (!ALLOWED_PROXY_ACTIONS.has(action)) {
      blocks.push(`### #${i + 1} ${action || "(missing)"} — REJECTED\nAction not in whitelist. Allowed: ${[...ALLOWED_PROXY_ACTIONS].join(", ")}`)
      continue
    }

    if (action === "git_status") {
      const res = await execSafe("git", ["status", "--short"], { cwd: repoDir, timeoutMs: 15000, maxChars: perCmdBudget, execImpl, signal })
      blocks.push(`### #${i + 1} git_status (exit=${res.code})\n\`\`\`\n${res.stdout.trim() || res.stderr.trim() || "clean"}\n\`\`\``)
      continue
    }

    if (action === "git_diff") {
      const pathCheck = validateSafeRelPath(repoDir, req.path)
      if (!pathCheck.ok) {
        blocks.push(`### #${i + 1} git_diff — REJECTED\n${pathCheck.error}`)
        continue
      }
      const refCheck = validateSafeGitRef(req.ref)
      if (!refCheck.ok) {
        blocks.push(`### #${i + 1} git_diff — REJECTED\n${refCheck.error}`)
        continue
      }
      const args = ["diff"]
      if (req.staged === true) args.push("--cached")
      if (refCheck.ref) args.push(refCheck.ref)
      if (pathCheck.rel !== ".") args.push("--", pathCheck.rel)
      const res = await execSafe("git", args, { cwd: repoDir, timeoutMs: 15000, maxChars: perCmdBudget, execImpl, signal })
      const body = truncateText((res.stdout || res.stderr || "(no diff)").trim(), perCmdBudget)
      blocks.push(`### #${i + 1} git_diff (exit=${res.code})\n\`\`\`diff\n${body}\n\`\`\``)
      continue
    }

    if (action === "git_show") {
      const refCheck = validateSafeGitRef(req.ref, "HEAD")
      if (!refCheck.ok) {
        blocks.push(`### #${i + 1} git_show — REJECTED\n${refCheck.error}`)
        continue
      }
      const pathCheck = validateSafeRelPath(repoDir, req.path)
      if (!pathCheck.ok) {
        blocks.push(`### #${i + 1} git_show — REJECTED\n${pathCheck.error}`)
        continue
      }
      const args = ["show"]
      if (req.statOnly === true) args.push("--stat")
      args.push("--format=medium", refCheck.ref)
      if (pathCheck.rel !== ".") args.push("--", pathCheck.rel)
      const res = await execSafe("git", args, { cwd: repoDir, timeoutMs: 15000, maxChars: perCmdBudget, execImpl, signal })
      const body = truncateText((res.stdout || res.stderr || "(empty)").trim(), perCmdBudget)
      blocks.push(`### #${i + 1} git_show ${refCheck.ref} (exit=${res.code})\n\`\`\`diff\n${body}\n\`\`\``)
      continue
    }

    if (action === "git_log") {
      const refCheck = validateSafeGitRef(req.ref, "HEAD")
      if (!refCheck.ok) {
        blocks.push(`### #${i + 1} git_log — REJECTED\n${refCheck.error}`)
        continue
      }
      const pathCheck = validateSafeRelPath(repoDir, req.path)
      if (!pathCheck.ok) {
        blocks.push(`### #${i + 1} git_log — REJECTED\n${pathCheck.error}`)
        continue
      }
      const count = clampInt(req.count, 10, 1, 30)
      const args = ["log", "-n", String(count), "--oneline", refCheck.ref]
      if (pathCheck.rel !== ".") args.push("--", pathCheck.rel)
      const res = await execSafe("git", args, { cwd: repoDir, timeoutMs: 15000, maxChars: perCmdBudget, execImpl, signal })
      const body = truncateText((res.stdout || res.stderr || "(no commits)").trim(), perCmdBudget)
      blocks.push(`### #${i + 1} git_log (exit=${res.code})\n\`\`\`\n${body}\n\`\`\``)
      continue
    }

    if (action === "rg_search") {
      const query = typeof req.query === "string" ? req.query : ""
      if (!query.trim()) {
        blocks.push(`### #${i + 1} rg_search — REJECTED\nNon-empty 'query' is required.`)
        continue
      }
      const pathCheck = validateSafeRelPath(repoDir, req.path)
      if (!pathCheck.ok) {
        blocks.push(`### #${i + 1} rg_search — REJECTED\n${pathCheck.error}`)
        continue
      }
      const globCheck = validateSafeGlob(req.glob)
      if (!globCheck.ok) {
        blocks.push(`### #${i + 1} rg_search — REJECTED\n${globCheck.error}`)
        continue
      }
      const rgArgs = ["-n", "--no-heading", "--max-count", "50", "--max-columns", "200"]
      if (globCheck.glob) rgArgs.push("-g", globCheck.glob)
      rgArgs.push("--", query, pathCheck.rel)
      const res = await execSafe("rg", rgArgs, { cwd: repoDir, timeoutMs: 15000, maxChars: perCmdBudget, execImpl, signal })
      let body
      if (res.errorCode === "ENOENT") {
        const fb = nodeFallbackSearch(repoDir, pathCheck.abs, query, globCheck.glob)
        body = truncateText(fb.output, perCmdBudget)
        blocks.push(`### #${i + 1} rg_search "${query}" (fallback=${fb.ok ? "ok" : "error"})\n\`\`\`\n${body}\n\`\`\``)
      } else {
        body = truncateText((res.stdout || (res.code === 1 ? "(no matches)" : res.stderr) || "(no matches)").trim(), perCmdBudget)
        blocks.push(`### #${i + 1} rg_search "${query}" (exit=${res.code})\n\`\`\`\n${body}\n\`\`\``)
      }
      continue
    }

    if (action === "list_files") {
      const pathCheck = validateSafeRelPath(repoDir, req.path)
      if (!pathCheck.ok) {
        blocks.push(`### #${i + 1} list_files — REJECTED\n${pathCheck.error}`)
        continue
      }
      const listed = listFilesSafe(repoDir, pathCheck.abs, req.maxDepth)
      blocks.push(`### #${i + 1} list_files (${pathCheck.rel})\n\`\`\`\n${truncateText(listed.output, perCmdBudget)}\n\`\`\``)
      continue
    }

    if (action === "run_verify") {
      const target = typeof req.target === "string" ? req.target.trim() : ""
      verifyResult = await runVerificationSuite({ repoDir, config, target, execImpl, signal })
      ranVerify = true
      if (!verifyResult.ran) {
        blocks.push(`### #${i + 1} run_verify — SKIPPED\nNo matching local verification command detected for target "${target || "default"}".`)
      } else {
        const parts = verifyResult.results.map((r) => {
          const status = r.ok ? "PASS" : r.timedOut ? "TIMEOUT" : `FAIL (exit=${r.code})`
          return `- ${r.name} (\`${r.displayCmd}\`): ${status} (${r.durationMs}ms)${r.outputTail ? `\n\`\`\`\n${truncateText(r.outputTail, perCmdBudget)}\n\`\`\`` : ""}`
        })
        blocks.push(`### #${i + 1} run_verify\n${parts.join("\n")}`)
      }
    }
  }

  return {
    outputText: truncateText(blocks.join("\n\n"), maxTotal),
    ranVerify,
    verifyResult,
  }
}

export async function collectDiffSummary(repoDir, { execImpl, signal } = {}) {
  if (!repoDir) return ""
  const [statRes, untrackedRes] = await Promise.all([
    execSafe("git", ["diff", "--stat"], { cwd: repoDir, timeoutMs: 10000, maxChars: 2000, execImpl, signal }),
    execSafe("git", ["ls-files", "--others", "--exclude-standard"], { cwd: repoDir, timeoutMs: 10000, maxChars: 1500, execImpl, signal }),
  ])
  const parts = []
  if (statRes.ok && statRes.stdout.trim()) parts.push(statRes.stdout.trim())
  if (untrackedRes.ok && untrackedRes.stdout.trim()) {
    const files = untrackedRes.stdout.trim().split(/\r?\n/).filter(Boolean).slice(0, 20)
    parts.push(`新增未跟踪文件：${files.join(", ")}`)
  }
  return parts.join("\n").trim()
}

export function formatVerificationFooter({
  repoDir = "",
  diffStat = "",
  touchedFiles = [],
  verifyResult = null,
  proxyRounds = 0,
  selfHealRounds = 0,
  docOnlySkipped = false,
} = {}) {
  const lines = ["", "---", "[Harness 本地校验回执]"]
  if (repoDir) lines.push(`- 仓库：\`${repoDir}\``)
  if (touchedFiles.length > 0) {
    lines.push(`- 本轮检测改动文件：${touchedFiles.length} 个（${touchedFiles.slice(0, 12).map((f) => `\`${f}\``).join(", ")}${touchedFiles.length > 12 ? " 等" : ""}）`)
  }
  if (diffStat) {
    lines.push(`- 差异摘要：\n\`\`\`\n${truncateText(diffStat, 2000)}\n\`\`\``)
  }
  if (verifyResult?.ran) {
    for (const r of verifyResult.results) {
      const status = r.ok ? "通过" : r.timedOut ? "超时" : `失败 (exit=${r.code})`
      lines.push(`- 校验 \`${r.displayCmd}\`：**${status}**（${r.durationMs}ms）`)
      if (!r.ok && r.outputTail) {
        lines.push(`\`\`\`\n${truncateText(r.outputTail, 1500, { fromEnd: true, marker: "...(truncated)\n" })}\n\`\`\``)
      }
    }
  } else if (docOnlySkipped) {
    lines.push("- 自动测试：本轮仅修改文档文件，已跳过代码测试。")
  } else if (touchedFiles.length > 0) {
    lines.push("- 自动测试：未检测到可执行的本地测试命令（需上游或人工确认）。")
  }
  if (proxyRounds > 0 || selfHealRounds > 0) {
    lines.push(`- 代理 / 自修轮次：命令代理 ${proxyRounds} 轮，自动自修 ${selfHealRounds} 轮`)
  }
  return lines.join("\n")
}

export function isDocOnlyTouchList(touchedFiles = []) {
  if (!Array.isArray(touchedFiles) || touchedFiles.length === 0) return false
  return touchedFiles.every((f) => {
    const ext = path.extname(String(f ?? "")).toLowerCase()
    return Boolean(ext) && DOC_ONLY_EXTS.has(ext)
  })
}
