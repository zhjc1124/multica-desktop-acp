#!/usr/bin/env node
import path from "node:path"
import { fileURLToPath } from "node:url"
import { runDoubaoTextTurn, resolveTextModeOptions, formatTextOutput } from "../src/doubao-harness.mjs"
import { parseChannel } from "../src/channel.mjs"

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

const VALUE_FLAGS = {
  "--acp-cmd": "acpCmd",
  "--prompt": "prompt",
  "--allowed-root": "allowedRoots",
  "--mode": "mode",
  "--project": "project",
  "--cwd": "cwd",
  "--permit": "permit",
  "--confirm": "confirm",
  "--model": "model",
  "--effort": "effort",
  "--workspace-info": "workspaceInfo",
  "--work-id": "workId",
  "--on-resume-missing": "onResumeMissing",
  "--output": "output",
  "--concurrency": "concurrency",
  "--channel": "channel",
}

const MODES = ["local", "cloud"]
const PERMITS = ["full", "auto", "ask"]
const CONFIRMS = ["allow", "fail", "manual"]
const ON_RESUME = ["fail", "recreate"]
const OUTPUTS = ["text", "json"]

function parseArgs(argv) {
  const options = { allowedRoots: [] }
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index]
    const name = VALUE_FLAGS[flag]
    if (!name || !argv[index + 1] || argv[index + 1].startsWith("--")) throw new Error(`Invalid argument: ${flag}`)
    if (name === "allowedRoots") options[name].push(argv[++index])
    else if (options[name] !== undefined) throw new Error(`Duplicate argument: ${flag}`)
    else options[name] = argv[++index]
  }
  options.acpCmd ??= path.join(repo, "bin", "doubao-acp.mjs")
  // 每个聊天／工作持有一份持久豆包对话：只用稳定的会话标识。MULTICA_TASK_ID
  // 是单次执行的 UUID，每次都变，不能当对话键。优先级：--work-id >
  // DOUBAO_WORK_ID > MULTICA_CHAT_ID > MULTICA_ISSUE_ID > OPENCODE_SESSION_ID
  // > 共享 "chat"。
  options.mode ??= "local"
  if (options.mode === "local") options.project ??= "multica"
  if (options.workId === undefined) {
    const raw = ["DOUBAO_WORK_ID", "MULTICA_CHAT_ID", "MULTICA_ISSUE_ID", "OPENCODE_SESSION_ID"]
      .map((key) => String(process.env[key] || ""))
      .find((value) => /[A-Za-z0-9]/.test(value)) || ""
    const clean = raw.replace(/[^A-Za-z0-9_-]/g, "").replace(/^[^A-Za-z0-9]+/, "").slice(0, 64)
    options.workId = clean || "chat"
    if (!clean) process.stderr.write("[doubao-harness] 未提供稳定 --work-id，回退为共享会话 \"chat\"；多聊天并发或隔离请显式传入 --work-id\n")
  }
  return options
}

function assertOneOf(flag, value, allowed) {
  if (value !== undefined && !allowed.includes(value)) throw new Error(`Invalid argument: ${flag} only accepts ${allowed.join("|")}, received ${value}`)
}

// --concurrency is an integer 1..4 (or unset, when the adapter applies
// DOUBAO_MAX_CONCURRENCY or its default). Anything else is refused here,
// before a child process starts.
function assertConcurrency(options) {
  if (options.concurrency === undefined) return
  const raw = options.concurrency
  if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 4) throw new Error(`Invalid argument: --concurrency must be an integer 1..4, received ${raw}`)
  options.concurrency = Number(raw)
}

// A cloud turn must never carry a local project or working directory. Rejecting
// here keeps the failure before any child process starts, with exit code 2.
function assertModeConflicts(options) {
  if (options.mode === "cloud" && (options.project !== undefined || options.cwd !== undefined)) {
    throw new Error("Invalid argument: --mode cloud cannot be combined with --project or --cwd")
  }
}

async function runTextMode(options) {
  assertOneOf("--output", options.output, OUTPUTS)
  const targets = resolveTextModeOptions(options)
  const result = await runDoubaoTextTurn({
    prompt: options.prompt,
    ...targets,
    workId: options.workId,
    permit: options.permit,
    confirm: options.confirm,
    model: options.model,
    effort: options.effort,
    onResumeMissing: options.onResumeMissing,
    concurrency: options.concurrency,
    channel: options.channel,
    acpCmd: options.acpCmd,
  })
  if ((options.output ?? "text") === "json") process.stdout.write(JSON.stringify({ ok: true, text: result.text, documents: result.documents }) + "\n")
  else process.stdout.write(formatTextOutput(result) + "\n")
}

try {
  const options = parseArgs(process.argv.slice(2))
  if (!options.prompt) throw new Error("Expected --prompt")
  assertOneOf("--mode", options.mode, MODES)
  assertOneOf("--permit", options.permit, PERMITS)
  assertOneOf("--confirm", options.confirm, CONFIRMS)
  assertOneOf("--on-resume-missing", options.onResumeMissing, ON_RESUME)
  assertConcurrency(options)
  assertModeConflicts(options)
  if (options.channel !== undefined || process.env.DOUBAO_ACP_CHANNEL !== undefined) {
    options.channel = parseChannel(options.channel)
  }
  await runTextMode(options)
} catch (cause) {
  process.stdout.write(JSON.stringify({ ok: false, code: cause.code ?? "doubao_harness_failed", message: cause.message }) + "\n")
  process.exitCode = cause.code === "doubao_empty_prompt" || /Invalid argument|Duplicate argument|Expected --prompt/.test(cause.message) ? 2 : 1
}
