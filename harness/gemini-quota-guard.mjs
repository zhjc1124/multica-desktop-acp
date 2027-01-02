import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const UTC8_OFFSET_MS = 8 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
const DEFAULT_SAFE_TTL_MS = 15 * 60 * 1000
const DEFAULT_WARN_TTL_MS = 3 * 60 * 1000
const DEFAULT_WARN_MARGIN = 15
const ALL_ISO_DAYS = [1, 2, 3, 4, 5, 6, 7]

function pad2(n) {
  return String(n).padStart(2, "0")
}

function formatUtc8(date) {
  const shifted = new Date(date.getTime() + UTC8_OFFSET_MS)
  return `${shifted.getUTCFullYear()}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())} ${pad2(shifted.getUTCHours())}:${pad2(shifted.getUTCMinutes())}`
}

function utc8Parts(date) {
  const shifted = new Date(date.getTime() + UTC8_OFFSET_MS)
  const jsDay = shifted.getUTCDay()
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    isoDay: jsDay === 0 ? 7 : jsDay,
  }
}

function fromUtc8Parts(year, month, day, hour, minute) {
  return new Date(Date.UTC(year, month - 1, day, hour - 8, minute, 0, 0))
}

export function parseUtc8Timestamp(value) {
  if (typeof value !== "string") return null
  const m = value.trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/)
  if (!m) return null
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  const hour = Number(m[4])
  const minute = Number(m[5])
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return null
  const ms = Date.UTC(year, month - 1, day, hour - 8, minute, 0, 0)
  return Number.isFinite(ms) ? ms : null
}

function parseHhMm(value) {
  if (typeof value !== "string") return null
  const m = value.trim().match(/^(\d{1,2}):(\d{2})$/)
  if (!m) return null
  const hour = Number(m[1])
  const minute = Number(m[2])
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null
  return { hour, minute, totalMinutes: hour * 60 + minute, formatted: `${pad2(hour)}:${pad2(minute)}` }
}

function normalizePercent(value) {
  if (value === null || value === undefined || value === "") return null
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0 || n > 100) return null
  return n
}

