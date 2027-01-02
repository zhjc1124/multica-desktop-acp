#!/usr/bin/env node
// 豆包工作的 ACP agent：把「豆包桌面版」包装成 T3 Code(或任何 ACP 客户端)能驱动的 agent。
//
// 传输：stdout/stdin 上的 NDJSON JSON-RPC（ACP stdio）。
// 用法（作为 T3 的 "Local ACP command"）：
//   node <abs>/bin/doubao-acp.mjs --mode local --project demo-app --model auto
//   参数可用 T3 的 Environment overrides 传，也可写在参数里。
//   --mode local : 本地项目模式（豆包在该项目绑定的文件夹里读写；需先在豆包工作里建好项目）
//   --mode cloud : 云电脑模式（只在云端跑、不碰本地文件，适合纯问答/写作）
// 日志一律写 stderr（stdout 是协议通道，绝不能污染）。
import readline from "node:readline"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
// The adapter is imported as a namespace: the entry must still start when the
// module behind it offers only part of its exports (a stubbed adapter).
import * as doubao from "../src/doubao.mjs"
import { askLocalProject } from "../src/local-project.mjs"
import { createAcpAgent } from "../src/acp.mjs"
import { stripMulticaCliInstructions } from "../src/prompt-hygiene.mjs"
import { CONFIRM_POLICIES } from "../src/confirm.mjs"
import { parseConcurrency } from "../src/concurrency.mjs"
import { parseChannel } from "../src/channel.mjs"
import { readReleaseMeta } from "../src/release.mjs"

const { Doubao, EFFORTS } = doubao

const repoDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"))

const argv = process.argv.slice(2)
const opt = (n, d) => {
  const i = argv.indexOf("--" + n)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d
}
const project = opt("project", "")
const cwdArg = opt("cwd", "")
const workId = opt("work-id", "")
const exactProjectDir = argv.includes("--exact-project-dir")
const hasProject = argv.includes("--project")
// --mode 必须是 local|cloud，拼错直接退出（否则 local 拼错会静默按 cloud 跑、
// 任务悄悄落到豆包默认目录里）。
const modeArg = opt("mode", hasProject || cwdArg ? "local" : "cloud")
if (!["local", "cloud"].includes(modeArg)) {
  process.stderr.write(`[doubao-acp] 错误：--mode 只接受 local|cloud，收到「${modeArg}」。\n`)
  process.exit(2)
}
const mode = modeArg
// --concurrency <N>：同时在跑的 turn 数上限（1..4），--concurrency > DOUBAO_MAX_CONCURRENCY > 默认 2。
// 1 = 单页严格串行；非法值在连接桌面端前以退出码 2 拒绝。
let concurrency
try {
  const hasConcurrency = argv.includes("--concurrency")
  const raw = hasConcurrency ? argv[argv.indexOf("--concurrency") + 1] : undefined
  if (hasConcurrency && (raw === undefined || raw.startsWith("--"))) throw new Error("Invalid argument: --concurrency requires an integer 1..4")
  concurrency = parseConcurrency(raw)
} catch (e) {
  process.stderr.write(`[doubao-acp] 错误：${e.message}。\n`)
  process.exit(2)
}
const hasWorkId = argv.includes("--work-id")
// --permit 默认 full（全部允许）：auto=按需确认、ask=始终询问，仅在需要收敛权限时显式传入。
const permitArg = opt("permit", "full")
if (!["full", "auto", "ask"].includes(permitArg)) {
  process.stderr.write(`[doubao-acp] 错误：--permit 只接受 full|auto|ask，收到「${permitArg}」。\n`)
  process.exit(2)
}
const permit = permitArg
const confirmPolicy = argv.includes("--confirm") ? opt("confirm", "") : "allow"
if (!CONFIRM_POLICIES.includes(confirmPolicy)) {
  process.stderr.write("[doubao-acp] --confirm 只接受 allow|fail|manual\n")
  process.exit(2)
}
// 原对话不可恢复时的策略：fail（默认，不新建、不覆盖绑定）| recreate（显式重建）。
const onResumeMissingArg = argv.includes("--on-resume-missing") ? opt("on-resume-missing", "") : "fail"
if (!["fail", "recreate"].includes(onResumeMissingArg)) {
  process.stderr.write(`[doubao-acp] 错误：--on-resume-missing 只接受 fail|recreate，收到「${onResumeMissingArg}」。\n`)
  process.exit(2)
}
const onResumeMissing = onResumeMissingArg
// 支持 MULTICA_MODEL / DOUBAO_MODEL 作为默认模型兜底，优先级：--model > env > glm-5.4。
const envModel = process.env.MULTICA_MODEL || process.env.DOUBAO_MODEL || ""
const model = opt("model", "") || envModel
const defaultModel = model || "glm-5.4"
// --effort 接受 OpenAI 名（low..max）或豆包档名（低/中/高/极高/最高），统一映射成
// OpenAI 名；空/未知 = auto（模型默认）。
const effortCli = opt("effort", "")
const effortVal =
  EFFORTS.find(([zh]) => zh === effortCli)?.[1] ||
  (["low", "medium", "high", "xhigh", "max"].includes(effortCli) ? effortCli : "") ||
  (effortCli === "none" || effortCli === "minimal" ? "low" : "")
