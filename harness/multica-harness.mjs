import { createHash } from "node:crypto"
import { spawn } from "node:child_process"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

const TIMEOUT_MS = 30 * 60 * 1000

function error(message, code) {
  return Object.assign(new Error(message), { code })
}

export function runProviderAcp({ command, args = [], prompt, cwd, model, effort, spawnImpl = spawn, timeoutMs = TIMEOUT_MS }) {
  if (!command || typeof prompt !== "string" || !prompt.trim()) return Promise.reject(error("Provider command and non-empty prompt are required.", "provider_input_invalid"))
  return new Promise((resolve, reject) => {
    const child = spawnImpl(command, args, { cwd: cwd || process.cwd(), windowsHide: true, shell: false, stdio: ["pipe", "pipe", "pipe"] })
    const pending = new Map()
    let nextId = 1
    let sessionId
    let answer = ""
    let buffer = ""
    let stderr = ""
    let settled = false
    const timer = setTimeout(() => finish(error("Provider ACP timed out.", "provider_timeout")), timeoutMs)

    function finish(cause, result) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.stdin.end()
      if (cause) reject(cause)
      else resolve(result)
    }
    function request(method, params, continuation) {
      const id = nextId++
      pending.set(id, { method, continuation })
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
    }
    function sendPrompt(options, index = 0) {
      if (index === options.length) {
        request("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] })
        return
      }
      const [configId, value] = options[index]
      request("session/set_config_option", { sessionId, configId, value }, () => sendPrompt(options, index + 1))
    }
    function onMessage(message) {
      if (message.method === "session/update" && message.params?.sessionId === sessionId) {
        const update = message.params.update
        if (update?.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") answer += update.content.text
        return
      }
      const item = pending.get(message.id)
      if (!item) return
      pending.delete(message.id)
      if (message.error) return finish(error(message.error.message || `${item.method} failed.`, "provider_acp_error"))
      if (item.method === "initialize") request("session/new", cwd ? { cwd } : {})
      else if (item.method === "session/new") {
        sessionId = message.result?.sessionId
        if (!sessionId) return finish(error("Provider ACP did not return a session ID.", "provider_session_missing"))
        sendPrompt([["model", model], ["effort", effort]].filter(([, value]) => value && value !== "auto"))
      } else if (item.method === "session/set_config_option") item.continuation?.()
      else if (item.method === "session/prompt") {
        const text = typeof message.result?.finalText === "string" ? message.result.finalText : answer
        if (!text.trim()) finish(error("Provider ACP returned an empty answer.", "provider_empty_answer"))
        else finish(null, text.trim())
      }
    }

    child.stderr.on("data", (chunk) => { stderr += chunk.toString() })
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString()
      for (let index; (index = buffer.indexOf("\n")) >= 0;) {
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        try { if (line.trim()) onMessage(JSON.parse(line)) } catch (cause) {
          if (cause?.code) finish(cause)
        }
      }
    })
    child.on("error", (cause) => finish(cause))
    child.on("exit", (code) => {
      if (!settled) finish(error(`Provider ACP exited ${code}.${stderr ? ` ${stderr.trim()}` : ""}`, "provider_exited"))
    })
    request("initialize", { protocolVersion: 1, clientInfo: { name: "multica-desktop-harness", version: "0.1.0" } })
  })
}

function runCli(command, args, { input, cwd, spawnImpl = spawn } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawnImpl(command, args, { cwd: cwd || process.cwd(), windowsHide: true, shell: false, stdio: ["pipe", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk) => { stdout += chunk.toString() })
    child.stderr.on("data", (chunk) => { stderr += chunk.toString() })
    child.on("error", reject)
    child.on("exit", (code) => code === 0 ? resolve({ stdout, stderr }) : reject(error(`Multica CLI exited ${code}.${stderr ? ` ${stderr.trim()}` : ""}`, "multica_cli_failed")))
    child.stdin.end(input)
  })
}

function validateIssue(issue, answer) {
  if (!issue || typeof issue !== "object" || Array.isArray(issue)) throw error("Issue actions must be an object.", "issue_action_invalid")
  if (typeof issue.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(issue.id)) throw error("Issue action requires a valid issue ID.", "issue_id_invalid")
  if (issue.parent !== undefined && (typeof issue.parent !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(issue.parent))) throw error("Issue reply requires a valid parent comment ID.", "issue_parent_invalid")
  if (issue.comment !== undefined && (typeof issue.comment !== "string" || !issue.comment.trim())) throw error("Issue comment must be non-empty text.", "issue_comment_invalid")
  if (issue.commentFromAnswer !== undefined && typeof issue.commentFromAnswer !== "boolean") throw error("commentFromAnswer must be a boolean.", "issue_comment_invalid")
  if (issue.commentFromAnswer && !answer?.trim()) throw error("Provider answer is required for the issue comment.", "issue_comment_invalid")
  if (issue.status !== undefined && (typeof issue.status !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(issue.status))) throw error("Issue status is invalid.", "issue_status_invalid")
  if (issue.comment === undefined && !issue.commentFromAnswer && issue.status === undefined) throw error("Issue action must include a comment or status.", "issue_action_empty")
}

export async function applyMulticaActions(issue, { answer = "", command = process.env.MULTICA_CLI_PATH || "multica", run = runCli, cwd } = {}) {
  validateIssue(issue, answer)
  const comment = issue.commentFromAnswer ? answer.trim() : issue.comment
  if (comment !== undefined) {
    const key = createHash("sha256").update(`${issue.id}\n${issue.parent || ""}\n${comment}`).digest("hex")
    const args = ["issue", "comment", "add", issue.id]
    if (issue.parent) args.push("--parent", issue.parent)
    args.push("--content-stdin", "--idempotency-key", key)
    await run(command, args, { input: comment, cwd })
  }
  if (issue.status !== undefined) await run(command, ["issue", "status", issue.id, issue.status], { cwd })
}

export async function runWorkflow(request, { providerRunner = runProviderAcp, cliRunner = runCli } = {}) {
  if (!request || typeof request !== "object" || Array.isArray(request)) throw error("Workflow request must be an object.", "workflow_invalid")
  const { provider, prompt, cwd, model, effort, issue } = request
  if (!provider || typeof provider.command !== "string" || !Array.isArray(provider.args ?? [])) throw error("Workflow request must include a provider command and argument list.", "provider_invalid")
  const answer = await providerRunner({ command: provider.command, args: provider.args ?? [], prompt, cwd, model, effort })
  if (issue) await applyMulticaActions(issue, { answer, command: request.multicaCommand, run: cliRunner, cwd })
  return { answer, issueActionsApplied: Boolean(issue) }
}

async function main() {
  const requestPath = process.argv[2]
  if (!requestPath) throw error("Usage: node harness/multica-harness.mjs <workflow.json>", "usage")
  const request = JSON.parse(await readFile(path.resolve(requestPath), "utf8"))
  process.stdout.write(`${JSON.stringify({ ok: true, ...await runWorkflow(request) })}\n`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(new URL(import.meta.url))) {
  main().catch((cause) => {
    process.stderr.write(`${JSON.stringify({ ok: false, code: cause.code || "harness_failed", message: cause.message })}\n`)
    process.exitCode = 1
  })
}