function normalizePositiveNumber(value, fallback) {
  if (value === null || value === undefined || value === "") return fallback
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

function normalizeNonNegativeNumber(value, fallback) {
  if (value === null || value === undefined || value === "") return fallback
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

function normalizeBoolean(value, fallback = false) {
  if (typeof value === "boolean") return value
  if (typeof value === "string") {
    const lower = value.trim().toLowerCase()
    if (lower === "true" || lower === "1" || lower === "yes") return true
    if (lower === "false" || lower === "0" || lower === "no") return false
  }
  return fallback
}

function normalizeDaysOfWeek(days) {
  if (!Array.isArray(days) || days.length === 0) return [...ALL_ISO_DAYS]
  const valid = [...new Set(days.map(Number).filter((d) => Number.isInteger(d) && d >= 1 && d <= 7))]
  return valid.length > 0 ? valid.sort((a, b) => a - b) : [...ALL_ISO_DAYS]
}

export function defaultQuotaCacheFile(env = process.env) {
  const base = env?.LOCALAPPDATA || os.tmpdir()
  return path.join(base, "GeminiDesktopBridge", "state", "quota-cache.json")
}

export function normalizeQuotaGuardConfig(raw = {}) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}
  const dynRaw = src.weeklyDynamicReserve && typeof src.weeklyDynamicReserve === "object" ? src.weeklyDynamicReserve : {}
  const runTimeParsed = parseHhMm(dynRaw.runTimeUtc8)
  const weeklyDynamicReserve = {
    enabled: normalizeBoolean(dynRaw.enabled, false),
    dailyScanWeeklyPercent: normalizePositiveNumber(dynRaw.dailyScanWeeklyPercent, 3),
    safetyMultiplier: normalizePositiveNumber(dynRaw.safetyMultiplier, 1.3),
    userBufferPercent: normalizeNonNegativeNumber(dynRaw.userBufferPercent, 8),
    daysOfWeek: normalizeDaysOfWeek(dynRaw.daysOfWeek),
    runTimeUtc8: runTimeParsed ? runTimeParsed.formatted : "",
  }

  const reserveWindows = []
  if (Array.isArray(src.reserveWindows)) {
    for (const item of src.reserveWindows) {
      if (!item || typeof item !== "object") continue
      const start = parseHhMm(item.startUtc8)
      const end = parseHhMm(item.endUtc8)
      if (!start || !end || start.totalMinutes === end.totalMinutes) continue
      const maxFiveHourPercent = normalizePercent(item.maxFiveHourPercent)
      const maxWeeklyPercent = normalizePercent(item.maxWeeklyPercent)
      const blockAll = normalizeBoolean(item.blockAll, false)
      reserveWindows.push({
        name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : `${start.formatted}-${end.formatted}`,
        startUtc8: start.formatted,
        endUtc8: end.formatted,
        daysOfWeek: normalizeDaysOfWeek(item.daysOfWeek),
        maxFiveHourPercent,
        maxWeeklyPercent,
        blockAll,
      })
    }
  }

  const cacheFile = src.cacheFile === null
    ? null
    : typeof src.cacheFile === "string"
      ? src.cacheFile.trim()
      : ""

  return {
    maxFiveHourPercent: normalizePercent(src.maxFiveHourPercent),
    maxWeeklyPercent: normalizePercent(src.maxWeeklyPercent),
    weeklyDynamicReserve,
    reserveWindows,
    pauseFile: typeof src.pauseFile === "string" ? src.pauseFile.trim() : "",
    safeCacheTtlMs: normalizePositiveNumber(src.safeCacheTtlMs, DEFAULT_SAFE_TTL_MS),
    warnCacheTtlMs: normalizePositiveNumber(src.warnCacheTtlMs, DEFAULT_WARN_TTL_MS),
    warnMarginPercent: normalizeNonNegativeNumber(src.warnMarginPercent, DEFAULT_WARN_MARGIN),
    failClosed: normalizeBoolean(src.failClosed, false),
    cacheFile,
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

function applyOverrides(base, env = {}, cliOverrides = {}) {
  const merged = { ...(base && typeof base === "object" ? base : {}) }
  if (env?.GEMINI_MAX_5H_PERCENT !== undefined && env.GEMINI_MAX_5H_PERCENT !== "") {
    merged.maxFiveHourPercent = env.GEMINI_MAX_5H_PERCENT
  }
  if (env?.GEMINI_MAX_WEEKLY_PERCENT !== undefined && env.GEMINI_MAX_WEEKLY_PERCENT !== "") {
    merged.maxWeeklyPercent = env.GEMINI_MAX_WEEKLY_PERCENT
  }
  if (env?.GEMINI_QUOTA_PAUSE_FILE !== undefined && env.GEMINI_QUOTA_PAUSE_FILE !== "") {
    merged.pauseFile = env.GEMINI_QUOTA_PAUSE_FILE
  }
  if (env?.GEMINI_QUOTA_CACHE_FILE !== undefined && env.GEMINI_QUOTA_CACHE_FILE !== "") {
    merged.cacheFile = env.GEMINI_QUOTA_CACHE_FILE
  }
  if (env?.GEMINI_QUOTA_FAIL_CLOSED !== undefined && env.GEMINI_QUOTA_FAIL_CLOSED !== "") {
    merged.failClosed = env.GEMINI_QUOTA_FAIL_CLOSED
  }

  if (cliOverrides?.maxFiveHourPercent !== undefined && cliOverrides.maxFiveHourPercent !== null && cliOverrides.maxFiveHourPercent !== "") {
    merged.maxFiveHourPercent = cliOverrides.maxFiveHourPercent
  }
  if (cliOverrides?.maxWeeklyPercent !== undefined && cliOverrides.maxWeeklyPercent !== null && cliOverrides.maxWeeklyPercent !== "") {
    merged.maxWeeklyPercent = cliOverrides.maxWeeklyPercent
  }
  if (typeof cliOverrides?.pauseFile === "string" && cliOverrides.pauseFile.trim()) {
    merged.pauseFile = cliOverrides.pauseFile.trim()
  }
  return normalizeQuotaGuardConfig(merged)
}

export function loadGeminiQuotaGuardConfig({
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
          rawSection = parsed.geminiQuotaGuard && typeof parsed.geminiQuotaGuard === "object"
            ? parsed.geminiQuotaGuard
            : {}
          break
        }
      } catch (err) {
        if (err?.code !== "ENOENT") {
          log(`quota-guard warn: failed to load config ${candidate}: ${err?.message ?? err}`)
        }
      }
    }
  }
  return applyOverrides(rawSection, env, cliOverrides)
}

