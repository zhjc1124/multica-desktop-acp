#!/usr/bin/env node
// CLI for the Doubao Work replica. Mirrors the pieces of the upstream plugin a
// person actually needs from a terminal:
//
//   status            is the plugin's DoubaoWork window up and signed in?
//   models            the model table the plugin offers (from models.json / menu)
//   models --refresh  re-read Doubao's model menu (opens/uses the window)
//   ask "..."         run one prompt as one new 工作任务 and print the reply
//   serve             start the OpenAI-compatible server (default 127.0.0.1:8787)
//   quota             read the plan's allowance through the app's own page
//   checkin           press Doubao's daily 签到
//   login             open the app and wait until you are signed in
//
// Common options: --model <id|key|name>  --effort <low|medium|high|xhigh|max>
import path from "node:path"
import { fileURLToPath } from "node:url"
import { createPlugin } from "../src/index.mjs"
import { createServer } from "../src/server.mjs"
import { Doubao, choose, STATE, quotaOf } from "../src/doubao.mjs"
import { parseChannel } from "../src/channel.mjs"
import { readReleaseMeta } from "../src/release.mjs"
import { doctorState, doctorNewTask, doctorModelMenu, doctorModelList, doctorExitCode } from "../src/doctor.mjs"
import { askLocalProject } from "../src/local-project.mjs"
import { CONFIRM_POLICIES } from "../src/confirm.mjs"
import { stripMulticaCliInstructions } from "../src/prompt-hygiene.mjs"

const argv = process.argv.slice(2)
const opts = {}
const rest = []
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === "--model") opts.model = argv[++i]
  else if (a === "--effort" || a === "--reasoning-effort") opts.effort = argv[++i]
  else if (a === "--project") opts.project = argv[++i]
  else if (a === "--permit") opts.permit = argv[++i]
  else if (a === "--confirm") opts.confirm = argv[++i] ?? ""
  else if (a === "--channel") opts.channel = argv[++i]
  else if (a === "--strip-multica-cli") opts.stripCli = true
  else if (a === "--refresh") opts.refresh = true
  else if (a === "--port") opts.port = Number(argv[++i])
  else if (a === "--new") opts.new = true
  else rest.push(a)
}
const cmd = rest.shift() || "help"
if (Object.hasOwn(opts, "confirm") && !CONFIRM_POLICIES.includes(opts.confirm)) {
  process.stderr.write("--confirm 只接受 allow|fail|manual\n")
  process.exit(2)
}
let channel
try {
  if (Object.hasOwn(opts, "channel") && (opts.channel === undefined || String(opts.channel).startsWith("--"))) {
    throw new Error("Invalid argument: --channel must be prod|dev")
  }
  channel = parseChannel(opts.channel)
} catch (e) {
  process.stderr.write(`${e.message}\n`)
  process.exit(2)
}
if (opts.channel !== undefined) process.env.DOUBAO_ACP_CHANNEL = channel
const releaseMeta = readReleaseMeta(path.dirname(path.dirname(fileURLToPath(import.meta.url))))
const newDb = () => new Doubao({ channel })
const pickApp = () => choose(undefined, undefined, undefined, undefined, { channel })
const prepareText = (text) => opts.stripCli ? stripMulticaCliInstructions(text) : text

const printJSON = (v) => process.stdout.write(JSON.stringify(v, null, 2) + "\n")

async function status() {
  const db = newDb()
  const app = db.app
  const picked = pickApp()
  let port = 0
  try {
    port = app?.running ? await app.running() : 0
  } catch {}
  let state = null
  let page = null
  if (port) {
    try {
      page = await db.connect(AbortSignal.timeout(5000), { launch: false })
      state = await page.eval(STATE)
    } catch (e) {
      state = { error: String(e?.message ?? e) }
    }
  }
  printJSON({
    app: picked.app.name,
    binary: picked.binary,
    dataDir: picked.dataDir,
    port,
    running: !!port,
    signedIn: state?.signedIn ?? false,
    account: state?.name || "",
    chatPage: state?.url || "",
    input: state?.input ?? false,
    sends: state?.sends ?? 0,
    channel,
    release: releaseMeta?.releaseId ?? "dev",
    commit: releaseMeta?.commit ?? "",
    ...(state?.error ? { error: state.error } : {}),
  })
  try {
    page?.close?.()
  } catch {}
  await new Promise((r) => setTimeout(r, 100))
  process.exitCode = port ? 0 : 1
}

