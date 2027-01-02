import path from "node:path"
import fs from "node:fs"
import { randomUUID } from "node:crypto"
import { detectMulticaTaskContext } from "../adapters/multica/bridge.mjs"
import { createContextLedger } from "../adapters/multica/context-ledger.mjs"
import { sanitizeDesktopPrompt, scrubMulticaEnv } from "../adapters/multica/sanitize.mjs"

export { sanitizeDesktopPrompt, scrubMulticaEnv }

export const PROTOCOL_VERSION = 1

// CONTEXT_DELTA_ENV forces the incremental context path off even when the
// runtime was started with the switch on.
export const CONTEXT_DELTA_ENV = "DESKTOP_ACP_CONTEXT_DELTA"

// resolveContextDeltaEnabled decides whether this process may send only what
// changed since the last turn. The switch is off unless it was turned on, and
// an explicit "0" in the environment always wins.
export function resolveContextDeltaEnabled({ contextDelta = false, env = process.env } = {}) {
  if (String(env?.[CONTEXT_DELTA_ENV] ?? "").trim() === "0") return false
  return contextDelta === true
}

// countReusedEntries counts the ledger entries this turn did not have to send
// again: the manifest is the union of what the conversation already held and
// what was sent now, so an entry whose hash is unchanged was reused.
function countReusedEntries(prior, manifest) {
  if (!prior || !manifest) return 0
  let reused = 0
  for (const key of ["sections", "comments", "skills", "docs"]) {
    const before = prior[key]
    const after = manifest[key]
    if (!before || !after || typeof before !== "object" || typeof after !== "object") continue
    for (const [id, hash] of Object.entries(after)) {
      if (hash && before[id] === hash) reused += 1
    }
  }
  return reused
}

function makeError(code, message) {
  return Object.assign(new Error(message), { code })
}

/**
 * 文件管理: validates and normalizes workspace cwd for folder-bound desktop drivers.
 */
export function createFileManager({ requireAbsolute = false, requireExisting = false } = {}) {
  return {
    normalizeCwd(rawCwd) {
      if (rawCwd === undefined || rawCwd === null || rawCwd === "") {
        if (requireAbsolute) {
          throw makeError("invalid_cwd", "Workspace folder (cwd) must be an absolute path.")
        }
        return ""
      }
      if (typeof rawCwd !== "string") {
        throw makeError("invalid_cwd", "Session cwd must be a string.")
      }
      const trimmed = rawCwd.trim()
      if (!trimmed) {
        if (requireAbsolute) {
          throw makeError("invalid_cwd", "Workspace folder (cwd) must be an absolute path.")
        }
        return ""
      }
      const isAbs = path.win32.isAbsolute(trimmed) || path.posix.isAbsolute(trimmed)
      if (!isAbs) {
        throw makeError("invalid_cwd", `Workspace folder must be an absolute path: ${trimmed}`)
      }
      const normalized = path.resolve(trimmed)
      if (requireExisting) {
        let stat
        try {
          stat = fs.statSync(normalized)
        } catch {
          throw makeError("invalid_cwd", `Workspace folder does not exist or is inaccessible: ${normalized}`)
        }
        if (!stat.isDirectory()) {
          throw makeError("invalid_cwd", `Workspace path is not a directory: ${normalized}`)
        }
      }
      return normalized
    },
  }
}

/**
 * 任务管理: tracks task lifecycle and enforces driver concurrency limit with cancellable FIFO queue.
 */