export function createGeminiQuotaGuardLoader({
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
      } catch (err) {
        if (err?.code !== "ENOENT") {
          log(`quota-guard warn: failed to stat config ${candidate}: ${err?.message ?? err}`)
        }
      }
    }
    if (cachedConfig && foundPath === cachedPath && foundMtimeMs === cachedMtimeMs) {
      return cachedConfig
    }
    let rawSection = {}
    if (foundPath) {
      try {
        const rawText = fs.readFileSync(foundPath, "utf8")
        const parsed = JSON.parse(rawText.replace(/^\uFEFF/, ""))
        if (parsed && typeof parsed === "object" && parsed.geminiQuotaGuard && typeof parsed.geminiQuotaGuard === "object") {
          rawSection = parsed.geminiQuotaGuard
        }
      } catch (err) {
        log(`quota-guard warn: failed to parse config ${foundPath}: ${err?.message ?? err}`)
      }
    }
    cachedPath = foundPath
    cachedMtimeMs = foundMtimeMs
    cachedConfig = applyOverrides(rawSection, env, cliOverrides)
    return cachedConfig
  }
}

export function getActiveReserveWindows(config, now = new Date()) {
  const windows = Array.isArray(config?.reserveWindows) ? config.reserveWindows : []
  if (windows.length === 0) return []
  const parts = utc8Parts(now)
  const curMin = parts.hour * 60 + parts.minute
  const prevIsoDay = parts.isoDay === 1 ? 7 : parts.isoDay - 1
  const active = []

  for (const w of windows) {
    const start = parseHhMm(w.startUtc8)
    const end = parseHhMm(w.endUtc8)
    if (!start || !end) continue
    const days = Array.isArray(w.daysOfWeek) ? w.daysOfWeek : ALL_ISO_DAYS
    let matched = false
    let endDate = null

    if (start.totalMinutes < end.totalMinutes) {
      if (days.includes(parts.isoDay) && curMin >= start.totalMinutes && curMin < end.totalMinutes) {
        matched = true
        endDate = fromUtc8Parts(parts.year, parts.month, parts.day, end.hour, end.minute)
      }
    } else if (start.totalMinutes > end.totalMinutes) {
      if (curMin >= start.totalMinutes && days.includes(parts.isoDay)) {
        matched = true
        endDate = fromUtc8Parts(parts.year, parts.month, parts.day + 1, end.hour, end.minute)
      } else if (curMin < end.totalMinutes && days.includes(prevIsoDay)) {
        matched = true
        endDate = fromUtc8Parts(parts.year, parts.month, parts.day, end.hour, end.minute)
      }
    }

    if (matched && endDate) {
      active.push({
        ...w,
        endUtc8Timestamp: formatUtc8(endDate),
      })
    }
  }
  return active
}