// --channel prod|dev：隔离运行数据目录；非法值或环境变量在连接桌面端前退出码 2。
const hasChannel = argv.includes("--channel")
let channel
try {
  const raw = hasChannel ? argv[argv.indexOf("--channel") + 1] : undefined
  if (hasChannel && (raw === undefined || raw.startsWith("--"))) throw new Error("Invalid argument: --channel must be prod|dev")
  channel = parseChannel(raw)
} catch (e) {
  process.stderr.write(`[doubao-acp] 错误：${e.message}。\n`)
  process.exit(2)
}
if (hasChannel) process.env.DOUBAO_ACP_CHANNEL = channel
const log = (...a) => process.stderr.write(`[doubao-acp ${new Date().toISOString()}] ` + a.join(" ") + "\n")
const meta = readReleaseMeta(repoDir)

const db = new Doubao({ concurrency, channel })

// 从豆包的模型表（models.json）生成可选模型；保证默认模型在内。
let models = []
try {
  const t = db.modelList()
  models = Object.entries(t).map(([id, m]) => ({ value: id, name: m?.name || m?.label || id }))
} catch (e) {
  log("读取模型表失败：", String(e?.message ?? e))
}
if (!models.some((m) => m.value === defaultModel)) models.unshift({ value: defaultModel, name: defaultModel })

// 从提示词里解析 [model:xxx] 标记（万金油模式：一个智能体按任务选模型）。
// 例："[model:kimi-k3.1-pro] 帮我整理飞书聊天记录" → kimi-k3.1-pro
// 匹配大小写不敏感；命中后从提示词里剔除标记，避免污染豆包输入。
function pickModelTag(text) {
  const m = String(text || "").match(/\[model:\s*([a-z0-9._-]+)\s*\]/i)
  return m ? { model: m[1].toLowerCase(), rest: text.replace(m[0], "").trim() } : { model: "", rest: text }
}