async function models() {
  const db = newDb()
  if (opts.refresh) {
    try {
      await db.discover({ signal: AbortSignal.timeout(180000) })
    } catch (e) {
      process.stderr.write(`刷新模型列表失败：${e?.message ?? e}\n`)
    }
  }
  const table = db.modelList()
  printJSON(table)
}

async function ask() {
  const text = rest.join(" ").trim()
  if (!text) {
    process.stderr.write('用法: doubaowork ask [--model glm-5.4] [--effort high] "你的问题"\n')
    process.exit(2)
  }
  const db = newDb()
  const t0 = Date.now()
  const seen = { text: "", reasoning: "" }
  // 未传 --model 时的默认：DOUBAO_MODEL，否则 glm-5.4（与文本模式同一默认）。
  const model = opts.model || process.env.DOUBAO_MODEL || "glm-5.4"
  const r = await db.ask(prepareText(text), {
    model,
    effort: opts.effort || "",
    onUpdate: (u) => {
      seen.text = u.text
      seen.reasoning = u.reasoning
    },
  })
  process.stdout.write(r.text + "\n")
  if (r.reasoning) process.stderr.write("\n--- reasoning_content ---\n" + r.reasoning + "\n")
  process.stderr.write(`\n[model=${model} finished=${r.finished} ${((Date.now() - t0) / 1000).toFixed(1)}s]\n`)
  try {
    db.page?.close?.()
  } catch {}
}

async function askLocal() {
  const text = rest.join(" ").trim()
  if (!opts.project) {
    process.stderr.write('用法: doubaowork ask-local --project <项目名> [--model glm-5.4] [--effort high] "任务..."\n')
    process.exit(2)
  }
  if (!text) {
    process.stderr.write("缺少任务内容。\n")
    process.exit(2)
  }
  const db = newDb()
  const t0 = Date.now()
  const permit = ["full", "auto", "ask"].includes(opts.permit) ? opts.permit : "auto"
  const model = opts.model || process.env.DOUBAO_MODEL || "glm-5.4"
  const r = await askLocalProject(db, prepareText(text), { project: opts.project, model, effort: opts.effort || "", permit, confirmPolicy: opts.confirm })
  process.stdout.write(r.text + "\n")
  if (r.reasoning) process.stderr.write("\n--- reasoning_content ---\n" + r.reasoning + "\n")
  process.stderr.write(`\n[local-project project=${opts.project} mode=${r.mode} acts=${r.acts.join("、") || "none"} finished=${r.finished} ${((Date.now() - t0) / 1000).toFixed(1)}s]\n`)
  try {
    db.page?.close?.()
  } catch {}
}

async function serve() {
  const port = Number(opts.port || process.env.PORT || 8787)
  const token = process.env.DOUBAO_HTTP_TOKEN || Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2)
  const plugin = createPlugin({ newId: () => "chatcmpl-" + Math.random().toString(36).slice(2) })
  const server = createServer({ plugin, token })
  server.listen(port, "127.0.0.1", () => {
    process.stderr.write(`doubao-work replica listening on http://127.0.0.1:${port}/v1\n`)
    process.stderr.write(`  GET  /v1/models   POST /v1/chat/completions   POST /v1/images/generations\n`)
    if (process.env.DOUBAO_HTTP_TOKEN) process.stderr.write(`  auth token: (from DOUBAO_HTTP_TOKEN)\n`)
    else process.stderr.write(`  auth token: ${token}  (固定 token：设 DOUBAO_HTTP_TOKEN；请求带 Authorization: Bearer <token>)\n`)
  })
}