export function computeDynamicWeeklyCap(weeklyDynamicReserve, weeklyResetUtc8, now = new Date()) {
  if (!weeklyDynamicReserve?.enabled) return null
  const resetMs = parseUtc8Timestamp(weeklyResetUtc8)
  const nowMs = now.getTime()
  if (resetMs === null || resetMs <= nowMs) return null

  const daysSet = new Set(normalizeDaysOfWeek(weeklyDynamicReserve.daysOfWeek))
  const base = utc8Parts(now)
  const runTime = parseHhMm(weeklyDynamicReserve.runTimeUtc8)
  let remainingRuns = 0

  if (runTime) {
    for (let offset = 0; offset <= 8; offset++) {
      const candidate = fromUtc8Parts(base.year, base.month, base.day + offset, runTime.hour, runTime.minute)
      const ms = candidate.getTime()
      if (ms <= nowMs) continue
      if (ms >= resetMs) break
      if (daysSet.has(utc8Parts(candidate).isoDay)) {
        remainingRuns += 1
      }
    }
  } else {
    const daysLeft = Math.min(7, Math.max(0, Math.ceil((resetMs - nowMs) / DAY_MS)))
    for (let offset = 1; offset <= daysLeft; offset++) {
      const candidate = fromUtc8Parts(base.year, base.month, base.day + offset, 12, 0)
      if (daysSet.has(utc8Parts(candidate).isoDay)) {
        remainingRuns += 1
      }
    }
  }

  const daily = normalizePositiveNumber(weeklyDynamicReserve.dailyScanWeeklyPercent, 3)
  const mult = normalizePositiveNumber(weeklyDynamicReserve.safetyMultiplier, 1.3)
  const buf = normalizeNonNegativeNumber(weeklyDynamicReserve.userBufferPercent, 8)
  const reserved = remainingRuns * daily * mult + buf
  return {
    cap: Math.max(0, Math.min(100, Math.floor(100 - reserved))),
    remainingRuns,
    reserved: Math.round(reserved * 10) / 10,
  }
}

function minNonNull(values) {
  const nums = values.filter((v) => typeof v === "number" && Number.isFinite(v))
  return nums.length > 0 ? Math.min(...nums) : null
}

function formatGuardBlockTag({ window, resetUtc8 = "unknown", reason, usedPercent = null, capPercent = null, windowName = "" }) {
  const parts = [`window=${window}`, `reset_utc8=${resetUtc8}`, `reason=${reason}`]
  if (windowName) parts.push(`name=${windowName.replace(/\s+/g, "_")}`)
  if (typeof usedPercent === "number") parts.push(`used=${usedPercent}%`)
  if (typeof capPercent === "number") parts.push(`cap=${capPercent}%`)
  return `[GEMINI_QUOTA ${parts.join(" ")}]`
}

function makeGuardError(message, details = {}) {
  return Object.assign(new Error(message), {
    code: "gemini_quota_guard",
    guard: details,
  })
}

