// Minimal ACP (Agent Client Protocol v1) agent core — no dependencies.
// Transport: newline-delimited JSON-RPC 2.0 over stdio (ACP stdio transport).
// Implemented: initialize, authenticate, session/new (configOptions: model /
// effort / permit), session/prompt, session/cancel, session/set_config_option,
// tolerant no-ops for session/set_mode & session/set_model.
//
// runTurn(text, {signal, onUpdate, model, effort, permit, cwd, priorGitSnapshot})
// -> {text, reasoning, conversationId?, conversationMapFile?, contextUsage?,
// gitSnapshot?}; onUpdate receives CUMULATIVE text/reasoning, turned into ACP
// session/update chunks here. Doubao can rewrite already-streamed text; when
// the cumulative text stops being a prefix extension, deltas pause and the
// final reply is sent whole (marked as rewritten) so nothing is lost. The
// optional fields a turn reports (which conversation it ran in, the file that
// records it, how large its prompt was) travel with the result unchanged.

import { CONFIRM_POLICIES, PERMIT_RANK } from "./confirm.mjs"

export const PROTOCOL_VERSION = 1
export const MODE_PRESETS = Object.freeze({
  ask: Object.freeze({ permit: "ask", confirmPolicy: "allow" }),
  auto: Object.freeze({ permit: "auto", confirmPolicy: "allow" }),
  supervised: Object.freeze({ permit: "auto", confirmPolicy: "manual" }),
  full_unattended: Object.freeze({ permit: "full", confirmPolicy: "allow" }),
})

const ROLE = "[ROLE:"
function stripPrefix(text, final) {
  let end = 0
  while (true) {
    const start = end + (text.slice(end).match(/^\s*/u)?.[0].length ?? 0)
    const tail = text.slice(start)
    if (!tail) return final ? (end ? "" : text) : ""
    if (!tail.startsWith(ROLE)) return !final && ROLE.startsWith(tail) ? "" : text.slice(end)
    const close = tail.indexOf("]", ROLE.length)
    if (close === -1) return !final && tail.length <= ROLE.length + 64 && !/[\r\n]/.test(tail) ? "" : text.slice(end)
    const value = tail.slice(ROLE.length, close)
    if (!value.length || value.length > 64 || /[\r\n]/.test(value)) return text.slice(end)
    end = start + close + 1
  }
}

export const stripRolePrefix = (text) => stripPrefix(String(text ?? ""), true)
export const createRolePrefixStripper = () => (cumulative) => stripPrefix(String(cumulative ?? ""), false)

// The hard ceiling on turns running at once in one agent: more pages than
// this and the client's memory and the account's limits are at risk.
export const MAX_CONCURRENT_TURNS = 4

const aborted = (signal) => signal.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" })