export function createTaskManager({ maxConcurrency = 1 } = {}) {
  if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > 4) {
    throw new RangeError("maxConcurrency must be an integer between 1 and 4.")
  }
  const tasks = new Map()
  let used = 0
  const waiters = []

  function abortError(signal) {
    return signal?.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" })
  }

  function acquireSlot(task, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(abortError(signal))
      if (used < maxConcurrency) {
        used += 1
        return resolve()
      }
      const waiter = { resolve, reject, signal, task }
      waiter.onAbort = () => {
        const index = waiters.indexOf(waiter)
        if (index >= 0) waiters.splice(index, 1)
        reject(abortError(signal))
      }
      signal?.addEventListener("abort", waiter.onAbort, { once: true })
      waiters.push(waiter)
    })
  }

  function releaseSlot() {
    const next = waiters.shift()
    if (next) {
      next.signal?.removeEventListener("abort", next.onAbort)
      next.resolve()
      return
    }
    used = Math.max(0, used - 1)
  }

  const MAX_TASKS = 200
  const evictTerminalTasks = () => {
    if (tasks.size <= MAX_TASKS) return
    for (const [id, t] of tasks) {
      if (tasks.size <= MAX_TASKS) break
      if (t.status === "completed" || t.status === "failed" || t.status === "cancelled" || t.status === "timed_out") {
        tasks.delete(id)
      }
    }
  }

  return {
    create({ sessionId, cwd, model, effort }) {
      evictTerminalTasks()
      const task = {
        id: "task-" + randomUUID().replace(/-/g, "").slice(0, 12),
        sessionId,
        cwd,
        model,
        effort,
        status: "queued",
        createdAt: new Date().toISOString(),
        startedAt: null,
        finishedAt: null,
        error: null,
      }
      tasks.set(task.id, task)
      return task
    },
    get(taskId) {
      return tasks.get(taskId) ?? null
    },
    list() {
      return [...tasks.values()]
    },
    activeCount() {
      return used
    },
    queueLength() {
      return waiters.length
    },
    async run(task, signal, executor) {
      try {
        await acquireSlot(task, signal)
      } catch (err) {
        task.status = "cancelled"
        task.finishedAt = new Date().toISOString()
        throw err
      }
      task.status = "running"
      task.startedAt = new Date().toISOString()
      try {
        const outcome = await executor(task)
        task.status = outcome?.stopReason === "cancelled" ? "cancelled" : "completed"
        task.finishedAt = new Date().toISOString()
        return outcome
      } catch (err) {
        if (err?.code === "task_timeout") task.status = "timed_out"
        else if (signal?.aborted || err?.name === "AbortError") task.status = "cancelled"
        else task.status = "failed"
        task.error = String(err?.message ?? err)
        task.finishedAt = new Date().toISOString()
        throw err
      } finally {
        releaseSlot()
      }
    },
  }
}

/**
 * 超时与恢复: wraps an async turn with optional deadline (0 = no fixed cap),
 * abort propagation, and driver cancel hook.
 */
export async function runWithTimeoutAndRecovery({
  timeoutMs = 0,
  signal,
  onTimeout,
  execute,
}) {
  const controller = new AbortController()
  let timedOut = false

  const forwardAbort = () => controller.abort(signal.reason)
  if (signal?.aborted) controller.abort(signal.reason)
  else signal?.addEventListener("abort", forwardAbort, { once: true })

  let timer = null
  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true
      controller.abort(makeError("task_timeout", `Desktop agent turn timed out after ${timeoutMs}ms.`))
      Promise.resolve(onTimeout?.()).catch(() => {})
    }, timeoutMs)
    timer.unref?.()
  }

  try {
    const result = await execute(controller.signal)
    if (timedOut) {
      throw makeError("task_timeout", `Desktop agent turn timed out after ${timeoutMs}ms.`)
    }
    return result
  } catch (err) {
    if (timedOut) {
      throw makeError("task_timeout", `Desktop agent turn timed out after ${timeoutMs}ms.`)
    }
    throw err
  } finally {
    if (timer) clearTimeout(timer)
    signal?.removeEventListener("abort", forwardAbort)
  }
}

function extractPromptText(content) {
  if (!Array.isArray(content)) {
    throw makeError("invalid_prompt", "ACP prompt content must be a list.")
  }
  const chunks = []
  for (const item of content) {
    if (!item || typeof item !== "object") {
      throw makeError("invalid_prompt", "ACP prompt blocks must be objects.")
    }
    if (item.type === "text") {
      chunks.push(String(item.text ?? ""))
    } else if (item.type === "resource") {
      if (!item.resource || typeof item.resource.text !== "string") {
        throw makeError("invalid_prompt", "Only text resources are supported.")
      }
      chunks.push(item.resource.text)
    } else {
      throw makeError("invalid_prompt", `Unsupported prompt block type: ${item.type}`)
    }
  }
  const prompt = chunks.join("\n").trim()
  if (!prompt) {
    throw makeError("invalid_prompt", "Prompt is empty.")
  }
  return prompt
}

/**
 * 通用 Desktop Agent Harness:
 *   - 任务管理 (TaskManager)
 *   - 会话管理 (SessionManager)
 *   - 文件管理 (FileManager)
 *   - 结果回传 (ResultDelivery via ACP session/update)
 *   - 超时与恢复 (Timeout & Recovery)
 */