export function evaluateQuotaGuard({
  config,
  summary = null,
  now = new Date(),
  pauseFileExists,
} = {}) {
  const cfg = normalizeQuotaGuardConfig(config)
  const activeWindows = getActiveReserveWindows(cfg, now)
  const isPaused = pauseFileExists !== undefined
    ? Boolean(pauseFileExists)
    : Boolean(cfg.pauseFile && fs.existsSync(cfg.pauseFile))

  if (isPaused) {
    let note = ""
    if (pauseFileExists === undefined && cfg.pauseFile) {
      try {
        note = fs.readFileSync(cfg.pauseFile, "utf8").split(/\r?\n/)[0]?.trim().slice(0, 120) || ""
      } catch {}
    }
    const tag = formatGuardBlockTag({ window: "manual", resetUtc8: "unknown", reason: "manual_pause" })
    return {
      configured: true,
      allowed: false,
      blocked: true,
      needsQuotaCheck: false,
      reason: "manual_pause",
      window: "manual",
      resetUtc8: "unknown",
      usedPercent: null,
      capPercent: null,
      tag,
      message: `Gemini paused manually via pauseFile${note ? ` (${note})` : ""}. ${tag}`,
      effectiveCaps: { five_hour: null, weekly: null },
      dynamicWeekly: null,
      activeWindows,
      blocked_reason: "manual_pause",
    }
  }

  const blockWindow = activeWindows.find((w) => w.blockAll)
  if (blockWindow) {
    const tag = formatGuardBlockTag({
      window: "reserve",
      resetUtc8: blockWindow.endUtc8Timestamp,
      reason: "reserve_window",
      windowName: blockWindow.name,
    })
    return {
      configured: true,
      allowed: false,
      blocked: true,
      needsQuotaCheck: false,
      reason: "reserve_window",
      window: "reserve",
      windowName: blockWindow.name,
      resetUtc8: blockWindow.endUtc8Timestamp,
      usedPercent: null,
      capPercent: null,
      tag,
      message: `Gemini blocked during reserve window "${blockWindow.name}" until ${blockWindow.endUtc8Timestamp} UTC+8. ${tag}`,
      effectiveCaps: { five_hour: null, weekly: null },
      dynamicWeekly: null,
      activeWindows,
      blocked_reason: "reserve_window",
    }
  }

  const effectiveMax5h = minNonNull([
    cfg.maxFiveHourPercent,
    ...activeWindows.map((w) => w.maxFiveHourPercent),
  ])
  const effectiveMaxWeeklyStatic = minNonNull([
    cfg.maxWeeklyPercent,
    ...activeWindows.map((w) => w.maxWeeklyPercent),
  ])
  const dynamicWeekly = cfg.weeklyDynamicReserve?.enabled
    ? computeDynamicWeeklyCap(cfg.weeklyDynamicReserve, summary?.weekly?.reset_utc8, now)
    : null
  const effectiveMaxWeekly = minNonNull([effectiveMaxWeeklyStatic, dynamicWeekly?.cap ?? null])
  const needsQuotaCheck = effectiveMax5h !== null || effectiveMaxWeeklyStatic !== null || Boolean(cfg.weeklyDynamicReserve?.enabled)
  const configured = needsQuotaCheck || Boolean(cfg.pauseFile) || cfg.reserveWindows.length > 0

  if (!needsQuotaCheck) {
    return {
      configured,
      allowed: true,
      blocked: false,
      needsQuotaCheck: false,
      effectiveCaps: { five_hour: null, weekly: null },
      dynamicWeekly: null,
      activeWindows,
      blocked_reason: null,
      resetUtc8: "unknown",
    }
  }

  if (summary && summary.status === "ready") {
    const weeklyUsed = typeof summary.weekly?.used_percent === "number" ? summary.weekly.used_percent : null
    if (effectiveMaxWeekly !== null && weeklyUsed !== null && weeklyUsed >= effectiveMaxWeekly) {
      const resetUtc8 = summary.weekly?.reset_utc8 || "unknown"
      const tag = formatGuardBlockTag({
        window: "weekly",
        resetUtc8,
        reason: "quota_guard_weekly",
        usedPercent: weeklyUsed,
        capPercent: effectiveMaxWeekly,
      })
      return {
        configured,
        allowed: false,
        blocked: true,
        needsQuotaCheck: true,
        reason: "quota_guard_weekly",
        window: "weekly",
        resetUtc8,
        usedPercent: weeklyUsed,
        capPercent: effectiveMaxWeekly,
        tag,
        message: `Gemini stopped early by weekly quota guard (${weeklyUsed}% >= ${effectiveMaxWeekly}% cap). ${tag}`,
        effectiveCaps: { five_hour: effectiveMax5h, weekly: effectiveMaxWeekly },
        dynamicWeekly,
        activeWindows,
        blocked_reason: "quota_guard_weekly",
      }
    }

    const fiveHourUsed = typeof summary.five_hour?.used_percent === "number" ? summary.five_hour.used_percent : null
    if (effectiveMax5h !== null && fiveHourUsed !== null && fiveHourUsed >= effectiveMax5h) {
      const resetUtc8 = summary.five_hour?.reset_utc8 || "unknown"
      const tag = formatGuardBlockTag({
        window: "5h",
        resetUtc8,
        reason: "quota_guard_5h",
        usedPercent: fiveHourUsed,
        capPercent: effectiveMax5h,
      })
      return {
        configured,
        allowed: false,
        blocked: true,
        needsQuotaCheck: true,
        reason: "quota_guard_5h",
        window: "5h",
        resetUtc8,
        usedPercent: fiveHourUsed,
        capPercent: effectiveMax5h,
        tag,
        message: `Gemini stopped early by 5h quota guard (${fiveHourUsed}% >= ${effectiveMax5h}% cap). ${tag}`,
        effectiveCaps: { five_hour: effectiveMax5h, weekly: effectiveMaxWeekly },
        dynamicWeekly,
        activeWindows,
        blocked_reason: "quota_guard_5h",
      }
    }
  }

  return {
    configured,
    allowed: true,
    blocked: false,
    needsQuotaCheck: true,
    effectiveCaps: { five_hour: effectiveMax5h, weekly: effectiveMaxWeekly },
    dynamicWeekly,
    activeWindows,
    blocked_reason: null,
    resetUtc8: "unknown",
  }
}

