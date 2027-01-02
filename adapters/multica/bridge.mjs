import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { killProcessTree } from "../../harness/process-utils.mjs"
import {
  MULTICA_CLI_LINE_RE,
  MULTICA_REPLY_LEFTOVER_LINE_RE,
  FEISHU_DESKTOP_CLICK_RE,
} from "./sanitize.mjs"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

export const KNOWN_SKILLS = [
  "acceptance-and-spec",
  "review-report",
  "test-discipline",
  "systematic-debugging",
  "karpathy-guidelines",
  "tech-doc-style-chinese",
  "qu-ai-wei",
  "repo-and-delivery",
]

// Pure Multica CLI manual — never forwarded to desktop apps.
export const DEFAULT_EXCLUDED_SKILLS = new Set([
  "multica-platform",
])

const TRANSIENT_ERROR_RE = /TLS handshake timed out|connection lost|context deadline exceeded|\bEOF\b|i\/o timeout|\b(?:429|502|503|504)\b|too many requests|bad gateway|service unavailable|gateway timeout|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|connection reset/i

const RESTRICTED_DESKTOP_DRIVERS = new Set(["gemini"])
const DEFAULT_RESTRICTED_DOC_TITLE_RE =
  /(?:保密|confidential|restricted|secret|ssh\s*(?:使用手册|manual|runbook|guide)|服务器.*(?:手册|规范|存储))/i
const DEFAULT_RESTRICTED_DOC_CONTENT_RE =
  /(?:严禁转发到工作区外|严禁.*外部模型\s*Prompt|do not (?:forward|send) to external models)/i

const TRANSIENT_ERROR_COMMENT_RE =
  /(?:AGY_ERROR:|delegated run failed;\s*[^\n.;]+?\s+was notified|These mentions did not start when the parent comment was submitted|(?:opencode|hermes)\s+session\/prompt\s+failed:|API Error:\s*Request rejected\s*\(\d+\)|claude stderr:)/i

const DELEGATED_FAILURE_WAKEUP_RE =
  /([A-Za-z0-9_.-]+)'s\s+delegated run failed;\s*[^\n.;]+?\s+was notified/i

const NUDGE_ONLY_COMMENT_RE =
  /^(?:@[A-Za-z0-9_.-]+\s*)*(?:继续推进|推进|继续|ping|重试|催一下)?[\s。！!？?]*$/i

const ISSUE_DIRECT_REPLY_GUIDANCE = [
  "直接输出最终回复正文即可，无需执行任何发评论命令（系统会自动回贴到当前工单讨论串）。",
  "若工单初始描述与最新触发讨论冲突，以最新触发指令和人类最新拍板结论为准。",
].join("\n")

const UUID_RE = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
const PARENT_CONFLICT_RE = new RegExp(`set\\s+parent_id\\s*\\(--parent\\)\\s+to\\s+["']?(${UUID_RE})["']?`, "i")

function dedupe(arr) {
  return [...new Set((arr || []).filter(Boolean))]
}

function compileRegex(pattern, flags = "i", log = () => {}, label = "pattern") {
  if (!pattern) return null
  if (pattern instanceof RegExp) return pattern
  try {
    return new RegExp(String(pattern), flags)
  } catch (err) {
    log(`issue-bridge warn: invalid regex for ${label}: ${err?.message ?? err}`)
    return null
  }
}

function normalizeBridgeConfig(raw = {}, log = () => {}) {
  const src = raw && typeof raw === "object" ? raw : {}
  const blockedDocIds = new Set(
    (Array.isArray(src.blockedDocIds) ? src.blockedDocIds : [])
      .map((id) => String(id ?? "").trim().toLowerCase())
      .filter(Boolean),
  )
  const blockedDocTitlePatterns = (Array.isArray(src.blockedDocTitlePatterns) ? src.blockedDocTitlePatterns : [])
    .map((p, i) => compileRegex(p, "i", log, `blockedDocTitlePatterns[${i}]`))
    .filter(Boolean)
  const driverBlockedDocIds = {}
  if (src.driverBlockedDocIds && typeof src.driverBlockedDocIds === "object" && !Array.isArray(src.driverBlockedDocIds)) {
    for (const [drv, ids] of Object.entries(src.driverBlockedDocIds)) {
      const key = String(drv ?? "").trim().toLowerCase()
      if (!key || !Array.isArray(ids)) continue
      driverBlockedDocIds[key] = new Set(
        ids.map((id) => String(id ?? "").trim().toLowerCase()).filter(Boolean),
      )
    }
  }
  const driverBlockedDocTitlePatterns = {}
  if (
    src.driverBlockedDocTitlePatterns &&
    typeof src.driverBlockedDocTitlePatterns === "object" &&
    !Array.isArray(src.driverBlockedDocTitlePatterns)
  ) {
    for (const [drv, patterns] of Object.entries(src.driverBlockedDocTitlePatterns)) {
      const key = String(drv ?? "").trim().toLowerCase()
      if (!key || !Array.isArray(patterns)) continue
      driverBlockedDocTitlePatterns[key] = patterns
        .map((p, i) => compileRegex(p, "i", log, `driverBlockedDocTitlePatterns.${key}[${i}]`))
        .filter(Boolean)
    }
  }
  const excludedSkills = new Set(
    (Array.isArray(src.excludedSkills) ? src.excludedSkills : [...DEFAULT_EXCLUDED_SKILLS])
      .map((s) => String(s ?? "").trim().toLowerCase())
      .filter(Boolean),
  )
  const defaultIssueSkills = dedupe(
    (Array.isArray(src.defaultIssueSkills) ? src.defaultIssueSkills : [])
      .map((s) => String(s ?? "").trim())
      .filter(Boolean),
  )
  // Skills that must always be sent in full, whatever the injection mode asks
  // for (typically the safety rules the model must see verbatim every turn).
  const inlineSkills = new Set(
    (Array.isArray(src.inlineSkills) ? src.inlineSkills : [])
      .map((s) => String(s ?? "").trim().toLowerCase())
      .filter(Boolean),
  )
  const defaultSkillInjectionRaw = String(src.skillInjection ?? "inline").trim().toLowerCase()
  const defaultSkillInjection = ["inline", "hybrid", "reference"].includes(defaultSkillInjectionRaw)
    ? defaultSkillInjectionRaw
    : "inline"
  const kbCuePattern = compileRegex(src.kbCuePattern, "i", log, "kbCuePattern")
  const chatDocKeywordRules = (Array.isArray(src.chatDocKeywordRules) ? src.chatDocKeywordRules : [])
    .map((r, i) => {
      const test = compileRegex(r?.test, "i", log, `chatDocKeywordRules[${i}].test`)
      const titleMatch = compileRegex(r?.titleMatch, "i", log, `chatDocKeywordRules[${i}].titleMatch`)
      return test && titleMatch ? { test, titleMatch } : null
    })
    .filter(Boolean)
  const skillDomainRules = (Array.isArray(src.skillDomainRules) ? src.skillDomainRules : [])
    .map((r, i) => {
      const lineMatch = compileRegex(r?.lineMatch, "i", log, `skillDomainRules[${i}].lineMatch`)
      const corpusMatch = compileRegex(r?.corpusMatch, "i", log, `skillDomainRules[${i}].corpusMatch`)
      return lineMatch && corpusMatch ? { lineMatch, corpusMatch } : null
    })
    .filter(Boolean)
  const projectAliases = {}
  if (src.projectAliases && typeof src.projectAliases === "object" && !Array.isArray(src.projectAliases)) {
    for (const [k, v] of Object.entries(src.projectAliases)) {
      if (k && typeof v === "string" && v.trim()) {
        projectAliases[k] = v.trim()
      }
    }
  }
  return {
    blockedDocIds,
    blockedDocTitlePatterns,
    driverBlockedDocIds,
    driverBlockedDocTitlePatterns,
    excludedSkills,
    defaultIssueSkills,
    inlineSkills,
    defaultSkillInjection,
    kbCuePattern,
    chatDocKeywordRules,
    skillDomainRules,
    projectAliases,
  }
}

const EMPTY_BRIDGE_CONFIG = normalizeBridgeConfig({})

/**
 * Loads optional workspace-specific Multica bridge rules from disk without
 * embedding private IDs or internal keywords in source code.
 * When `explicitConfig` is provided, disk config files are skipped for test isolation.
 */
function resolveBridgeConfigPath({ env = process.env, configPath = "" } = {}) {
  const homeDir = env?.USERPROFILE || env?.HOME || os.homedir()
  const candidates = [
    configPath || "",
    env?.DESKTOP_ACP_BRIDGE_CONFIG || "",
    path.join(REPO_ROOT, "config", "multica-bridge.local.json"),
    homeDir ? path.join(homeDir, ".config", "multica-desktop-acp", "multica-bridge.json") : "",
  ].filter(Boolean)
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate
    } catch {}
  }
  return ""
}

export function loadBridgeConfig({ env = process.env, configPath = "", explicitConfig = null, log = () => {} } = {}) {
  if (explicitConfig !== null && explicitConfig !== undefined) {
    return normalizeBridgeConfig(explicitConfig, log)
  }
  const homeDir = env?.USERPROFILE || env?.HOME || os.homedir()
  const candidates = [
    configPath || "",
    env?.DESKTOP_ACP_BRIDGE_CONFIG || "",
    path.join(REPO_ROOT, "config", "multica-bridge.local.json"),
    homeDir ? path.join(homeDir, ".config", "multica-desktop-acp", "multica-bridge.json") : "",
  ].filter(Boolean)

  for (const candidate of candidates) {
    try {
      const rawText = fs.readFileSync(candidate, "utf8")
      const parsed = JSON.parse(rawText.replace(/^\uFEFF/, ""))
      if (parsed && typeof parsed === "object") {
        return normalizeBridgeConfig(parsed, log)
      }
    } catch (err) {
      if (err?.code !== "ENOENT") {
        log(`issue-bridge warn: failed to load bridge config ${candidate}: ${err?.message ?? err}`)
      }
    }
  }
  return EMPTY_BRIDGE_CONFIG
}

function isBlockedDoc(id, title = "", cfg = EMPTY_BRIDGE_CONFIG, driverName = "") {
  const normId = id ? String(id).trim().toLowerCase() : ""
  const normTitle = title ? String(title) : ""
  const normDriver = driverName ? String(driverName).trim().toLowerCase() : ""
  if (normId && cfg.blockedDocIds.has(normId)) return true
  if (normTitle && cfg.blockedDocTitlePatterns.some((re) => re.test(normTitle))) return true
  if (normDriver) {
    if (normId && cfg.driverBlockedDocIds?.[normDriver]?.has(normId)) return true
    if (normTitle && cfg.driverBlockedDocTitlePatterns?.[normDriver]?.some((re) => re.test(normTitle))) return true
    if (RESTRICTED_DESKTOP_DRIVERS.has(normDriver) && normTitle && DEFAULT_RESTRICTED_DOC_TITLE_RE.test(normTitle)) {
      return true
    }
  }
  return false
}

function isRestrictedDocContent(body, driverName = "") {
  const normDriver = driverName ? String(driverName).trim().toLowerCase() : ""
  if (!RESTRICTED_DESKTOP_DRIVERS.has(normDriver)) return false
  // The whole body is inspected: a restricted phrase that only appears after
  // the first few hundred characters must not slip through.
  return DEFAULT_RESTRICTED_DOC_CONTENT_RE.test(String(body ?? ""))
}

/**
 * Reads <cwd>/.multica/daemon_task_context.json written by Multica Daemon
 * to determine whether the current ACP session is an issue task or a chat turn.
 */
export function detectMulticaTaskContext(cwd) {
  if (!cwd || typeof cwd !== "string") return null
  const contextPath = path.join(cwd, ".multica", "daemon_task_context.json")
  let raw
  try {
    raw = fs.readFileSync(contextPath, "utf8")
  } catch {
    return null
  }
  let parsed
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ""))
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== "object") return null
  const issueId = typeof parsed.issue_id === "string" ? parsed.issue_id.trim() : ""
  const chatSessionId = typeof parsed.chat_session_id === "string" ? parsed.chat_session_id.trim() : ""
  const agentId = typeof parsed.agent_id === "string" ? parsed.agent_id.trim() : ""
  const triggerCommentId = typeof parsed.trigger_comment_id === "string" ? parsed.trigger_comment_id.trim() : ""
  if (issueId) return { mode: "issue", issueId, agentId, ...(triggerCommentId ? { triggerCommentId } : {}) }
  if (chatSessionId) return { mode: "chat", chatSessionId, agentId }
  return null
}

/**
 * Extracts Multica document / issue / project UUID references from raw text
 * BEFORE stripPlatformNoise removes CLI commands and mention URLs.
 */
export function extractMulticaReferences(text, cfg = EMPTY_BRIDGE_CONFIG, driverName = "") {
  const src = String(text ?? "")
  const docIds = []
  const issueIds = []
  const projectIds = []

  const docCliRe = new RegExp(`\\bmultica(?:\\.exe)?["']?\\s+doc\\s+get\\s+["']?(${UUID_RE})["']?`, "gi")
  const docMentionRe = new RegExp(`mention://doc/(${UUID_RE})`, "gi")
  const docUrlRe = new RegExp(`/docs?/(${UUID_RE})`, "gi")
  const issueMentionRe = new RegExp(`mention://issue/(${UUID_RE})`, "gi")
  const projectMentionRe = new RegExp(`mention://project/(${UUID_RE})`, "gi")

  for (const re of [docCliRe, docMentionRe, docUrlRe]) {
    for (const m of src.matchAll(re)) {
      const id = m[1].toLowerCase()
      if (!isBlockedDoc(id, "", cfg, driverName)) docIds.push(id)
    }
  }
  for (const m of src.matchAll(issueMentionRe)) issueIds.push(m[1].toLowerCase())
  for (const m of src.matchAll(projectMentionRe)) projectIds.push(m[1].toLowerCase())

  return {
    docIds: dedupe(docIds),
    issueIds: dedupe(issueIds),
    projectIds: dedupe(projectIds),
  }
}

function lastMatchGroup(str, regex) {
  let last = ""
  for (const m of str.matchAll(regex)) {
    if (m[1]) last = m[1]
  }
  return last
}

/**
 * Parses thread/reply identifiers and issue references from the raw Multica trigger prompt
 * BEFORE CLI lines are stripped.
 */
