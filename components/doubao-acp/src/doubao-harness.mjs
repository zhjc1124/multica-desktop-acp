import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { spawn } from "node:child_process"
import { readVerifiedFile, BODY_LIMIT } from "./verified-file.mjs"
import { composeTextPrompt } from "./prompt-hygiene.mjs"

export const DEFAULT_CWD = path.join(os.homedir(), "Documents", "multica", "DoubaoWork")
export const DEFAULT_MODEL = "glm-5.4"
export const MAX_OUTPUT_FILES = 5

const OUTPUT_FILE_LINE = /^\s*OUTPUT_FILE:\s*(.+?)\s*$/

// Spawn the ACP adapter. Every flag is forwarded only when the caller
// explicitly supplies it, so an explicit `--confirm manual` replaces the
// default instead of being appended next to it.
export async function runAcpCommand(acpCmd, prompt, { cwd = process.cwd(), mode, project, adapterCwd, permit, confirm, model, effort, workId, scoped, onResumeMissing, concurrency, channel } = {}) {
  const args = [acpCmd]
  if (mode !== undefined) args.push("--mode", mode)
  if (project !== undefined) args.push("--project", project)
  if (adapterCwd !== undefined) args.push("--cwd", adapterCwd)
  if (permit !== undefined) args.push("--permit", permit)
  if (confirm !== undefined) args.push("--confirm", confirm)
  if (model !== undefined) args.push("--model", model)
  if (effort !== undefined) args.push("--effort", effort)
  if (workId) args.push("--work-id", workId)
  if (scoped) args.push("--exact-project-dir")
  if (onResumeMissing !== undefined) args.push("--on-resume-missing", onResumeMissing)
  if (concurrency !== undefined) args.push("--concurrency", concurrency)
  if (channel !== undefined) args.push("--channel", channel)
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd, shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] })
    let output = "", stderr = "", sessionId, sent = false, settled = false
    const send = (id, method, params = {}) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
    const finish = (cause, value) => { if (settled) return; settled = true; child.stdin.end(); cause ? reject(cause) : resolve(value) }
    child.stdout.on("data", (chunk) => {
      output += chunk
      for (let end; (end = output.indexOf("\n")) !== -1;) {
        const line = output.slice(0, end); output = output.slice(end + 1)
        let message
        try { message = JSON.parse(line) } catch { continue }
        if (message.id === 1 && message.error) finish(new Error(message.error.message))
        else if (message.id === 1 && message.result?.sessionId && !sent) {
          sessionId = message.result.sessionId; sent = true
          send(2, "session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] })
        } else if (message.id === 2) {
          if (message.error) finish(new Error(message.error.message))
          else finish(null, message.result?.finalText ?? "")
        }
      }
    })
    child.stderr.on("data", (chunk) => { stderr += chunk })
    child.on("error", (cause) => finish(cause))
    child.on("exit", (code) => { if (!settled) finish(new Error(`ACP exited ${code}: ${stderr}`)) })
    send(1, "session/new", mode === "cloud" ? {} : { cwd })
  })
}

// Resolve the Text Mode project/cwd and the default document verification root.
// Explicit non-default targets never trust an unrelated directory.
export function resolveTextModeOptions({ project, cwd, allowedRoots = [], workId, mode = project || cwd || workId ? "local" : "cloud" } = {}) {
  if (workId !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(workId)) throw new Error("Invalid argument: --work-id must be a work identifier such as DEMO-12, a chat id or a 36-character UUID")
  const roots = allowedRoots.map((root) => path.resolve(root))
  if (mode === "cloud") return { mode, project: undefined, cwd: undefined, allowedRoots: roots }
  if (workId) {
    const bases = roots.length ? roots : [cwd ? path.resolve(cwd) : DEFAULT_CWD]
    if (bases.length !== 1 || (cwd && path.resolve(cwd) !== bases[0])) throw new Error("Invalid argument: scoped work needs exactly one output base; --cwd and --allowed-root must agree")
    const workDir = path.join(bases[0], workId)
    return { mode, project, cwd: workDir, allowedRoots: [workDir], scoped: true }
  }
  const resolved = cwd && path.resolve(cwd)
  return { mode, project, cwd: resolved, allowedRoots: roots.length ? roots : resolved ? [resolved] : [] }
}

