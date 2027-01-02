import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import readline from "node:readline"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { scrubMulticaEnv } from "../desktop-harness.mjs"
import { conversationIdOf, TASK_URL } from "../../components/doubao-desktop-bridge/src/chat-url.mjs"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")

const DOUBAO_ERROR_RULES = [
  {
    kind: "quota",
    scope: "account",
    retryable: false,
    re: /点数不足|积分不足|额度已用完|额度不足|余额不足|套餐.{0,8}用完|订阅.{0,8}到期|insufficient.{0,12}(?:credit|quota|balance)|out of credits|quota exceeded|usage limit/i,
  },
  {
    kind: "rate_limit",
    scope: "model",
    retryable: true,
    re: /\b429\b|too many requests|rate[- ]?limit|请求过于频繁|频率限制|并发.{0,6}上限|模型.{0,8}(?:繁忙|限流|过载)|temporarily overloaded|try again later/i,
  },
  {
    kind: "auth",
    scope: "session",
    retryable: false,
    re: /doubao_signed_out|未登录|没有登录态|登录已过期|请先登录|\b401\b|unauthorized|login required|session expired|needs_login/i,
  },
  {
    kind: "busy",
    scope: "session",
    retryable: true,
    re: /原工作对话仍在运行|当前对话仍在运行/,
  },
  {
    kind: "disconnect",
    scope: "process",
    retryable: true,
    re: /exited with code|browser_unavailable|cdp_timeout|CDP 调用超时|DevTools connection (?:failed|closed)|ECONNREFUSED|connection refused|target closed|websocket.{0,12}closed|disconnected|unverified desktop|isolated_instance_unverified|did not open its debugging port|app_start_timeout|isolated_launch_failed|exited early/i,
  },
]

export function parseDoubaoErrorStatus(text) {
  const raw = String(text ?? "").trim()
  if (!raw) return null
  for (const rule of DOUBAO_ERROR_RULES) {
    if (rule.re.test(raw)) {
      return {
        kind: rule.kind,
        scope: rule.scope,
        retryable: rule.retryable,
        raw: raw.replace(/\s+/g, " ").slice(0, 180),
      }
    }
  }
  return null
}

export function formatDoubaoStatusTag(status) {
  if (!status) return ""
  return `[DOUBAO_STATUS kind=${status.kind} scope=${status.scope} retryable=${status.retryable} raw=${status.raw}]`
}

export function attachDoubaoStatusTag(err, log = () => {}) {
  const message = String(err?.message ?? err ?? "")
  if (message.includes("[DOUBAO_STATUS ")) return err instanceof Error ? err : new Error(message)
  const status = parseDoubaoErrorStatus(message)
  if (!status) return err instanceof Error ? err : new Error(message)
  const tag = formatDoubaoStatusTag(status)
  log(tag)
  const wrapped = new Error(`${message} ${tag}`, { cause: err })
  if (err && typeof err === "object" && "code" in err) wrapped.code = err.code
  return wrapped
}