export function createDesktopHarness({
  driver,
  send,
  log = () => {},
  info = { name: "multica-desktop-acp", version: "0.2.0" },
  maxConcurrency = 1,
  timeoutMs = 0,
  requireExistingCwd = false,
  requireAbsoluteCwd = false,
  sanitizeMulticaCli = false,
  issueBridge = null,
  contextDelta = false,
  contextLedger = null,
  ledgerDir = "",
  skillInjection = "",
  maxDeltaTurns = 8,
  contextUsageDropRatio = 0.4,
  env = process.env,
}) {
  if (!driver || typeof driver.runTurn !== "function") {
    throw new TypeError("A driver with runTurn() is required.")
  }
  const files = createFileManager({
    requireAbsolute: requireAbsoluteCwd,
    requireExisting: requireExistingCwd,
  })
  const tasks = createTaskManager({ maxConcurrency })
  const sessions = new Map()
  // Per-scope serialization chains across ACP sessions: different scopes run in
  // parallel up to maxConcurrency, while concurrent sessions targeting the same
  // scope queue cleanly before planContextDelta() so ledger/fingerprint state
  // never races.
  const MAX_SESSIONS = 200
  const evictIdleSessions = () => {
    if (sessions.size <= MAX_SESSIONS) return
    for (const [sid, s] of sessions) {
      if (sessions.size <= MAX_SESSIONS) break
      if (s.active.size === 0) sessions.delete(sid)
    }
  }
  const scopeChains = new Map()
  const runSerializedByScope = (scopeKey, signal, fn) => {
    if (!scopeKey) return fn()
    const prev = scopeChains.get(scopeKey) || Promise.resolve()
    let releaseCurrent
    const current = new Promise((resolve) => { releaseCurrent = resolve })
    const tail = prev.then(() => current, () => current)
    scopeChains.set(scopeKey, tail)
    return (async () => {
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
        if (scopeChains.get(scopeKey) === tail) scopeChains.delete(scopeKey)
      }
    })()
  }

  // ---- Incremental context (issue mode) -------------------------------------
  const deltaEnabled = resolveContextDeltaEnabled({ contextDelta, env })
  const deltaTurnLimit = Number.isInteger(maxDeltaTurns) && maxDeltaTurns >= 1 ? maxDeltaTurns : 8
  const usageDropRatio =
    Number.isFinite(contextUsageDropRatio) && contextUsageDropRatio > 0 && contextUsageDropRatio < 1
      ? contextUsageDropRatio
      : 0.4
  let ledger = contextLedger
  const getLedger = () => {
    if (!ledger) ledger = createContextLedger({ dir: ledgerDir || undefined, env })
    return ledger
  }
  // A scope whose ledger must not be trusted for a delta until a commit
  // succeeds again carries a force-full mark, which says why the last commit
  // was skipped. A delta turn whose answer could not be bound to its
  // conversation, or whose conversation reported that it lost most of its
  // context, leaves the ledger describing a state the model may no longer hold.
  // The ledger itself is left exactly as it was; the mark is kept by the
  // ledger directory, in a file of its own, so it survives a harness restart and
  // the next turn re-anchors with the full prompt whichever process runs it.
  // The mark is also remembered in this process, so a scope stays on the full
  // prompt even when the mark could not be written to disk.
  const forceFullMemo = new Map()
  const forceFullReason = (scopeKey) => {
    if (forceFullMemo.has(scopeKey)) return forceFullMemo.get(scopeKey)
    const store = getLedger()
    if (typeof store.forceFull !== "function") return ""
    try {
      return String(store.forceFull(scopeKey) ?? "")
    } catch (err) {
      log(`context-delta force-full read failed scope=${scopeKey} message=${err?.message ?? err}`)
      return ""
    }
  }
  const markForceFull = (scopeKey, reason) => {
    forceFullMemo.set(scopeKey, reason)
    const store = getLedger()
    if (typeof store.markForceFull !== "function") return
    try {
      store.markForceFull(scopeKey, reason)
    } catch (err) {
      log(`context-delta force-full mark failed scope=${scopeKey} reason=${reason} message=${err?.message ?? err}`)
    }
  }
  const clearForceFull = (scopeKey) => {
    forceFullMemo.delete(scopeKey)
    const store = getLedger()
    if (typeof store.clearForceFull !== "function") return
    try {
      store.clearForceFull(scopeKey)
    } catch (err) {
      log(`context-delta force-full clear failed scope=${scopeKey} message=${err?.message ?? err}`)
    }
  }
  // A missing, unreadable or foreign ledger is an empty ledger: never a reason
  // to fail a turn.
  const loadLedger = (scopeKey) => {
    try {
      return getLedger().load(scopeKey) ?? null
    } catch {
      return null
    }
  }

  async function peekConversation({ scopeKey, cwd, prior }) {
    try {
      const peeked = await driver.peekConversation({ scopeKey, cwd, prior })
      return typeof peeked === "string" && peeked ? peeked : null
    } catch {
      return null
    }
  }

  // planContextDelta runs before prepare: it reads this scope's ledger, asks
  // the driver which conversation the scope is really on, and decides whether
  // this turn may send only what changed. Chat mode and a scope-less turn keep
  // the baseline path untouched.
  async function planContextDelta({ taskCtx, scopeKey, cwd }) {
    const plan = {
      active: false,
      prior: null,
      sendFull: true,
      reason: "",
      deltaContext: null,
      expectedConversationId: "",
      priorGitSnapshot: null,
    }
    if (!deltaEnabled || !issueBridge || !scopeKey || taskCtx?.mode !== "issue") return plan

    const prior = loadLedger(scopeKey)
    plan.active = true
    plan.prior = prior
    plan.expectedConversationId = prior?.conversationId ?? ""
    plan.priorGitSnapshot = prior?.gitSnapshot ?? null

    let sendFull = true
    let reason = "no-ledger"
    if (prior) {
      reason = ""
      sendFull = false
      const forcedReason = forceFullReason(scopeKey)
      if (forcedReason) {
        // The previous turn could not be recorded against the conversation it
        // ran in: the ledger no longer describes what the model holds.
        sendFull = true
        reason = forcedReason
      } else if (typeof driver.peekConversation !== "function") {
        // Without a way to check the conversation before sending, the turn is
        // rebuilt in full rather than trusted.
        sendFull = true
        reason = "preflight-unavailable"
      } else {
        const peeked = await peekConversation({ scopeKey, cwd, prior })
        if (peeked !== prior.conversationId) {
          sendFull = true
          reason = "preflight-epoch"
        } else if ((prior.deltaTurns ?? 0) >= deltaTurnLimit) {
          sendFull = true
          reason = "max-delta-turns"
        }
      }
    }
    plan.sendFull = sendFull
    plan.reason = reason
    // The folder the driver will attach for this cwd, when it can say so. The
    // bridge only uses it to place skill files; a driver without the hook
    // leaves it unset and the bridge keeps skills inline.
    let attachFolder = ""
    if (!sendFull && typeof driver.resolveAttachFolder === "function") {
      try {
        attachFolder = String(await driver.resolveAttachFolder({ cwd }) ?? "")
      } catch {
        attachFolder = ""
      }
    }
    plan.attachFolder = attachFolder
    // A turn that sends everything still asks the bridge for a manifest, so
    // the ledger can be rewritten once the answer is delivered. With an empty
    // prior the bridge answers with the baseline assembly itself — byte for
    // byte what the switch-off path sends — and the manifest of that text.
    plan.deltaContext = {
      prior: sendFull ? {} : prior,
      forceFull: false,
      ...(skillInjection ? { skillInjection } : {}),
      maxDeltaTurns: deltaTurnLimit,
      ...(attachFolder ? { attachFolder } : {}),
    }
    return plan
  }

  function isDoubaoUsageDrop({ outcome, turnMode, plan }) {
    const driverName = String(driver.name ?? "").trim()
    const usage = outcome?.contextUsage
    const priorUsage = plan.prior?.lastContextUsage
    return (
      turnMode === "delta" &&
      driverName === "doubao" &&
      Number.isFinite(usage) && usage > 0 &&
      Number.isFinite(priorUsage) && priorUsage > 0 &&
      usage <= priorUsage * (1 - usageDropRatio)
    )
  }

  // commitTurnLedger records what the conversation now holds. It runs only
  // after the answer was delivered, and only for a turn that ran in a known
  // conversation.
  function commitTurnLedger({ scopeKey, issueCtx, outcome, turnMode, plan }) {
    const conversationId = String(outcome?.conversationId ?? "").trim()
    // A rebuild after a dirty turn — or a delta-overflow full turn that landed
    // in a different conversation than prior — sent only the full prompt into
    // that conversation, so the ledger must describe fullContextManifest alone.
    const conversationDrifted =
      turnMode === "full" &&
      Boolean(plan.expectedConversationId) &&
      Boolean(conversationId) &&
      conversationId !== plan.expectedConversationId
    const manifest =
      turnMode === "reanchor" || conversationDrifted
        ? issueCtx?.fullContextManifest
        : issueCtx?.contextManifest
    // A turn that sent the full prompt but could not be recorded leaves the
    // ledger describing a conversation that may no longer hold it: the scope
    // sends the full prompt again until a commit succeeds.
    const skip = (reason) => {
      log(`context-delta ledger skipped scope=${scopeKey} reason=${reason}`)
      if (turnMode !== "delta") markForceFull(scopeKey, reason)
    }
    if (!manifest || typeof manifest !== "object") {
      skip("no-manifest")
      return
    }
    const driverName = String(driver.name ?? "").trim()
    if (!driverName) {
      skip("no-driver-name")
      return
    }
    if (!conversationId) {
      // Nothing to bind the manifest to.
      skip("no-conversation-id")
      return
    }
    const usage = outcome?.contextUsage
    const priorUsage = plan.prior?.lastContextUsage
    if (isDoubaoUsageDrop({ outcome, turnMode, plan })) {
      // The conversation holds far less than it did before this delta: what
      // the ledger says it holds is no longer trusted. The ledger stays as it
      // was and the next turn re-anchors with the full prompt. A full turn
      // resent everything, so its own usage is the new baseline.
      log(`context-delta ledger skipped scope=${scopeKey} reason=usage-drop prior=${priorUsage} now=${usage}`)
      markForceFull(scopeKey, "usage-drop")
      return
    }
    const storedUsage =
      Number.isFinite(usage) && usage > 0
        ? usage
        : turnMode === "delta" && Number.isFinite(priorUsage) && priorUsage > 0
          ? priorUsage
          : Number.isFinite(usage) && usage >= 0
            ? usage
            : undefined
    const mapFile = String(outcome?.conversationMapFile ?? "").trim()
    try {
      getLedger().commit(scopeKey, {
        driver: driverName,
        conversationId,
        ...(mapFile ? { conversationMapFile: mapFile } : {}),
        sections: manifest.sections,
        comments: manifest.comments,
        skills: manifest.skills,
        docs: manifest.docs,
        gitSnapshot: outcome?.gitSnapshot ?? null,
        deltaTurns: turnMode === "delta" ? (plan.prior?.deltaTurns ?? 0) + 1 : 0,
        ...(storedUsage !== undefined ? { lastContextUsage: storedUsage } : {}),
      })
      clearForceFull(scopeKey)
    } catch (err) {
      // The answer is already delivered. A failed write leaves the previous
      // ledger exactly as it was, so the next turn simply sends more.
      log(`context-delta ledger commit failed scope=${scopeKey} message=${err?.message ?? err}`)
    }
  }

  const emit = (msg) => {
    if (msg) send(msg)
  }
  const reply = (id, result) => id !== undefined && emit({ jsonrpc: "2.0", id, result })
  const fail = (id, code, message) => id !== undefined && emit({ jsonrpc: "2.0", id, error: { code, message: String(message) } })
  const notifyUpdate = (sessionId, update) =>
    emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } })

  function createResultDelivery(sessionId) {
    let streamedText = ""
    let streamedReasoning = ""
    return {
      onChunk({ text = "", reasoning = "", sessionUpdate = "agent_message_chunk" } = {}) {
        if (sessionUpdate === "agent_thought_chunk") {
          if (reasoning) {
            streamedReasoning += reasoning
            notifyUpdate(sessionId, {
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: reasoning },
            })
          }
          return
        }
        if (text) {
          streamedText += text
          notifyUpdate(sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text },
          })
        }
      },
      finalize(finalText = "") {
        const text = typeof finalText === "string" && finalText.length > 0 ? finalText : streamedText
        if (text && !streamedText) {
          notifyUpdate(sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text },
          })
          streamedText = text
        }
        return { text, reasoning: streamedReasoning }
      },
    }
  }

  function cancelSession(sessionId) {
    const session = sessions.get(sessionId)
    if (!session) return false
    for (const entry of [...session.active]) {
      entry.controller.abort()
      Promise.resolve(driver.cancel?.({ sessionId, session, taskId: entry.task.id })).catch(() => {})
    }
    return true
  }

  async function handleMessage(message) {
    if (!message || typeof message !== "object") return
    const { id, method, params = {} } = message
    if (!method) return
    if (params !== null && typeof params !== "object") {
      return fail(id, -32602, "Request params must be an object.")
    }

    if (method === "initialize") {
      if (typeof driver.initialize === "function") {
        try {
          await driver.initialize(params)
        } catch (err) {
          return fail(id, -32603, err?.message ?? err)
        }
      }
      return reply(id, {
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: {
          loadSession: false,
          promptCapabilities: { image: false, audio: false, embeddedContext: false },
          ...(driver.agentCapabilities ?? {}),
        },
        agentInfo: driver.agentInfo ?? info,
      })
    }

    if (method === "authenticate") {
      return reply(id, {})
    }

    if (method === "session/new") {
      let cwd
      try {
        cwd = files.normalizeCwd(params.cwd ?? "")
      } catch (err) {
        return fail(id, -32602, err.message)
      }
      let driverSession = {}
      if (typeof driver.createSession === "function") {
        try {
          driverSession = (await driver.createSession({ cwd, params })) ?? {}
        } catch (err) {
          return fail(id, -32603, err?.message ?? err)
        }
      }
      const sessionId = driverSession.sessionId || `${driver.name || "agent"}-${randomUUID().replace(/-/g, "").slice(0, 16)}`
      const session = {
        id: sessionId,
        cwd,
        model: driverSession.model ?? "auto",
        effort: driverSession.effort ?? "auto",
        mode: driverSession.mode ?? undefined,
        configOptions: driverSession.configOptions ?? [],
        modes: driverSession.modes ?? undefined,
        driverMeta: driverSession.meta ?? {},
        chain: Promise.resolve(),
        active: new Set(),
      }
      evictIdleSessions()
      sessions.set(sessionId, session)
      const result = { sessionId, configOptions: session.configOptions }
      if (session.modes) result.modes = session.modes
      return reply(id, result)
    }

    if (method === "session/set_config_option") {
      const session = sessions.get(params.sessionId)
      if (!session) return fail(id, -32602, `Unknown session: ${params.sessionId}`)
      try {
        const updated = await driver.setConfigOption?.({
          sessionId: session.id,
          session,
          configId: params.configId,
          value: params.value,
        })
        if (updated?.configOptions) session.configOptions = updated.configOptions
        if (updated?.model !== undefined) session.model = updated.model
        if (updated?.effort !== undefined) session.effort = updated.effort
        if (updated?.mode !== undefined) {
          if (session.mode !== updated.mode) {
            session.mode = updated.mode
            notifyUpdate(session.id, { sessionUpdate: "current_mode_update", currentModeId: session.mode })
          }
        }
      } catch (err) {
        return fail(id, -32602, err?.message ?? err)
      }
      reply(id, {})
      notifyUpdate(session.id, { sessionUpdate: "config_option_update", configOptions: session.configOptions })
      return
    }

    if (method === "session/set_model") {
      const session = sessions.get(params.sessionId)
      if (!session) return fail(id, -32602, `Unknown session: ${params.sessionId}`)
      try {
        const updated = await driver.setModel?.({
          sessionId: session.id,
          session,
          modelId: params.modelId,
        })
        if (updated?.configOptions) session.configOptions = updated.configOptions
        if (updated?.model !== undefined) session.model = updated.model
      } catch (err) {
        return fail(id, -32602, err?.message ?? err)
      }
      reply(id, {})
      notifyUpdate(session.id, { sessionUpdate: "config_option_update", configOptions: session.configOptions })
      return
    }

    if (method === "session/set_mode") {
      const session = sessions.get(params.sessionId)
      if (!session) return fail(id, -32602, `Unknown session: ${params.sessionId}`)
      try {
        const updated = await driver.setMode?.({
          sessionId: session.id,
          session,
          modeId: params.modeId,
        })
        if (updated?.configOptions) session.configOptions = updated.configOptions
        if (updated?.mode !== undefined && updated.mode !== session.mode) {
          session.mode = updated.mode
          notifyUpdate(session.id, { sessionUpdate: "current_mode_update", currentModeId: session.mode })
        }
      } catch (err) {
        return fail(id, -32602, err?.message ?? err)
      }
      return reply(id, {})
    }

    if (method === "session/prompt") {
      const session = sessions.get(params.sessionId)
      if (!session) return fail(id, -32602, `Unknown session: ${params.sessionId}`)
      let rawPrompt
      try {
        rawPrompt = extractPromptText(params.prompt)
      } catch (err) {
        return fail(id, -32602, err.message)
      }
      const task = tasks.create({
        sessionId: session.id,
        cwd: session.cwd,
        model: session.model,
        effort: session.effort,
      })
      const controller = new AbortController()
      const activeEntry = { task, controller }
      session.active.add(activeEntry)
      const delivery = createResultDelivery(session.id)

      const work = session.chain.then(() => {
        const taskCtx = detectMulticaTaskContext(session.cwd)
        const scopeKey = taskCtx?.mode === "chat"
          ? `${taskCtx.agentId || driver.name}:chat:${taskCtx.chatSessionId}`
          : taskCtx?.mode === "issue"
            ? `${taskCtx.agentId || driver.name}:issue:${taskCtx.issueId}`
            : ""
        return runSerializedByScope(scopeKey, controller.signal, () =>
          tasks.run(task, controller.signal, async () => {
            let issueCtx = null
            let effectivePrompt = rawPrompt
            // ① ledger + preflight, before anything is assembled.
            const plan = await planContextDelta({ taskCtx, scopeKey, cwd: session.cwd })
          // ② prepare, with the ledger injected only when the switch is on.
          if (issueBridge) {
            issueCtx = await issueBridge.prepare({
              cwd: session.cwd,
              rawPrompt,
              driverName: driver.name,
              ...(plan.active ? { deltaContext: plan.deltaContext } : {}),
            })
          }
          const fullPrompt = issueCtx?.fullPrompt || issueCtx?.prompt || ""
          // What the bridge did with the skills of a delta turn: which bodies
          // were written next to the attached folder and which fell back to
          // inline text, with the reason. Without it a silent fallback is only
          // visible by re-reading the prepare() result.
          if (plan.active && issueCtx?.skillInjection) {
            const injected = issueCtx.skillInjection
            const written = (injected.materialized ?? []).map((m) => m.name).join(",") || "(none)"
            const fellBack = (injected.inlineFallbacks ?? []).map((f) => `${f.name}:${f.reason}`).join(",") || "(none)"
            log(`skill-injection scope=${scopeKey} mode=${injected.mode ?? "(unknown)"} materialized=${written} fallbacks=${fellBack}`)
          }
          let turnMode = "full"
          let turnReason = plan.reason
          if (issueCtx?.prompt) {
            if (plan.active && !plan.sendFull && issueCtx.contextMode === "delta") {
              turnMode = "delta"
              turnReason = issueCtx.contextReason || plan.reason
              effectivePrompt = issueCtx.prompt
            } else {
              // A full turn sends the baseline assembly, byte for byte: a
              // forced re-anchor and a bridge-side fallback both land here.
              effectivePrompt = plan.active ? (fullPrompt || issueCtx.prompt) : issueCtx.prompt
              if (plan.active && !plan.sendFull) turnReason = issueCtx.contextReason || plan.reason
            }
          } else if (sanitizeMulticaCli) {
            effectivePrompt = sanitizeDesktopPrompt(rawPrompt)
          }
          log(`task start id=${task.id} driver=${driver.name} session=${session.id} mode=${issueCtx?.isIssue ? "issue" : "direct"} scope=${scopeKey || "(none)"} cwd=${session.cwd || "(none)"} model=${session.model}`)
          // ③ a delta turn is held back until the conversation is verified; a
          // full turn streams as it always did.
          const buffered = []
          const chunkSink = turnMode === "delta"
            ? (chunk) => { buffered.push(chunk) }
            : (chunk) => delivery.onChunk(chunk)
          const runTurn = (prompt, onChunk) =>
            runWithTimeoutAndRecovery({
              timeoutMs,
              signal: controller.signal,
              onTimeout: () => driver.cancel?.({ sessionId: session.id, session, taskId: task.id }),
              execute: (turnSignal) =>
                driver.runTurn({
                  taskId: task.id,
                  sessionId: session.id,
                  session,
                  prompt,
                  cwd: session.cwd,
                  scopeKey,
                  projectPaths: issueCtx?.projectPaths ?? [],
                  signal: turnSignal,
                  onChunk,
                  // The previous fingerprint only means "same conversation,
                  // same repo, already described". A full or re-anchoring turn
                  // runs in a conversation that may never have seen the
                  // snapshot, so it must always carry the full one.
                  ...(turnMode === "delta" && plan.priorGitSnapshot ? { priorGitSnapshot: plan.priorGitSnapshot } : {}),
                }),
            })
          const wasCancelled = (result) => result?.stopReason === "cancelled" || controller.signal.aborted
          let outcome = await runTurn(effectivePrompt, chunkSink)
          if (wasCancelled(outcome)) {
            log(`task cancelled id=${task.id}`)
            return { stopReason: "cancelled", finalText: "" }
          }
          // ④ epoch check: the turn must have run in the conversation the
          // ledger describes, otherwise nothing it produced may be shown or
          // delivered.
          if (turnMode === "delta") {
            const returnedId = String(outcome?.conversationId ?? "").trim()
            if (!returnedId || returnedId !== plan.expectedConversationId) {
              log(`context-delta dirty turn id=${task.id} scope=${scopeKey} expected=${plan.expectedConversationId || "(none)"} got=${returnedId || "(none)"}`)
              buffered.length = 0
              turnMode = "reanchor"
              turnReason = returnedId ? "dirty-epoch" : "dirty-no-epoch"
              effectivePrompt = fullPrompt || effectivePrompt
              // Exactly one bounded rebuild, streaming, with the full prompt.
              outcome = await runTurn(effectivePrompt, (chunk) => delivery.onChunk(chunk))
              if (wasCancelled(outcome)) {
                log(`task cancelled id=${task.id}`)
                return { stopReason: "cancelled", finalText: "" }
              }
            } else {
              for (const chunk of buffered) delivery.onChunk(chunk)
              buffered.length = 0
            }
          }
          const delivered = delivery.finalize(outcome?.finalText ?? outcome?.text ?? "")
          if (plan.active) {
            const reused = turnMode === "delta" ? countReusedEntries(plan.prior, issueCtx?.contextManifest) : 0
            log(`context-delta scope=${scopeKey} mode=${turnMode} reason=${turnReason || "(none)"} sent=${effectivePrompt.length} full=${(fullPrompt || effectivePrompt).length} reused=${reused}`)
            // Record a Doubao context-usage drop before deliver() so a transient
            // delivery failure never loses the force-full mark.
            if (isDoubaoUsageDrop({ outcome, turnMode, plan })) {
              markForceFull(scopeKey, "usage-drop")
            }
          }
          if (issueCtx?.isIssue && delivered.text) {
            if (controller.signal.aborted) {
              log(`task cancelled before deliver id=${task.id}`)
              return { stopReason: "cancelled", finalText: "" }
            }
            log(`delivering issue comment issue=${issueCtx.issueId} parent=${issueCtx.parentCommentId || "(top-level)"}`)
            await issueBridge.deliver({
              issueId: issueCtx.issueId,
              parentCommentId: issueCtx.parentCommentId,
              answer: delivered.text,
              cwd: session.cwd,
              taskId: task.id,
              failedDelegatedAgent: issueCtx.failedDelegatedAgent || "",
              signal: controller.signal,
            })
            // ⑤ the ledger is written only after the answer was delivered.
            if (plan.active) {
              commitTurnLedger({ scopeKey, issueCtx, outcome, turnMode, plan })
            }
          }
          log(`task done id=${task.id} stop=end_turn bytes=${delivered.text.length}`)
          return { stopReason: "end_turn", finalText: delivered.text }
          }),
        )
      })
      session.chain = work.catch(() => {})

      try {
        const result = await work
        return reply(id, result)
      } catch (err) {
        if (controller.signal.aborted && err?.code !== "task_timeout") {
          return reply(id, { stopReason: "cancelled", finalText: "" })
        }
        log(`task error id=${task.id} code=${err?.code || "error"} message=${err?.message ?? err}`)
        return fail(id, -32000, err?.message ?? err)
      } finally {
        session.active.delete(activeEntry)
      }
    }

    if (method === "session/cancel") {
      cancelSession(params.sessionId)
      if (id !== undefined) reply(id, {})
      return
    }

    if (method === "session/load") {
      return reply(id, {})
    }

    if (method === "session/close") {
      const session = sessions.get(params.sessionId)
      if (!session) return reply(id, {})
      if (session.active.size > 0) {
        return fail(id, -32600, "Cannot close a session while a task is active.")
      }
      sessions.delete(params.sessionId)
      await driver.closeSession?.({ sessionId: session.id, session }).catch(() => {})
      return reply(id, {})
    }

    if (id !== undefined) {
      return fail(id, -32601, `Unsupported ACP method: ${method}`)
    }
  }

  async function shutdown() {
    for (const sessionId of sessions.keys()) cancelSession(sessionId)
    await Promise.allSettled([...sessions.values()].map((s) => s.chain))
    await driver.close?.().catch(() => {})
  }

  return {
    handleMessage,
    sessions,
    tasks,
    files,
    cancelSession,
    shutdown,
  }
}