// priorGitSnapshot is accepted for interface parity with the other drivers and
// is not used here: no repository fingerprint is taken on this side, and the
// result carries no gitSnapshot.
async function runTurn(text, { signal, onUpdate, model, effort, permit: permitOpt, confirmPolicy, cwd, sessionId, workId: turnWorkId, priorGitSnapshot }) {
  const tag = pickModelTag(text)
  // 优先级：run 标记（最具体的意图）> 会话模型（Multica 下发/默认）> 兜底
  const useModel = (tag.model || model || defaultModel).toLowerCase()
  if (tag.model) log("model tag:", tag.model)
  log("turn model:", useModel)
  text = tag.rest
  if (argv.includes("--strip-multica-cli")) text = stripMulticaCliInstructions(text)
  // 会话选择（configOptions）优先于 CLI 默认；"auto" = 模型默认档
  const useEffort = effort && effort !== "auto" ? effort : effortVal
  const usePermit = permitOpt || permit
  const useCwd = cwdArg || cwd
  // 有工作目录且未显式指定 --project：按目录自动匹配已有项目（找不到则报错，
  // 提示在豆包窗口为该文件夹创建一次项目——原生文件夹对话框只能人点一次）。
  // 仅 local 模式做匹配；cloud 模式（调研/问答）不需要项目，忽略 cwd。
  let useProject = project
  if (mode === "local" && useCwd && !useProject) {
    const { cwdToProject } = await import("../src/cwd-project.mjs")
    const hit = await cwdToProject(db, useCwd, { signal })
    if (!hit) throw new Error(`没有找到绑定到 ${useCwd} 的豆包项目；请在豆包窗口为该文件夹创建一次项目（之后会自动匹配）。`)
    useProject = hit.name
    log("cwd->project:", useCwd, "=>", hit.name)
  }
  // 对话作用域：固定 --work-id 时同一工作共用一个对话；未固定且多会话并发时，
  // 每个 ACP 会话各持一个对话（按 sessionId），避免多个会话撞进同一个对话。
  const scopeId = turnWorkId || workId || (concurrency > 1 && sessionId ? `session-${sessionId}` : "")
  const workScope = scopeId ? (mode === "local" ? [mode, scopeId, useProject || ""] : [mode, scopeId]) : undefined
  // 每条回复读数都带着这次提示词自己的 token 数（ext.context_window_usage）。
  // 本地项目路径只把读数交给 onUpdate、不在返回值里带 usage，所以这里留最后一次。
  let lastUsage = ""
  const trackUsage = (u) => {
    if (u && typeof u.usage === "string" && u.usage) lastUsage = u.usage
    onUpdate?.(u)
  }
  let r
  if (mode === "local") {
    if (!useProject && !useCwd) {
      // 没有任何项目线索就跑 local 模式，任务会落在豆包默认目录里（可能写错地方）——拒绝执行。
      throw new Error("local 模式需要一个项目：请传 --project <项目名>，或在 session/new 带上 cwd 以自动匹配，" +
        "或改用 --mode cloud。")
    }
    // 作用域键不含 cwd：同一工作换 --cwd 仍复用同一对话。
    r = await askLocalProject(db, text, { project: useProject, model: useModel, effort: useEffort, permit: usePermit, confirmPolicy, log, signal, onUpdate: trackUsage, workScope, onResumeMissing, ...(exactProjectDir && { exactProject: true, lenient: false }) })
  } else {
    // 云端：模型表缓存里没有时先刷新一次（known 最多每分钟刷一次），仍没有由
    // #ask 报 doubao_model 错——不再静默回退到「自动」。
    if (!workId && !db.parallel) { try { await db.known(useModel, { signal }) } catch {} }
    r = await db.ask(text, { model: useModel, effort: useEffort, permit: usePermit, signal, onUpdate: trackUsage, workScope, onResumeMissing })
  }
  // 这一轮实际跑在哪个对话里：只读作用域映射（turn 成功后读，不驱动应用）。
  const mapping = typeof doubao.readWorkConversationId === "function"
    ? doubao.readWorkConversationId(db, workScope)
    : null
  const rawUsage = (typeof r?.usage === "string" && r.usage) || lastUsage
  const out = { text: r.text, reasoning: r.reasoning }
  if (mapping) {
    out.conversationId = mapping.conversationId
    out.conversationMapFile = mapping.conversationMapFile
  }
  if (rawUsage && typeof doubao.usageOf === "function") out.contextUsage = doubao.usageOf(rawUsage)
  return out
}

const send = (o) => process.stdout.write(JSON.stringify(o) + "\n")
const agent = createAcpAgent({
  runTurn,
  send,
  log,
  info: { name: "doubao-acp", version: pkg.version },
  models,
  defaultModel,
  defaultEffort: effortVal || "auto",
  defaultPermit: permit,
  defaultConfirm: confirmPolicy,
  maxConcurrentTurns: concurrency,
})

// 只跑一个豆包实例：交给你一个进程；T3 会用同一命令起一个。
const rl = readline.createInterface({ input: process.stdin })
rl.on("line", (line) => {
  const t = line.trim()
  if (!t) return
  let msg
  try {
    msg = JSON.parse(t)
  } catch {
    return log("收到非 JSON 行，忽略")
  }
  Promise.resolve(agent.handleMessage(msg)).catch((e) => log("处理出错：", String(e?.message ?? e)))
})
// 优雅退出：stdin 关闭（客户端断开）时取消所有在跑/排队的 turn——
// 让任务流的 finally 落 STOP、锁正常释放，而不是 process.exit 把任务晾在豆包里。
rl.on("close", () => {
  for (const s of agent.sessions.values()) agent.cancel(s.id)
  const giveUp = setTimeout(() => process.exit(0), 45000)
  giveUp.unref?.()
  Promise.resolve(agent.idle())
    .catch(() => {})
    .finally(() => process.exit(0))
})
log(`ready · mode=${mode} · project=${project || "(按 cwd 匹配)"} · defaultModel=${defaultModel} · effort=${effortVal || "auto"} · permit=${permit} · concurrency=${concurrency} · models=${models.length} · release=${meta?.releaseId ?? "dev"} · channel=${channel}`)