function createJsonRpcClient({ child, log }) {
  let nextId = 1
  const pending = new Map()
  const updateListeners = new Map()
  const rl = readline.createInterface({ input: child.stdout })

  child.stderr.on("data", (chunk) => {
    const text = chunk.toString()
    for (const line of text.split(/\r?\n/)) {
      if (line.trim()) log(`[doubao-acp] ${line}`)
    }
  })

  rl.on("line", (line) => {
    if (!line.trim()) return
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    if (msg.method === "session/update") {
      const listener = updateListeners.get(msg.params?.sessionId)
      listener?.(msg.params?.update)
      return
    }
    const entry = pending.get(msg.id)
    if (!entry) return
    pending.delete(msg.id)
    if (msg.error) entry.reject(new Error(msg.error.message || `${entry.method} failed.`))
    else entry.resolve(msg.result)
  })

  function failAll(reason) {
    for (const entry of pending.values()) entry.reject(reason)
    pending.clear()
  }

  child.on("error", (err) => failAll(err))
  child.on("exit", (code) => failAll(new Error(`doubao-acp exited with code ${code}`)))

  return {
    request(method, params = {}) {
      const id = nextId++
      return new Promise((resolve, reject) => {
        pending.set(id, { method, resolve, reject })
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
      })
    },
    notify(method, params = {}) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`)
    },
    setUpdateListener(sessionId, fn) {
      if (fn) updateListeners.set(sessionId, fn)
      else updateListeners.delete(sessionId)
    },
    async close() {
      try { child.stdin.end() } catch {}
      await new Promise((resolve) => {
        if (child.exitCode !== null) return resolve()
        const timer = setTimeout(() => {
          try { child.kill() } catch {}
          resolve()
        }, 5000)
        timer.unref?.()
        child.once("exit", () => {
          clearTimeout(timer)
          resolve()
        })
      })
    },
  }
}

export function createDoubaoDriver({
  command = process.execPath,
  entry = path.join(REPO_ROOT, "components", "doubao-desktop-bridge", "bin", "doubao-acp.mjs"),
  args = [],
  desktopName = process.env.DOUBAO_ACP_DESKTOP || "MulticaDoubao",
  desktopHelper = process.env.DOUBAO_ACP_DESKTOP_HELPER || path.join(REPO_ROOT, "desktop_isolation", "win32.py"),
  python = process.env.DOUBAO_ACP_PYTHON || "py.exe",
  env = process.env,
  spawnImpl = spawn,
  log = () => {},
} = {}) {
  let child = null
  let rpc = null
  let initPromise = null
  let agentInfo = { name: "doubao-desktop-acp", version: "0.2.0" }

  function ensureStarted() {
    if (rpc) return rpc
    const childEnv = {
      ...scrubMulticaEnv(env),
      DOUBAO_ACP_DESKTOP: desktopName,
      DOUBAO_ACP_DESKTOP_HELPER: desktopHelper,
      DOUBAO_ACP_PYTHON: python,
    }
    const spawned = spawnImpl(command, [entry, ...args], {
      cwd: REPO_ROOT,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
    })
    child = spawned
    const client = createJsonRpcClient({ child: spawned, log })
    rpc = client
    const resetIfCurrent = () => {
      if (child === spawned) {
        child = null
        rpc = null
        initPromise = null
      }
    }
    spawned.once("exit", resetIfCurrent)
    spawned.once("error", resetIfCurrent)
    return client
  }

  return {
    name: "doubao",
    get agentInfo() {
      return agentInfo
    },
    async initialize(params = {}) {
      if (!initPromise) {
        const client = ensureStarted()
        initPromise = client.request("initialize", {
          protocolVersion: 1,
          clientInfo: params.clientInfo ?? { name: "multica-desktop-harness", version: "0.2.0" },
        }).then((res) => {
          if (res?.agentInfo?.version) {
            agentInfo = { name: res.agentInfo.name || "doubao-acp", version: res.agentInfo.version }
          }
          return res
        }).catch((err) => {
          initPromise = null
          throw attachDoubaoStatusTag(err, log)
        })
      }
      return initPromise
    },
    async createSession({ cwd }) {
      await this.initialize()
      try {
        const res = await rpc.request("session/new", cwd ? { cwd } : {})
        const modelOpt = (res.configOptions ?? []).find((o) => o.id === "model")
        const effortOpt = (res.configOptions ?? []).find((o) => o.id === "effort")
        return {
          sessionId: res.sessionId,
          model: modelOpt?.currentValue ?? "auto",
          effort: effortOpt?.currentValue ?? "auto",
          mode: res.modes?.currentModeId,
          modes: res.modes,
          configOptions: res.configOptions ?? [],
        }
      } catch (err) {
        throw attachDoubaoStatusTag(err, log)
      }
    },
    async setConfigOption({ sessionId, configId, value }) {
      await this.initialize()
      await rpc.request("session/set_config_option", { sessionId, configId, value })
      return {
        [configId === "effort" ? "effort" : configId === "model" ? "model" : configId]: value,
      }
    },
    async setModel({ sessionId, modelId }) {
      await this.initialize()
      await rpc.request("session/set_model", { sessionId, modelId })
      return { model: modelId }
    },
    async setMode({ sessionId, modeId }) {
      await this.initialize()
      await rpc.request("session/set_mode", { sessionId, modeId })
      return { mode: modeId }
    },
    // runTurn({ sessionId, prompt, scopeKey, signal, onChunk, priorGitSnapshot? })
    // -> { stopReason, finalText, conversationId?, conversationMapFile?,
    //      contextUsage?, gitSnapshot? }: whatever the agent reports about the
    //      conversation this turn ran in travels back unchanged.
    // priorGitSnapshot is passed through to the agent for interface parity; no
    // fingerprint is taken on this side.
    async runTurn({ sessionId, prompt, scopeKey, signal, onChunk, priorGitSnapshot }) {
      if (signal?.aborted) return { stopReason: "cancelled", finalText: "" }
      await this.initialize()
      if (signal?.aborted) return { stopReason: "cancelled", finalText: "" }
      const onAbort = () => {
        try { rpc?.notify("session/cancel", { sessionId }) } catch {}
      }
      signal?.addEventListener("abort", onAbort, { once: true })
      rpc.setUpdateListener(sessionId, (update) => {
        if (!update) return
        if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
          onChunk?.({ sessionUpdate: "agent_message_chunk", text: update.content.text })
        } else if (update.sessionUpdate === "agent_thought_chunk" && update.content?.type === "text") {
          onChunk?.({ sessionUpdate: "agent_thought_chunk", reasoning: update.content.text })
        }
      })
      try {
        const res = await rpc.request("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: prompt }],
          ...(scopeKey ? { workId: scopeKey } : {}),
          ...(priorGitSnapshot !== undefined ? { priorGitSnapshot } : {}),
        })
        const out = {
          stopReason: res?.stopReason ?? "end_turn",
          finalText: typeof res?.finalText === "string" ? res.finalText : "",
        }
        for (const key of ["conversationId", "conversationMapFile", "contextUsage", "gitSnapshot"]) {
          if (res?.[key] !== undefined) out[key] = res[key]
        }
        return out
      } catch (err) {
        throw attachDoubaoStatusTag(err, log)
      } finally {
        signal?.removeEventListener("abort", onAbort)
        rpc?.setUpdateListener(sessionId, null)
      }
    },
    // peekConversation reads which conversation a scope's last turn ran in,
    // without driving the app: the conversationId, or null when nothing is
    // known. Only the mapping file the previous turn reported is read (the
    // current JSON format or the older bare-URL file); a missing, unreadable or
    // broken file is null. scopeKey and cwd are not needed here.
    async peekConversation({ prior } = {}) {
      const file = prior?.conversationMapFile
      if (typeof file !== "string" || !file) return null
      let raw
      try { raw = readFileSync(file, "utf8") } catch { return null }
      try {
        const data = JSON.parse(raw)
        const fromUrl = conversationIdOf(data?.url)
        const fromId = /^\d+$/.test(String(data?.conversationId ?? "")) ? String(data.conversationId) : ""
        const id = fromUrl || fromId
        if (id) return id
      } catch {}
      const text = raw.trim()
      return TASK_URL.test(text) && conversationIdOf(text) ? conversationIdOf(text) : null
    },
    async cancel({ sessionId }) {
      if (rpc && sessionId) {
        rpc.notify("session/cancel", { sessionId })
      }
    },
    async close() {
      initPromise = null
      child = null
      if (rpc) {
        const current = rpc
        rpc = null
        await current.close()
      }
    },
  }
}