export function parseIssueTriggerFromPrompt(rawPrompt) {
  const text = String(rawPrompt ?? "")
  const replyHeadingRe = /(?:^|\n)Post your reply as a comment\b/gi
  let replyHeadingIndex = -1
  for (const m of text.matchAll(replyHeadingRe)) {
    if (typeof m.index === "number") replyHeadingIndex = m.index
  }
  const replySection = replyHeadingIndex >= 0 ? text.slice(replyHeadingIndex) : ""

  const cliBin = "(?:\\bmultica(?:\\.exe)?|\\$(?:env:)?MULTICA_CLI_PATH)[\"']?"
  const commentAddParentRe = new RegExp(
    `${cliBin}\\s+issue\\s+comment\\s+add\\b[^\\n]*?--parent\\s+["']?(${UUID_RE})["']?`,
    "gi",
  )
  const parentFlagRe = new RegExp(`--parent\\s+["']?(${UUID_RE})["']?`, "gi")
  const triggerRe = new RegExp(`trigger(?:ing)?\\s+comment[^\\n0-9a-f]*(${UUID_RE})`, "gi")
  const threadRe = new RegExp(`--thread\\s+["']?(${UUID_RE})["']?`, "gi")
  const issueRe = new RegExp(
    `${cliBin}\\s+issue\\s+(?:get|comment\\s+add)\\s+["']?(${UUID_RE}|[A-Z]+-\\d+)["']?`,
    "gi",
  )

  const parentFromReply = replySection
    ? lastMatchGroup(replySection, commentAddParentRe) || lastMatchGroup(replySection, parentFlagRe)
    : ""
  const parentFromCommentAdd = lastMatchGroup(text, commentAddParentRe)
  const triggerId = lastMatchGroup(text, triggerRe)
  const parentFromFlag = lastMatchGroup(text, parentFlagRe)
  const threadFromFlag = lastMatchGroup(text, threadRe)

  const parentCommentId = parentFromReply || parentFromCommentAdd || triggerId || parentFromFlag || threadFromFlag || ""
  const threadId = threadFromFlag || parentCommentId || ""
  const issueIdFromPrompt = (replySection && lastMatchGroup(replySection, issueRe)) || lastMatchGroup(text, issueRe) || ""
  return { parentCommentId, threadId, issueIdFromPrompt }
}

/**
 * Discovers existing skill directories in priority order, including Multica's
 * hermes-sessions skill cache for custom ACP runtimes.
 */
const DISCOVERY_CACHE_TTL_MS = 30 * 1000
const skillRootsCache = new Map()
const localRepoPathsCache = new Map()

async function statSafe(p) {
  try {
    return await fs.promises.stat(p)
  } catch {
    return null
  }
}

async function readdirDirsSafe(p) {
  try {
    const entries = await fs.promises.readdir(p, { withFileTypes: true })
    return entries.filter((d) => d.isDirectory())
  } catch {
    return []
  }
}

async function discoverSkillRootsAsync(cwd, env = process.env, taskCtx = null) {
  const cacheKey = `${cwd || ""}\0${env?.HERMES_HOME || ""}\0${env?.USERPROFILE || env?.HOME || ""}\0${taskCtx?.agentId || ""}\0${taskCtx?.mode || ""}\0${taskCtx?.chatSessionId || ""}\0${taskCtx?.issueId || ""}`
  const hit = skillRootsCache.get(cacheKey)
  if (hit && Date.now() - hit.at < DISCOVERY_CACHE_TTL_MS) return hit.roots

  const candidates = []
  if (cwd) candidates.push(path.join(cwd, ".agents", "skills"))
  if (env?.HERMES_HOME) candidates.push(path.join(env.HERMES_HOME, "skills"))
  if (cwd) candidates.push(path.join(cwd, "..", "hermes-home", "skills"))

  const homeDir = env?.USERPROFILE || env?.HOME || os.homedir()
  const profilesDir = homeDir ? path.join(homeDir, ".multica", "profiles") : ""
  if (profilesDir) {
    const profiles = await readdirDirsSafe(profilesDir)
    for (const p of profiles) {
      const hsBase = path.join(profilesDir, p.name, "hermes-sessions")
      const hsStat = await statSafe(hsBase)
      if (!hsStat?.isDirectory()) continue
      const agentId = taskCtx?.agentId || ""
      const agentDirs = agentId
        ? [path.join(hsBase, agentId, "default")]
        : (await readdirDirsSafe(hsBase)).map((d) => path.join(hsBase, d.name, "default"))
      for (const agentDefault of agentDirs) {
        const adStat = await statSafe(agentDefault)
        if (!adStat?.isDirectory()) continue
        if (taskCtx?.mode === "chat" && taskCtx?.chatSessionId) {
          candidates.push(path.join(agentDefault, `chat_${taskCtx.chatSessionId}`, "skills"))
        }
        if (taskCtx?.mode === "issue" && taskCtx?.issueId) {
          candidates.push(path.join(agentDefault, `issue_${taskCtx.issueId}`, "skills"))
        }
        const siblingDirs = await readdirDirsSafe(agentDefault)
        const scored = (
          await Promise.all(
            siblingDirs.map(async (d) => {
              const skillDir = path.join(agentDefault, d.name, "skills")
              const st = await statSafe(skillDir)
              return st?.isDirectory() ? { skillDir, mtimeMs: st.mtimeMs } : null
            }),
          )
        )
          .filter(Boolean)
          .sort((a, b) => b.mtimeMs - a.mtimeMs)
        if (scored.length > 0) candidates.push(scored[0].skillDir)
      }
    }
  }

  const seen = new Set()
  const roots = []
  for (const dir of candidates) {
    if (!dir) continue
    const resolved = path.resolve(dir)
    const key = resolved.toLowerCase()
    if (seen.has(key)) continue
    const st = await statSafe(resolved)
    if (st?.isDirectory()) {
      seen.add(key)
      roots.push(resolved)
    }
  }
  if (skillRootsCache.size > 64) skillRootsCache.clear()
  skillRootsCache.set(cacheKey, { at: Date.now(), roots })
  return roots
}

async function listAvailableSkillNamesAsync(cwd, env = process.env, taskCtx = null, cfg = EMPTY_BRIDGE_CONFIG) {
  const roots = await discoverSkillRootsAsync(cwd, env, taskCtx)
  const names = new Set()
  for (const root of roots) {
    const entries = await readdirDirsSafe(root)
    for (const entry of entries) {
      if (cfg.excludedSkills.has(entry.name.toLowerCase())) continue
      const st = await statSafe(path.join(root, entry.name, "SKILL.md"))
      if (st?.isFile()) names.add(entry.name)
    }
  }
  if (names.size === 0) {
    return KNOWN_SKILLS.filter((n) => !cfg.excludedSkills.has(n.toLowerCase()))
  }
  return [...names].sort()
}

export function discoverSkillRoots(cwd, env = process.env, taskCtx = null) {
  const candidates = []
  if (cwd) candidates.push(path.join(cwd, ".agents", "skills"))
  if (env?.HERMES_HOME) candidates.push(path.join(env.HERMES_HOME, "skills"))
  if (cwd) candidates.push(path.join(cwd, "..", "hermes-home", "skills"))

  const homeDir = env?.USERPROFILE || env?.HOME || os.homedir()
  const profilesDir = homeDir ? path.join(homeDir, ".multica", "profiles") : ""
  if (profilesDir && fs.existsSync(profilesDir)) {
    try {
      const profiles = fs.readdirSync(profilesDir, { withFileTypes: true }).filter((d) => d.isDirectory())
      for (const p of profiles) {
        const hsBase = path.join(profilesDir, p.name, "hermes-sessions")
        if (!fs.existsSync(hsBase)) continue
        const agentId = taskCtx?.agentId || ""
        const agentDirs = agentId
          ? [path.join(hsBase, agentId, "default")]
          : fs.readdirSync(hsBase, { withFileTypes: true })
            .filter((d) => d.isDirectory())
            .map((d) => path.join(hsBase, d.name, "default"))

        for (const agentDefault of agentDirs) {
          if (!fs.existsSync(agentDefault)) continue
          if (taskCtx?.mode === "chat" && taskCtx?.chatSessionId) {
            candidates.push(path.join(agentDefault, `chat_${taskCtx.chatSessionId}`, "skills"))
          }
          if (taskCtx?.mode === "issue" && taskCtx?.issueId) {
            candidates.push(path.join(agentDefault, `issue_${taskCtx.issueId}`, "skills"))
          }
          try {
            const siblings = fs.readdirSync(agentDefault, { withFileTypes: true })
              .filter((d) => d.isDirectory())
              .map((d) => {
                const skillDir = path.join(agentDefault, d.name, "skills")
                try {
                  return { skillDir, mtimeMs: fs.statSync(skillDir).mtimeMs }
                } catch {
                  return null
                }
              })
              .filter(Boolean)
              .sort((a, b) => b.mtimeMs - a.mtimeMs)
            if (siblings.length > 0) candidates.push(siblings[0].skillDir)
          } catch {
            // ignore unreadable sibling session dirs
          }
        }
      }
    } catch {
      // ignore unreadable profile roots
    }
  }

  const seen = new Set()
  const roots = []
  for (const dir of candidates) {
    if (!dir) continue
    const resolved = path.resolve(dir)
    const key = resolved.toLowerCase()
    if (seen.has(key)) continue
    try {
      if (fs.statSync(resolved).isDirectory()) {
        seen.add(key)
        roots.push(resolved)
      }
    } catch {
      // skip missing dirs
    }
  }
  return roots
}

/**
 * Lists available non-excluded skill names discovered on disk, falling back to KNOWN_SKILLS.
 */
export function listAvailableSkillNames(cwd, env = process.env, taskCtx = null, cfg = EMPTY_BRIDGE_CONFIG) {
  const roots = discoverSkillRoots(cwd, env, taskCtx)
  const names = new Set()
  for (const root of roots) {
    try {
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        if (cfg.excludedSkills.has(entry.name.toLowerCase())) continue
        if (fs.existsSync(path.join(root, entry.name, "SKILL.md"))) {
          names.add(entry.name)
        }
      }
    } catch {
      // ignore unreadable root
    }
  }
  if (names.size === 0) {
    return KNOWN_SKILLS.filter((n) => !cfg.excludedSkills.has(n.toLowerCase()))
  }
  return [...names].sort()
}

/**
 * Extracts technical skill names referenced in prompt or comment text.
 */
export function extractReferencedSkills(text, candidateSkills = KNOWN_SKILLS, cfg = EMPTY_BRIDGE_CONFIG) {
  const src = String(text ?? "")
  const found = []
  for (const name of candidateSkills) {
    if (!name || cfg.excludedSkills.has(String(name).toLowerCase())) continue
    const escaped = String(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    if (new RegExp(`(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`, "i").test(src)) {
      found.push(name)
    }
  }
  return dedupe(found)
}

/**
 * Removes Multica CLI instructions, wrapper headers, platform boilerplate sections,
 * and Feishu desktop-clicking phrases while keeping ordinary local paths and business text.
 */
export function stripPlatformNoise(text) {
  let s = String(text ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n")

  // Convert Multica mention links to plain readable names.
  s = s.replace(/\[@([^\]]+)\]\(mention:\/\/[^)]+\)/g, "@$1")
  s = s.replace(/\[([^\]]+)\]\(mention:\/\/[^)]+\)/g, "$1")

  // Strip wrapper headers.
  s = s.replace(/^\s*You are running as a (?:chat assistant|local coding agent) for a Multica workspace\.\s*\n+/gim, "")
  s = s.replace(/^\s*Your assigned issue ID is:\s*[^\n]+\n*/gim, "")
  s = s.replace(/^\s*Audience:\s*[^\n]+\n+/i, "")
  s = s.replace(/^\s*User message:\s*\n+/i, "")

  // Strip Multica boilerplate blocks.
  s = s.replace(/(?:^|\n)To include a file or image you produced in your reply, run `?multica attachment upload[\s\S]*?(?=\n\s*\n|$)/gi, "\n")
  s = s.replace(/(?:^|\n)For repository work, use the listed checkout command directly with --ref[\s\S]*?(?=\n\s*\n|$)/gi, "\n")
  s = s.replace(/(?:^|\n)##\s+On Behalf Of\b[ \t]*\n+[\s\S]*?(?=\n##\s+|\nThis runtime could not load|\n\[NEW COMMENT\]|\nPost your reply as a comment\b|\n\s*\n\s*\n|$)/gi, "\n")
  s = s.replace(/(?:^|\n)##\s+Session Continuity Notice\b[ \t]*\n+[\s\S]*?(?=\n##\s+|\n\[NEW COMMENT\]|\nPost your reply as a comment\b|\n\s*\n\s*\n|$)/gi, "\n")
  s = s.replace(/(?:^|\n)This runtime could not load these MCP servers in this run:[\s\S]*?(?=\n\s*\n|$)/gi, "\n")
  s = s.replace(
    /(?:^|\n)Post your reply as a comment[^\n]*(?:\n+(?:(?:PowerShell|Git Bash):[ \t]*|```[\s\S]*?```|[ \t]+[^\n]+|[^\n]*(?:multica(?:\.exe)?|--content-(?:file|stdin)|--idempotency-key|\$LASTEXITCODE|reply\.md)[^\n]*|Do NOT drop the exit-code check[^\n]*|Do NOT write literal [^\n]*))*/gi,
    "\n",
  )
  s = s.replace(/^\s*\*\*You are:.*?\*\*\s*(?:\(ID:[^)]+\))?\s*$/gim, "")

  let cleaned = s
    .split("\n")
    .filter((line) => !MULTICA_CLI_LINE_RE.test(line))
    .filter((line) => !MULTICA_REPLY_LEFTOVER_LINE_RE.test(line))
    .filter((line) => !/^\s*`?&?\s*"?\$env:MULTICA_CLI_PATH"?/i.test(line))
    .filter((line) => !/^\s*`?"?\$MULTICA_CLI_PATH"?/i.test(line))
    .map((line) => (/飞书|\b(?:Feishu|Lark)\b/i.test(line) ? line.replace(FEISHU_DESKTOP_CLICK_RE, "") : line))
    .join("\n")

  // Remove orphaned empty PowerShell: / Git Bash: headings left after CLI lines are stripped
  cleaned = cleaned
    .replace(/(?:^|\n)[ \t]*(?:PowerShell|Git Bash):[ \t]*(?=\n[ \t]*(?:\n|$|(?:PowerShell|Git Bash):)|$)/gi, "\n")
    .replace(/(?:^|\n)[ \t]*(?:PowerShell|Git Bash):[ \t]*(?=\n[ \t]*(?:\n|$|(?:PowerShell|Git Bash):)|$)/gi, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()

  return cleaned
}

function extractMarkdownSection(content, headingTitle) {
  const escaped = headingTitle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const re = new RegExp(`^##\\s+${escaped}\\s*\\r?\\n([\\s\\S]*?)(?=^##\\s+|<!-- END MULTICA-RUNTIME|(?![\\s\\S]))`, "m")
  const match = String(content ?? "").match(re)
  return match ? match[1] : ""
}

