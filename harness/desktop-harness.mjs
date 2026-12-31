import path from "node:path"
import fs from "node:fs"
import { randomUUID } from "node:crypto"
import { detectMulticaTaskContext } from "../adapters/multica/bridge.mjs"
import { sanitizeDesktopPrompt, scrubMulticaEnv } from "../adapters/multica/sanitize.mjs"

export { sanitizeDesktopPrompt, scrubMulticaEnv }

export const PROTOCOL_VERSION = 1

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

  return {
    create({ sessionId, cwd, model, effort }) {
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

      const work = session.chain.then(() =>
        tasks.run(task, controller.signal, async () => {
          let issueCtx = null
          let effectivePrompt = rawPrompt
          const taskCtx = detectMulticaTaskContext(session.cwd)
          const scopeKey = taskCtx?.mode === "chat"
            ? `${taskCtx.agentId || driver.name}:chat:${taskCtx.chatSessionId}`
            : taskCtx?.mode === "issue"
              ? `${taskCtx.agentId || driver.name}:issue:${taskCtx.issueId}`
              : ""
          if (issueBridge) {
            issueCtx = await issueBridge.prepare({ cwd: session.cwd, rawPrompt, driverName: driver.name })
          }
          if (issueCtx?.prompt) {
            effectivePrompt = issueCtx.prompt
          } else if (sanitizeMulticaCli) {
            effectivePrompt = sanitizeDesktopPrompt(rawPrompt)
          }
          log(`task start id=${task.id} driver=${driver.name} session=${session.id} mode=${issueCtx?.isIssue ? "issue" : "direct"} scope=${scopeKey || "(none)"} cwd=${session.cwd || "(none)"} model=${session.model}`)
          const outcome = await runWithTimeoutAndRecovery({
            timeoutMs,
            signal: controller.signal,
            onTimeout: () => driver.cancel?.({ sessionId: session.id, session, taskId: task.id }),
            execute: (turnSignal) =>
              driver.runTurn({
                taskId: task.id,
                sessionId: session.id,
                session,
                prompt: effectivePrompt,
                cwd: session.cwd,
                scopeKey,
                projectPaths: issueCtx?.projectPaths ?? [],
                signal: turnSignal,
                onChunk: (chunk) => delivery.onChunk(chunk),
              }),
          })
          if (outcome?.stopReason === "cancelled" || controller.signal.aborted) {
            log(`task cancelled id=${task.id}`)
            return { stopReason: "cancelled", finalText: "" }
          }
          const delivered = delivery.finalize(outcome?.finalText ?? outcome?.text ?? "")
          if (issueCtx?.isIssue && delivered.text) {
            log(`delivering issue comment issue=${issueCtx.issueId} parent=${issueCtx.parentCommentId || "(top-level)"}`)
            await issueBridge.deliver({
              issueId: issueCtx.issueId,
              parentCommentId: issueCtx.parentCommentId,
              answer: delivered.text,
              cwd: session.cwd,
              taskId: task.id,
              failedDelegatedAgent: issueCtx.failedDelegatedAgent || "",
            })
          }
          log(`task done id=${task.id} stop=end_turn bytes=${delivered.text.length}`)
          return { stopReason: "end_turn", finalText: delivered.text }
        }),
      )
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