function readCacheFromDisk(filePath) {
  if (!filePath) return null
  try {
    const raw = fs.readFileSync(filePath, "utf8")
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ""))
    if (parsed && typeof parsed.fetchedAtMs === "number" && parsed.summary && typeof parsed.summary === "object") {
      return parsed
    }
  } catch {}
  return null
}

import { atomicWriteSyncWithRetry } from "./process-utils.mjs"

function writeCacheToDisk(filePath, entry) {
  if (!filePath) return
  try {
    atomicWriteSyncWithRetry(fs, path, filePath, JSON.stringify(entry), { encoding: "utf8" })
  } catch {}
}

function computeRemainingMargin(summary, effectiveCaps) {
  const margins = []
  if (typeof effectiveCaps?.five_hour === "number" && typeof summary?.five_hour?.used_percent === "number") {
    margins.push(effectiveCaps.five_hour - summary.five_hour.used_percent)
  }
  if (typeof effectiveCaps?.weekly === "number" && typeof summary?.weekly?.used_percent === "number") {
    margins.push(effectiveCaps.weekly - summary.weekly.used_percent)
  }
  return margins.length > 0 ? Math.min(...margins) : null
}

function hasAnyCycleResetPassed(summary, nowMs) {
  for (const cycle of [summary?.five_hour, summary?.weekly]) {
    const resetMs = parseUtc8Timestamp(cycle?.reset_utc8)
    if (resetMs !== null && nowMs >= resetMs) return true
  }
  return false
}