function scrubBlockedDocIds(text, cfg = EMPTY_BRIDGE_CONFIG) {
  let out = String(text ?? "")
  if (!out || !cfg?.blockedDocIds || cfg.blockedDocIds.size === 0) return out
  for (const id of cfg.blockedDocIds) {
    if (!id) continue
    const escaped = String(id).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    out = out.replace(new RegExp(`\\s*[（(]\\s*${escaped}\\s*[）)]`, "gi"), "")
    out = out.replace(new RegExp(escaped, "gi"), "")
  }
  return out
}

/**
 * Extracts ONLY the `## Agent Identity` section from `<cwd>/AGENTS.md`, strips platform noise,
 * and scrubs blocked document UUIDs so restricted ledger identifiers never leak into prompts.
 */
export function extractCleanAgentIdentity(cwd, cfg = EMPTY_BRIDGE_CONFIG) {
  if (!cwd) return ""
  const agentsPath = path.join(cwd, "AGENTS.md")
  let content
  try {
    content = fs.readFileSync(agentsPath, "utf8")
  } catch {
    return ""
  }
  const raw = extractMarkdownSection(content, "Agent Identity")
  return raw ? scrubBlockedDocIds(stripPlatformNoise(raw), cfg).trim() : ""
}

/**
 * Extracts local Windows paths named after a "项目地址" label in the project
 * description text that actually goes into the prompt. Only drive-letter
 * (X:\ / X:/) and UNC (\\host\share\) paths are recognized; URLs, relative and
 * POSIX paths are ignored. Returns at most 8 normalized, case-insensitively
 * deduplicated paths in order of appearance. Unquoted paths containing spaces
 * are truncated at the first whitespace, which can only over-report paths as
 * outside the attached folder.
 */
const ADDRESS_OPEN_QUOTES = { '"': '"', "'": "'", "「": "」", "『": "』" }
const ADDRESS_STOP_PUNCT = new Set("（）；，。：、！？“”《》【】")

