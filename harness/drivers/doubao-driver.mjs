import { spawn } from "node:child_process"
import readline from "node:readline"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { scrubMulticaEnv } from "../desktop-harness.mjs"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")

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
    child = spawnImpl(command, [entry, ...args], {
      cwd: REPO_ROOT,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
    })
    rpc = createJsonRpcClient({ child, log })
    return rpc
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
        })
      }
      return initPromise
    },
    async createSession({ cwd }) {
      await this.initialize()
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
    async runTurn({ sessionId, prompt, scopeKey, signal, onChunk }) {
      await this.initialize()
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
        })
        return {
          stopReason: res?.stopReason ?? "end_turn",
          finalText: typeof res?.finalText === "string" ? res.finalText : "",
        }
      } finally {
        signal?.removeEventListener("abort", onAbort)
        rpc?.setUpdateListener(sessionId, null)
      }
    },
    async cancel({ sessionId }) {
      if (rpc && sessionId) {
        rpc.notify("session/cancel", { sessionId })
      }
    },
    async close() {
      if (rpc) {
        const current = rpc
        rpc = null
        await current.close()
      }
    },
  }
}