// Collect at most `max` distinct `OUTPUT_FILE: <path>` entries. Anything past
// the limit is surfaced instead of being dropped silently.
export function extractDocumentPaths(text, { max = MAX_OUTPUT_FILES } = {}) {
  const paths = []
  const overflow = []
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const match = line.match(OUTPUT_FILE_LINE)
    if (!match) continue
    const reportedPath = match[1].trim()
    if (paths.includes(reportedPath) || overflow.includes(reportedPath)) continue
    if (paths.length < max) paths.push(reportedPath)
    else overflow.push(reportedPath)
  }
  return { paths, overflow }
}

// Reply body = the final text with every `OUTPUT_FILE:` line removed.
export function stripOutputFileLines(text) {
  return String(text ?? "").split(/\r?\n/).filter((line) => !OUTPUT_FILE_LINE.test(line)).join("\n")
}

// Verify each reported document through the shared readVerifiedFile reader.
// Only the reported path and the byte count from that single read are exposed:
// the reader never returns a path, and no second realpath resolution is done
// here, so `reportedPath` stays a hint the outer layer must re-verify.
export function verifyDocumentPaths(paths, { allowedRoots = [], maxBytes = BODY_LIMIT, fsImpl = fs } = {}) {
  return paths.map((reportedPath) => {
    if (!allowedRoots.length) return { reportedPath, verified: false, code: "doubao_handoff_path_denied", message: "No allowed root configured" }
    try {
      const buf = readVerifiedFile(reportedPath, { cwd: allowedRoots[0], allowedRoots, maxBytes, fsImpl })
      return { reportedPath, verified: true, bytes: buf.length }
    } catch (cause) {
      return { reportedPath, verified: false, code: cause.code ?? "doubao_doc_verify_failed", message: cause.message }
    }
  })
}

export function formatTextOutput({ text, documents = [] }) {
  const lines = documents.map((doc) => doc.verified
    ? `- [verified] ${doc.reportedPath} (${doc.bytes} bytes)`
    : `- [unverified:${doc.code}] ${doc.reportedPath} (${doc.message})`)
  if (!lines.length) return text
  const block = `[OUTPUT_FILES]\n${lines.join("\n")}`
  return text ? `${text}\n\n${block}` : block
}

export function buildTextReply(finalText, { allowedRoots = [], maxBytes = BODY_LIMIT, fsImpl = fs } = {}) {
  const { paths, overflow } = extractDocumentPaths(finalText)
  const documents = verifyDocumentPaths(paths, { allowedRoots, maxBytes, fsImpl })
  for (const reportedPath of overflow) {
    documents.push({ reportedPath, verified: false, code: "doubao_handoff_too_many", message: `At most ${MAX_OUTPUT_FILES} OUTPUT_FILE entries are verified` })
  }
  const text = stripOutputFileLines(finalText).trim()
  if (!text && !documents.some((doc) => doc.verified)) throw Object.assign(new Error("No reply text and no verified document"), { code: "doubao_empty_reply" })
  return { text, documents }
}

// One plain-text turn: compose a cleaned prompt, run the adapter, and verify
// any `OUTPUT_FILE:` hints. Zero Multica CLI calls happen in this path.
export async function runDoubaoTextTurn(options) {
  const { prompt, mode = "local", project, cwd, allowedRoots = [], workId, scoped, permit = "full", confirm = "allow", model = DEFAULT_MODEL, effort, acpCmd, onResumeMissing, concurrency, channel, runner = runAcpCommand, fsImpl = fs } = options
  const composed = composeTextPrompt({ prompt, outputDir: mode === "local" ? allowedRoots[0] : undefined })
  if (scoped) {
    fs.mkdirSync(cwd, { recursive: true })
    const base = fs.realpathSync(path.dirname(cwd))
    if (path.relative(base, fs.realpathSync(cwd)) !== path.basename(cwd) || fs.lstatSync(cwd).isSymbolicLink()) throw new Error("Scoped output directory must not redirect outside its work folder")
  }
  const finalText = await runner(acpCmd, composed, { cwd: cwd ?? os.tmpdir(), mode, project, adapterCwd: cwd, permit, confirm, model, effort, ...(workId && { workId }), ...(scoped && { scoped }), ...(onResumeMissing && { onResumeMissing }), ...(concurrency !== undefined && { concurrency }), ...(channel !== undefined && { channel }) })
  return buildTextReply(finalText, { allowedRoots, fsImpl })
}