function normalizeAddressPath(raw) {
  if (!raw) return ""
  const p = path.win32.normalize(raw.replace(/\//g, "\\"))
  const drive = /^([A-Za-z]):\\/.exec(p)
  const isUnc = p.startsWith("\\\\")
  if (!drive && !isUnc) return ""
  let out = drive ? drive[1].toUpperCase() + p.slice(1) : p
  const trimmed = out.replace(/\\+$/, "")
  if (drive) {
    out = /^[A-Z]:$/.test(trimmed) ? trimmed + "\\" : trimmed
  } else {
    // Keep the \\host\share\ root intact; strip trailing separators below it.
    out = trimmed.split("\\").filter(Boolean).length <= 2 ? trimmed + "\\" : trimmed
  }
  const body = drive ? out.slice(2) : out
  if (/[<>:"|?*\u0000-\u001f\u007f]/.test(body)) return ""
  return out
}

export function extractProjectAddressPaths(text) {
  if (typeof text !== "string" || !text.includes("项目地址")) return []
  const out = []
  const seen = new Set()
  const labelRe = /项目地址/g
  let m
  while (out.length < 8 && (m = labelRe.exec(text)) !== null) {
    let i = m.index + "项目地址".length
    if (text[i] === ":" || text[i] === "：") i += 1
    while (i < text.length && /\s/.test(text[i])) i += 1
    let closeQuote = ""
    if (ADDRESS_OPEN_QUOTES[text[i]]) {
      closeQuote = ADDRESS_OPEN_QUOTES[text[i]]
      i += 1
    }
    const rest = text.slice(i)
    const isDrive = /^[A-Za-z]:[\\/]/.test(rest)
    const isUnc = /^\\\\[^\\/:*?"<>|\s]+\\[^\\/:*?"<>|\s]+\\/.test(rest)
    if (!isDrive && !isUnc) continue
    let raw
    if (closeQuote) {
      const newlineAt = rest.search(/[\r\n]/)
      const closeAt = rest.indexOf(closeQuote)
      if (closeAt < 0 || (newlineAt >= 0 && newlineAt < closeAt)) continue
      raw = rest.slice(0, closeAt)
    } else {
      let end = 0
      while (end < rest.length && !/\s/.test(rest[end]) && !ADDRESS_STOP_PUNCT.has(rest[end])) end += 1
      raw = rest.slice(0, end)
    }
    const normalized = normalizeAddressPath(raw)
    if (!normalized || seen.has(normalized.toLowerCase())) continue
    seen.add(normalized.toLowerCase())
    out.push(normalized)
  }
  return out
}

/**
 * Extracts project context (`resources.json` + `AGENTS.md ## Project Context`),
 * workspace Git repositories (`## Repositories`), and embedded KB doc IDs.
 */
export function extractProjectAndRepoContext(cwd, cfg = EMPTY_BRIDGE_CONFIG, driverName = "") {
  const empty = { projectText: "", repoUrls: [], docIds: [], projectTitle: "", projectPaths: [] }
  if (!cwd) return empty

  const docIds = []
  const repoUrls = []
  const parts = []
  let projectTitle = ""
  let rawProjectDesc = ""
  const resourceLines = []

  const resourcesPath = path.join(cwd, ".multica", "project", "resources.json")
  try {
    const parsed = safeJsonParse(fs.readFileSync(resourcesPath, "utf8"))
    if (parsed && typeof parsed === "object") {
      if (typeof parsed.project_title === "string") projectTitle = parsed.project_title.trim()
      if (typeof parsed.project_description === "string") rawProjectDesc = parsed.project_description
      if (Array.isArray(parsed.resources)) {
        for (const r of parsed.resources) {
          if (!r || typeof r !== "object") continue
          const serialized = JSON.stringify(r)
          docIds.push(...extractMulticaReferences(serialized, cfg, driverName).docIds)
          const rLabel = [r.title || r.name, r.url || r.path || r.uri].filter(Boolean).join(" — ")
          if (rLabel) resourceLines.push(`- ${stripPlatformNoise(rLabel)}`)
        }
      }
    }
  } catch {
    // resources.json is optional
  }

  let agentsContent = ""
  try {
    agentsContent = fs.readFileSync(path.join(cwd, "AGENTS.md"), "utf8")
  } catch {
    // AGENTS.md is optional
  }

  const rawAgentsProject = agentsContent ? extractMarkdownSection(agentsContent, "Project Context") : ""
  const rawAgentsRepos = agentsContent ? extractMarkdownSection(agentsContent, "Repositories") : ""

  docIds.push(...extractMulticaReferences(rawProjectDesc, cfg, driverName).docIds)
  docIds.push(...extractMulticaReferences(rawAgentsProject, cfg, driverName).docIds)

  if (rawAgentsRepos) {
    const urlMatches = rawAgentsRepos.match(/(?:https?:\/\/[^\s)>"']+|git@[^\s)>"']+)/gi) || []
    repoUrls.push(...urlMatches.map((u) => u.replace(/[.,;]+$/, "")))
  }

  if (projectTitle) parts.push(`当前项目：${projectTitle}`)
  // Address parsing uses exactly the cleaned text that goes into the prompt,
  // never the raw description: platform boilerplate blocks are stripped first.
  let addressSource = ""
  const cleanedDesc = stripPlatformNoise(rawProjectDesc)
  if (cleanedDesc) {
    parts.push(`项目说明：\n${cleanedDesc}`)
    addressSource = cleanedDesc
  } else if (rawAgentsProject) {
    const cleanedAgentsProject = stripPlatformNoise(rawAgentsProject)
      .replace(/^The active project for this task is[^\n]*\n*/i, "")
      .replace(/^Project description[^\n]*\n*/i, "")
      .replace(/^This project has no resources attached yet\.?\s*$/gim, "")
      .trim()
    if (cleanedAgentsProject) {
      parts.push(`项目说明：\n${cleanedAgentsProject}`)
      addressSource = cleanedAgentsProject
    }
  }

  if (resourceLines.length > 0) {
    parts.push(`项目挂载资源：\n${resourceLines.join("\n")}`)
  }

  const uniqueRepos = dedupe(repoUrls)
  if (uniqueRepos.length > 0) {
    parts.push(`工作区仓库：\n${uniqueRepos.map((u) => `- ${u}`).join("\n")}`)
  }

  return {
    projectText: parts.join("\n\n").trim(),
    repoUrls: uniqueRepos,
    docIds: dedupe(docIds).filter((id) => !isBlockedDoc(id, "", cfg, driverName)),
    projectTitle,
    projectPaths: extractProjectAddressPaths(addressSource),
  }
}

function stripYamlFrontmatter(md) {
  return String(md ?? "").replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "")
}

/**
 * Loads referenced pure-technical SKILL.md docs from discovered skill dirs and strips platform CLI noise.
 */
export function loadCleanSkillDocs(
  cwd,
  env = process.env,
  skillNames = [],
  maxPerSkill = 4500,
  taskCtx = null,
  cfg = EMPTY_BRIDGE_CONFIG,
) {
  if (!Array.isArray(skillNames) || skillNames.length === 0) return []
  const searchRoots = discoverSkillRoots(cwd, env, taskCtx)
  const docs = []
  for (const name of dedupe(skillNames)) {
    if (!name || cfg.excludedSkills.has(String(name).toLowerCase())) continue
    let raw = ""
    let skillPath = ""
    for (const root of searchRoots) {
      const candidate = path.join(root, name, "SKILL.md")
      try {
        raw = fs.readFileSync(candidate, "utf8")
        skillPath = candidate
        break
      } catch {
        continue
      }
    }
    if (!raw) continue
    let body = stripPlatformNoise(stripYamlFrontmatter(raw))
    if (!body) continue
    if (body.length > maxPerSkill) {
      body = `${body.slice(0, maxPerSkill)}\n...(truncated)`
    }
    docs.push({ name, content: body, raw, path: skillPath })
  }
  return docs
}

/**
 * Extracts KB doc IDs referenced inside loaded skills when the task/chat context
 * satisfies configured `skillDomainRules`.
 */
export function extractSkillDocIds(skillDocs, contextCorpus = "", cfg = EMPTY_BRIDGE_CONFIG, driverName = "") {
  const corpus = String(contextCorpus ?? "")
  const docIds = []
  for (const skill of skillDocs || []) {
    const raw = String(skill?.raw ?? "")
    if (!raw) continue
    for (const line of raw.split(/\r?\n/)) {
      const refs = extractMulticaReferences(line, cfg, driverName).docIds
      if (refs.length === 0) continue
      const blockedByDomain = cfg.skillDomainRules.some(
        (rule) => rule.lineMatch.test(line) && !rule.corpusMatch.test(corpus),
      )
      if (blockedByDomain) continue
      docIds.push(...refs)
    }
  }
  return dedupe(docIds).filter((id) => !isBlockedDoc(id, "", cfg, driverName))
}

function ensureTlsMlKemDisabled(godebug = "") {
  const value = String(godebug ?? "").trim()
  if (!value) return "tlsmlkem=0"
  if (/\btlsmlkem=/i.test(value)) return value
  return `${value},tlsmlkem=0`
}

function runCliOnce(cliPath, args, { cwd, env, timeoutMs = 45000, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      return reject(signal.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" }))
    }
    const child = spawn(cliPath, args, {
      cwd: cwd || undefined,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
    })
    let stdout = ""
    let stderr = ""
    let settled = false
    const onAbort = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      killProcessTree(child)
      reject(signal.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" }))
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      signal?.removeEventListener("abort", onAbort)
      killProcessTree(child)
      reject(new Error(`multica CLI timed out after ${timeoutMs}ms: ${args.slice(0, 3).join(" ")}`))
    }, timeoutMs)
    signal?.addEventListener("abort", onAbort, { once: true })
    child.stdout.on("data", (d) => { stdout += d.toString() })
    child.stderr.on("data", (d) => { stderr += d.toString() })
    child.on("error", (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      reject(err)
    })
    child.on("exit", (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      if (code !== 0) {
        const detail = stderr.trim() || stdout.trim() || `exit code ${code}`
        return reject(new Error(`multica CLI failed (${code}): ${detail}`))
      }
      resolve(stdout)
    })
  })
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" }))
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" }))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

/**
 * Creates a resilient runner for the Multica CLI (never passed to desktop child apps).
 */
export function createMulticaCliRunner({ env = process.env, log = () => {}, maxRetries = 3, retryDelayMs = 2000 } = {}) {
  const defaultCli = path.join(
    env.LOCALAPPDATA || "",
    "Programs",
    "@multicadesktop",
    "resources",
    "app.asar.unpacked",
    "resources",
    "bin",
    "multica.exe",
  )
  const cliPath = env.MULTICA_CLI_PATH || defaultCli

  return async function runCli(args, { cwd, timeoutMs = 45000, signal } = {}) {
    const childEnv = {
      ...env,
      GODEBUG: ensureTlsMlKemDisabled(env.GODEBUG),
    }
    let lastError
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        return await runCliOnce(cliPath, args, { cwd, env: childEnv, timeoutMs, signal })
      } catch (err) {
        lastError = err
        if (signal?.aborted || err?.name === "AbortError") throw err
        const isTransient = TRANSIENT_ERROR_RE.test(String(err?.message ?? err))
        if (!isTransient || attempt >= maxRetries) throw err
        const baseDelay = retryDelayMs > 0 ? Math.min(10000, retryDelayMs * (2 ** (attempt - 1))) : 0
        const jitter = baseDelay > 0 ? Math.floor(Math.random() * Math.min(250, Math.max(10, Math.floor(baseDelay * 0.2)))) : 0
        const delayMs = baseDelay + jitter
        log(`multica CLI transient retry ${attempt}/${maxRetries} (wait=${delayMs}ms): ${err?.message ?? err}`)
        if (delayMs > 0) await sleep(delayMs, signal)
      }
    }
    throw lastError
  }
}

function safeJsonParse(raw) {
  try {
    return JSON.parse(String(raw ?? "").replace(/^\uFEFF/, ""))
  } catch {
    return null
  }
}

function extractCommentAuthorName(c) {
  const raw =
    c?.author_name ||
    c?.author?.name ||
    c?.author?.display_name ||
    c?.author?.username ||
    c?.sender_name ||
    c?.creator_name ||
    ""
  return String(raw ?? "").trim()
}

function formatCommentEntry(c) {
  if (!c || typeof c !== "object") return ""
  const name = extractCommentAuthorName(c)
  const who =
    c.author_type === "member"
      ? name ? `负责人(${name})` : "负责人"
      : c.author_type === "agent"
        ? name || "成员"
        : "系统"
  const body = stripPlatformNoise(c.content ?? "")
  if (!body) return ""
  return `- [${who}] (${c.created_at || ""}): ${body}`
}

function isTransientFailureComment(c) {
  const raw = String(c?.content ?? "")
  if (!raw.trim()) return false
  return TRANSIENT_ERROR_COMMENT_RE.test(raw)
}

function isNudgeOnlyComment(c) {
  const cleaned = stripPlatformNoise(c?.content ?? "").trim()
  if (!cleaned) return true
  return NUDGE_ONLY_COMMENT_RE.test(cleaned)
}

function defangAgentMention(text, agentName) {
  const name = String(agentName ?? "").trim()
  if (!name) return String(text ?? "")
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const mdMentionRe = new RegExp(`\\[@${escaped}\\]\\(mention://agent/[^)]+\\)`, "gi")
  const bareMentionRe = new RegExp(`(?<![A-Za-z0-9_.-])@${escaped}(?![A-Za-z0-9_.-])`, "gi")
  return String(text ?? "")
    .replace(mdMentionRe, `\`${name}\``)
    .replace(bareMentionRe, `\`${name}\``)
}

function extractTriggerCommentBody(cleanedTrigger) {
  let text = String(cleanedTrigger ?? "").replace(/\r\n/g, "\n").trim()
  if (!text) return ""
  const newCommentMatch = text.match(/(?:^|\n)\[NEW COMMENT\][^\n]*:\s*\n+([\s\S]+)$/i)
  if (newCommentMatch) {
    text = newCommentMatch[1]
      .split("\n")
      .map((line) => line.replace(/^\s*>\s?/, ""))
      .join("\n")
      .trim()
  }
  return text
}

function normalizeForComparison(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim()
}

function extractRepoNamesFromUrls(repoUrls = []) {
  const names = []
  for (const rawUrl of repoUrls) {
    const cleaned = String(rawUrl ?? "").trim().replace(/[/?#].*$/, (m) => (m.startsWith("/") ? m : "")).replace(/\.git$/i, "").replace(/\/+$/, "")
    const m = cleaned.match(/([^/:\\]+)$/)
    if (m && m[1]) names.push(m[1].toLowerCase())
  }
  return dedupe(names)
}

function isPathInside(childPath, parentPath) {
  const isWin = process.platform === "win32" || /^[a-zA-Z]:\\/.test(parentPath)
  const rel = isWin
    ? path.win32.relative(parentPath.toLowerCase(), childPath.toLowerCase())
    : path.relative(parentPath, childPath)
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel) && !path.win32.isAbsolute(rel))
}

function inferWorkspaceRoot(cwd, env = process.env) {
  if (!cwd) return ""
  const resolved = path.resolve(cwd)
  const taskMatch = resolved.match(/^(.*?)[\\/]+workspace-[^\\/]+[\\/]+task-[^\\/]+(?:[\\/]+workdir)?$/i)
  if (taskMatch && taskMatch[1]) {
    const root = path.resolve(taskMatch[1])
    if (fs.existsSync(root)) return root
  }
  const hashedTaskMatch = resolved.match(/^(.*?)[\\/]+[^\\/]+-[0-9a-f]{8,}[\\/]+[^\\/]+-[0-9a-f]{8,}(?:[\\/]+workdir)?$/i)
  if (hashedTaskMatch && hashedTaskMatch[1]) {
    const root = path.resolve(hashedTaskMatch[1])
    if (
      fs.existsSync(root) &&
      (fs.existsSync(path.join(root, "worktrees")) || fs.existsSync(path.join(root, "repos")))
    ) {
      return root
    }
  }
  for (const envRoot of [env?.GEMINI_DEFAULT_FOLDER, env?.DESKTOP_WORKSPACE_ROOT]) {
    if (!envRoot) continue
    const defaultRoot = path.resolve(envRoot)
    if (isPathInside(resolved, defaultRoot) && fs.existsSync(defaultRoot)) {
      return defaultRoot
    }
  }
  return ""
}

async function discoverLocalRepoPathsAsync({ cwd, env = process.env, issueIdentifier = "", repoUrls = [] } = {}) {
  if (!cwd) return { worktrees: [], repos: [] }
  const cacheKey = `${path.resolve(cwd).toLowerCase()}\0${String(issueIdentifier ?? "").toLowerCase()}\0${repoUrls.join(",")}`
  const hit = localRepoPathsCache.get(cacheKey)
  if (hit && Date.now() - hit.at < DISCOVERY_CACHE_TTL_MS) return hit.value

  const resolvedCwd = path.resolve(cwd)
  const worktrees = []
  const repos = []
  const seenWorktrees = new Set()
  const seenRepos = new Set()
  const repoNames = extractRepoNamesFromUrls(repoUrls)
  const idLower = String(issueIdentifier ?? "").trim().toLowerCase()

  const addWorktree = (p) => {
    const norm = path.resolve(p)
    const key = norm.toLowerCase()
    if (!seenWorktrees.has(key) && worktrees.length < 6) {
      seenWorktrees.add(key)
      worktrees.push(norm)
    }
  }
  const addRepo = (p) => {
    const norm = path.resolve(p)
    const key = norm.toLowerCase()
    if (!seenRepos.has(key) && repos.length < 10) {
      seenRepos.add(key)
      repos.push(norm)
    }
  }

  if (await statSafe(path.join(resolvedCwd, ".git"))) addWorktree(resolvedCwd)

  const workspaceRoot = inferWorkspaceRoot(resolvedCwd, env)
  if (!workspaceRoot) {
    const value = { worktrees, repos }
    if (localRepoPathsCache.size > 64) localRepoPathsCache.clear()
    localRepoPathsCache.set(cacheKey, { at: Date.now(), value })
    return value
  }

  const matchesIssueId = (name) => {
    if (!idLower) return false
    const lower = String(name ?? "").toLowerCase()
    return lower === idLower || lower.startsWith(`${idLower}-`) || lower.startsWith(`${idLower}_`)
  }
  const sortByRecency = async (paths) => {
    const scored = await Promise.all(
      paths.map(async (p) => ({ p, mtimeMs: (await statSafe(p))?.mtimeMs ?? 0 })),
    )
    return scored
      .sort((a, b) => (b.mtimeMs !== a.mtimeMs ? b.mtimeMs - a.mtimeMs : a.p.localeCompare(b.p)))
      .map((x) => x.p)
  }

  const wtRoot = path.join(workspaceRoot, "worktrees")
  const wtStat = await statSafe(wtRoot)
  if (wtStat?.isDirectory()) {
    const idMatches = []
    const repoMatches = []
    const otherEntries = []
    const topDirs = await readdirDirsSafe(wtRoot)
    for (const top of topDirs) {
      const topPath = path.join(wtRoot, top.name)
      const topLower = top.name.toLowerCase()
      if (matchesIssueId(top.name)) {
        idMatches.push(topPath)
        continue
      }
      const subDirs = await readdirDirsSafe(topPath)
      let matchedChild = false
      for (const sub of subDirs) {
        const subPath = path.join(topPath, sub.name)
        if (matchesIssueId(sub.name)) {
          idMatches.push(subPath)
          matchedChild = true
        } else if (repoNames.includes(topLower)) {
          repoMatches.push(subPath)
          matchedChild = true
        }
      }
      if (!matchedChild && repoNames.includes(topLower)) repoMatches.push(topPath)
      else if (!matchedChild && subDirs.length === 0) otherEntries.push(topPath)
    }
    const [sortedId, sortedRepo, sortedOther] = await Promise.all([
      sortByRecency(idMatches),
      sortByRecency(repoMatches),
      sortByRecency(otherEntries),
    ])
    for (const p of [...sortedId, ...sortedRepo, ...sortedOther]) addWorktree(p)
  }

  const reposRoot = path.join(workspaceRoot, "repos")
  const reposStat = await statSafe(reposRoot)
  if (reposStat?.isDirectory()) {
    const entries = await readdirDirsSafe(reposRoot)
    const preferred = entries.filter((d) => repoNames.includes(d.name.toLowerCase()))
    const rest = entries.filter((d) => !repoNames.includes(d.name.toLowerCase()))
    for (const d of [...preferred, ...rest]) addRepo(path.join(reposRoot, d.name))
  }

  const value = { worktrees, repos }
  if (localRepoPathsCache.size > 64) localRepoPathsCache.clear()
  localRepoPathsCache.set(cacheKey, { at: Date.now(), value })
  return value
}

function discoverLocalRepoPaths({ cwd, env = process.env, issueIdentifier = "", repoUrls = [] } = {}) {
  if (!cwd) return { worktrees: [], repos: [] }
  const resolvedCwd = path.resolve(cwd)
  const worktrees = []
  const repos = []
  const seenWorktrees = new Set()
  const seenRepos = new Set()
  const repoNames = extractRepoNamesFromUrls(repoUrls)
  const idLower = String(issueIdentifier ?? "").trim().toLowerCase()

  const addWorktree = (p) => {
    const norm = path.resolve(p)
    const key = norm.toLowerCase()
    if (!seenWorktrees.has(key) && worktrees.length < 6) {
      seenWorktrees.add(key)
      worktrees.push(norm)
    }
  }
  const addRepo = (p) => {
    const norm = path.resolve(p)
    const key = norm.toLowerCase()
    if (!seenRepos.has(key) && repos.length < 10) {
      seenRepos.add(key)
      repos.push(norm)
    }
  }

  try {
    if (fs.existsSync(path.join(resolvedCwd, ".git"))) {
      addWorktree(resolvedCwd)
    }
  } catch {
    // ignore inaccessible cwd
  }

  const workspaceRoot = inferWorkspaceRoot(resolvedCwd, env)
  if (!workspaceRoot) return { worktrees, repos }

  const matchesIssueId = (name) => {
    if (!idLower) return false
    const lower = String(name ?? "").toLowerCase()
    return lower === idLower || lower.startsWith(`${idLower}-`) || lower.startsWith(`${idLower}_`)
  }
  const sortByRecency = (paths) =>
    paths
      .map((p) => {
        let mtimeMs = 0
        try {
          mtimeMs = fs.statSync(p).mtimeMs
        } catch {
          mtimeMs = 0
        }
        return { p, mtimeMs }
      })
      .sort((a, b) => (b.mtimeMs !== a.mtimeMs ? b.mtimeMs - a.mtimeMs : a.p.localeCompare(b.p)))
      .map((x) => x.p)

  const wtRoot = path.join(workspaceRoot, "worktrees")
  try {
    if (fs.existsSync(wtRoot) && fs.statSync(wtRoot).isDirectory()) {
      const idMatches = []
      const repoMatches = []
      const otherEntries = []
      const topDirs = fs.readdirSync(wtRoot, { withFileTypes: true }).filter((d) => d.isDirectory())
      for (const top of topDirs) {
        const topPath = path.join(wtRoot, top.name)
        const topLower = top.name.toLowerCase()
        if (matchesIssueId(top.name)) {
          idMatches.push(topPath)
          continue
        }
        let subDirs = []
        try {
          subDirs = fs.readdirSync(topPath, { withFileTypes: true }).filter((d) => d.isDirectory())
        } catch {
          subDirs = []
        }
        let matchedChild = false
        for (const sub of subDirs) {
          const subPath = path.join(topPath, sub.name)
          if (matchesIssueId(sub.name)) {
            idMatches.push(subPath)
            matchedChild = true
          } else if (repoNames.includes(topLower)) {
            repoMatches.push(subPath)
            matchedChild = true
          }
        }
        if (!matchedChild && repoNames.includes(topLower)) {
          repoMatches.push(topPath)
        } else if (!matchedChild && subDirs.length === 0) {
          otherEntries.push(topPath)
        }
      }
      for (const p of [...sortByRecency(idMatches), ...sortByRecency(repoMatches), ...sortByRecency(otherEntries)]) {
        addWorktree(p)
      }
    }
  } catch {
    // ignore unreadable worktrees root
  }

  const reposRoot = path.join(workspaceRoot, "repos")
  try {
    if (fs.existsSync(reposRoot) && fs.statSync(reposRoot).isDirectory()) {
      const entries = fs.readdirSync(reposRoot, { withFileTypes: true }).filter((d) => d.isDirectory())
      const preferred = entries.filter((d) => repoNames.includes(d.name.toLowerCase()))
      const rest = entries.filter((d) => !repoNames.includes(d.name.toLowerCase()))
      for (const d of [...preferred, ...rest]) addRepo(path.join(reposRoot, d.name))
    }
  } catch {
    // ignore unreadable repos root
  }

  return { worktrees, repos }
}

function assembleBoundedPrompt(sections, maxPromptChars) {
  const ordered = sections.filter((s) => s && s.content && s.content.trim())
  const priorityOrder = ["role", "trigger", "skills", "project", "discussion", "task", "docs"]
  const totalChars = ordered.reduce((sum, s) => sum + `[${s.title}]\n${s.content.trim()}`.length + 2, 0)
  const taskSec = ordered.find((s) => s.key === "task")
  const hasTask = Boolean(taskSec)
  const taskReserve = taskSec
    ? Math.min(`[${taskSec.title}]\n${taskSec.content.trim()}`.length + 2, Math.floor(maxPromptChars * 0.25))
    : 0
  const included = new Map()
  let used = 0

  for (const key of priorityOrder) {
    const sec = ordered.find((s) => s.key === key)
    if (!sec) continue
    const trimmed = sec.content.trim()
    const header = `[${sec.title}]\n`
    const block = `${header}${trimmed}`
    const remaining = maxPromptChars - used
    const cap =
      key === "discussion" && hasTask && totalChars > maxPromptChars
        ? Math.min(Math.max(0, remaining - taskReserve), Math.floor(maxPromptChars * 0.65))
        : remaining

    if (block.length + 2 <= cap) {
      included.set(key, block)
      used += block.length + 2
    } else if (cap > 300) {
      if (sec.truncateFrom === "start") {
        const marker = "...(earlier truncated)\n"
        const budget = Math.max(0, cap - header.length - marker.length - 2)
        const truncatedBlock = `${header}${marker}${trimmed.slice(-budget)}`
        included.set(key, truncatedBlock)
        used += truncatedBlock.length + 2
      } else {
        const suffix = "\n...(truncated)"
        const budget = Math.max(0, cap - header.length - suffix.length - 2)
        const truncatedBlock = `${header}${trimmed.slice(0, budget)}${suffix}`
        included.set(key, truncatedBlock)
        used += truncatedBlock.length + 2
      }
    }
  }

  const displayOrder = ["role", "project", "task", "discussion", "trigger", "docs", "skills"]
  return displayOrder.map((k) => included.get(k)).filter(Boolean).join("\n\n").trim()
}

// ---- Incremental context assembly (issue mode) -------------------------------
//
// A reused desktop conversation already holds the sections sent on earlier
// turns. The bridge therefore hands back two prompts: `fullPrompt`, the same
// bounded assembly as before, and `prompt`, which when a ledger of what was
// already sent is given contains only what changed plus a short anchor. Every
// decision is made from hashes of the exact text that would have been sent,
// so a section that is byte-identical to the one recorded is omitted and
// anything else is sent in full.

const CONTEXT_ANCHOR_TITLE = "上下文锚点"
const CONTEXT_ANCHOR_TAIL = "上述规范与文档已在本会话前文完整送达且未变化，继续沿用；需要细节时按路径重读原文"

function sha256Text(text) {
  return createHash("sha256").update(String(text ?? ""), "utf8").digest("hex")
}

function hashMapOf(entries) {
  const out = {}
  for (const [key, hash] of entries) {
    if (key && hash) out[key] = hash
  }
  return out
}

function isPlainRecord(value) {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

// normalizeDeltaContext accepts what the harness injects and fills the
// defaults. No deltaContext (or one that is not an object) means no ledger,
// which yields the full prompt with reason no-ledger. forceFull defaults to
// false so that a deltaContext carrying only a prior still runs incrementally.
// skillInjection falls back to the configured default; attachFolder is the
// folder the harness attached to the Gemini turn (used only to materialize
// skills there; see resolveSkillInjections).
function normalizeDeltaContext(deltaContext, cfg = EMPTY_BRIDGE_CONFIG) {
  if (!isPlainRecord(deltaContext)) {
    return { prior: null, forceFull: false, skillInjection: "inline", maxDeltaTurns: 8, attachFolder: "" }
  }
  const injection = String(deltaContext.skillInjection ?? cfg.defaultSkillInjection ?? "inline").trim().toLowerCase()
  const attachFolder = typeof deltaContext.attachFolder === "string" ? deltaContext.attachFolder.trim() : ""
  return {
    prior: isPlainRecord(deltaContext.prior) ? deltaContext.prior : null,
    forceFull: deltaContext.forceFull === true,
    skillInjection: ["inline", "hybrid", "reference"].includes(injection) ? injection : "inline",
    maxDeltaTurns: Number.isFinite(deltaContext.maxDeltaTurns) ? Math.max(0, Math.trunc(deltaContext.maxDeltaTurns)) : 8,
    attachFolder,
  }
}

// buildContextAnchor names, in a few hundred characters, what the conversation
// already holds so the model keeps treating it as in effect: the issue and its
// live status, the parent status, the skills and documents that apply, and the
// instruction to reuse them instead of asking for them again.
function buildContextAnchor({ issueId, issue, parentIssue, skillDocs, docTitles, anchorSkills = null }) {
  const lines = []
  const label = [issue?.identifier, issue?.title].filter(Boolean).join(" · ")
  lines.push(`工单：${label || issueId}`)
  lines.push(`当前状态：${issue?.status || "未知"}`)
  if (parentIssue) {
    const pLabel = [parentIssue.identifier, parentIssue.title].filter(Boolean).join(" · ")
    lines.push(`父单：${pLabel}${parentIssue.status ? ` (${parentIssue.status})` : ""}`)
  }
  // anchorSkills: [{ name, anchorPath, referenceOnly }] — referenceOnly skills
  // were never inlined, so the model is told to read them by path instead of
  // being told their text was already delivered.
  if (Array.isArray(anchorSkills) && anchorSkills.length > 0) {
    const delivered = anchorSkills.filter((s) => !s.referenceOnly)
    const reference = anchorSkills.filter((s) => s.referenceOnly)
    if (delivered.length > 0) {
      lines.push(`生效规范（skill）：${delivered.map((s) => (s.anchorPath ? `${s.name}（${s.anchorPath}）` : s.name)).join("；")}`)
    }
    if (reference.length > 0) {
      lines.push(`按路径读取的规范（skill，正文未内联）：${reference.map((s) => (s.anchorPath ? `${s.name}（${s.anchorPath}）` : s.name)).join("；")}`)
    }
  } else if (skillDocs.length > 0) {
    lines.push(`生效规范（skill）：${skillDocs.map((s) => (s.path ? `${s.name}（${s.path}）` : s.name)).join("；")}`)
  }
  if (docTitles.length > 0) {
    lines.push(`已送达文档：${docTitles.join("；")}`)
  }
  const hasReferenceOnly = Array.isArray(anchorSkills) && anchorSkills.some((s) => s.referenceOnly)
  lines.push(
    hasReferenceOnly
      ? "已内联的规范与文档在本会话前文完整送达且未变化，继续沿用；以路径引用的规范正文未内联，需要时先读取对应 SKILL.md 再执行"
      : CONTEXT_ANCHOR_TAIL,
  )
  return `[${CONTEXT_ANCHOR_TITLE}]\n${lines.join("\n")}`
}

// ---- Skill injection modes (delta mode only) -------------------------------
//
// inline:     every selected skill is sent in full (the baseline behaviour, and
//             the only mode when incremental context is off).
// hybrid:     a skill is sent in full the first time this conversation sees it;
//             on later turns only its name, path and a one-line summary go out.
// reference:  a skill is never inlined; the anchor names it with its path.
// Configured inline skills always stay inline whatever the mode asks for.
//
// Gemini cannot read the local skill directory, so in hybrid/reference mode
// the bridge may materialize the cleaned skill body into the folder attached
// to the Gemini turn: <attachFolder>/.agents/skills/<name>/SKILL.md. A skill
// falls back to inline (nothing written) when any check fails: no attach
// folder, the attach folder or one of its ancestors contains .git (never
// write into a repository), a skill directory holding files other than
// SKILL.md, or a failed write. A restricted body is neither inlined nor
// written; it is referenced by its original path only. Nothing under .git is
// ever touched. Doubao references the original skill path and is never
// materialized.

const SKILL_INJECTION_MODES = ["inline", "hybrid", "reference"]

function skillOneLineSummary(skill) {
  const frontMatter = String(skill?.raw ?? "").match(/^---\r?\n([\s\S]*?)\r?\n---/)
  const described = frontMatter ? (frontMatter[1].match(/^description:\s*(.+)$/m)?.[1] || "") : ""
  const fromFrontMatter = described.replace(/^["']|["']$/g, "").trim()
  const firstLine =
    String(skill?.content ?? "")
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith("#") && !l.startsWith("|") && !l.startsWith("```")) || ""
  const text = fromFrontMatter || firstLine
  return text.length > 160 ? `${text.slice(0, 160)}…` : text
}

// True when `folder` or any of its ancestors holds a .git entry.
function isInsideGitRepo(folder) {
  let current = path.resolve(folder)
  for (;;) {
    if (fs.existsSync(path.join(current, ".git"))) return true
    const parent = path.dirname(current)
    if (parent === current) return false
    current = parent
  }
}

function skillDirHoldsOnlySkillMd(skillPath) {
  try {
    return fs.readdirSync(path.dirname(skillPath)).every((entry) => entry === "SKILL.md")
  } catch {
    return false
  }
}

function skillNameIsSafeForPath(name) {
  return Boolean(name) && !/[/\\]|\.\./.test(name) && name !== "." && name !== ".."
}

function sameFilePath(a, b) {
  if (!a || !b) return false
  const ra = path.resolve(a)
  const rb = path.resolve(b)
  return process.platform === "win32" ? ra.toLowerCase() === rb.toLowerCase() : ra === rb
}

// Writes the cleaned skill body under the attach folder and returns the target
// path; throws (and writes nothing) when the write probe fails. Never overwrites
// the source SKILL.md in place, and writes atomically so parallel turns do not
// collide on the same target path.
function materializeSkillBody({ skill, attachFolder }) {
  const dir = path.join(attachFolder, ".agents", "skills", skill.name)
  const target = path.join(dir, "SKILL.md")
  if (sameFilePath(target, skill?.path)) return skill.path
  const body = `${String(skill.content ?? "").trim()}\n`
  fs.mkdirSync(dir, { recursive: true })
  let current = null
  try {
    current = fs.readFileSync(target, "utf8")
  } catch {
    current = null
  }
  if (current !== body) {
    const tmp = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
    try {
      fs.writeFileSync(tmp, body, "utf8")
      for (let attempt = 0; ; attempt++) {
        try {
          fs.renameSync(tmp, target)
          break
        } catch (err) {
          const retryable = process.platform === "win32" && (err?.code === "EPERM" || err?.code === "EBUSY" || err?.code === "EACCES")
          if (!retryable || attempt >= 3) throw err
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 * (attempt + 1))
        }
      }
    } catch (err) {
      try { fs.unlinkSync(tmp) } catch {}
      throw err
    }
  }
  return target
}

// resolveSkillInjections decides, per selected skill, what the delta prompt
// carries, what the anchor names and what the ledger records as delivered.
// Only a skill whose full body went out (or was already out) is recorded with
// its full-body hash, so switching modes later never mistakes a stub for the
// delivered text.
function resolveSkillInjections({ skillDocs, mode, cfg, priorSkills, skillHashes, driverName, attachFolder }) {
  const effectiveMode = SKILL_INJECTION_MODES.includes(mode) ? mode : "inline"
  const result = {
    mode: effectiveMode,
    pieces: [],
    manifestSkills: {},
    anchorSkills: [],
    materialized: [],
    inlineFallbacks: [],
  }
  if (effectiveMode === "inline" || skillDocs.length === 0) {
    for (const s of skillDocs) {
      // Inline keeps the cross-turn dedup: an unchanged skill is omitted from
      // the prompt but still named in the anchor and recorded in the manifest.
      if (priorSkills[s.name] !== skillHashes[s.name]) {
        result.pieces.push({ key: "skills", text: `## 规范：${s.name}\n${s.content}` })
      }
      result.manifestSkills[s.name] = skillHashes[s.name]
      result.anchorSkills.push({ name: s.name, anchorPath: s.path || "", referenceOnly: false })
    }
    return result
  }

  const geminiDriver = driverName.toLowerCase() === "gemini"
  const mayMaterialize = geminiDriver && Boolean(attachFolder)
  const attachInRepo = mayMaterialize && isInsideGitRepo(attachFolder)
  if (geminiDriver && !attachFolder) {
    result.inlineFallbacks.push({ name: "*", reason: "attach-folder-not-configured" })
  }
  if (attachInRepo) {
    result.inlineFallbacks.push({ name: "*", reason: "attach-folder-inside-git-repo" })
  }

  for (const s of skillDocs) {
    const inlineText = `## 规范：${s.name}\n${s.content}`
    const sendInline = () => {
      // Whitelisted and fallback skills follow inline semantics, including the
      // cross-turn dedup: only a new or changed body is sent again.
      if (priorSkills[s.name] !== skillHashes[s.name]) {
        result.pieces.push({ key: "skills", text: inlineText })
      }
      result.manifestSkills[s.name] = skillHashes[s.name]
      result.anchorSkills.push({ name: s.name, anchorPath: s.path || "", referenceOnly: false })
    }
    if (cfg.inlineSkills.has(String(s.name).toLowerCase())) {
      sendInline()
      continue
    }
    // Blocked or restricted skills are never materialized and never inlined for
    // Gemini, regardless of attachFolder or directory layout; name and original
    // path only.
    if (geminiDriver && (isBlockedDoc("", s.name, cfg, driverName) || isRestrictedDocContent(s.content, driverName))) {
      result.anchorSkills.push({ name: s.name, anchorPath: s.path || "", referenceOnly: true })
      continue
    }
    // Gemini only gets a path it can actually open; without an attach folder
    // the full text is the only way to deliver the skill.
    if (geminiDriver && !mayMaterialize) {
      result.inlineFallbacks.push({ name: s.name, reason: "attach-folder-not-configured" })
      sendInline()
      continue
    }

    // Where the model may read the full text later.
    let referencePath = s.path || ""
    let materialized = false
    if (mayMaterialize) {
      let reason = ""
      if (attachInRepo) reason = "attach-folder-inside-git-repo"
      else if (!skillNameIsSafeForPath(s.name)) reason = "unsafe-skill-name"
      else if (!skillDirHoldsOnlySkillMd(s.path)) reason = "skill-dir-has-extra-files"
      else {
        try {
          referencePath = materializeSkillBody({ skill: s, attachFolder })
          materialized = true
          result.materialized.push({ name: s.name, path: referencePath })
        } catch {
          reason = "write-failed"
        }
      }
      if (!materialized && reason) {
        // Cannot give the model a readable path: send the full text instead.
        result.inlineFallbacks.push({ name: s.name, reason })
        sendInline()
        continue
      }
    }

    if (effectiveMode === "reference") {
      result.anchorSkills.push({ name: s.name, anchorPath: referencePath, referenceOnly: true })
      continue
    }

    // hybrid: full text the first time, a short stub afterwards.
    const alreadyDelivered = priorSkills[s.name] === skillHashes[s.name]
    if (!alreadyDelivered) {
      result.pieces.push({ key: "skills", text: inlineText })
      result.manifestSkills[s.name] = skillHashes[s.name]
      result.anchorSkills.push({ name: s.name, anchorPath: referencePath, referenceOnly: false })
    } else {
      const summary = skillOneLineSummary(s)
      const stub = [`## 规范：${s.name}（正文已在本会话前文完整送达且未变化）`, `路径：${referencePath || "（未知）"}`]
      if (summary) stub.push(`摘要：${summary}`)
      result.pieces.push({ key: "skills", text: stub.join("\n") })
      result.manifestSkills[s.name] = skillHashes[s.name]
      result.anchorSkills.push({ name: s.name, anchorPath: referencePath, referenceOnly: false })
    }
  }
  return result
}

// assembleContextDelta joins the always-sent parts (role, anchor, trigger)
// with the changed pieces in the same order as the full assembly. When the
// delta itself exceeds the budget it falls back to the full prompt with reason
// delta-overflow; the manifest is still returned in that case because the full
// prompt delivers every current segment, so the ledger can be updated either
// way. The harness decides what to commit.
const DELTA_PIECE_ORDER = ["project", "task", "discussion", "docs", "skills"]

function assembleContextDelta({ fullPrompt, roleSection, anchor, pieces, triggerSection, manifest, maxPromptChars }) {
  const ordered = [...pieces].sort((a, b) => DELTA_PIECE_ORDER.indexOf(a.key) - DELTA_PIECE_ORDER.indexOf(b.key))
  const prompt = [roleSection, anchor, ...ordered.map((p) => p.text), triggerSection].filter(Boolean).join("\n\n").trim()
  if (!prompt || prompt.length > maxPromptChars) {
    return { prompt: fullPrompt, contextMode: "full", contextReason: prompt ? "delta-overflow" : "delta-empty", contextManifest: manifest }
  }
  return { prompt, contextMode: "delta", contextReason: null, contextManifest: manifest }
}

// restrictManifestToDelivered keeps in the manifest only what the conversation
// really received. Hashes are computed on the untruncated segments, but the
// bounded full assembly — sent on a full turn and when a delta overflows — may
// cut or drop a segment. Recording a cut segment as delivered would make later
// turns omit text the model never saw, so a new entry is kept only when every
// text it covers appears verbatim in the prompt that goes out. An entry the
// ledger already held at the same hash was delivered by an earlier turn and
// is kept regardless.
//
// textsById: { sections: { key: [text…] }, comments: { id: [text] },
// skills: { name: [text] }, docs: { id: [text] } }
function restrictManifestToDelivered({ manifest, prompt, prior, textsById }) {
  const inPrompt = (texts) => Array.isArray(texts) && texts.length > 0 && texts.every((t) => typeof t === "string" && t.length > 0 && prompt.includes(t))
  const restrict = (entries, priorEntries, texts) => {
    const out = {}
    for (const [key, hash] of Object.entries(entries || {})) {
      if (priorEntries?.[key] === hash || inPrompt(texts?.[key])) out[key] = hash
    }
    return out
  }
  return {
    sections: restrict(manifest.sections, prior.sections, textsById.sections),
    comments: restrict(manifest.comments, prior.comments, textsById.comments),
    skills: restrict(manifest.skills, prior.skills, textsById.skills),
    docs: restrict(manifest.docs, prior.docs, textsById.docs),
  }
}

/**
 * Harness-managed Multica Issue & Knowledge Bridge:
 *   - Issue Mode: pre-fetches project context, repo URLs, local worktree/repo paths, issue,
 *                 comments (filtering transient failure noise and optionally expanding 1 referenced
 *                 sibling thread), parent summary, clean Agent Identity, referenced KB docs
 *                 (driver-scoped), and dynamic pure-technical SKILL.md docs scoped to the trigger.
 *                 Delivers reply via idempotent `multica issue comment add`.
 *   - Chat Mode: zero-CLI fast path for ordinary chat; on-demand expands @mentioned docs/issues/projects,
 *                explicitly named skills, and configured KB keyword matches (never calls comment add).
 */
export function createMulticaIssueBridge({
  env = process.env,
  cliRunner,
  log = () => {},
  maxPromptChars = 40000,
  bridgeConfig = null,
  configPath = "",
  driverName = "",
  replyDir = "",
  docCacheTtlMs = 45 * 1000,
} = {}) {
  const runCli = cliRunner ?? createMulticaCliRunner({ env, log })
  const hasExplicitConfig = bridgeConfig !== null && bridgeConfig !== undefined
  let resolvedCfgPath = hasExplicitConfig ? "" : resolveBridgeConfigPath({ env, configPath })
  let cachedCfgMtimeMs = 0
  if (resolvedCfgPath) {
    try { cachedCfgMtimeMs = fs.statSync(resolvedCfgPath).mtimeMs } catch {}
  }
  let cfg = loadBridgeConfig({ env, configPath, explicitConfig: bridgeConfig, log })
  const defaultDriverName = String(driverName ?? "").trim()
  const docCache = new Map()
  const docInFlight = new Map()

  function refreshConfigIfChanged() {
    if (hasExplicitConfig) return
    const nextPath = resolveBridgeConfigPath({ env, configPath })
    if (!nextPath) return
    try {
      const mtimeMs = fs.statSync(nextPath).mtimeMs
      if (nextPath !== resolvedCfgPath || mtimeMs !== cachedCfgMtimeMs) {
        resolvedCfgPath = nextPath
        cachedCfgMtimeMs = mtimeMs
        cfg = loadBridgeConfig({ env, configPath: nextPath, log })
        log(`issue-bridge info: reloaded bridge config ${nextPath}`)
      }
    } catch {}
  }

  async function tryReadJson(args, cwd, label, signal) {
    try {
      const out = await runCli(args, { cwd, ...(signal ? { signal } : {}) })
      return safeJsonParse(out)
    } catch (err) {
      if (signal?.aborted || err?.name === "AbortError") throw err
      log(`issue-bridge warn (${label}): ${err?.message ?? err}`)
      return null
    }
  }

  async function readDocCached(id, cwd, signal) {
    const key = String(id || "").trim().toLowerCase()
    if (!key) return null
    if (docCacheTtlMs > 0) {
      const hit = docCache.get(key)
      if (hit && Date.now() - hit.at < docCacheTtlMs) return hit.doc
    }
    if (!signal && docInFlight.has(key)) return docInFlight.get(key)
    const promise = tryReadJson(["doc", "get", id, "--output", "json"], cwd, `doc get ${id}`, signal)
      .then((doc) => {
        if (doc && typeof doc === "object" && docCacheTtlMs > 0) {
          if (docCache.size >= 100) docCache.delete(docCache.keys().next().value)
          docCache.set(key, { at: Date.now(), doc })
        }
        return doc
      })
      .finally(() => {
        docInFlight.delete(key)
      })
    if (!signal) docInFlight.set(key, promise)
    return promise
  }

  async function fetchCleanDocs(docIds, cwd, activeDriverName = defaultDriverName, maxPerDoc = 8000, signal = undefined) {
    const ids = dedupe(docIds).filter((id) => !isBlockedDoc(id, "", cfg, activeDriverName)).slice(0, 6)
    if (ids.length === 0) return ""
    const results = await Promise.all(ids.map((id) => readDocCached(id, cwd, signal)))
    const blocks = []
    for (const doc of results) {
      if (!doc || typeof doc !== "object") continue
      const title = String(doc.title || "").trim()
      if (isBlockedDoc(doc.id, title, cfg, activeDriverName)) continue
      let body = stripPlatformNoise(doc.content ?? "")
      if (!body) continue
      if (isRestrictedDocContent(body, activeDriverName)) continue
      if (body.length > maxPerDoc) {
        body = `${body.slice(0, maxPerDoc)}\n...(truncated)`
      }
      blocks.push(`## 参考文档：${title || doc.id}\n${body}`)
    }
    return blocks.join("\n\n")
  }

  // fetchCleanDocEntries is fetchCleanDocs with the per-document split kept, so
  // the incremental assembly can hash each document on its own id.
  async function fetchCleanDocEntries(docIds, cwd, activeDriverName = defaultDriverName, maxPerDoc = 8000, signal = undefined) {
    const ids = dedupe(docIds).filter((id) => !isBlockedDoc(id, "", cfg, activeDriverName)).slice(0, 6)
    const results = await Promise.all(ids.map((id) => readDocCached(id, cwd, signal)))
    const entries = []
    for (const doc of results) {
      if (!doc || typeof doc !== "object") continue
      const title = String(doc.title || "").trim()
      if (isBlockedDoc(doc.id, title, cfg, activeDriverName)) continue
      let body = stripPlatformNoise(doc.content ?? "")
      if (!body) continue
      if (isRestrictedDocContent(body, activeDriverName)) continue
      if (body.length > maxPerDoc) {
        body = `${body.slice(0, maxPerDoc)}\n...(truncated)`
      }
      entries.push({ id: String(doc.id), title: title || String(doc.id), text: `## 参考文档：${title || doc.id}\n${body}` })
    }
    return entries
  }

  async function prepareChatMode({ ctx, cwd, rawPrompt, activeDriverName }) {
    const refs = extractMulticaReferences(rawPrompt, cfg, activeDriverName)
    const availableSkills = listAvailableSkillNames(cwd, env, ctx, cfg)
    const referencedSkills = extractReferencedSkills(rawPrompt, availableSkills, cfg)
    const hasKbCue = cfg.kbCuePattern ? cfg.kbCuePattern.test(String(rawPrompt ?? "")) : false

    // Fast path: ordinary casual chat stays 100% zero-CLI and zero-latency.
    if (
      refs.docIds.length === 0 &&
      refs.issueIds.length === 0 &&
      refs.projectIds.length === 0 &&
      referencedSkills.length === 0 &&
      !hasKbCue
    ) {
      return { isIssue: false }
    }

    const docIds = [...refs.docIds]
    const projectBlocks = []
    const matchedProjects = []

    if (hasKbCue || refs.projectIds.length > 0) {
      const [docsListRaw, projectsListRaw] = await Promise.all([
        hasKbCue ? tryReadJson(["doc", "list", "--output", "json"], cwd, "doc list") : Promise.resolve(null),
        tryReadJson(["project", "list", "--output", "json"], cwd, "project list"),
      ])
      const allDocs = Array.isArray(docsListRaw?.docs)
        ? docsListRaw.docs
        : Array.isArray(docsListRaw)
          ? docsListRaw
          : []
      const allProjects = Array.isArray(projectsListRaw) ? projectsListRaw : []

      for (const rule of cfg.chatDocKeywordRules) {
        if (!rule.test.test(String(rawPrompt ?? ""))) continue
        for (const d of allDocs) {
          if (!d?.id || isBlockedDoc(d.id, d.title, cfg, activeDriverName)) continue
          if (rule.titleMatch.test(String(d.title || ""))) docIds.push(String(d.id).toLowerCase())
        }
      }

      for (const p of allProjects) {
        if (!p?.id) continue
        const pId = String(p.id).toLowerCase()
        const pTitle = String(p.title || "")
        const titleMatched =
          pTitle &&
          pTitle.length >= 2 &&
          new RegExp(pTitle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i").test(String(rawPrompt ?? ""))
        const aliasMatched = Object.entries(cfg.projectAliases).some(([alias, target]) => {
          const aliasRe = compileRegex(alias, "i")
          return aliasRe && aliasRe.test(String(rawPrompt ?? "")) && pTitle.toLowerCase().includes(target.toLowerCase())
        })
        if (refs.projectIds.includes(pId) || titleMatched || aliasMatched) {
          matchedProjects.push(p)
        }
      }
    }

    for (const p of matchedProjects.slice(0, 3)) {
      const rawDesc = String(p.description || "")
      docIds.push(...extractMulticaReferences(rawDesc, cfg, activeDriverName).docIds)
      const cleanedDesc = stripPlatformNoise(rawDesc)
      projectBlocks.push(`- 项目：${p.title}${cleanedDesc ? `\n${cleanedDesc}` : ""}`)
    }

    const issueBlocks = []
    if (refs.issueIds.length > 0) {
      const issues = await Promise.all(
        refs.issueIds.slice(0, 3).map((id) => tryReadJson(["issue", "get", id, "--compact", "--output", "json"], cwd, `issue get ${id}`)),
      )
      for (const iss of issues) {
        if (!iss || typeof iss !== "object") continue
        const label = [iss.identifier, iss.title].filter(Boolean).join(" · ")
        const desc = stripPlatformNoise(iss.description || "").slice(0, 2000)
        if (label || desc) issueBlocks.push(`- ${label}${iss.status ? ` (${iss.status})` : ""}${desc ? `\n${desc}` : ""}`)
      }
    }

    const skillDocs = loadCleanSkillDocs(cwd, env, referencedSkills, 4500, ctx, cfg)
    docIds.push(...extractSkillDocIds(skillDocs, `${rawPrompt}\n${projectBlocks.join("\n")}`, cfg, activeDriverName))

    const docsContent = await fetchCleanDocs(docIds, cwd, activeDriverName)
    const projectContent = projectBlocks.join("\n\n")
    const issueContent = issueBlocks.join("\n\n")
    const skillsContent = skillDocs.map((s) => `## 规范：${s.name}\n${s.content}`).join("\n\n")

    if (!docsContent && !projectContent && !issueContent && !skillsContent) {
      return { isIssue: false }
    }

    const cleanedUser = stripPlatformNoise(rawPrompt)
    const prompt = assembleBoundedPrompt(
      [
        { key: "project", title: "项目上下文", content: projectContent },
        { key: "task", title: "参考工单", content: issueContent },
        { key: "docs", title: "参考文档", content: docsContent },
        { key: "skills", title: "相关执行规范", content: skillsContent },
        { key: "trigger", title: "用户问题", content: cleanedUser },
      ],
      maxPromptChars,
    )

    return { isIssue: false, prompt }
  }

  return {
    async prepare({ cwd, rawPrompt, driverName: callDriverName = "", deltaContext = null, signal = undefined }) {
      refreshConfigIfChanged()
      const activeDriverName = String(callDriverName || defaultDriverName || "").trim()
      const delta = normalizeDeltaContext(deltaContext, cfg)
      // Incremental assembly runs only when the harness injected a ledger and
      // did not ask for a full turn.
      const deltaActive = !delta.forceFull && Boolean(delta.prior)
      const priorComments = deltaActive && isPlainRecord(delta.prior.comments) ? delta.prior.comments : {}
      const priorSkills = deltaActive && isPlainRecord(delta.prior.skills) ? delta.prior.skills : {}
      const priorDocs = deltaActive && isPlainRecord(delta.prior.docs) ? delta.prior.docs : {}
      const priorSections = deltaActive && isPlainRecord(delta.prior.sections) ? delta.prior.sections : {}
      // A ledger with nothing recorded in it leaves nothing to omit: the turn
      // is the baseline assembly, byte for byte, and only the manifest is
      // produced so the first commit can happen. The delta layout needs
      // entries to diff against.
      const deltaLayout = deltaActive &&
        [priorSections, priorComments, priorSkills, priorDocs].some((m) => Object.keys(m).length > 0)
      const ctx = detectMulticaTaskContext(cwd)
      if (!ctx || ctx.mode !== "issue") {
        return prepareChatMode({ ctx, cwd, rawPrompt, activeDriverName })
      }
      const trigger = parseIssueTriggerFromPrompt(rawPrompt)
      const issueId = ctx.issueId || trigger.issueIdFromPrompt
      if (!issueId) {
        return prepareChatMode({ ctx, cwd, rawPrompt, activeDriverName })
      }

      const envTriggerId =
        typeof env?.MULTICA_TRIGGER_COMMENT_ID === "string" &&
        new RegExp(`^${UUID_RE}$`, "i").test(env.MULTICA_TRIGGER_COMMENT_ID.trim())
          ? env.MULTICA_TRIGGER_COMMENT_ID.trim()
          : ""
      const resolvedParentCommentId = ctx.triggerCommentId || envTriggerId || trigger.parentCommentId || ""
      const resolvedThreadId = trigger.threadId || resolvedParentCommentId || ""

      log(`issue-bridge prepare issue=${issueId} parent=${resolvedParentCommentId || "(top-level)"} driver=${activeDriverName || "(default)"}`)
      const projectCtx = extractProjectAndRepoContext(cwd, cfg, activeDriverName)
      const earlyDocIds = dedupe([
        ...projectCtx.docIds,
        ...extractMulticaReferences(rawPrompt, cfg, activeDriverName).docIds,
      ]).filter((id) => !isBlockedDoc(id, "", cfg, activeDriverName)).slice(0, 6)
      const [issue, rootsRaw, prefetchedThreadRaw] = await Promise.all([
        tryReadJson(["issue", "get", issueId, "--compact", "--output", "json"], cwd, "issue get", signal),
        tryReadJson(
          ["issue", "comment", "list", issueId, "--roots-only", "--summary", "--compact", "--output", "json"],
          cwd,
          "comment list roots",
          signal,
        ),
        resolvedThreadId
          ? tryReadJson(
            ["issue", "comment", "list", issueId, "--thread", resolvedThreadId, "--tail", "20", "--compact", "--output", "json"],
            cwd,
            "comment list thread",
            signal,
          )
          : Promise.resolve(null),
        ...earlyDocIds.map((id) => readDocCached(id, cwd, signal)),
      ])
      const roots = Array.isArray(rootsRaw) ? rootsRaw : []

      let threadId = resolvedThreadId
      let threadRaw = prefetchedThreadRaw
      if (!threadId && roots.length > 0) {
        const lastRoot = roots[roots.length - 1]
        if (lastRoot?.id) {
          threadId = lastRoot.id
          threadRaw = await tryReadJson(
            ["issue", "comment", "list", issueId, "--thread", threadId, "--tail", "20", "--compact", "--output", "json"],
            cwd,
            "comment list thread",
          )
        }
      }
      const rawThreadComments = Array.isArray(threadRaw) ? threadRaw : []
      const nonErrorThreadComments = rawThreadComments.filter((c) => !isTransientFailureComment(c))
      const threadComments = nonErrorThreadComments.length > 0 ? nonErrorThreadComments : rawThreadComments.slice(-1)

      const parentIssue = issue?.parent_issue_id
        ? await tryReadJson(
          ["issue", "get", issue.parent_issue_id, "--fields", "identifier,title,status,description", "--compact", "--output", "json"],
          cwd,
          "parent issue get",
        )
        : null

      const roleContent = extractCleanAgentIdentity(cwd, cfg)

      const localPaths = await discoverLocalRepoPathsAsync({
        cwd,
        env,
        issueIdentifier: issue?.identifier || "",
        repoUrls: projectCtx.repoUrls,
      })
      const projectParts = []
      if (projectCtx.projectText) projectParts.push(projectCtx.projectText)
      if (localPaths.worktrees.length > 0 || localPaths.repos.length > 0) {
        const localLines = []
        for (const wt of localPaths.worktrees) localLines.push(`- 工作树：${wt}`)
        for (const rp of localPaths.repos) localLines.push(`- 仓库：${rp}`)
        projectParts.push(`本地仓库与工作树路径：\n${localLines.join("\n")}`)
      }
      const projectText = projectParts.join("\n\n").trim()

      const taskLines = []
      if (issue) {
        const label = [issue.identifier, issue.title].filter(Boolean).join(" · ")
        if (label) taskLines.push(`标题：${label}`)
        if (issue.status) taskLines.push(`当前状态：${issue.status}`)
        if (issue.description) taskLines.push(`描述：\n${stripPlatformNoise(issue.description)}`)
        if (Array.isArray(issue.pinned_comments) && issue.pinned_comments.length > 0) {
          const pinned = issue.pinned_comments.map(formatCommentEntry).filter(Boolean)
          if (pinned.length > 0) taskLines.push(`置顶结论：\n${pinned.join("\n")}`)
        }
      } else {
        taskLines.push(`工单 ID：${issueId}（详情读取失败，请依据下方讨论与指令完成）`)
      }
      // The parent status is live data: it stays in the full task section but
      // is kept out of `parentBodyText`, which is the text the incremental
      // assembly hashes and sends (the anchor carries the live status).
      let parentBodyText = ""
      if (parentIssue) {
        const pLabel = [parentIssue.identifier, parentIssue.title].filter(Boolean).join(" · ")
        const pDesc = stripPlatformNoise(parentIssue.description || "").slice(0, 1200)
        const pHead = `所属父单：${pLabel}`
        parentBodyText = `${pHead}${pDesc ? `\n${pDesc}` : ""}`
        taskLines.push(`${pHead}${parentIssue.status ? ` (${parentIssue.status})` : ""}${pDesc ? `\n${pDesc}` : ""}`)
      }
      const taskContent = taskLines.join("\n\n")

      const allOtherRoots = roots.filter((r) => r && r.id && r.id !== threadId && !isTransientFailureComment(r))
      const discussionLines = []
      if (threadComments.length > 0) {
        const formatted = threadComments.map(formatCommentEntry).filter(Boolean)
        if (formatted.length > 0) discussionLines.push(`当前讨论串：\n${formatted.join("\n")}`)
      }

      const cleanedTrigger = stripPlatformNoise(rawPrompt)
      const triggerBody = extractTriggerCommentBody(cleanedTrigger)
      const latestThreadComment = threadComments.length > 0 ? threadComments[threadComments.length - 1] : null

      // Best-effort expansion of up to 2 explicitly referenced sibling threads (or latest prior root for fresh reviews).
      const refSearchCorpus = [
        triggerBody || cleanedTrigger,
        ...threadComments.slice(-3).map((c) => c?.content || ""),
      ].join("\n")
      const referencedRoots = []
      const seenRefRootIds = new Set()
      const refPatterns = [
        /(?:线程|thread|评论|comment|决策卡|卡|card|#)\s*([0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?)/gi,
        /[（(\[]\s*([0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?)\b/gi,
      ]
      for (const re of refPatterns) {
        for (const m of refSearchCorpus.matchAll(re)) {
          if (referencedRoots.length >= 2) break
          const prefix = m[1].toLowerCase()
          const matched = allOtherRoots.find((r) => String(r.id).toLowerCase().startsWith(prefix))
          if (matched && !seenRefRootIds.has(matched.id)) {
            seenRefRootIds.add(matched.id)
            referencedRoots.push(matched)
          }
        }
        if (referencedRoots.length >= 2) break
      }

      const referencesPriorArtifact = /\b(?:SPEC|REVIEW|OUTLINE|v\d+)\b|上一版|前版|20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}/i.test(
        [triggerBody || cleanedTrigger, latestThreadComment?.content || ""].join("\n"),
      )
      if (threadComments.length <= 1 && referencesPriorArtifact && referencedRoots.length < 2) {
        for (let i = allOtherRoots.length - 1; i >= 0 && referencedRoots.length < 2; i--) {
          const candidate = allOtherRoots[i]
          if (!seenRefRootIds.has(candidate.id)) {
            seenRefRootIds.add(candidate.id)
            referencedRoots.push(candidate)
          }
        }
      }

      let refResults = []
      if (referencedRoots.length > 0) {
        refResults = await Promise.all(
          referencedRoots.map((root) =>
            tryReadJson(
              ["issue", "comment", "list", issueId, "--thread", root.id, "--tail", "10", "--compact", "--output", "json"],
              cwd,
              `comment list referenced thread ${root.id}`,
            ),
          ),
        )
        for (let i = 0; i < referencedRoots.length; i++) {
          const root = referencedRoots[i]
          const refRaw = Array.isArray(refResults[i]) ? refResults[i] : []
          const refComments = refRaw.filter((c) => !isTransientFailureComment(c))
          const formattedRef = refComments.map(formatCommentEntry).filter(Boolean)
          if (formattedRef.length > 0) {
            discussionLines.push(`关联引用讨论串（${String(root.id).slice(0, 8)}）：\n${formattedRef.join("\n")}`)
          }
        }
      }

      const summaryRoots = allOtherRoots
        .filter((r) => !seenRefRootIds.has(r.id) && !isNudgeOnlyComment(r))
        .slice(-8)
      if (summaryRoots.length > 0) {
        const summary = summaryRoots.map(formatCommentEntry).filter(Boolean)
        if (summary.length > 0) discussionLines.push(`其他近期讨论摘要：\n${summary.join("\n")}`)
      }
      const discussionContent = discussionLines.join("\n\n")

      const normTriggerBody = normalizeForComparison(triggerBody)
      const isDupOfThread =
        Boolean(normTriggerBody) &&
        threadComments.some((c) => {
          const normComment = normalizeForComparison(stripPlatformNoise(c?.content || ""))
          return normComment && (normComment === normTriggerBody || normComment.includes(normTriggerBody) || normTriggerBody.includes(normComment))
        })
      const delegatedFailMatch =
        String(rawPrompt ?? "").match(DELEGATED_FAILURE_WAKEUP_RE) ||
        String(rawThreadComments.at(-1)?.content ?? "").match(DELEGATED_FAILURE_WAKEUP_RE)
      const failedDelegatedAgent = delegatedFailMatch?.[1] || ""
      const antiPingPongGuidance = failedDelegatedAgent
        ? `注意：本轮由上游 ${failedDelegatedAgent} 委派执行失败触发恢复。请勿再次 @${failedDelegatedAgent}（避免反复唤醒死循环）；若前序交付已完成，仅简短说明已交付结论与当前阻塞点并等待人类介入即可。`
        : ""
      // On a full turn a trigger that duplicates the thread's latest comment is
      // dropped from the trigger section (it is already in the discussion). On
      // a delta turn the trigger is always sent: the duplicate comment may be
      // omitted as already delivered, and the new instruction must reach the
      // model exactly once either way. A turn that sends the baseline assembly
      // keeps the baseline rule, so the first turn stays byte-identical.
      const triggerContent = [
        cleanedTrigger && (!isDupOfThread || deltaLayout) ? cleanedTrigger : "",
        ISSUE_DIRECT_REPLY_GUIDANCE,
        antiPingPongGuidance,
      ]
        .filter(Boolean)
        .join("\n\n")

      const availableSkills = await listAvailableSkillNamesAsync(cwd, env, ctx, cfg)
      const triggerSkillCorpus = [triggerBody || cleanedTrigger, latestThreadComment?.content || ""].join("\n")
      const triggerSkills = extractReferencedSkills(triggerSkillCorpus, availableSkills, cfg)
      let selectedSkills = triggerSkills
      if (selectedSkills.length === 0) {
        selectedSkills = extractReferencedSkills(issue?.description || "", availableSkills, cfg)
      }
      if (selectedSkills.length === 0) {
        selectedSkills = extractReferencedSkills(
          threadComments.slice(-3).map((c) => c?.content || "").join("\n"),
          availableSkills,
          cfg,
        )
      }
      const defaultSkills = cfg.defaultIssueSkills.filter((s) => availableSkills.includes(s))
      const orderedSkills = dedupe([...defaultSkills, ...selectedSkills])
      const skillDocs = loadCleanSkillDocs(cwd, env, orderedSkills, 4500, ctx, cfg)
      const skillsContent = skillDocs.map((s) => `## 规范：${s.name}\n${s.content}`).join("\n\n")

      const domainCorpus = [
        rawPrompt,
        issue?.description || "",
        projectText,
        ...threadComments.map((c) => c?.content || ""),
      ].join("\n")
      const pinnedTexts = Array.isArray(issue?.pinned_comments) ? issue.pinned_comments.map((c) => c?.content || "") : []
      const directDocIds = [
        ...projectCtx.docIds,
        ...extractMulticaReferences(rawPrompt, cfg, activeDriverName).docIds,
        ...extractMulticaReferences(issue?.description || "", cfg, activeDriverName).docIds,
        ...extractMulticaReferences(parentIssue?.description || "", cfg, activeDriverName).docIds,
        ...pinnedTexts.flatMap((t) => extractMulticaReferences(t, cfg, activeDriverName).docIds),
        ...threadComments.flatMap((c) => extractMulticaReferences(c?.content || "", cfg, activeDriverName).docIds),
        ...extractSkillDocIds(skillDocs, domainCorpus, cfg, activeDriverName),
      ]
      const docEntries = await fetchCleanDocEntries(directDocIds, cwd, activeDriverName, 8000, signal)
      const docsContent = docEntries.map((d) => d.text).join("\n\n")

      const fullPrompt = assembleBoundedPrompt(
        [
          { key: "role", title: "角色与边界", content: roleContent },
          { key: "project", title: "项目与仓库信息", content: projectText },
          { key: "task", title: "任务目标", content: taskContent },
          { key: "discussion", title: "当前触发指令与相关讨论", content: discussionContent, truncateFrom: "start" },
          { key: "trigger", title: "本轮补充说明", content: triggerContent },
          { key: "docs", title: "参考文档", content: docsContent },
          { key: "skills", title: "相关执行规范", content: skillsContent },
        ],
        maxPromptChars,
      )

      // No ledger to diff against, the switch is off, or the harness asked for
      // a full turn: the baseline assembly, unchanged.
      if (!deltaActive) {
        return {
          isIssue: true,
          issueId,
          parentCommentId: resolvedParentCommentId,
          prompt: fullPrompt || cleanedTrigger || "请根据当前工作目录和任务上下文完成本轮任务。",
          fullPrompt,
          projectPaths: projectCtx.projectPaths ?? [],
          contextManifest: null,
          contextMode: "full",
          contextReason: delta.forceFull ? "force-full" : "no-ledger",
          ...(failedDelegatedAgent ? { failedDelegatedAgent } : {}),
        }
      }

      // Hash every hashed segment on the exact text that would have been sent.
      // Live status lines (issue status, parent status) are excluded: they are
      // carried by the anchor every turn, so a status-only change resends
      // nothing from the task section.
      const taskBodyParts = taskLines.filter((line) => !line.startsWith("当前状态：") && !line.startsWith("所属父单："))
      if (parentBodyText) taskBodyParts.push(parentBodyText)
      const taskBodyText = taskBodyParts.join("\n\n")
      const sectionHashEntries = []
      if (projectText.trim()) sectionHashEntries.push(["project", sha256Text(projectText)])
      if (taskBodyText.trim()) sectionHashEntries.push(["taskBody", sha256Text(taskBodyText)])
      const sectionHashes = hashMapOf(sectionHashEntries)
      // The ledger hashes a skill on its full inlined block, whatever the
      // injection mode sends this turn (see resolveSkillInjections).
      const skillHashes = hashMapOf(skillDocs.map((s) => [s.name, sha256Text(`## 规范：${s.name}\n${s.content}`)]))
      const docBlocks = new Map(docEntries.map((d) => [d.id, d.text]))
      const docHashes = hashMapOf([...docBlocks].map(([id, text]) => [id, sha256Text(text)]))

      // Comments are hashed one by one (current thread, referenced threads and
      // summary roots alike), keyed by id so an edited comment is resent while
      // untouched ones stay omitted. Comments with no id are always sent.
      const commentEntries = []
      const pushComments = (comments, label) => {
        for (const c of comments) {
          const text = formatCommentEntry(c)
          if (!text) continue
          commentEntries.push({ id: String(c?.id || ""), label, text })
        }
      }
      pushComments(threadComments, "当前讨论串")
      for (const root of referencedRoots) {
        const refRaw = Array.isArray(refResults[referencedRoots.indexOf(root)]) ? refResults[referencedRoots.indexOf(root)] : []
        pushComments(refRaw.filter((c) => !isTransientFailureComment(c)), `关联引用讨论串（${String(root.id).slice(0, 8)}）`)
      }
      pushComments(summaryRoots, "其他近期讨论摘要")
      // Comments are hashed one by one (current thread, referenced threads and
      // summary roots alike), keyed by id so an edited comment is resent while
      // untouched ones stay omitted. Comments with no id are always sent. A
      // root that also appears in the thread it belongs to is counted once,
      // by its thread text: that is the one the model reads in full.
      const commentHashes = {}
      const commentTextsById = {}
      for (const e of commentEntries) {
        if (!e.id || commentHashes[e.id]) continue
        commentHashes[e.id] = sha256Text(e.text)
        commentTextsById[e.id] = e.text
      }

      const pieces = []
      const sentComments = {}
      const grouped = new Map()
      const handledCommentIds = new Set()
      for (const e of commentEntries) {
        if (e.id) {
          if (handledCommentIds.has(e.id)) continue
          handledCommentIds.add(e.id)
        }
        if (e.id && priorComments[e.id] === commentHashes[e.id]) continue
        // Only identified comments can be remembered as delivered; a comment
        // without an id is always resent and never enters the manifest.
        if (e.id) sentComments[e.id] = commentHashes[e.id]
        if (!grouped.has(e.label)) grouped.set(e.label, [])
        grouped.get(e.label).push(e.text)
      }
      for (const [label, texts] of grouped) {
        pieces.push({ key: "discussion", text: `[${label}]\n${texts.join("\n")}` })
      }

      if (sectionHashes.project && delta.prior.sections?.project !== sectionHashes.project) {
        pieces.push({ key: "project", text: `[项目与仓库信息]\n${projectText}` })
      }
      if (sectionHashes.taskBody && delta.prior.sections?.taskBody !== sectionHashes.taskBody) {
        pieces.push({ key: "task", text: `[任务目标（不含实时状态，见锚点）]\n${taskBodyText}` })
      }
      // Skill injection modes apply only on a delta turn; a full turn always
      // inlines every skill (the baseline assembly above).
      const skillInjection = resolveSkillInjections({
        skillDocs,
        mode: delta.skillInjection,
        cfg,
        priorSkills,
        skillHashes,
        driverName: activeDriverName,
        attachFolder: delta.attachFolder,
      })
      pieces.push(...skillInjection.pieces)
      for (const [id, text] of docBlocks) {
        if (priorDocs[id] === docHashes[id]) continue
        pieces.push({ key: "docs", text })
      }

      const anchor = buildContextAnchor({
        issueId,
        issue,
        parentIssue,
        skillDocs,
        anchorSkills: skillInjection.anchorSkills,
        docTitles: docEntries.map((d) => d.title),
      })

      // Order mirrors the full assembly so the model reads the same layout:
      // role, anchor, changed project/task/discussion/docs/skills, trigger.
      const roleSection = roleContent ? `[角色与边界]\n${roleContent.trim()}` : ""
      const triggerSection = triggerContent ? `[本轮补充说明]\n${triggerContent.trim()}` : ""
      // After this turn the conversation holds both what was there before and
      // what was sent now, so the manifest is the union: reused entries are
      // carried over from the ledger and new ones are added.
      const manifest = {
        sections: { ...priorSections, ...sectionHashes },
        comments: { ...priorComments, ...sentComments },
        skills: { ...priorSkills, ...skillInjection.manifestSkills },
        docs: { ...priorDocs, ...docHashes },
      }
      // The texts each manifest entry stands for, checked against the prompt
      // that goes out before the entry may be recorded. The parent line of the
      // full task section carries the live parent status, which the hashed
      // parent text leaves out, so that text is checked line by line.
      const taskBodyDeliveredParts = taskBodyParts.flatMap((part) =>
        part === parentBodyText ? parentBodyText.split("\n").filter(Boolean) : [part.trim()],
      )
      const textsById = {
        sections: {
          project: [projectText.trim()],
          taskBody: taskBodyDeliveredParts,
        },
        comments: Object.fromEntries(Object.entries(commentTextsById).map(([id, text]) => [id, [text]])),
        skills: Object.fromEntries(skillDocs.map((s) => [s.name, [`## 规范：${s.name}\n${s.content}`]])),
        docs: Object.fromEntries([...docBlocks].map(([id, text]) => [id, [text]])),
      }
      const emptyPrior = { sections: {}, comments: {}, skills: {}, docs: {} }
      // What a full turn delivers: every current segment, recorded against the
      // bounded full assembly. Skills the reference mode only names by path
      // are not recorded, exactly as on a delta turn. The harness records this
      // manifest when the turn ends up sending the full prompt — the first
      // turn, a re-anchor, or the rebuild after a dirty turn — because that is
      // the text the conversation then holds.
      const fullSkillHashes = {}
      for (const s of skillDocs) {
        if (skillInjection.anchorSkills.some((a) => a.name === s.name && !a.referenceOnly)) {
          fullSkillHashes[s.name] = skillHashes[s.name]
        }
      }
      const fullContextManifest = restrictManifestToDelivered({
        manifest: { sections: sectionHashes, comments: commentHashes, skills: fullSkillHashes, docs: docHashes },
        prompt: fullPrompt,
        prior: emptyPrior,
        textsById,
      })

      const base = {
        isIssue: true,
        issueId,
        parentCommentId: resolvedParentCommentId,
        fullPrompt,
        projectPaths: projectCtx.projectPaths ?? [],
        ...(failedDelegatedAgent ? { failedDelegatedAgent } : {}),
      }
      const skillInjectionReport = {
        mode: skillInjection.mode,
        materialized: skillInjection.materialized,
        inlineFallbacks: skillInjection.inlineFallbacks,
      }
      const fullPromptOrDefault = fullPrompt || cleanedTrigger || "请根据当前工作目录和任务上下文完成本轮任务。"
      if (!deltaLayout) {
        return {
          ...base,
          prompt: fullPromptOrDefault,
          contextManifest: fullContextManifest,
          fullContextManifest,
          contextMode: "full",
          contextReason: "no-prior",
          skillInjection: skillInjectionReport,
        }
      }
      const assembled = assembleContextDelta({
        fullPrompt,
        roleSection,
        anchor,
        pieces,
        triggerSection,
        manifest,
        maxPromptChars,
      })
      // The prompt that actually goes out decides what may be recorded. A delta
      // turn sends every piece verbatim; a delta that overflowed back to the
      // bounded assembly may have cut some, but it still runs in the verified
      // conversation, so what an earlier turn delivered there stays recorded.
      const deliveredManifest = restrictManifestToDelivered({
        manifest,
        prompt: assembled.contextMode === "full" ? fullPrompt : assembled.prompt,
        prior: { sections: priorSections, comments: priorComments, skills: priorSkills, docs: priorDocs },
        textsById,
      })

      return {
        ...base,
        prompt: assembled.contextMode === "full" ? fullPromptOrDefault : assembled.prompt,
        contextManifest: deliveredManifest,
        fullContextManifest,
        contextMode: assembled.contextMode,
        contextReason: assembled.contextReason,
        skillInjection: skillInjectionReport,
      }
    },

    async deliver({ issueId, parentCommentId, answer, cwd, taskId, failedDelegatedAgent = "", signal = undefined }) {
      if (!issueId) throw new Error("Missing issueId for comment delivery.")
      let body = String(answer ?? "").trim()
      if (!body) throw new Error("Refusing to deliver an empty issue comment.")
      if (failedDelegatedAgent) {
        const defanged = defangAgentMention(body, failedDelegatedAgent)
        if (defanged !== body) {
          log(`issue-bridge warn: defanged @${failedDelegatedAgent} mention on delegated-failure resume reply`)
          body = defanged
        }
      }
      const targetDir = cwd && fs.existsSync(cwd) ? cwd : process.cwd()
      const safeTaskId = String(taskId || "reply").replace(/[^A-Za-z0-9_-]/g, "")
      const writeDraftToDir = (dir) => {
        fs.mkdirSync(dir, { recursive: true })
        const file = path.join(dir, `.multica-reply-${safeTaskId}.md`)
        fs.writeFileSync(file, body, "utf8")
        return {
          dir,
          file,
          failedFile: path.join(dir, `.multica-failed-reply-${safeTaskId}.md`),
        }
      }
      let replyBaseDir = replyDir || path.join(env.LOCALAPPDATA || os.tmpdir(), "multica-desktop-acp", "replies")
      let replyFile
      let failedReplyFile
      try {
        ;({ dir: replyBaseDir, file: replyFile, failedFile: failedReplyFile } = writeDraftToDir(replyBaseDir))
      } catch (err) {
        if (!replyDir && (err?.code === "EPERM" || err?.code === "EACCES" || err?.code === "ENOENT")) {
          const fallbackDir = path.join(os.tmpdir(), "multica-desktop-acp", "replies")
          ;({ dir: replyBaseDir, file: replyFile, failedFile: failedReplyFile } = writeDraftToDir(fallbackDir))
        } else {
          throw err
        }
      }
      const isWin = process.platform === "win32"
      const relReply = isWin
        ? path.win32.relative(path.resolve(targetDir).toLowerCase(), path.resolve(replyFile).toLowerCase())
        : path.relative(path.resolve(targetDir), path.resolve(replyFile))
      const needsExternalFileFlag =
        relReply.startsWith("..") || path.isAbsolute(relReply) || path.win32.isAbsolute(relReply)
      const buildArgs = (targetParentId, { allowExternalFile = needsExternalFileFlag } = {}) => {
        const idempotencyKey = createHash("sha256")
          .update(`${issueId}\0${targetParentId || ""}\0${body}`, "utf8")
          .digest("hex")
        const args = ["issue", "comment", "add", issueId]
        if (targetParentId) args.push("--parent", targetParentId)
        args.push("--content-file", replyFile)
        if (allowExternalFile) args.push("--allow-external-file")
        args.push("--idempotency-key", idempotencyKey, "--output", "json")
        return args
      }
      const runDelivery = async (targetParentId) => {
        try {
          return await runCli(buildArgs(targetParentId, { allowExternalFile: needsExternalFileFlag }), {
            cwd: targetDir,
            ...(signal ? { signal } : {}),
          })
        } catch (err) {
          if (needsExternalFileFlag && /unknown flag:.*--allow-external-file/i.test(String(err?.message ?? err))) {
            log("issue-bridge warn: multica CLI does not support --allow-external-file, retrying without it")
            return await runCli(buildArgs(targetParentId, { allowExternalFile: false }), {
              cwd: targetDir,
              ...(signal ? { signal } : {}),
            })
          }
          throw err
        }
      }
      const preserveDraftAndThrow = (cause) => {
        let savedDraftPath = ""
        try {
          fs.renameSync(replyFile, failedReplyFile)
          savedDraftPath = failedReplyFile
        } catch {
          try {
            if (fs.existsSync(replyFile)) savedDraftPath = replyFile
          } catch {
            savedDraftPath = ""
          }
        }
        if (savedDraftPath) {
          log(`issue-bridge error: comment delivery failed; draft preserved at ${savedDraftPath}`)
        }
        const baseMsg = String(cause?.message ?? cause ?? "Comment delivery failed.")
        const wrapped = new Error(`${baseMsg}${savedDraftPath ? ` [saved_draft=${savedDraftPath}]` : ""}`, { cause })
        if (cause && typeof cause === "object" && "code" in cause) wrapped.code = cause.code
        wrapped.savedDraftPath = savedDraftPath
        throw wrapped
      }

      let delivered = false

      try {
        const out = await runDelivery(parentCommentId)
        delivered = true
        return safeJsonParse(out) ?? { ok: true }
      } catch (err) {
        const match = String(err?.message ?? err).match(PARENT_CONFLICT_RE)
        const expectedParentId = match?.[1] || ""
        if (expectedParentId && expectedParentId.toLowerCase() !== String(parentCommentId || "").toLowerCase()) {
          log(`issue-bridge warn: parent_id conflict (${parentCommentId || "(top-level)"} -> ${expectedParentId}), retrying delivery once`)
          try {
            const retryOut = await runDelivery(expectedParentId)
            delivered = true
            return safeJsonParse(retryOut) ?? { ok: true }
          } catch (retryErr) {
            preserveDraftAndThrow(retryErr)
          }
        }
        preserveDraftAndThrow(err)
      } finally {
        if (delivered) {
          try {
            fs.unlinkSync(replyFile)
          } catch (err) {
            if (err?.code !== "ENOENT") {
              log(`issue-bridge warn: failed to clean temp reply file ${replyFile}: ${err?.message ?? err}`)
            }
          }
        }
      }
    },
  }
}