export function createAcpAgent({
  runTurn,
  send,
  log = () => {},
  info = { name: "doubao-acp", version: "0.0.0" },
  models = [], // [{ value, name }] 可选模型（豆包的模型）
  defaultModel = "auto",
  defaultEffort = "auto", // auto=模型默认，或 low|medium|high|xhigh|max
  defaultPermit = "auto", // auto|ask|full（豆包自己的权限下拉）
  defaultConfirm = "allow",
  // 同时在跑的 turn 数上限（1..4）：不同会话的 turn 最多这么多个并行，同一会话
  // 内的 turn 永远按 FIFO 串行。默认 1 = 全部串行。
  maxConcurrentTurns = 1,
}) {
  if (!Number.isInteger(maxConcurrentTurns) || maxConcurrentTurns < 1 || maxConcurrentTurns > MAX_CONCURRENT_TURNS) {
    throw new RangeError(`maxConcurrentTurns must be an integer 1..${MAX_CONCURRENT_TURNS}`)
  }
  const sessions = new Map()

  // 并发槽位：轮到执行的 turn 先取一个槽位，跑完归还；槽位满时排队，排队中
  // 也能被 session/cancel 取消（等待者直接以 abort 失败，不再执行）。
  // used 只数「真正持有槽位」的 turn：满槽位入队的 waiter 不计入 used，
  // 它拿到的是 freeSlot 移交过来的槽位（used 不变）；取消出队只清理
  // waiter，也不动 used。否则每次排队都会让 used 永久 +1，最终死锁。
  let used = 0
  const waiters = []
  const takeSlot = (signal) => new Promise((resolve, reject) => {
    if (signal.aborted) return reject(aborted(signal))
    if (used < maxConcurrentTurns) {
      used += 1
      return resolve()
    }
    const waiter = { resolve, reject, signal }
    waiter.onAbort = () => {
      const at = waiters.indexOf(waiter)
      if (at >= 0) waiters.splice(at, 1)
      reject(aborted(signal))
    }
    signal.addEventListener("abort", waiter.onAbort, { once: true })
    waiters.push(waiter)
  })
  // 归还一个槽位：有排队者就把槽位移交给队首（used 保持不变），否则 used -1。
  const freeSlot = () => {
    const next = waiters.shift()
    if (next) {
      next.signal.removeEventListener("abort", next.onAbort)
      next.resolve()
      return
    }
    used = Math.max(0, used - 1)
  }

  const EFFORT_VALUES = ["auto", "low", "medium", "high", "xhigh", "max"]
  const PERMIT_VALUES = ["auto", "ask", "full"]

  const optList = (() => {
    const list = (models || []).filter((m) => m && m.value)
    if (!list.some((m) => m.value === defaultModel)) list.unshift({ value: defaultModel, name: defaultModel })
    return list
  })()

  const option = (id, name, category, current, values) => ({
    id,
    name,
    category,
    type: "select",
    currentValue: current,
    options: values.map(([value, label]) => ({ value, name: label })),
  })

  const modelOption = (current) => option("model", "Model", "model", current, optList.map((m) => [m.value, m.name || m.value]))
  const effortOption = (current) =>
    option(
      "effort",
      "Reasoning effort",
      "thought_level",
      current,
      EFFORT_VALUES.map((v) => [v, v === "auto" ? "默认" : v]),
    )
  const permitOption = (current) =>
    option(
      "permit",
      "Doubao permission",
      "other",
      current,
      PERMIT_VALUES.map((v) => [v, v === "auto" ? "按需确认" : v === "ask" ? "始终询问" : "全部允许"]),
    )

  const configOptions = (session) => [
    modelOption(session.model), effortOption(session.effort), permitOption(session.permit),
    option("confirm", "Confirm card policy", "other", session.confirmPolicy, CONFIRM_POLICIES.map((policy) => [policy, policy])),
  ]
  const modeFor = (session) => Object.keys(MODE_PRESETS).find((mode) => {
    const preset = MODE_PRESETS[mode]
    return preset.permit === session.permit && preset.confirmPolicy === session.confirmPolicy
  }) ?? "custom"
  const modeOptions = Object.keys(MODE_PRESETS).concat("custom").map((id) => ({ id, name: id }))

  const notifyUpdate = (sessionId, update) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } })
  const result = (id, r) => id !== undefined && send({ jsonrpc: "2.0", id, result: r })
  const fail = (id, code, message) => id !== undefined && send({ jsonrpc: "2.0", id, error: { code, message } })
  const notifyConfig = (session, oldMode) => {
    if (oldMode !== session.mode) notifyUpdate(session.id, { sessionUpdate: "current_mode_update", currentModeId: session.mode })
    notifyUpdate(session.id, { sessionUpdate: "config_option_update", configOptions: configOptions(session) })
  }

  async function promptTurn(session, text, ac, workId = "", priorGitSnapshot) {
    session.abort = ac
    let lastText = ""
    let lastReason = ""
    const stripStreaming = createRolePrefixStripper()
    const cancelled = { stopReason: "cancelled", finalText: "" }
    // 双写状态： streamed 是否还是最终文本的前缀。豆包会改写已流出的文本；
    // 一旦不再前缀扩展就暂停增量，等最终结果整体补发（标注“已重写”）。
    let stuck = false
    const chunk = (prev, cur, kind) => {
      if (typeof cur === "string" && cur.startsWith(prev) && cur.length > prev.length) {
        notifyUpdate(session.id, { sessionUpdate: kind, content: { type: "text", text: cur.slice(prev.length) } })
        return cur
      }
      return prev
    }
    const onUpdate = (u) => {
      if (stuck || ac.signal.aborted) return // 前缀已断，等最终全文
      const clean = stripStreaming(u?.text)
      const t = chunk(lastText, clean, "agent_message_chunk")
      const r = chunk(lastReason, u?.reasoning ?? "", "agent_thought_chunk")
      if (clean && t === lastText && !clean.startsWith(lastText)) stuck = true
      if (u?.reasoning && r === lastReason && !String(u.reasoning).startsWith(lastReason)) stuck = true
      lastText = t
      lastReason = r
    }
    const catchUp = (finalText, finalReason) => {
      lastText = chunk(lastText, finalText, "agent_message_chunk")
      lastReason = chunk(lastReason, finalReason, "agent_thought_chunk")
      // 最终文本不再是已流出内容的前缀扩展：把全文补发，内容不丢。
      if (finalText && !String(finalText).startsWith(lastText)) {
        notifyUpdate(session.id, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: (lastText ? "\n[豆包重写了回复，以下为完整内容]\n" : "") + finalText },
        })
        lastText = finalText
      }
      if (finalReason && !String(finalReason).startsWith(lastReason)) {
        notifyUpdate(session.id, {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: (lastReason ? "\n[思考已重写]\n" : "") + finalReason },
        })
        lastReason = finalReason
      }
    }
    const started = Date.now()
    try {
      if (ac.signal.aborted) return cancelled
      log(`turn start: session=${session.id} model=${session.model} effort=${session.effort} permit=${session.permit}`)
      const final = await runTurn(text, {
        signal: ac.signal,
        onUpdate,
        model: session.model,
        effort: session.effort,
        permit: session.permit,
        confirmPolicy: session.confirmPolicy,
        cwd: session.cwd,
        sessionId: session.id,
        workId,
        ...(priorGitSnapshot !== undefined ? { priorGitSnapshot } : {}),
      })
      if (ac.signal.aborted) return cancelled
      const finalText = stripRolePrefix(final?.text)
      catchUp(finalText, final?.reasoning ?? "")
      log(`turn done: session=${session.id} ${((Date.now() - started) / 1000).toFixed(1)}s stop=end_turn`)
      // 这一轮跑在哪个对话里、提示词有多大：原样随结果回传（没有就不带键）。
      const turnResult = { stopReason: "end_turn", finalText }
      for (const key of ["conversationId", "conversationMapFile", "contextUsage", "gitSnapshot"]) {
        if (final?.[key] !== undefined) turnResult[key] = final[key]
      }
      return turnResult
    } catch (e) {
      if (ac.signal.aborted || e?.name === "AbortError") {
        log(`turn cancelled: session=${session.id} ${((Date.now() - started) / 1000).toFixed(1)}s`)
        return cancelled
      }
      log(`turn error: session=${session.id} ${((Date.now() - started) / 1000).toFixed(1)}s ${String(e?.message ?? e)}`)
      // 文本块让队长/人在对话里看到原因；再向上抛，让 session/prompt 以
      // JSON-RPC error 应答 → Multica 才会把 run 标记为"失败"（而不是成功）。
      notifyUpdate(session.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `\n[豆包出错] ${String(e?.message ?? e)}` } })
      throw e
    } finally {
      if (session.abort === ac) session.abort = null
    }
  }

  // cancel 中止该会话正在跑和排队中的全部 turn；其他会话不受影响。
  const MAX_SESSIONS = 200
  const evictIdleSessions = () => {
    if (sessions.size <= MAX_SESSIONS) return
    for (const [sid, s] of sessions) {
      if (sessions.size <= MAX_SESSIONS) break
      if (s.turns.size === 0) sessions.delete(sid)
    }
  }

  const cancel = (sessionId) => {
    const session = sessions.get(sessionId)
    if (!session) return false
    for (const ac of [...session.turns]) ac.abort()
    return true
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== "object") return
    const m = msg.method
    if (!m) return
    if (m === "initialize") {
      return result(msg.id, {
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: { loadSession: false, promptCapabilities: { image: false, audio: false, embeddedContext: false } },
        agentInfo: info,
      })
    }
    if (m === "authenticate") return result(msg.id, {})
    if (m === "session/new") {
      evictIdleSessions()
      const sessionId = "sess_" + Math.random().toString(36).slice(2, 12)
      const session = {
        id: sessionId,
        abort: null,
        chain: Promise.resolve(), // 本会话的 turn 按 FIFO 串在这条链上
        turns: new Set(), // 本会话正在跑和排队中的 AbortController
        model: defaultModel,
        effort: EFFORT_VALUES.includes(defaultEffort) ? defaultEffort : "auto",
        permit: PERMIT_VALUES.includes(defaultPermit) ? defaultPermit : "auto",
        confirmPolicy: CONFIRM_POLICIES.includes(defaultConfirm) ? defaultConfirm : "allow",
        cwd: msg.params?.cwd || "",
      }
      session.mode = modeFor(session)
      sessions.set(sessionId, session)
      return result(msg.id, { sessionId, configOptions: configOptions(session), modes: { currentModeId: session.mode, availableModes: modeOptions } })
    }
    if (m === "session/set_config_option") {
      const p = msg.params || {}
      const session = sessions.get(p.sessionId)
      if (!session) return fail(msg.id, -32602, "unknown session: " + p.sessionId)
      const oldMode = session.mode
      const apply = (id, values) => {
        if (p.configId === id && typeof p.value === "string" && values.includes(p.value)) session[id] = p.value
      }
      apply("model", optList.map((x) => x.value))
      apply("effort", EFFORT_VALUES)
      apply("permit", PERMIT_VALUES)
      if (p.configId === "confirm" && CONFIRM_POLICIES.includes(p.value)) session.confirmPolicy = p.value
      session.mode = modeFor(session)
      notifyConfig(session, oldMode)
      return result(msg.id, {})
    }
    if (m === "session/set_mode") {
      const { sessionId, modeId } = msg.params ?? {}
      const session = sessions.get(sessionId)
      if (!session || !Object.hasOwn(MODE_PRESETS, modeId)) return fail(msg.id, -32602, "unknown session or mode")
      const oldMode = session.mode
      const preset = MODE_PRESETS[modeId]
      if (modeId === "auto" && PERMIT_RANK[session.permit] < PERMIT_RANK[preset.permit]) {
        session.confirmPolicy = preset.confirmPolicy
      } else {
        Object.assign(session, preset)
      }
      session.mode = modeFor(session)
      notifyConfig(session, oldMode)
      return result(msg.id, {})
    }
    if (m === "session/set_model") {
      const p = msg.params || {}
      const session = sessions.get(p.sessionId)
      if (session && typeof p.modelId === "string") session.model = p.modelId
      return result(msg.id, {})
    }
    if (m === "session/prompt") {
      const p = msg.params || {}
      const session = sessions.get(p.sessionId)
      if (!session) return fail(msg.id, -32602, "unknown session: " + p.sessionId)
      const text = (Array.isArray(p.prompt) ? p.prompt : [])
        .map((b) => (b && b.type === "text" ? b.text : b && b.type ? `[${b.type} omitted]` : ""))
        .join("")
      const turnWorkId = typeof p.workId === "string" ? p.workId.trim() : ""
      // 可选：调用方上一轮记下的仓库快照（只透传给 runTurn，本层不做指纹）。
      const priorGitSnapshot = p.priorGitSnapshot
      // AbortController 在入队时创建：排队中的 turn 也能被 cancel 掉
      // （此前 controller 在轮到它时才创建，cancel 会落空、任务照跑）。
      const ac = new AbortController()
      session.abort = ac
      session.turns.add(ac)
      // 同一会话串行（session.chain）；跨会话最多 maxConcurrentTurns 个并行：
      // 轮到本 turn 时才取槽位，取不到就排队，排队中仍可被取消。
      const run = session.chain.then(async () => {
        await takeSlot(ac.signal)
        try {
          return await promptTurn(session, text, ac, turnWorkId, priorGitSnapshot)
        } finally {
          freeSlot()
        }
      })
      session.chain = run.catch(() => {})
      try {
        return result(msg.id, await run)
      } catch (e) {
        // 等槽位时被取消：不进 runTurn，直接以 cancelled 应答
        if (ac.signal.aborted) return result(msg.id, { stopReason: "cancelled", finalText: "" })
        // turn 失败 → JSON-RPC error 应答，Multica 会把这次 run 标记为失败
        return fail(msg.id, -32000, "豆包任务失败: " + String(e?.message ?? e))
      } finally {
        session.turns.delete(ac)
      }
    }
    if (m === "session/cancel") {
      cancel(msg.params?.sessionId)
      return
    }
    if (m === "session/close") {
      const sid = msg.params?.sessionId
      if (sid && sessions.has(sid)) {
        cancel(sid)
        sessions.delete(sid)
      }
      if (msg.id !== undefined) return result(msg.id, {})
      return
    }
    if (m === "session/load") {
      evictIdleSessions()
      return result(msg.id, {})
    }
    if (msg.id !== undefined) fail(msg.id, -32601, "method not found: " + m)
  }

  // idle resolves once every session's chain has settled — no turn running
  // or queued anywhere — for a graceful shutdown that lets each run's finally
  // STOP its task.
  const idle = () => Promise.allSettled([...sessions.values()].map((session) => session.chain))

  return { handleMessage, sessions, models: optList, defaultModel, idle, cancel, maxConcurrentTurns }
}