export function createGeminiQuotaGuard({
  config = null,
  configLoader = null,
  fetchQuota,
  cacheFile = undefined,
  nowImpl = () => new Date(),
  log = () => {},
} = {}) {
  let memoryCache = null
  let inFlightFetch = null

  function getConfig() {
    return typeof configLoader === "function"
      ? normalizeQuotaGuardConfig(configLoader())
      : normalizeQuotaGuardConfig(config ?? {})
  }

  function resolveCacheFile(cfg) {
    if (cacheFile === null) return null
    if (typeof cacheFile === "string" && cacheFile.trim()) return cacheFile.trim()
    if (cfg.cacheFile === null) return null
    if (cfg.cacheFile) return cfg.cacheFile
    return defaultQuotaCacheFile()
  }

  function getCache(cfg) {
    if (memoryCache) return memoryCache
    const target = resolveCacheFile(cfg)
    const fromDisk = readCacheFromDisk(target)
    if (fromDisk) memoryCache = fromDisk
    return memoryCache
  }

  function recordSummary(summary) {
    if (!summary || summary.status !== "ready") return
    const cfg = getConfig()
    const entry = { summary, fetchedAtMs: nowImpl().getTime() }
    memoryCache = entry
    writeCacheToDisk(resolveCacheFile(cfg), entry)
  }

  return {
    recordSummary,
    getConfig,
    async checkBeforeTurn() {
      const cfg = getConfig()
      const now = nowImpl()
      const nowMs = now.getTime()

      const pre = evaluateQuotaGuard({ config: cfg, summary: null, now })
      if (pre.blocked) {
        log(pre.tag)
        throw makeGuardError(pre.message, pre)
      }
      if (!pre.needsQuotaCheck) {
        return { allowed: true, skipped: true }
      }

      const cached = getCache(cfg)
      if (cached && cached.summary?.status === "ready") {
        const cycleResetPassed = hasAnyCycleResetPassed(cached.summary, nowMs)
        const cachedEval = evaluateQuotaGuard({ config: cfg, summary: cached.summary, now })

        if (cachedEval.blocked) {
          const resetMs = parseUtc8Timestamp(cachedEval.resetUtc8)
          const stillLocked =
            (resetMs !== null && nowMs < resetMs) ||
            (nowMs - cached.fetchedAtMs < cfg.warnCacheTtlMs)
          if (stillLocked) {
            log(cachedEval.tag)
            throw makeGuardError(cachedEval.message, cachedEval)
          }
        } else if (!cycleResetPassed) {
          const margin = computeRemainingMargin(cached.summary, cachedEval.effectiveCaps)
          const ttl = margin !== null && margin <= cfg.warnMarginPercent ? cfg.warnCacheTtlMs : cfg.safeCacheTtlMs
          if (nowMs - cached.fetchedAtMs < ttl) {
            return { ...cachedEval, fromCache: true }
          }
        }
      }

      if (typeof fetchQuota !== "function") {
        return { allowed: true, failOpen: true, reason: "no_quota_fetcher" }
      }

      let live = null
      try {
        if (!inFlightFetch) {
          inFlightFetch = Promise.resolve()
            .then(() => fetchQuota())
            .finally(() => { inFlightFetch = null })
        }
        live = await inFlightFetch
      } catch (err) {
        if (cfg.failClosed) {
          throw makeGuardError(`Gemini quota check failed (failClosed=true): ${err?.message ?? err}`, { reason: "quota_fetch_error" })
        }
        log(`quota-guard warn: fetch failed, fail-open: ${err?.message ?? err}`)
        return { allowed: true, failOpen: true, reason: "quota_fetch_error" }
      }

      if (!live || live.status !== "ready") {
        const reason = live?.status || "quota_unavailable"
        if (
          reason === "busy" &&
          cached &&
          cached.summary?.status === "ready" &&
          !hasAnyCycleResetPassed(cached.summary, nowMs)
        ) {
          const busyFallbackEval = evaluateQuotaGuard({ config: cfg, summary: cached.summary, now })
          const maxStaleMs = Math.max(cfg.safeCacheTtlMs * 2, 10 * 60 * 1000)
          if (!busyFallbackEval.blocked && nowMs - cached.fetchedAtMs < maxStaleMs) {
            log("quota-guard info: desktop busy, reusing recent quota cache")
            return { ...busyFallbackEval, fromCache: true, staleBusyFallback: true }
          }
        }
        if (cfg.failClosed) {
          throw makeGuardError(`Gemini quota check unavailable (${reason}, failClosed=true).`, { reason })
        }
        log(`quota-guard warn: quota unavailable (${reason}), fail-open`)
        return { allowed: true, failOpen: true, reason }
      }

      recordSummary(live)
      const liveEval = evaluateQuotaGuard({ config: cfg, summary: live, now })
      if (liveEval.blocked) {
        log(liveEval.tag)
        throw makeGuardError(liveEval.message, liveEval)
      }
      return { ...liveEval, fromCache: false }
    },
    inspect(summary = null) {
      const cfg = getConfig()
      const result = evaluateQuotaGuard({ config: cfg, summary, now: nowImpl() })
      return {
        configured: result.configured,
        allowed: result.allowed,
        effective_caps: result.effectiveCaps,
        blocked_reason: result.blocked_reason,
        reset_utc8: result.resetUtc8,
        dynamic_weekly: result.dynamicWeekly ?? null,
      }
    },
  }
}