// doctor 自检：依次验证应用发现、连接、登录态、新任务、模型菜单、模型列表——
// 豆包升级改 data-testid 选择器是本项目最大的运维风险，一条命令定位是哪一步、
// 哪个选择器坏了。
async function doctor() {
  const db = newDb()
  const picked = pickApp()
  const out = []
  const run = async (name, fn) => {
    const t0 = Date.now()
    try {
      const r = await fn()
      out.push({ step: name, ok: true, ms: Date.now() - t0, ...(r ?? {}) })
      process.stderr.write(`ok   ${name} (${Date.now() - t0}ms) ${JSON.stringify(r ?? {})}\n`)
    } catch (e) {
      out.push({ step: name, ok: false, ms: Date.now() - t0, error: String(e?.message ?? e) })
      process.stderr.write(`FAIL ${name} (${Date.now() - t0}ms) ${String(e?.message ?? e)}\n`)
    }
  }
  await run("app", async () => ({ binary: picked.binary, dataDir: picked.dataDir }))
  let page = null
  await run("connect", async () => {
    page = await db.connect(AbortSignal.timeout(60000))
    if (!page) throw new Error("豆包的对话窗口没有打开")
    return {}
  })
  if (page) {
    await run("state", () => doctorState(page, { signal: AbortSignal.timeout(60000) }))
    await run("new-task", () => doctorNewTask(page))
    await run("model-menu", () => doctorModelMenu(page))
    await run("model-list", () => doctorModelList(db, page, { signal: AbortSignal.timeout(150000) }))
    try { page.close() } catch {}
  }
  printJSON(out)
  process.exitCode = doctorExitCode(out)
}

async function quota() {
  const db = newDb()
  const u = quotaOf(await db.quota({ signal: AbortSignal.timeout(25000) }))
  printJSON(u ?? { error: "额度回复里没有额度数据" })
  try {
    db.page?.close?.()
  } catch {}
}

async function checkin() {
  const db = newDb()
  printJSON(await db.checkin({ signal: AbortSignal.timeout(25000) }))
  try {
    db.page?.close?.()
  } catch {}
}

async function login() {
  const db = newDb()
  process.stderr.write("正在打开豆包工作窗口，请在其中登录…\n")
  const s = await db.waitSignedIn({ timeout: 300000 })
  if (!s) {
    process.stderr.write("五分钟内没有登录。\n")
    process.exit(1)
  }
  printJSON({ signedIn: true, account: s.name })
}

const table = { status, models, ask, "ask-local": askLocal, serve, quota, checkin, login, doctor }
if (cmd === "help" || !table[cmd]) {
  process.stdout.write(
    `doubao-work replica CLI

用法: doubaowork <命令> [选项]

  status             查看插件窗口是否在运行、是否已登录
  doctor             自检：应用发现→连接→登录→新任务→模型菜单/列表（豆包升级后先跑这个）
  models [--refresh] 列出可用模型（--refresh 重新读取豆包的模型菜单）
  ask [--model id] [--effort low|medium|high|xhigh|max] "问题"
                     以一个新工作任务执行一次请求并打印回复
  ask-local --project <项目名> [--model id] [--effort ...] [--permit auto|ask|full] "任务"
                     以「本地电脑 + 指定项目文件夹」执行（会真改该文件夹）
  serve [--port N]   启动 OpenAI 兼容服务（默认 127.0.0.1:8787；需要 Bearer token 鉴权）
  quota              读取套餐额度
  checkin            执行豆包每日签到
  login              打开豆包窗口并等待登录
`,
  )
  process.exit(cmd === "help" ? 0 : 2)
}
try {
  if (cmd === "serve") {
    await table[cmd]()
  } else {
    await table[cmd]()
    // Release any DevTools socket, then exit so the CLI never hangs on it.
    await new Promise((r) => setTimeout(r, 150))
    process.exit(process.exitCode ?? 0)
  }
} catch (e) {
  process.stderr.write(`出错：${e?.message ?? e}\n`)
  process.exit(1)
}
