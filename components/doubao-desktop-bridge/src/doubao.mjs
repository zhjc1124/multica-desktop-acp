// The Doubao adapter: what the generic driver (cdp.mjs) does in 豆包工作
// (DoubaoWork, com.work.pc.doubao) or 豆包 (Doubao, com.bot.pc.doubao) to
// run one request as one new 工作任务 and read its reply. Both are the same
// Chromium 147 fork serving the same chat page under their own scheme
// (doubaowork://doubaowork-chat/chat, doubao://doubao-chat/chat), with the
// same 新工作任务 button, mode and model menus.
//
// The reply is read from the React props of the reply's node, the message
// object Doubao itself renders from: its text blocks are the raw markdown
// (the page's text loses code fences), a text block under a thinking block
// is the reasoning, ext.is_finish says it is done, and
// ext.context_window_usage counts the prompt's tokens.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { App, Page, sleep } from "./cdp.mjs"
import { makeLock, makeWorkLock, writeFileAtomicSync } from "./lock.mjs"
import { scheduleHideWindow } from "./hidewin.mjs"
import { createPagePool, workKeyOf } from "./page-pool.mjs"
import { parseChannel } from "./channel.mjs"

export { isChat, conversationIdOf } from "./chat-url.mjs"
import { isChat, conversationIdOf } from "./chat-url.mjs"

const TASK_URL = /^(?:doubao|doubaowork|chrome):\/\/(?:doubao|doubaowork)-chat\/chat\/\d+\/?$/

// NEW_PAGE_URL is the blank new-task page of Doubao Work.
export const NEW_PAGE_URL = "chrome://doubaowork-chat/chat"

// ensureFreshTask puts the page on a blank new task and returns "" once it
// is, or a short reason. A page already on /chat with nothing sent is one
// already (a page opened by Target.createTarget often renders no
// [data-testid=create_office_task_button], so the button is not required
// there). Otherwise the button is pressed; when a secondary page has none,
// the page is navigated to the blank chat URL and waited for (up to 15 s).
// The primary window is never navigated by this fallback.
export async function ensureFreshTask(page, { isPrimary = true, signal, waitMs = 15000, pollMs = 500 } = {}) {
  const blank = (s) => !!s && s.signedIn && s.input && s.sends === 0 && !/\/chat\/\d+/.test(String(s.url || ""))
  const state = await page.eval(STATE).catch(() => null)
  if (blank(state)) return ""
  const why = await page.eval(NEW_TASK).catch((cause) => String(cause?.message ?? cause))
  if (!why) return ""
  if (isPrimary) return why
  await page.call("Page.navigate", { url: NEW_PAGE_URL })
  for (const until = Date.now() + waitMs; Date.now() < until; ) {
    await sleep(pollMs, signal)
    if (blank(await page.eval(STATE).catch(() => null))) return ""
  }
  throw new DoubaoError(`豆包新建任务失败：${why}（次级页面重新打开后仍未就绪）`, "doubao_ui")
}

// OPEN_CONVERSATION asks the app's own left-hand history list to open the
// conversation with this id. "" means an item was clicked; otherwise it gives
// a short reason. A cold navigation alone does not rehydrate the message list
// in client 147.0.7727.149, so the caller falls back to Page.navigate only
// after this route switch fails or shows no messages.
export const OPEN_CONVERSATION = (id) => js(`
  const target = ${JSON.stringify(String(id))};
  const nodes = $$("a[href], [role=button], [data-testid*=conversation]");
  const matches = (el) => {
    if ((el.getAttribute("href") || "").includes("/chat/" + target)) return true;
    for (const key of Object.keys(el)) {
      if (!key.startsWith("__reactFiber")) continue;
      let fiber = el[key];
      for (let depth = 0; fiber && depth < 40; depth++, fiber = fiber.return) {
        const props = fiber.memoizedProps || {};
        if (String(props.conversation_id || props.conversationId || props.id || "") === target) return true;
      }
    }
    return false;
  };
  const item = nodes.find(matches);
  if (!item) return "conversation not in the history list";
  press(item);
  for (let i = 0; i < 40; i++) {
    await wait(100);
    if (new RegExp("/chat/" + target + "/?$").test(location.pathname)) return "";
  }
  return "the history item did not open the conversation";
`)

// readMapping accepts the current JSON format and the older bare-URL file.
function readMapping(file) {
  let raw
  try { raw = fs.readFileSync(file, "utf8") } catch (error) { if (error.code === "ENOENT") return null; throw error }
  try {
    const data = JSON.parse(raw)
    const fromUrl = conversationIdOf(data?.url)
    const fromId = /^\d+$/.test(String(data?.conversationId ?? "")) ? String(data.conversationId) : ""
    const id = fromUrl || fromId
    if (id) return { id, url: data.url || `chrome://doubaowork-chat/chat/${id}` }
  } catch {}
  const text = raw.trim()
  if (TASK_URL.test(text) && conversationIdOf(text)) return { id: conversationIdOf(text), url: text }
  return { broken: true }
}

// workConversationMapFile is where workConversation keeps the mapping of one
// scope: <dataDir>/work-conversations/<sha256(JSON.stringify(scope))>, named
// by the hash alone.
export function workConversationMapFile(db, scope) {
  const dataDir = db?.app?.dataDir
  if (!dataDir || !scope) return ""
  const key = createHash("sha256").update(JSON.stringify(scope)).digest("hex")
  return path.join(dataDir, "work-conversations", key)
}

// readWorkConversationId reads a scope's mapping without driving the app:
// { conversationId, conversationMapFile } when the mapping names a
// conversation, null when there is no scope, no file, or the file cannot be
// read or does not name one. It only reads; it never writes and never opens a
// conversation.
export function readWorkConversationId(db, scope) {
  const file = workConversationMapFile(db, scope)
  if (!file) return null
  let mapping
  try { mapping = readMapping(file) } catch { return null }
  if (!mapping || mapping.broken || !mapping.id) return null
  return { conversationId: mapping.id, conversationMapFile: file }
}

export function workConversation(db, scope, { onResumeMissing = "fail", resumeTimeoutMs = 20000, busyWaitMs } = {}) {
  if (!scope) return null
  const key = createHash("sha256").update(JSON.stringify(scope)).digest("hex")
  const directory = path.join(db.app.dataDir, "work-conversations")
  const file = path.join(directory, key)
  const unavailable = (message) => new DoubaoError(message, "doubao_resume_unavailable")
  const missing = (id, steps) => {
    if (onResumeMissing === "recreate") {
      process.stderr.write(`[doubao-acp] 会话 ${id || "(未知)"} 不可恢复，按 --on-resume-missing recreate 重建：${steps}\n`)
      return false
    }
    throw unavailable(`原工作对话不可用，未发送续问（conversationId=${id || "(未知)"}；已尝试=${steps || "无"}；策略=${onResumeMissing}）`)
  }
  const settled = async (page, targetId, signal, deadline) => {
    const windowMs = Math.max(0, deadline - Date.now())
    const maxBusyWaitMs = Number.isFinite(busyWaitMs) && busyWaitMs >= 0
      ? busyWaitMs
      : (resumeTimeoutMs >= 15000 ? 60000 : Math.min(2000, Math.max(150, Math.floor(windowMs / 3))))
    let busySince = 0
    let effectiveDeadline = deadline
    for (;;) {
      signal?.throwIfAborted()
      if (Date.now() >= effectiveDeadline) {
        if (busySince) throw unavailable(`原工作对话仍在运行（conversationId=${targetId}），未重复写入`)
        return false
      }
      const state = await page.eval(STATE).catch(() => null)
      if (state && conversationIdOf(state.url) === targetId && state.signedIn && state.input) {
        const reply = await page.eval(READ).catch(() => null)
        if (reply?.busy) {
          if (!busySince) {
            busySince = Date.now()
            if (maxBusyWaitMs > 2000) effectiveDeadline = Math.max(effectiveDeadline, busySince + maxBusyWaitMs)
          }
          if (Date.now() - busySince >= maxBusyWaitMs || (maxBusyWaitMs <= 2000 && Date.now() + 150 >= effectiveDeadline)) {
            throw unavailable(`原工作对话仍在运行（conversationId=${targetId}），未重复写入`)
          }
        } else {
          busySince = 0
          if (reply?.id && reply.finished) return reply.id
        }
      }
      await sleep(150, signal)
    }
  }
  return {
    async resume(page, signal) {
      const mapping = readMapping(file)
      if (!mapping) return false
      if (mapping.broken) return missing("", "读取会话映射失败")
      const targetId = mapping.id
      const steps = []
      let current
      try { current = await page.eval(STATE) } catch { return missing(targetId, "读取当前页面状态失败") }
      if (conversationIdOf(current.url) === targetId) {
        steps.push("已在目标对话")
      } else {
        const active = await page.eval(READ, { timeoutMs: 3000 }).catch(() => null)
        if (active?.busy) {
          let stillBusy = true
          const busyUntil = Date.now() + 1500
          while (Date.now() < busyUntil) {
            await sleep(200, signal)
            const recheck = await page.eval(READ, { timeoutMs: 3000 }).catch(() => null)
            if (!recheck?.busy) { stillBusy = false; break }
          }
          if (stillBusy) throw unavailable(`当前对话仍在运行（conversationId=${conversationIdOf(current.url) || targetId}），未打断并切换`)
        }
        steps.push("当前无运行中任务")
        let opened = ""
        try { opened = await page.eval(OPEN_CONVERSATION(targetId)) } catch { opened = "侧栏脚本不可用" }
        steps.push(`侧栏恢复=${opened || "已点击"}`)
        if (opened === "") {
          const found = await settled(page, targetId, signal, Date.now() + Math.min(5000, Math.max(500, resumeTimeoutMs / 4)))
          if (found) return found
        }
        steps.push("冷导航恢复")
        const navigation = await page.call("Page.navigate", { url: mapping.url }).catch(() => null)
        if (navigation?.errorText) return missing(targetId, steps.join(" → ") + "：导航失败")
      }
      const found = await settled(page, targetId, signal, Date.now() + resumeTimeoutMs)
      if (found) return found
      return missing(targetId, steps.join(" → ") + "：消息未回填")
    },
    async record(page) {
      const { url } = await page.eval(STATE)
      const id = conversationIdOf(url)
      if (!id) throw new DoubaoError("无法识别已完成的工单对话。", "doubao_resume_unavailable")
      const data = JSON.stringify({ v: 2, conversationId: id, url, updatedAt: Date.now() })
      writeFileAtomicSync(file, data, { mode: 0o600 })
    },
  }
}

// The models Doubao offers come from the list its own page asks for
// (brief_list, see LIST and listOf) and change as Doubao adds models. These
// are the ones it listed when the plugin was written; they are only the
// fallback for when nothing could be read. The real list is read by
// Doubao#discover and kept in models.json under DOUBAO_WORK_HOME.
export const MODELS = {
  auto: { label: "自动", name: "自动" },
  "doubao-2.1-lite": { label: "豆包 2.1 Lite", name: "豆包 2.1 Lite" },
  "doubao-2.1-pro": { label: "豆包 2.1 Pro", name: "豆包 2.1 Pro" },
}

// EFFORTS are the names Doubao gives its 推理强度 levels, lowest first, and
// the OpenAI reasoning_effort each one is offered as.
export const EFFORTS = [
  ["低", "low"],
  ["中", "medium"],
  ["高", "high"],
  ["极高", "xhigh"],
  ["最高", "max"],
]

// effortFor turns a client's reasoning_effort into one of a model's
// 推理强度 names: the same level when the model has it, else the nearest,
// the higher one on a tie. none and minimal ask for the lowest. "" when the
// client asked for nothing (or the model has no levels): the model's own
// default stays.
export function effortFor(asked, efforts) {
  const list = (efforts ?? []).filter((e) => EFFORTS.some(([n]) => n === e))
  const want = String(asked ?? "").trim().toLowerCase()
  if (!want || !list.length) return ""
  const rank = (name) => EFFORTS.findIndex(([n]) => n === name)
  let i = EFFORTS.findIndex(([n, o]) => o === want || n === want)
  if (want === "none" || want === "minimal") i = 0
  if (i < 0) return ""
  let best = list[0]
  for (const e of list) {
    const d = Math.abs(rank(e) - i), b = Math.abs(rank(best) - i)
    if (d < b || (d === b && rank(e) > rank(best))) best = e
  }
  return best
}

// PRESETS are the three 档位 rows Doubao's model menu lists above the models
// (147.0.7727.149): their names are Chinese only, so they are given readable
// ASCII ids instead of the hash a nameless label would get.
export const PRESETS = { "轻快": "quick", "均衡": "balanced", "深入": "deep" }

// idFor turns the first line of a menu row into the model id a client
// writes as doubao-work/<id>: "DeepSeek V4.1 Flash" -> "deepseek-v4.1-flash",
// "豆包 2.1 Lite" -> "doubao-2.1-lite", "自动" -> "auto", "轻快" -> "quick".
// A label with no Latin letters or digits gets a stable hash instead.
export function idFor(label) {
  const text = String(label ?? "").trim()
  if (!text || text === "自动") return "auto"
  if (PRESETS[text]) return PRESETS[text]
  let id = text
    .replace(/豆包/g, "doubao ")
    .replace(/高速/g, " fast ")
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
  if (!id) {
    let h = 0
    for (const ch of text) h = (h * 31 + ch.codePointAt(0)) >>> 0
    id = "model-" + h.toString(36)
  } else if (!/^[a-z]/.test(id)) {
    id = "model-" + id
  }
  return id
}

// rateOf reads the multiple a menu row says it costs from the lines under
// the model's name ("2x 额度", "×0.5", "消耗 1.5 倍"); 0 when it says none.
// Version numbers and context sizes ("V4.1", "256K") are not multiples.
export function rateOf(lines) {
  for (const line of lines ?? []) {
    const t = String(line ?? "")
    const m = t.match(/(?:^|[^\w.])[x×]\s*(\d+(?:\.\d+)?)(?![\w.])/i) || t.match(/(\d+(?:\.\d+)?)\s*(?:[x×]|倍)(?![a-z])/i)
    const n = m ? Number(m[1]) : 0
    if (n > 0) return n
  }
  return 0
}

// tableFrom builds the model table from the rows read off Doubao's list
// (listOf) or its menu: { id: {label, name, key?, efforts?, effort?, rate?} }.
// key is Doubao's own id for the model (model_item_key), efforts its
// 推理强度 names and effort the one it picks by default. Nothing read means
// the fallback stays.
export function tableFrom(rows) {
  const out = {}
  for (const r of rows ?? []) {
    const label = String(r?.label ?? "").trim()
    if (!label) continue
    let id = idFor(label)
    if (out[id]?.label === label) continue
    // two rows whose names differ only in what idFor can't spell (a
    // Chinese suffix) must not become one model
    for (let n = 2; out[id]; n++) id = idFor(label) + "-" + n
    out[id] = { label, name: label }
    if (r.key) out[id].key = String(r.key)
    if (Array.isArray(r.efforts) && r.efforts.length) out[id].efforts = r.efforts.map(String)
    if (r.effort) out[id].effort = String(r.effort)
    const rate = Number(r?.rate) || rateOf(r?.lines)
    if (Number.isFinite(rate) && rate > 0) out[id].rate = rate
  }
  if (!Object.keys(out).length) return { ...MODELS }
  if (out.auto && !out.auto.key) out.auto = { ...MODELS.auto, ...out.auto, label: MODELS.auto.label }
  return out
}

// lookup finds a model in the table by the id the plugin gives it, by
// Doubao's own id for it (model_item_key, "person-deepseek-v4-1-flash-261017")
// or by its name as the menu shows it ("DeepSeek V4.1 Flash").
export function lookup(table, model) {
  const want = String(model ?? "")
  if (table?.[want]) return table[want]
  for (const m of Object.values(table ?? {})) if (m?.key === want || m?.label === want) return m
  return null
}

// listOf turns LIST's reply into rows for tableFrom: the models of
// 工作任务 (mode 3, the agent mode, the one for "office" conversations),
// in the order Doubao lists them, each with its 推理强度 names. A mode
// without its own list takes the shared list's models it supports. null
// when the reply has no such list.
export function listOf(read) {
  const conf = read?.conf
  if (!conf || typeof conf !== "object") return null
  const modes = conf.mode_list?.item_list ?? []
  const mode =
    modes.find((m) => String(m?.mode_id) === "3") ??
    modes.find((m) => Number(m?.agent_mode) === 1) ??
    modes.find((m) => (m?.conversation_mode_list ?? []).includes("office") && String(m?.default_conversation_mode ?? "office") === "office")
  let items = mode?.model_list?.item_list
  if (!Array.isArray(items) || !items.length) {
    const all = conf.model_list?.item_list ?? []
    const keys = new Set((mode?.support_models ?? []).map((m) => String(m?.model_item_key)))
    // no modes at all: the shared list is the only one; modes without a
    // work task (another app's list) give none
    items = keys.size ? all.filter((i) => keys.has(String(i?.model_item_key))) : mode || modes.length ? [] : all
  }
  const rows = []
  for (const i of items ?? []) {
    const label = String(i?.name ?? "").trim()
    if (!label) continue
    const opts = i.reasoning_effort_config?.option_list ?? []
    const efforts = opts.map((o) => String(o?.name ?? "").trim()).filter(Boolean)
    const def = opts.find((o) => o?.level === i.reasoning_effort_config?.default_level)
    // the 倍率 is a tag beside the model in the menu ("0.65x", "限时优惠
    // 0.01x", and "小额免费" for one that costs none), and the list carries the
    // same tags: rateOf reads a rate out of them, so no menu has to be opened
    const tags = (i.tag_list ?? []).map((t) => String(t?.text ?? "").trim()).filter(Boolean)
    rows.push({ label, key: String(i.model_item_key ?? ""), efforts, effort: def ? String(def.name).trim() : "", upgrade: !!i.subscribe_config?.need_upgrade, ...(tags.length ? { lines: tags } : {}) })
  }
  return rows.length ? rows : null
}

// localAppData is %LOCALAPPDATA%, where Doubao's Windows installer puts
// the app for the user who installs it.
const localAppData = (home) => process.env.LOCALAPPDATA || path.win32.join(home, "AppData", "Local")

// APPS are the desktop apps the plugin drives, 豆包工作 first: it is the
// app this plugin is named for. 豆包 has the same 工作任务 and was the only
// one the plugin knew until 0.1.5 (#917). On Windows the exe is the one
// under app\: Application\<name>.exe beside it is a launcher. Neither has
// a Linux build (their download pages offer macOS and Windows).
//   sub  the folder under dataDir() for this app's profile, port and model
//        list; 豆包's stays at the top, where 0.1.0 to 0.1.4 kept it
export const APPS = [
  { name: "豆包工作", bundle: "com.work.pc.doubao", mac: "DoubaoWork.app/Contents/MacOS/DoubaoWork", win: ["DoubaoWork", "Application", "app", "DoubaoWork.exe"], sub: "doubaowork", download: "https://www.doubao.com/work" },
  { name: "豆包", bundle: "com.bot.pc.doubao", mac: "Doubao.app/Contents/MacOS/Doubao", win: ["Doubao", "Application", "app", "Doubao.exe"], sub: "", download: "https://www.doubao.com/download/desktop" },
]

// places lists where an app can be installed: /Applications, then
// ~/Applications on macOS; %LOCALAPPDATA% on Windows.
export function places(app, platform = process.platform, home = os.homedir()) {
  if (platform === "darwin") return [path.posix.join("/Applications", app.mac), path.posix.join(home, "Applications", app.mac)]
  if (platform === "win32") return [path.win32.join(localAppData(home), ...app.win)]
  return []
}

// Where the app is installed when it is not in the usual place. The system
// knows: Windows keeps an uninstall entry (InstallLocation, DisplayIcon,
// UninstallString), an App Paths entry and the path of a running copy;
// macOS's Spotlight knows every bundle by its identifier, and a running
// copy has its path in ps. Each finder returns paths (files or folders) the
// install may be under; installedAt turns them into the app's binary.
const WIN_PROBE = String.raw`
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$o = @()
foreach ($r in 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*') {
  Get-ItemProperty $r -ErrorAction SilentlyContinue | Where-Object { ($_.PSChildName + $_.DisplayIcon + $_.UninstallString + $_.InstallLocation) -match 'Doubao' } | ForEach-Object { $o += $_.InstallLocation, $_.DisplayIcon, $_.UninstallString }
}
foreach ($r in 'HKCU:\Software\Microsoft\Windows\CurrentVersion\App Paths\', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\App Paths\') {
  foreach ($e in 'DoubaoWork.exe', 'Doubao.exe') { $k = Get-ItemProperty ($r + $e) -ErrorAction SilentlyContinue; if ($k) { $o += $k.'(default)', $k.Path } }
}
Get-CimInstance Win32_Process -Filter "Name='DoubaoWork.exe' or Name='Doubao.exe'" -ErrorAction SilentlyContinue | ForEach-Object { $o += $_.ExecutablePath }
ConvertTo-Json -Compress -InputObject @($o | Where-Object { $_ })
`

// hintsWin lists the paths Windows has for 豆包工作 and 豆包.
export function hintsWin(run = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8", timeout: 15000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] })) {
  try {
    const out = run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WIN_PROBE])
    const list = JSON.parse(out.trim() || "[]")
    return (Array.isArray(list) ? list : [list]).filter((x) => typeof x === "string" && x.trim())
  } catch {
    return []
  }
}

// hintsMac lists the app bundles Spotlight knows by identifier, then the
// paths of running copies.
export function hintsMac(run = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8", timeout: 8000, stdio: ["ignore", "pipe", "ignore"] })) {
  const out = []
  for (const app of APPS) {
    try {
      out.push(...run("/usr/bin/mdfind", [`kMDItemCFBundleIdentifier == '${app.bundle}'`]).split("\n"))
    } catch {}
  }
  try {
    for (const l of run("/bin/ps", ["-axo", "comm="]).split("\n")) if (/\.app\/Contents\/MacOS\/Doubao(Work)?$/.test(l.trim())) out.push(l.trim())
  } catch {}
  // Spotlight may be off or not indexing that disk: look one folder down
  // in the places apps are put as well
  const roots = ["/Applications", path.join(os.homedir(), "Applications")]
  try { for (const v of fs.readdirSync("/Volumes")) roots.push(path.join("/Volumes", v), path.join("/Volumes", v, "Applications")) } catch {}
  for (const r of roots.slice()) {
    try { for (const e of fs.readdirSync(r, { withFileTypes: true })) if (e.isDirectory() && !e.name.endsWith(".app")) roots.push(path.join(r, e.name)) } catch {}
  }
  for (const r of roots) for (const app of APPS) out.push(path.join(r, app.mac.split("/")[0]))
  return out.map((l) => l.trim()).filter(Boolean)
}

let hinted
const systemHints = (platform) => {
  if (platform !== "win32" && platform !== "darwin") return []
  return (hinted ??= {})[platform] ??= platform === "win32" ? hintsWin() : hintsMac()
}

// installedAt turns hint paths into the binaries app could have there.
// A hint may be the exe, a folder, or a command ("\"D:\\x\\uninstall.exe\" /S",
// "D:\\x\\icon.ico,0"): the quotes and the icon index are taken off, and the
// folder it names and the three above it are tried, each as <dir>\app\<exe>
// and <dir>\<exe>. On macOS a hint is a .app folder or a binary inside one.
export function installedAt(app, hints, platform = process.platform) {
  const out = []
  const add = (p) => { if (p && !out.includes(p)) out.push(p) }
  if (platform === "darwin") {
    const suffix = "/" + app.mac
    for (const h of hints) {
      const i = h.indexOf(".app")
      if (i < 0) continue
      const bundle = h.slice(0, i + 4)
      if (bundle.endsWith("/" + app.mac.split("/")[0])) add(bundle + "/" + app.mac.split("/").slice(1).join("/"))
    }
    return out
  }
  if (platform !== "win32") return out
  const W = path.win32
  const exe = app.win[app.win.length - 1]
  for (const h of hints) {
    let p = String(h).trim()
    const q = p.match(/^"([^"]+)"/)
    p = q ? q[1] : p.replace(/\s+\/[A-Za-z].*$/, "").replace(/,-?\d+$/, "")
    p = p.replace(/[\\/]+$/, "")
    if (!/^[A-Za-z]:\\|^\\\\/.test(p)) continue
    if (W.basename(p).toLowerCase() === exe.toLowerCase()) add(p)
    let d = /\.[A-Za-z0-9]{1,5}$/.test(W.basename(p)) ? W.dirname(p) : p
    for (let n = 0; n < 4; n++) {
      add(W.join(d, "app", exe))
      add(W.join(d, "Application", "app", exe))
      add(W.join(d, exe))
      const up = W.dirname(d)
      if (up === d) break
      d = up
    }
  }
  return out
}

// choose picks the app to drive: { app, binary, dataDir }. DOUBAO_WORK_APP
// names the binary outright. A user already signed in to 豆包 through this
// plugin (its profile exists) stays on 豆包 while it is installed, so an
// update never signs them out. Otherwise the first app installed, 豆包工作
// first; with neither, 豆包工作's own place, so the error names it. An app
// is looked for in its usual place first, then where the system says it was
// installed (find returns those hints; it runs once, and only when a usual
// place has nothing). On Linux the binary is "".
export function choose(platform = process.platform, home = os.homedir(), exists = fs.existsSync, find = exists === fs.existsSync ? systemHints : () => [], { env = process.env, channel } = {}) {
  const P = platform === "win32" ? path.win32 : path.posix
  const base = dataDir(platform, home, { env, channel })
  const out = (app, bin) => ({ app, binary: bin, dataDir: app.sub ? P.join(base, app.sub) : base })
  const [work, doubao] = APPS
  if (process.env.DOUBAO_WORK_APP) {
    const bin = process.env.DOUBAO_WORK_APP
    return out(/doubaowork/i.test(bin) ? work : doubao, bin)
  }
  let hints
  const found = (app) => {
    const usual = places(app, platform, home).find((p) => exists(p))
    if (usual) return usual
    hints ??= find(platform) ?? []
    return installedAt(app, hints, platform).find((p) => exists(p))
  }
  const old = exists(P.join(base, "profile")) ? found(doubao) : ""
  if (old) return out(doubao, old)
  for (const app of APPS) {
    const bin = found(app)
    if (bin) return out(app, bin)
  }
  return out(work, places(work, platform, home)[0] ?? "")
}

// binary is the executable choose picks.
export function binary(platform = process.platform, home = os.homedir(), exists = fs.existsSync, find) {
  return choose(platform, home, exists, find).binary
}

export function dataDir(platform = process.platform, home = os.homedir(), { env = process.env, channel } = {}) {
  if (env.DOUBAO_WORK_HOME) return env.DOUBAO_WORK_HOME
  const name = parseChannel(channel, { env }) === "dev" ? "magpie-doubao-work-dev" : "magpie-doubao-work"
  if (platform === "darwin") return path.posix.join(home, "Library", "Application Support", name)
  if (platform === "win32") return path.win32.join(localAppData(home), name)
  return path.join(env.XDG_DATA_HOME || path.join(home, ".local", "share"), name)
}

export const owns = (list) => list.some((t) => isChat(t.url))

// NOT_QUERY_CODE is Doubao's answer to an /alice/ call that carries none of
// the app's own query (see commonQuery). It is the app's "系统错误", not a
// statement about the account.
const NOT_QUERY_CODE = 710010702

// Page-side helpers, run through Runtime.evaluate. They read the page and
// press its controls the way a pointer does (Radix menus open on
// pointerdown, not on click()).
const LIB = String.raw`
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const press = (el) => { for (const t of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) el.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window })); };
const isStopVisible = (el) => {
  if (!el || el.isConnected === false || el.hidden) return false;
  const attr = (n, k) => (typeof n.getAttribute === "function" ? n.getAttribute(k) : null);
  const hasBangHidden = (n) => {
    if (n.classList && typeof n.classList.contains === "function" && n.classList.contains("!hidden")) return true;
    const cls = String(attr(n, "class") ?? n.className ?? "").trim();
    return cls ? cls.split(/\s+/).includes("!hidden") : false;
  };
  const hiddenByStyle = (n) => {
    const gcs = typeof window !== "undefined" && typeof window.getComputedStyle === "function" ? window.getComputedStyle : null;
    if (!gcs) return false;
    try {
      const cs = gcs(n);
      if (!cs) return false;
      return cs.display === "none" || cs.visibility === "hidden" || (cs.opacity !== "" && cs.opacity != null && Number(cs.opacity) === 0);
    } catch { return false; }
  };
  if (attr(el, "aria-hidden") === "true" || hasBangHidden(el) || hiddenByStyle(el)) return false;
  if (typeof el.getClientRects === "function") {
    try { if (el.getClientRects().length === 0) return false; } catch {}
  }
  for (let p = el.parentElement, d = 0; p && d < 12; p = p.parentElement, d++) {
    if (p.hidden || attr(p, "aria-hidden") === "true" || hasBangHidden(p) || hiddenByStyle(p)) return false;
  }
  return true;
};
// dismiss closes a menu left open: a pointerdown outside it, as Radix
// takes one. A menu can stay open after its item is pressed (its closing
// animation waits for a frame a window in the background doesn't draw),
// and an open menu keeps the focus, so Enter would not send.
const dismiss = async () => {
  if (!$$("[role=menu]").some((m) => $$("[role=menuitem]", m).length)) return;
  const at = $(".ProseMirror") || document.body;
  for (const t of ["pointerdown", "mousedown", "pointerup", "mouseup"]) at.dispatchEvent(new PointerEvent(t, { bubbles: true, cancelable: true, view: window, pointerType: "mouse" }));
  await wait(200);
};
const message = (el) => {
  if (!el) return null;
  const k = Object.keys(el).find((k) => k.startsWith("__reactFiber"));
  let f = k && el[k];
  for (let d = 0; f && d < 40; d++, f = f.return) { const m = f.memoizedProps && f.memoizedProps.message; if (m && m.message_id !== undefined && m.content_blocks_v2) return m; }
  return null;
};
// commonQueryOwn is the query an /alice/ call of the app's own carried: the
// app puts the same set on every /alice/, /samantha/ and /biz/ request it
// makes, and it is the only place some of those values exist — the page keeps
// no runtime_version anywhere (its localStorage, its <meta>s, its globals),
// and Doubao answers the account's own campaign only to a request that has it.
// "" when the page has made no such call yet, as a window that has only just
// opened has not.
const commonQueryOwn = () => {
  const names = performance.getEntriesByType("resource").map((e) => e.name).filter((u) => u.startsWith("https://www.doubao.com/") && u.includes("?"));
  // A request is the app's own when it carries runtime_version: that is the
  // one value the page cannot build (see commonQuery below), so the plugin's
  // own calls never pass for the app's — and they do carry device_id and aid,
  // because the built query has them. Reading device_id and aid alone did let
  // them pass, and then every later read copied the plugin's own query: the
  // campaign answers that one with its reduced task list, which has no
  // daily_signin, so a check-in said "inactive" for an account Doubao does
  // offer one to.
  const own = (u) => /[?&]device_id=/.test(u) && /[?&]aid=/.test(u) && /[?&]runtime_version=/.test(u);
  const found = names.filter((u) => u.includes("/alice/") && own(u)).pop() || names.filter(own).pop();
  if (!found) return "";
  const q = new URL(found).searchParams;
  q.delete("msToken"); q.delete("a_bogus");
  return String(q);
};
// commonQuery is what ALICE and LIST send. The app's own query when the page
// has made a call; otherwise only what the page really has about this
// install — its device (client_device_info: device_id, aid, pc_version,
// chromium_version), its build channel (client_brand_info) and the country it
// signed in from (flow_user_country). Nothing is made up to fill the gaps:
// version_code, runtime_version, fp, web_id and web_tab_id are not on the page
// and are left out, so Doubao answers a request built here as it does a client
// it can't place — an /alice/ call with no query at all is answered
// ${NOT_QUERY_CODE} 系统错误 instead.
const commonQuery = () => {
  const own = commonQueryOwn();
  if (own) return own;
  const read = (k) => { try { return JSON.parse(localStorage.getItem(k) || "{}") } catch (e) { return {} } };
  const info = read("client_device_info"), brand = read("client_brand_info");
  const device = String(info.deviceId || info.deviceIdCustom || "");
  const aid = String(info.appId || ""), version = String(info.appVersion || "");
  const country = String(localStorage.getItem("flow_user_country") || "");
  const q = {
    language: "zh", device_platform: "web", doubao_device_platform: "desktop",
    aid, real_aid: aid, pkg_type: "release_version", device_id: device,
    pc_version: version, doubao_pc_version: version, tea_uuid: device,
    samantha_web: "1", web_platform: "desktop", "use-olympus-account": "1",
    runtime: "web", client_platform: "pc_client",
    chromium_version: String(info.chromiumVersion || ""),
    os: String(info.osName || ""), channel: String(brand.buildChannel || ""),
    region: country, sys_region: country,
  };
  return String(new URLSearchParams(Object.entries(q).filter(([, v]) => v !== "")));
};
`

const js = (body) => `(async () => { ${LIB}\n${body} })()`
export { js as pageJs }

export const STATE = js(`
  const sb = $("[data-testid=sidebar_bottom]");
  const login = sb ? $$("button, [role=button]", sb).some((b) => b.innerText.trim() === "登录") : false;
  const out = location.href.includes("from_logout");
  return { url: location.href, signedIn: !!sb && !login && !out, name: sb ? sb.innerText.split("\\n")[0].trim() : "",
    input: !!($(".ProseMirror") && $(".ProseMirror").editor), sends: $$("[data-testid=send_message]").length };
`)

export const NEW_TASK = js(`
  const b = $("[data-testid=create_office_task_button] [role=button]") || $("[data-testid=create_office_task_button]");
  if (!b) return "no new-task button";
  b.click();
  for (let i = 0; i < 50; i++) {
    await wait(100);
    if (!$$("[data-testid=send_message]").length && $(".ProseMirror") && $(".ProseMirror").editor && /\\/chat\\/?$/.test(location.pathname + "")) return "";
    if (!$$("[data-testid=send_message]").length && $(".ProseMirror") && $(".ProseMirror").editor && !/\\/chat\\/\\d/.test(location.href)) return "";
  }
  return "the new task did not open";
`)

// MODE_SWITCH presses the mode button until it names label (云电脑 / 本地电脑).
// 147.0.7727.149 moved the button out of [data-testid=chat_input_action_mode]
// into the config-action-toolbar, where it reads 云端运行 / 本地运行; both
// structures are read here, the old selector first.
export const MODE_SWITCH = (label) => js(`
  const label = ${JSON.stringify(label)};
  const cloud = label.includes("云");
  const first = (el) => (el.innerText || "").split("\\n")[0].trim();
  const visible = (el) => el.isConnected && !el.hidden && el.getAttribute("aria-hidden") !== "true" && el.getClientRects().length > 0 && !el.disabled && el.getAttribute("aria-disabled") !== "true";
  // 云端运行 / 云电脑 name the cloud, 本地运行 / 本地电脑 the local one; the
  // toolbar's other buttons (项目, 技能·插件, 全部允许) name neither.
  const atCloud = (t) => t.includes("云") && !t.includes("本地");
  const atLocal = (t) => t.includes("本地") && !t.includes("云");
  const atTarget = (el) => cloud ? atCloud(first(el)) : atLocal(first(el));
  const findButton = () => {
    const old = $("[data-testid=chat_input_action_mode]");
    if (old && visible(old)) return { button: old, error: "" };
    const bar = $("[data-testid=config-action-toolbar], [class*=config-action-toolbar]") || document;
    const found = $$("button, [role=button]", bar).filter((el) => visible(el) && (atCloud(first(el)) || atLocal(first(el))));
    if (found.length > 1) return { button: null, error: "ambiguous mode button" };
    return { button: found[0] || null, error: found.length ? "" : "no mode button" };
  };
  let b = null;
  for (let i = 0; i < 40; i++) {
    const res = findButton();
    if (res.error === "ambiguous mode button") return res.error;
    if (res.button) { b = res.button; break; }
    if (i < 39) await wait(200);
  }
  if (!b) return "no mode button";
  if (atTarget(b)) return "";
  press(b);
  const want = (t) => cloud ? (t.includes("在云端运行") || t.includes("云电脑")) : (t.includes("在本地电脑运行") || t.includes("本地电脑"));
  let it;
  for (let i = 0; i < 20 && !it; i++) { await wait(100); it = $$("[role=menuitem],[role=option]").find((e) => want((e.innerText || "").trim())); }
  if (!it) return "no ${label} in the mode menu";
  press(it);
  for (let i = 0; i < 20; i++) { await wait(100); if (b.isConnected && atTarget(b)) return ""; }
  return "the mode stayed " + first(b);
`)

// Work tasks start on 本地电脑, which lets Doubao's agent read and run
// things on this computer. A request is the client's, so it goes on 云电脑.
// 云电脑 alone is not enough: a task there has been seen going back to the
// computer the app runs on ("已切回 Mac 环境") and editing the project in
// it. READ watches for that, and ask stops the task (see ACTS).
export const CLOUD = MODE_SWITCH("云电脑")

export const PERMIT_LABELS = Object.freeze({ ask: "始终询问", auto: "按需确认", full: "全部允许" })
const PERMIT_DOM = `
  const labels = ${JSON.stringify(PERMIT_LABELS)};
  const buttons = "button,[role=button]";
  const visible = (el) => el && el.isConnected && !el.hidden && el.getAttribute("aria-hidden") !== "true" && el.getClientRects().length > 0;
  const enabled = (el) => visible(el) && !el.disabled && el.getAttribute("aria-disabled") !== "true";
  const first = (el) => (el.innerText || "").split("\\n")[0].trim();
  const active = (el) => {
    const matches = Object.entries(labels).filter(([, label]) => [el.getAttribute("title"), el.getAttribute("aria-label"), first(el)].includes(label));
    return matches.length === 1 ? matches[0][0] : "unknown";
  };
  const permitFromText = (text) => {
    const t = String(text || "");
    const lines = t.split(/\\r?\\n/).map((line) => line.trim()).filter(Boolean);
    const matches = Object.entries(labels).filter(([, label]) => lines.includes(label) || t.includes(label));
    return matches.length === 1 ? matches[0][0] : "unknown";
  };
  const trigger = () => {
    const box = $("[data-testid=chat_input]");
    if (!box) return null;
    const candidates = $$(buttons, box).filter((el) => visible(el) && active(el) !== "unknown");
    return candidates.length === 1 ? candidates[0] : null;
  };
  const modeTrigger = () => {
    const scopes = [$("[data-testid=config-action-toolbar], [class*=config-action-toolbar]"), $("[data-testid=chat_input]")].filter(Boolean);
    for (const root of scopes) {
      const btn = $$(buttons, root).find((el) => enabled(el) && /^(本地运行|本地电脑|云端运行|云电脑)$/.test(first(el) || el.getAttribute("aria-label") || el.getAttribute("title") || ""));
      if (btn) return btn;
    }
    return null;
  };
  const hostedTrigger = () => {
    const el = $("[data-testid=multi-env-permission-menu-trigger]");
    return visible(el) ? el : null;
  };
  const closeMenus = async () => {
    const esc = () => {
      if (typeof KeyboardEvent === "function" && document.body && typeof document.body.dispatchEvent === "function") {
        document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      }
    };
    esc();
    await wait(80);
    if (hostedTrigger() || $("[data-testid=multi-env-permission-mode-list]")) {
      esc();
      await wait(80);
    }
    if (typeof dismiss === "function") await dismiss();
  };
  const openHostedMenu = async () => {
    const existing = hostedTrigger();
    if (existing) return existing;
    const mt = modeTrigger();
    if (!mt) return null;
    press(mt);
    for (let step = 0; step < 15; step++) {
      await wait(100);
      const found = hostedTrigger();
      if (found) return found;
    }
    return null;
  };
  const openHostedSubmenu = async (sub) => {
    const findList = () => {
      const list = $("[data-testid=multi-env-permission-mode-list]");
      return visible(list) ? list : null;
    };
    const existing = findList();
    if (existing) return existing;
    const hover = (el) => {
      const Ctor = typeof PointerEvent === "function" ? PointerEvent : MouseEvent;
      for (const type of ["pointerover", "pointerenter", "pointermove", "mousemove"]) {
        try {
          el.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, view: window, ...(Ctor !== MouseEvent ? { pointerType: "mouse" } : {}) }));
        } catch {}
      }
    };
    hover(sub);
    await wait(120);
    let list = findList();
    if (list) return list;
    press(sub);
    for (let step = 0; step < 10; step++) {
      await wait(100);
      list = findList();
      if (list) return list;
    }
    if (typeof KeyboardEvent === "function" && typeof sub.dispatchEvent === "function") {
      try { sub.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true })); } catch {}
      for (let step = 0; step < 10; step++) {
        await wait(100);
        list = findList();
        if (list) return list;
      }
    }
    return null;
  };
  const confirmPermitRe = /^(确定|确认|开启全部允许|开启始终允许|确认开启|全部允许)$/;
`

export const READ_AUTH = js(`${PERMIT_DOM}
  let storedMode;
  try { storedMode = JSON.parse(localStorage.getItem("doubao-authorization-mode") || "null")?.mode; } catch {}
  const modes = ${JSON.stringify({ ask: "ask_always", auto: "ask_risky", full: "always_allow" })};
  const storedPermit = Object.keys(modes).find((permit) => modes[permit] === storedMode) || "unknown";
  const button = trigger();
  if (button) return { uiPermit: active(button), storedPermit };
  const sub = await openHostedMenu();
  if (sub) {
    const uiPermit = permitFromText(sub.innerText || sub.textContent || "");
    await closeMenus();
    return { uiPermit, storedPermit };
  }
  return { uiPermit: "unknown", storedPermit };
`)

// PERMIT sets Doubao's task permission mode: 始终询问 / 按需确认 / 全部允许
// (allow all: unrestricted internet + edit any local file). "全部允许" is what a
// task asked to change files wants; "" leaves it alone. Note: this is Doubao's
// own dropdown in the composer (or nested inside the mode menu on 147.0.7727.149+),
// independent of the client's permission mode.
export const PERMIT = (label) => js(`${PERMIT_DOM}
  const label = ${JSON.stringify(label)};
  const requested = Object.keys(labels).find((permit) => labels[permit] === label);
  const modes = ${JSON.stringify({ ask: "ask_always", auto: "ask_risky", full: "always_allow" })};
  const readStoredPermit = () => {
    try {
      const storedMode = JSON.parse(localStorage.getItem("doubao-authorization-mode") || "null")?.mode;
      return Object.keys(modes).find((permit) => modes[permit] === storedMode) || "unknown";
    } catch { return "unknown"; }
  };
  let dialogConfirmed = false;
  const result = (error = "", uiPermit = "unknown") => ({ ok: !error, error, dialogConfirmed, uiPermit: error ? uiPermit : (uiPermit !== "unknown" ? uiPermit : requested), storedPermit: readStoredPermit() });
  if (!requested) return result("invalid_permission_label");
  const dialogs = "[role=dialog],[role=alertdialog]";
  const confirmDialogIfAny = (existing) => {
    if (label !== "全部允许" || dialogConfirmed) return false;
    const opened = $$(dialogs).filter((el) => !existing.has(el) && visible(el) && /全部允许|始终允许/.test(el.innerText || ""));
    const choices = opened.length === 1 ? $$(buttons, opened[0]).filter((el) => enabled(el) && confirmPermitRe.test(first(el))) : [];
    if (choices.length === 1) { press(choices[0]); dialogConfirmed = true; return true; }
    return false;
  };
  const button = trigger();
  if (button) {
    if (!enabled(button)) return result("no_permission_button");
    if (active(button) === requested) return result("", requested);
    const existing = new Set($$(dialogs).filter(visible));
    press(button);
    for (let step = 0; step < 20; step++) {
      await wait(100);
      const items = $$("[role=menuitem],[role=option]").filter((el) => enabled(el) && first(el) === label);
      if (items.length !== 1) continue;
      press(items[0]);
      for (let check = 0; check < 20; check++) {
        await wait(100);
        confirmDialogIfAny(existing);
        const current = trigger();
        if (current && active(current) === requested) return result("", requested);
      }
      const fallbackBtn = trigger();
      return result("permission_not_applied", fallbackBtn ? active(fallbackBtn) : "unknown");
    }
    return result("no_permission_menu_item");
  }
  const existing = new Set($$(dialogs).filter(visible));
  const sub = await openHostedMenu();
  if (!sub || !enabled(sub)) {
    await closeMenus();
    return result("no_permission_button");
  }
  const initialUi = permitFromText(sub.innerText || sub.textContent || "");
  if (initialUi === requested) {
    await closeMenus();
    return result("", initialUi);
  }
  const list = await openHostedSubmenu(sub);
  const searchRoots = list ? [list, document] : [document];
  let item = null;
  for (let step = 0; step < 20 && !item; step++) {
    for (const root of searchRoots) {
      const items = $$("[role=menuitem],[role=option]", root).filter((el) => enabled(el) && first(el) === label);
      if (items.length === 1) { item = items[0]; break; }
    }
    if (!item) await wait(100);
  }
  if (!item) {
    await closeMenus();
    return result("no_permission_menu_item", initialUi);
  }
  press(item);
  for (let check = 0; check < 20; check++) {
    await wait(100);
    confirmDialogIfAny(existing);
    const current = hostedTrigger();
    if (current && permitFromText(current.innerText || current.textContent || "") === requested) {
      await closeMenus();
      return result("", requested);
    }
    const openDialog = $$(dialogs).some((el) => !existing.has(el) && visible(el) && /全部允许|始终允许/.test(el.innerText || ""));
    if (!current && !openDialog && (dialogConfirmed || check >= 4)) break;
  }
  await closeMenus();
  const verify = await openHostedMenu();
  const verifiedUi = verify ? permitFromText(verify.innerText || verify.textContent || "") : "unknown";
  await closeMenus();
  return verifiedUi === requested ? result("", verifiedUi) : result("permission_not_applied", verifiedUi);
`)

const CONFIRM_DOM = `
  const cardSelector = '[data-testid=tool_call_confirm],[data-testid=call_confirm],[data-block-type="10041"]';
  const allowBtnRe = /^(允许|允许一次|允许此类命令|始终允许|同意|确定|确认|继续|执行|Allow|Accept|Approve|Continue)$/;
  const rejectBtnRe = /^(拒绝|不允许|取消|Reject|Deny)$/;
  const escalationCueRe = /需要确认后才能继续执行|请确认是否允许|Agent\\s*需要执行以下命令|是否允许.*(?:执行|修改|访问|使用)|允许.*(?:命令|文件夹|工具)/;
  const permitModalRe = /确定要切换到(?:全部|始终)允许|开启(?:全部|始终)允许[？?]/;
  const shown = (el) => el && el.isConnected && !el.hidden && el.getAttribute("aria-hidden") !== "true" && el.getClientRects().length > 0;
  const key = Symbol.for("doubao-acp.confirm-card-instances");
  const ids = globalThis[key] ??= new WeakMap();
  const registerCard = (node) => {
    if (!node) return null;
    const text = (node.innerText || "").trim();
    let entry = ids.get(node);
    if (!entry || entry.text !== text) {
      entry = { text, cardId: crypto.randomUUID() };
      ids.set(node, entry);
    }
    return { node, cardId: entry.cardId };
  };
  const readFloatingEscalation = () => {
    const dialogs = $$("[role=dialog],[role=alertdialog]").filter(shown);
    for (let i = dialogs.length - 1; i >= 0; i--) {
      const node = dialogs[i];
      const text = (node.innerText || "").trim();
      if (!text || permitModalRe.test(text) || !escalationCueRe.test(text)) continue;
      const btns = $$("button,[role=button]", node).filter(shown);
      const hasAllow = btns.some((el) => allowBtnRe.test((el.innerText || "").trim()));
      const hasReject = btns.some((el) => rejectBtnRe.test((el.innerText || "").trim()));
      if (hasAllow && hasReject) return node;
    }
    return null;
  };
  const readCard = () => {
    const latest = $$("[data-testid=send_message],[data-testid=receive_message]").at(-1);
    if (latest?.matches("[data-testid=receive_message]")) {
      const node = $$(cardSelector, latest).filter(shown).at(-1);
      if (node) return registerCard(node);
    }
    const floating = readFloatingEscalation();
    return floating ? registerCard(floating) : null;
  };
`

export const READ_CONFIRM = js(`${CONFIRM_DOM}
  const card = readCard();
  return card ? { cardId: card.cardId } : null;
`)

export const CLICK_CONFIRM = (action, expectedCardId) => js(`${CONFIRM_DOM}
  if (${JSON.stringify(action)} !== "reject" && ${JSON.stringify(action)} !== "allow") return { ok: false, error: "invalid_action" };
  const card = readCard();
  if (!card || card.cardId !== ${JSON.stringify(expectedCardId) ?? "null"}) return { ok: false, error: "card_replaced" };
  const isAllow = ${JSON.stringify(action === "allow")};
  const pattern = isAllow ? allowBtnRe : rejectBtnRe;
  const buttons = $$("button,[role=button]", card.node).filter((el) =>
    pattern.test((el.innerText || "").trim()) && shown(el) && !el.disabled && el.getAttribute("aria-disabled") !== "true");
  if (!buttons.length) return { ok: false, error: "button_unavailable" };
  const priorities = isAllow
    ? [/^(允许|Allow)$/, /^(允许一次)$/, /^(同意|确定|确认|继续|执行|Accept|Approve|Continue)$/]
    : [/^(拒绝|不允许|Reject|Deny)$/, /^(取消)$/];
  let chosen = null;
  for (const re of priorities) {
    chosen = buttons.find((el) => re.test((el.innerText || "").trim()));
    if (chosen) break;
  }
  if (!chosen) chosen = buttons[0];
  press(chosen);
  return { ok: true };
`)

// AUTH_MODES maps a level to Doubao's persisted permission setting
// (localStorage "doubao-authorization-mode"). NOTE: this is Doubao's own app
// setting; on enterprise accounts it can be policy-locked to ask_risky and the
// app rewrites allow_all back — in that case it cannot be forced by script.
export const AUTH_MODES = {
  full: { mode: "always_allow", confirmedAlwaysAllow: true },
  auto: { mode: "ask_risky", confirmedAlwaysAllow: false },
  ask: { mode: "ask_always", confirmedAlwaysAllow: false },
}
export const SET_AUTH = (level) => {
  const m = AUTH_MODES[level] || { mode: String(level || "ask_risky"), confirmedAlwaysAllow: false }
  return js(`
    try {
      const v = JSON.stringify({ mode: ${JSON.stringify(m.mode)}, confirmedAlwaysAllow: ${m.confirmedAlwaysAllow ? "true" : "false"} });
      if (localStorage.getItem("doubao-authorization-mode") === v) return "";
      localStorage.setItem("doubao-authorization-mode", v);
      return "set:" + v;
    } catch (e) { return "err:" + (e && e.message); }
  `)
}

// pickModel picks the model whose menu row is label. A row's first line
// is the model's name, maybe followed by a badge ("限时优惠", "0.01x"): a
// row is taken by its exact name first, then by the name and a badge, never
// by a longer name ("Kimi K3.1 Pro" is not "Kimi K3.1 Pro 高速"). Since
// 147.0.7727.149 every model row opens a 推理强度 submenu (aria-haspopup), so
// the only rows left out are the 推理强度 rows themselves.
export const pickModel = (label) =>
  js(`
  const label = ${JSON.stringify(label)};
  let b = null;
  for (let i = 0; i < 25; i++) {
    const cand = $("[data-testid=chat_input_action_model]");
    if (cand && !cand.disabled && cand.getAttribute("aria-disabled") !== "true") { b = cand; break; }
    if (i < 24) await wait(200);
  }
  if (!b) return "no model button";
  if (b.innerText.split("\\n")[0].trim() === label) return "";
  const esc = () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  const first = (e) => ((e.innerText || "").split("\\n")[0] || "").trim();
  const effortRow = (e) => /^推理强度/.test(first(e));
  const badge = (t) => t.startsWith(label + " ") && /^(限时|优惠|小额|免费|新|热|推荐|hot|new|beta|[\\d.]+\\s*[x×倍]|[x×]\\s*[\\d.]+)/i.test(t.slice(label.length + 1).trim());
  let it;
  for (let attempt = 0; attempt < 3 && !it; attempt++) {
    if (attempt > 0) {
      esc();
      await wait(150);
    }
    press(b);
    for (let i = 0; i < 20 && !it; i++) {
      await wait(100);
      const rows = $$("[role=menu] [role=menuitem]").filter((e) => !effortRow(e));
      it = rows.find((e) => first(e) === label) || rows.find((e) => badge(first(e)));
    }
  }
  if (!it) { esc(); return "no " + label + " in the model menu"; }
  if ((it.innerText || "").includes("升级")) { esc(); return "upgrade"; }
  press(it);
  await wait(200);
  return "";
`)

// EFFORT sets the 推理强度 of the model picked: the model button shows it
// under the model's name ("GLM 5.4\n高"). Old clients keep one standalone
// 推理强度 row in the model menu; 147.0.7727.149 puts it under the picked
// model's own row, so that row is opened first (hovered, then ArrowRight, as
// Radix opens a submenu) and 推理强度 under it opens the levels.
export const EFFORT = (name) =>
  js(`
  const name = ${JSON.stringify(name)};
  const b = $("[data-testid=chat_input_action_model]");
  if (!b) return "no model button";
  const lines = () => (b.innerText || "").split("\\n").map((x) => x.trim()).filter(Boolean);
  const now = () => lines()[1] || "";
  if (now() === name) return "";
  const esc = () => { for (let i = 0; i < 3; i++) document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); };
  const first = (e) => ((e.innerText || "").split("\\n")[0] || "").trim();
  // openUnder opens a menu row's submenu and follows its aria-controls: the
  // parent menu can re-render while the submenu opens, so a menu element
  // remembered from before cannot be trusted to still hold the row.
  const openUnder = async (row) => {
    for (const t of ["pointerenter", "pointermove", "pointerover"]) row.dispatchEvent(new PointerEvent(t, { bubbles: true, pointerType: "mouse" }));
    row.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    const id = row.getAttribute("aria-controls");
    for (let i = 0; i < 20; i++) {
      await wait(100);
      const sub = id ? document.getElementById(id) : null;
      if (sub) { if (sub.querySelectorAll("[role=menuitem]").length) return sub; continue; }
      const other = $$("[role=menu]").find((m) => !m.contains(row) && $$("[role=menuitem]", m).length);
      if (other) return other;
    }
    return null;
  };
  press(b);
  let menu;
  for (let i = 0; i < 20 && !menu; i++) { await wait(100); menu = $$("[role=menu]").find((m) => $$("[role=menuitem]", m).length); }
  if (!menu) { esc(); return "no model menu"; }
  let effortRow = $$("[role=menuitem]", menu).find((e) => first(e).startsWith("推理强度"));
  if (!effortRow) {
    const model = lines()[0] || "";
    const row = $$("[role=menuitem]", menu).find((e) => first(e) === model) || $$("[role=menuitem]", menu).find((e) => e.getAttribute("aria-haspopup") === "menu");
    if (!row) { esc(); return "no model row for " + model; }
    const sub = await openUnder(row);
    if (!sub) { esc(); return "no model submenu under " + model; }
    effortRow = $$("[role=menuitem]", sub).find((e) => first(e).startsWith("推理强度"));
  }
  if (!effortRow) { esc(); return "no 推理强度 in the model menu"; }
  const levels = await openUnder(effortRow);
  if (!levels) { esc(); return "no 推理强度 submenu"; }
  const it = $$("[role=menuitem]", levels).find((e) => first(e) === name);
  if (!it) { esc(); return "no " + name + " under 推理强度"; }
  press(it);
  for (let i = 0; i < 10 && now() !== name; i++) await wait(100);
  await dismiss();
  const stayed = now();
  esc();
  return stayed === name ? "" : "推理强度 stayed " + stayed;
`)

// MENU reads the model list off the app's own menu: press the model button,
// wait a short, bounded time for the menu that has rows, and take the first
// line of each row. Since 147.0.7727.149 every model/档位 row opens a
// 推理强度 submenu (aria-haspopup="menu"), so rows are no longer filtered by
// that attribute: only the 推理强度 rows themselves are left out. The menu is
// closed again with Escape. This is one attempt: a cold client shows the menu
// late, so readModelMenu reopens it inside its own window.
export const MENU = js(`
  const first = (e) => ((e.innerText || "").split("\\n")[0] || "").trim();
  // A menu left open by an earlier attempt does not refresh by itself, and
  // the trigger is a toggle: pressing it again while its menu is open would
  // close the menu. Close whatever is open first — that can re-render the
  // toolbar, so the button is looked up afterwards, not before.
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await wait(100);
  const b = $("[data-testid=chat_input_action_model]");
  if (!b) return { error: "no model button", rows: [] };
  press(b);
  let menu;
  for (let i = 0; i < 30 && !menu; i++) {
    await wait(100);
    menu = $$("[role=menu]").find((m) => $$("[role=menuitem]", m).length);
  }
  if (!menu) return { error: "no model menu", rows: [] };
  await wait(250);
  const rows = $$("[role=menuitem]", menu)
    .filter((e) => !/^推理强度/.test(first(e)))
    .map((e) => { const l = (e.innerText || "").split("\\n").map((x) => x.trim()).filter(Boolean); return { label: l[0] || "", lines: l.slice(1), upgrade: (e.innerText || "").includes("升级") }; })
    .filter((r) => r.label);
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  return { rows };
`)

// MENU_WINDOW_MS is how long a model-menu read keeps reopening the menu. A
// client that has only just started renders it late (measured 25.6 s after a
// process start, 0 rows at 23.7 s), and a menu opened on zero rows does not
// refresh by itself. MENU_ATTEMPT_MS bounds one page evaluation so a stuck
// renderer cannot eat the whole window (and stays well under the 60 s CDP
// default); MENU_GAP_MS is the pause before reopening.
export const MENU_WINDOW_MS = 30000
export const MENU_ATTEMPT_MS = 5000
export const MENU_GAP_MS = 500

// readModelMenu reads the model menu over a bounded window: each attempt
// opens (or reopens) the menu, reads it, and closes it again. An attempt that
// finds no menu or no rows is retried until the window is spent; every
// attempt, its cleanup and the gap between attempts are charged to the window.
export async function readModelMenu(page, { signal, windowMs = MENU_WINDOW_MS, attemptMs = MENU_ATTEMPT_MS, gapMs = MENU_GAP_MS } = {}) {
  const until = Date.now() + windowMs
  let last = { error: "no model menu", rows: [] }
  for (;;) {
    const left = until - Date.now()
    if (left <= 0) return { ...last, rows: last.rows ?? [] }
    try {
      last = await page.eval(MENU, { timeoutMs: Math.max(1, Math.min(attemptMs, left)) })
    } catch (e) {
      last = { error: String(e?.message ?? e), rows: [] }
    }
    if (!last?.error && (last?.rows?.length ?? 0) > 0) return last
    const pause = until - Date.now()
    if (pause <= 0) return { ...last, rows: last.rows ?? [] }
    await sleep(Math.min(gapMs, pause), signal)
  }
}

// fill puts the prompt in the editor, one paragraph a line: that is how
// Doubao sends newlines (a hard break is dropped).
export const fill = (text) =>
  js(`
  await dismiss();
  const ed = $(".ProseMirror") && $(".ProseMirror").editor;
  if (!ed) return -1;
  const lines = ${JSON.stringify(String(text).split("\n"))};
  ed.chain().clearContent(true).insertContent(lines.map((l) => ({ type: "paragraph", content: l ? [{ type: "text", text: l }] : [] }))).focus("end").run();
  return ed.getText({ blockSeparator: "\\n" }).length;
`)

// SEND presses the send button; false when there is none to press.
export const SEND = js(`
  await dismiss();
  const b = $("[data-testid=chat_input_send_button]");
  if (!b || b.disabled || b.getAttribute("aria-disabled") === "true") return false;
  b.click();
  return true;
`)

// ACTS are the content blocks (block_type, as the app's own enum names them)
// 豆包智能体做动作（运行代码、文件、电脑、浏览器、工具）时 UI 出现的动作块
// 分类表。护栏已关闭：这些块不再触发强杀，只在读取结果（r.acts）里如实上报，
// 由上层决定是否展示或记录。
export const ACTS = {
  10008: "运行代码", // BLOCK_CODE
  10016: "调用工具", // BLOCK_SUPERTASK_TOOL
  10019: "操作文件", // BLOCK_FILE_OPERATION
  10020: "生成文件", // BLOCK_FILE
  10021: "写代码文件", // BLOCK_ARTIFACT_CODE_FILE
  10022: "编程", // BLOCK_CODE_ASSIST_PROCESS_BLOCK
  10024: "调用工具", // BLOCK_GENERICTOOL
  10028: "打开本地文件夹", // BLOCK_CLIENT_FOLDER
  10030: "生成产物", // BLOCK_ARTIFACT
  10041: "请求确认操作", // BLOCK_O_CALL_CONFIRM
  10047: "操作电脑", // BLOCK_O_OMNI_DETAIL_GUI_PROCESS
  10058: "修改产物", // BLOCK_ARTIFACT_OP
  10063: "读写本地文件", // BLOCK_LOCAL_FILE_BLOCK
  10066: "申请权限", // BLOCK_PERMISSION_APPLY
  10068: "操作电脑", // BLOCK_GUI_TOOL
  10069: "操作浏览器", // BLOCK_BROWSER_CONTROL
  10071: "调用工具", // BLOCK_AGGREGATION_TOOL
  10083: "运行代码", // BLOCK_CUA_CODE
  10086: "调用 MCP", // BLOCK_MCP_APP
  10087: "改代码", // BLOCK_CODE_EDIT_DIFF
  10100: "操作电脑", // BLOCK_PC_EVENT
}

// local says the task's mode button names something other than the cloud:
// 本地电脑, or a device of the account ("Mac"). "" is no button to read.
export const local = (mode) => !!mode && !String(mode).includes("云")

// FULL_SIZE is where a creation keeps its picture at full size: the keys
// the app's own download and viewer read, in their order (image_ori
// first, the previews after it).
export const FULL_SIZE = [["image_ori", "url"], ["image_preview", "url"], ["image_preview_resize", "url"], ["imageOri", "url"], ["imagePreview", "url"], ["imagePreviewResize", "url"]]

// IMAGES_MAX is the most pictures one request asks the task for.
export const IMAGES_MAX = 4

// ratioOf is an images request's size as the ratio a person asks Doubao
// for: "16:9" as it is, "1536x1024" reduced to "3:2"; "" when it names
// none ("auto", "2K").
export function ratioOf(size) {
  const s = String(size ?? "").trim()
  let m = /^(\d+)\s*:\s*(\d+)$/.exec(s)
  if (m) return `${+m[1]}:${+m[2]}`
  m = /^(\d+)\s*[x×*]\s*(\d+)$/i.exec(s)
  if (!m || !+m[1] || !+m[2]) return ""
  const gcd = (a, b) => (b ? gcd(b, a % b) : a)
  const g = gcd(+m[1], +m[2])
  return `${m[1] / g}:${m[2] / g}`
}

// drawPrompt is the message a drawing request sends: the agent is asked
// to draw with its own image tool and do nothing else, as a person would
// ask it.
export function drawPrompt({ prompt, n = 1, size = "" }) {
  const count = Math.min(Math.max(1, Math.floor(Number(n)) || 1), IMAGES_MAX)
  const ratio = ratioOf(size)
  return (
    `请用你的图片生成工具，按下面的描述生成 ${count} 张图片${ratio ? `，画面比例 ${ratio}` : ""}。` +
    `只生成图片：不要写文件、不要运行代码、不要搜索，图片生成后就结束，不用再做别的。\n\n描述：\n${String(prompt ?? "").trim()}`
  )
}

export const readAfter = (previousId = "") => js(`
  const sends = $$("[data-testid=send_message]");
  const replies = $$("[data-testid=receive_message]");
  const previous = ${JSON.stringify(previousId)};
  const idOf = (m) => String(m?.message_id || m?.unique_id || "");
  const boundary = previous ? replies.findIndex((el) => idOf(message(el)) === previous) : -1;
  const isNum = (s) => /^\\d+$/.test(s);
  const prevNum = isNum(previous) ? BigInt(previous) : null;
  const turnReplies = !previous
    ? replies
    : boundary >= 0
      ? replies.slice(boundary + 1)
      : prevNum !== null
        ? replies.filter((el) => {
            const id = idOf(message(el));
            return isNum(id) && BigInt(id) > prevNum;
          })
        : [];
  const ACTS = ${JSON.stringify(ACTS)};
  // every reply of the task: each request opens a task of its own, and an
  // agent's steps can come as messages before the one that answers
  const acts = [];
  // the pictures the task drew, from every reply too: the agent's image
  // tool (gen_image_block, 10010) and a creation (creation_block, 2074, or
  // a rich media layout's, 10084), each at the full size the app's own
  // viewer and download use (FULL_SIZE). One Doubao refused (banned 3,
  // failed 4) is counted, not kept.
  const FULL = ${JSON.stringify(FULL_SIZE)};
  const at = (o, keys) => {
    for (const k of keys) {
      let v = o;
      for (const p of k) v = v && typeof v === "object" ? v[p] : undefined;
      if (typeof v === "string" && v.trim()) return v.trim();
    }
    return "";
  };
  const images = [];
  let refused = 0;
  const add = (u) => { if (u && /^https?:\\/\\//.test(u) && !images.includes(u)) images.push(u); };
  const creation = (im) => {
    if (!im || typeof im !== "object") return;
    if (im.status === 3 || im.status === 4) { refused++; return; }
    add(at(im, FULL));
  };
  for (const el of turnReplies) {
    const m = message(el);
    for (const b of (m && m.content_blocks_v2) || []) {
      const a = ACTS[b && b.block_type];
      if (a && !acts.includes(a)) acts.push(a);
      const c = (b && b.content) || {};
      if (b && b.block_type === 10010)
        for (const im of (c.gen_image_block && c.gen_image_block.images) || [])
          add(im && ((im.full_size_url && im.full_size_url[0]) || im.main_site_url || im.thumb_url));
      else if (b && b.block_type === 2074)
        for (const cr of (c.creation_block && c.creation_block.creations) || []) { if (cr && Number(cr.type) === 1) creation(cr.image); }
      else if (b && b.block_type === 10084)
        for (const md of (c.rich_media_layout_block && c.rich_media_layout_block.media) || []) {
          const cr = md && Number(md.type) === 6 && (md.creation || md.creationItem);
          if (cr) creation(cr.image);
        }
    }
  }
  // 模式文本：旧版是 [data-testid=chat_input_action_mode]，147.0.7727.149 挪到
  // config-action-toolbar 里读作「云端运行 / 本地运行」，两处都读。
  const modeButton = () => {
    const old = $("[data-testid=chat_input_action_mode]");
    if (old && (old.innerText || "").trim()) return old;
    const bar = $("[data-testid=config-action-toolbar], [class*=config-action-toolbar]");
    if (!bar) return null;
    return $$("button, [role=button]", bar).find((el) => {
      const t = ((el.innerText || "").split("\\n")[0] || "").trim();
      return (t.includes("云") || t.includes("本地")) && !t.includes("项目");
    }) || null;
  };
  const mb = modeButton();
  const mode = mb ? mb.innerText.trim() : "";
  // 运行态探测：输入区的“断开”按钮或停止按钮可见 = 任务正在执行（不吐字也在跑）
  const busy = !!($$("[data-testid=chat_input_local_break_button]").find(isStopVisible) || $$("[data-testid=stop_generate]").find(isStopVisible));
  const r = message(turnReplies.pop());
  if (!r) return { sends: sends.length, reply: false, acts, mode, images, refused, busy };
  const blocks = r.content_blocks_v2 || [];
  const thinking = new Set(blocks.filter((b) => b.block_type === 10040).map((b) => b.block_id));
  let text = "", reasoning = "";
  for (const b of blocks) {
    const t = b.content && b.content.text_block;
    if (b.block_type !== 10000 || !t || typeof t.text !== "string") continue;
    if (b.parent_id && thinking.has(b.parent_id)) reasoning += t.text;
    else text += t.text;
  }
  const ext = r.ext || {};
  return { sends: sends.length, reply: true, busy, acts, mode, images, refused, id: String(r.message_id || r.unique_id || ""), text, reasoning,
    finished: ext.is_finish === "1" || !!(r.final_status && r.final_status.session),
    status: (r.final_status && r.final_status.session) || "", reason: ext.finish_reason_chat || "",
    usage: ext.context_window_usage || "", error: r.error_details ? JSON.stringify(r.error_details) : "" };
`)
export const READ = readAfter()

// SEND_COUNT is how many sent user messages the conversation already holds: a
// fresh task starts at 0, a resumed one at its whole history. Read right before
// pressing send so `#follow` can tell "our message went out" (count rose) from a
// silent send failure, instead of trusting the history's non-zero count.
export const SEND_COUNT = js(`return $$("[data-testid=send_message]").length`)

// STOP stops the task the way its own button does: the input's break
// button while a task runs (hidden, "!hidden", when none does), else the
// reply's 停止. A confirmation the app asks for is answered.
export const STOP = js(`
  const b = $$("[data-testid=chat_input_local_break_button]").find(isStopVisible) || $$("[data-testid=stop_generate]").find(isStopVisible);
  if (!b) return "no stop button";
  press(b);
  for (let i = 0; i < 5; i++) {
    await wait(100);
    const ok = $$("[role=dialog] button, [role=alertdialog] button").find((e) => /^(停止|确定|确认)/.test(e.innerText.trim()));
    if (ok) { press(ok); break; }
  }
  return "";
`)

// OWN_QUERY says the page has made a call of its own that carries the app's
// query (commonQueryOwn — one with runtime_version, which the plugin's own
// calls never have). A check-in read before that is a read whose query the page
// could only partly build, and the campaign's answer to it is not this
// account's (see checkinOf's complete).
export const OWN_QUERY = js(`return !!commonQueryOwn();`)

// QUOTA asks the app's own page for the plan's allowance, the way the
// page's 订阅 view does (its cookies sign the call). The body is the app's
// own (product_line membership); with the app's query beside it Doubao also
// answers the amounts — used_amount / total_amount, quota_remaining_amount —
// while the bare path answers the percentages alone, so the bare path is the
// fallback for a query Doubao doesn't take.
export const QUOTA = js(`
  const read = async (url) => {
    const r = await fetch(url, { method: "POST", credentials: "include", headers: { "content-type": "application/json" }, body: JSON.stringify({ product_line: "membership" }) });
    const t = await r.text();
    let j = null;
    try { j = JSON.parse(t); } catch {}
    return { status: r.status, body: j };
  };
  const query = commonQuery();
  const path = "https://www.doubao.com/alice/commerce/sale/subscription/quota/summary/";
  try {
    let got = query ? await read(path + "?" + query) : null;
    if (!got || !got.body || got.body.code !== 0) got = await read(path);
    return got;
  } catch (e) { return { error: String(e && e.message || e) }; }
`)

// ALICE posts a JSON body to one of Doubao's /alice/ paths the way the
// page's own calls go: with its cookies and the query its other calls carry
// (commonQuery; msToken and a_bogus left out, as LIST leaves them). It
// answers {status, body} or, when nothing answered, {error}.
export const ALICE = (path, body) => js(`
  const query = commonQuery();
  try {
    const r = await fetch("https://www.doubao.com" + ${JSON.stringify(path)} + (query ? "?" + query : ""), { method: "POST", credentials: "include", headers: { "content-type": "application/json" }, body: ${JSON.stringify(JSON.stringify(body ?? {}))} });
    const t = await r.text();
    let j = null;
    try { j = JSON.parse(t); } catch {}
    return { status: r.status, body: j };
  } catch (e) { return { error: String(e && e.message || e) }; }
`)

// Doubao's daily check-in (签到) has two surfaces, both read from the app's
// own bundle (UgCampaignApiService). Which one an account gets is Doubao's,
// and it has no make-up check-in (补签):
//
//   1. the desktop app's own 每日签到 task (daily_signin) of its PC incentive
//      campaign — what the app shows as 每日签到 / "每天签到领 200 额度". Its
//      detail says whether today is already in (daily_checkin) and what the
//      streak is; landing/checkin presses it. That press is idempotent: a
//      second one the same day answers checked_in with idempotent true and the
//      day's reward, so a check-in magpie isn't sure it made claims nothing
//      twice.
//   2. the landing page of the growth campaign (豆包探索计划), for the
//      accounts Doubao still shows it to: landing/get says what to show, and a
//      签到 button there reports the press (landing/report) and checks in.
//
// An account with neither gets no 签到 today — that is "inactive", not a
// failure.
export const LANDING = "/alice/ug/campaign/landing/get"
export const CHECKIN = "/alice/ug/campaign/landing/checkin"
export const REPORT = "/alice/ug/campaign/landing/report"
export const DETAIL = "/alice/ug/campaign/v3/detail/"
// CHECKIN_GROUP is the campaign the app's 每日签到 belongs to (its bundle's
// own constant), SIGNIN the task inside it.
export const CHECKIN_GROUP = "pc_incentive_task_mvp_v3"
const SIGNIN = "daily_signin"

// landing/get's chosen_type: 1 the check-in page, 2 the page after it (today
// is in), 3 cards. A button's type: button_type on the pages, interaction_type
// on a card; 2 is 签到 on both.
const MAIN_PAGE = 1, CHECKED_IN = 2, CARDS = 3, CHECK_IN = 2
// reward_status 4 is a check-in whose reward failed
const REWARD_FAILED = 4

const words = (info) => [info?.title, info?.content].map((s) => String(s ?? "").trim()).filter(Boolean).join("，")

// refusal is a reply that isn't Doubao's yes, as magpie's outcome: codes 0
// and 200 (or none) are the page's yes.
function refusal(read, what) {
  if (read?.error) throw new DoubaoError(`${what}没有回复：${read.error}`, "doubao_network")
  if (read?.status === 401 || read?.status === 403) return { outcome: "failed", message: "豆包登录已过期，请重新登录豆包工作窗口。" }
  const b = read?.body
  if (!b || typeof b !== "object") return { outcome: "failed", message: `${what}的回复不是 JSON（HTTP ${read?.status ?? "?"}）` }
  if (b.code != null && !["0", "200"].includes(String(b.code))) {
    // the app's own query missing is Doubao's 系统错误: said as what it is,
    // not as the account having nothing
    if (Number(b.code) === NOT_QUERY_CODE)
      return { outcome: "failed", message: `${what}失败：豆包没有认这次请求（系统错误）。请在豆包工作窗口打开后重试。` }
    return { outcome: "failed", message: `${what}失败：${b.msg || b.message || "code " + b.code}` }
  }
  return null
}

// offerOf is the 签到 button landing/get offers: on the check-in page, or
// on a card (whose press is reported with the card's id).
function offerOf(d) {
  const type = Number(d?.chosen_type)
  if (type === MAIN_PAGE && (d.main_page_info?.buttons ?? []).some((b) => Number(b?.button_type) === CHECK_IN)) return {}
  if (type === CARDS)
    for (const c of d.landing_cards ?? []) {
      const b = (c?.buttons ?? []).find((b) => Number(b?.interaction_type) === CHECK_IN)
      if (b && c.card_id) return { card: { card_id: String(c.card_id), ...(b.button_id ? { button_id: String(b.button_id) } : {}) } }
    }
  return null
}

// signinOf reads the 每日签到 task of the PC incentive campaign out of its
// detail, as the app's own page does: {checked_in_today, continuous_days,
// reward, reward_status, ...}, or null when that campaign offers this account
// no 签到 at all.
export function signinOf(read) {
  const tasks = read?.body?.data?.tasks
  const task = (Array.isArray(tasks) ? tasks : []).find((t) => t?.campaign_code === SIGNIN)
  if (!task) return null
  return task.daily_checkin && typeof task.daily_checkin === "object" ? task.daily_checkin : {}
}

// pressCheckIn presses the app's 签到 (landing/checkin) and says the reply as
// magpie's outcome. The press report beside it (landing/report) is the landing
// page's own instrumentation — event_type user_operate, biz_event_name
// check_in, and the card the button sits on when it sits on one — so it goes
// out only for a landing page's press: `report` is false for the campaign's
// own 每日签到, which is not a landing page and whose press the app reports, if
// at all, through the campaign's own calls.
async function pressCheckIn(call, newId, { card, report = true } = {}) {
  // the page reports the press beside the check-in and doesn't wait for it
  const pressed = report
    ? call(REPORT, { event_type: "user_operate", biz_event_name: "check_in", ...(card ? { card_event: { ...card, event_id: newId() } } : {}) }).catch(() => {})
    : Promise.resolve()
  let got
  try {
    got = await call(CHECKIN, {})
  } finally {
    await pressed
  }
  const refused = refusal(got, "豆包签到")
  if (refused) return refused
  const r = got.body.data ?? {}
  if (!r.checked_in) return { outcome: "failed", message: got.body.msg || got.body.message || "豆包没有完成签到" }
  const streak = Number(r.continuous_days)
  const credit = Number(r.reward_amount)
  const lost = Number(r.reward_status) === REWARD_FAILED
  // idempotent: today's check-in was already in, and this press granted
  // nothing new — the day's check-in is done, not one magpie just made
  const already = r.idempotent === true
  return {
    outcome: already ? "done" : "claimed",
    ...(streak > 0 ? { streak } : {}),
    ...(credit > 0 && !lost ? { credit } : {}),
    ...(lost ? { message: "已签到，但豆包这次没有发放签到奖励" } : already ? { message: "今日已签到" } : {}),
  }
}

// checkinOf checks the account in the way the app's own 签到 button does,
// through call(path, body) ({status, body} or {error}), and says it as
// magpie's check-in outcome. `complete` says the query the calls carried was
// the app's own (commonQueryOwn): the campaign detail answers for this account
// only to one that has runtime_version, so a detail read with a query built
// without it is not a "this account has no 签到" — it is a read that told
// nothing, and it is said as a failure to try again rather than as `inactive`.
// A request nothing answered is thrown.
export async function checkinOf(call, { newId = randomUUID, complete = true } = {}) {
  // the app's own 每日签到 task first: one read says whether Doubao gives this
  // account one today and whether it is already in
  const detail = await call(DETAIL, { campaign_group_code: CHECKIN_GROUP })
  const trouble = refusal(detail, "读取豆包签到")
  const signin = trouble ? null : signinOf(detail)
  if (signin) {
    const streak = Number(signin.continuous_days) > 0 ? Number(signin.continuous_days) : 0
    const reward = Number(signin.reward?.reward_amount) > 0 ? Number(signin.reward.reward_amount) : 0
    if (signin.checked_in_today) {
      const said = [streak > 0 ? `已连续 ${streak} 天` : "", reward > 0 ? `今天领 ${reward} 额度` : ""].filter(Boolean)
      return {
        outcome: "done",
        ...(streak > 0 ? { streak } : {}),
        ...(reward > 0 ? { credit: reward } : {}),
        message: "今日已签到" + (said.length ? `（${said.join("，")}）` : ""),
      }
    }
    const got = await pressCheckIn(call, newId, { report: false })
    // the reply of a press that landed names no amount when Doubao already
    // handed the day's reward out: the task's own reward is the day's
    if (got.outcome === "claimed") {
      if (!(got.credit > 0) && reward > 0 && Number(signin.reward_status) !== REWARD_FAILED) got.credit = reward
      if (!(got.streak > 0) && streak > 0) got.streak = streak
    }
    return got
  }
  // the accounts Doubao still shows the growth campaign's landing page to
  const landing = await call(LANDING, {})
  const no = refusal(landing, "读取豆包签到")
  if (no) return no
  const d = landing.body.data ?? {}
  if (Number(d.chosen_type) === CHECKED_IN) return { outcome: "done", ...(words(d.complete_page_info) ? { message: words(d.complete_page_info) } : {}) }
  const offer = offerOf(d)
  if (!offer) {
    // Doubao answered, and nothing of its is a 签到: the account has none
    // today. A read that failed is said as it failed, not as this — and a
    // query built without the app's own runtime_version makes even that
    // answer not this account's, so it is asked again later instead.
    if (trouble) return trouble
    if (!complete) return { outcome: "failed", message: "豆包工作的页面还没有发出自己的请求，这次读到的可能不是这个账号的活动：稍后再试。" }
    return { outcome: "inactive", message: "豆包今天没有给这个账号签到入口（签到由豆包按账号推送）。" }
  }
  const got = await pressCheckIn(call, newId, { card: offer.card })
  if (got.outcome === "claimed" && !got.message && words(d.complete_page_info)) got.message = words(d.complete_page_info)
  return got
}

// BOT_ID is the bot Doubao's page names when it asks for its action bar
// (the app's code has it as a constant); without it brief_list answers
// 710010202.
export const BOT_ID = "7338286299411103781"

// LIST asks Doubao for the action bar its own page builds the model menu
// from (POST /alice/slot/action_bar_v3/brief_list), the way the page does:
// with the page's cookies and the query its own calls carry (commonQuery).
// It returns the deep-thinking entry's menu_conf_v2 with the icons left out.
// The request is bounded by LIST_TIMEOUT_MS (45 s, comfortably under the 60 s
// CDP default): a hung request is a failed read of this list (listRows retries
// once), never a 60 s CDP timeout. The body is read inside the same try, so
// an abort in the middle of the response keeps its timeout classification.
export const LIST_TIMEOUT_MS = 45000
export const LIST = js(`
  const query = commonQuery();
  const url = "https://www.doubao.com/alice/slot/action_bar_v3/brief_list" + (query ? "?" + query : "");
  try {
    const r = await fetch(url, { method: "POST", credentials: "include", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(${LIST_TIMEOUT_MS}), body: JSON.stringify({ bot_id: ${JSON.stringify(BOT_ID)}, language_code: "zh" }) });
    const body = await r.text();
    let j = null;
    try { j = JSON.parse(body) } catch {}
    if (!j || j.code !== 0) return { status: r.status, code: j && j.code, msg: j && j.msg };
    const e = ((j.data && j.data.entry_list) || []).find((e) => e.action_bar_key === "coco_deep_thinking");
    const v = e && e.active_switch_conf && e.active_switch_conf.menu_conf_v2;
    const bare = (x) => JSON.parse(JSON.stringify(x == null ? null : x, (k, val) => (/icon/i.test(k) ? undefined : val)));
    return { status: r.status, code: 0, conf: bare(v) };
  } catch (e) { return { error: String(e && e.message || e) }; }
`)

const HOUR = 3600000

// waitPageReady polls STATE until the page has both a signed-in account and
// its editor mounted. A cold window answers before its chat page finished
// loading (measured 19.9 s after a process start), and reading a control from
// it then is a false "no button", so the caller waits here instead. A document
// being replaced by a navigation is not an error: the next look finds the new
// one. Each evaluation is bounded by the window that is left, never by the
// 60 s CDP default. The last read is returned so the caller can say which half
// was missing.
export async function waitPageReady(page, { timeoutMs = 30000, pollMs = 300, signal } = {}) {
  const until = Date.now() + timeoutMs
  let s = { signedIn: false, input: false }
  for (;;) {
    const left = Math.max(1, until - Date.now())
    try { s = await page.eval(STATE, { timeoutMs: left }) } catch { s = { signedIn: false, input: false } }
    if (s?.signedIn && s?.input) return s
    if (Date.now() >= until) return s
    signal?.throwIfAborted()
    await sleep(Math.min(pollMs, Math.max(0, until - Date.now())), signal)
  }
}

// listRows reads brief_list and turns the reply into model rows, retrying a
// timeout or network failure once (500 ms apart). Both reads failing is a
// doubao_ui error naming what failed; what that means is the caller's call:
// doctor.model-list fails its step, discover falls back to the menu.
export async function listRows(page, { signal, attempts = 2, gapMs = 500 } = {}) {
  let why = ""
  for (let i = 1; i <= attempts; i++) {
    if (i > 1) await sleep(gapMs, signal)
    let read
    try { read = await page.eval(LIST) } catch (e) { why = `brief_list fetch timeout（${String(e?.message ?? e)}）`; continue }
    if (read?.error) {
      const message = String(read.error)
      why = /timeout|timed out|abort/i.test(message) ? `brief_list fetch timeout（${message}）` : `brief_list 请求失败（${message}）`
      continue
    }
    const rows = listOf(read)
    if (rows) return rows
    why = `brief_list 回复里没有工作任务模型列表（status=${read?.status ?? "?"} code=${read?.code ?? "?"}）`
  }
  throw new DoubaoError("豆包读取模型列表失败：" + why, "doubao_ui")
}

// resolveModel picks the model a request runs on: the one the caller named,
// or — when it named none — glm-5.4, then 自动 for an older client whose list
// has no glm-5.4. An explicit 自动 is accepted only after this process has
// read the client's own list (liveVerified = true): 147.0.7727.149 has no
// 自动, and neither a disk cache nor the built-in table may make it look
// selectable. A model the client doesn't have is doubao_model, never a
// silent fallback.
export async function resolveModel(db, model, { signal, inTask = false, page = null } = {}) {
  const wanted = String(model ?? "").trim()
  const keys = () => Object.keys(db.modelList()).join("、")
  const missing = () => new DoubaoError(`豆包的模型表里没有「${wanted}」（已刷新菜单仍没有）。可用模型：` + keys(), "doubao_model")
  const discoverOpts = page ? { signal, inTask, page } : { signal, inTask }
  if (!wanted) {
    const pick = () => lookup(db.modelList(), "glm-5.4") ?? lookup(db.modelList(), "auto")
    let m = pick()
    if (!m) {
      try { await db.discover(discoverOpts) } catch {}
      m = pick()
    }
    if (!m) throw new DoubaoError("豆包的模型表里没有默认模型「glm-5.4」或「自动」（已刷新菜单仍没有）。可用模型：" + keys(), "doubao_model")
    return m
  }
  if (/^(auto|自动)$/i.test(wanted)) {
    // 显式 auto 的查表键统一成表里的键：`AUTO` / `自动` / `auto` 指同一个
    // 条目，否则大小写不同的写法会在同一张已实读表里判成「没有」。
    if (!db.liveVerified) await db.discover(discoverOpts)
    const m = lookup(db.modelList(), "auto")
    if (!m) throw missing()
    return m
  }
  let m = lookup(db.modelList(), wanted)
  if (!m) {
    try { await db.discover(discoverOpts) } catch {}
    m = lookup(db.modelList(), wanted)
  }
  if (!m) throw missing()
  return m
}

// amountOf reads one of Doubao's own amounts ("1,400") as a number; 0 when it
// says none.
const amountOf = (v) => {
  const n = Number(String(v ?? "").replace(/[,\s]/g, ""))
  return Number.isFinite(n) && n > 0 ? n : 0
}

// compact writes a number back as Doubao does ("1,400").
const compact = (n) => n.toLocaleString("en-US")

// quotaOf turns quota/summary into magpie's usage: the plan's short name and
// one window per limit, as a percent used.
//
// Doubao splits an account's allowance into sections and any of them can be
// the whole of it: a paid plan's limits are in window_limit_section, an
// enterprise plan's in enterprise_window_limit_section, and the gift quotas
// of its campaigns (活动赠送额度 — what a free account has) in
// incentive_quota_section. Reading only the first two left a free account
// with no quota at all ("当前套餐没有额度限制数据"), which is what
// incentive_quota_section is read for here; every *_window_limit_section is
// read, so a section Doubao adds later is not lost either.
//
// A window names its span when the reply gives one (a plan's 5 小时 / 每周 /
// 本月); a campaign's quota has no start (start_time 0) and is named as
// Doubao names the group (活动赠送额度). The amounts, when the reply carries
// them, are shown as 已用 / 总量.
export function quotaOf(read) {
  const d = read?.body?.data
  if (!d || typeof d !== "object") return null
  // every section that has window limits: the plan's own window_limit_section,
  // an enterprise plan's, the campaigns' incentive_quota_section and any
  // section Doubao adds later
  const sections = Object.keys(d).filter((k) => Array.isArray(d[k]?.window_limit_groups))
  // the plan's own section first, then the rest as Doubao lists them
  sections.sort((a, b) => (a === "window_limit_section" ? -1 : b === "window_limit_section" ? 1 : 0))
  const windows = []
  for (const key of sections) {
    const s = d[key] ?? {}
    const exhausted = s.usage_exhausted === true
    for (const g of s.window_limit_groups ?? []) {
      const group = String(g?.feature_group_name ?? "").trim()
      for (const w of g?.window_limits ?? []) {
        const pct = Number(w?.used_percent)
        if (!Number.isFinite(pct)) continue
        const start = Number(w?.start_time) || 0
        const end = Number(w?.end_time) || 0
        const span = end - start
        let name = group || "额度"
        if (start > 0 && span > 0) name = span <= 6 * HOUR ? "5 小时" : span <= 8 * 24 * HOUR ? "每周" : "本月"
        const out = { name, used: exhausted ? 100 : Math.max(0, Math.min(100, pct)) }
        const used = amountOf(w?.used_amount)
        const total = amountOf(w?.total_amount)
        if (total > 0) Object.assign(out, { display: `${compact(used)} / ${compact(total)} 额度`, amount: used, limit: total, unit: "额度" })
        else if (w?.less_than_one_percent && pct === 0) out.display = "不到 1%"
        if (end > 0) out.resetsAt = new Date(end).toISOString()
        windows.push(out)
      }
    }
  }
  return { plan: String(d.current_subscription?.display?.short_name || d.current_subscription?.display?.product_name || ""), windows }
}

export const usageOf = (raw) => {
  try {
    const u = typeof raw === "string" ? JSON.parse(raw) : raw
    const n = ["system_prompt", "messages", "skills", "tools"].reduce((s, k) => s + (Number(u?.[k]) || 0), 0)
    return n > 0 ? n : 0
  } catch {
    return 0
  }
}

// A spent allowance is no error on Doubao's page. In place of running the
// task, Doubao answers with a reply of its own, as ordinary text (aaron0x10
// on X, 2026-11):
//
//   本月额度已用完，下个月恢复为你服务。升级到标准套餐畅享更多额度。
//
//   升级正式订阅
//
// Given to the agent as the model's answer, it ended the agent's work. It is
// a 429 instead (doubao_quota), with Doubao's own words, so magpie rests the
// account and asks the next one. Only a reply that is that notice whole is
// one: its head (本月, or a shorter window's 本周, 今日, 今天), maybe when it
// is back, then nothing but lines offering an upgrade. An answer that only
// mentions 额度 is an answer.
const SPENT_HEADS = ["本月", "本周", "今日", "今天"].map((s) => s + "额度已用完")
const SPENT = /^(本月|本周|今日|今天)额度已用完(?:[，,]\s*(下个月|下月|下周|明天|明日)恢复为你服务)?[。！!.]?/
// the longest a notice is: a reply longer than this is an answer
const SPENT_MAX = 160

// spentNotice reads a whole reply as Doubao's notice that the allowance is
// spent: { words, when } (when: 下个月, 明天..., "" when it doesn't say), or
// null when the reply is anything else.
export function spentNotice(text) {
  const t = String(text ?? "").trim()
  if (!t || t.length > SPENT_MAX) return null
  const m = t.match(SPENT)
  if (!m) return null
  // what may follow the head: the upgrade offer, sentence by sentence or
  // line by line, each beginning 升级
  const rest = t.slice(m[0].length).split(/[。！!\n]+/).map((s) => s.trim()).filter(Boolean)
  if (!rest.every((s) => s.startsWith("升级") && s.length <= 30)) return null
  return { words: t.replace(/\s*\n\s*/g, " "), when: m[2] ?? "" }
}

// maySpend says whether a reply still growing could be that notice: empty
// yet, part of a head, or a head and short enough. A stream holds such a
// reply back, so a notice is a 429 and never an answer begun.
export function maySpend(text) {
  const t = String(text ?? "").trimStart()
  if (!t) return true
  if (SPENT_HEADS.some((h) => h.startsWith(t))) return true
  return SPENT_HEADS.some((h) => t.startsWith(h)) && t.length <= SPENT_MAX
}

// BEIJING is the clock Doubao's allowance runs on: Doubao is ByteDance's
// China service, so a month (or a day, or a week) is Beijing's, UTC+8 with
// no summer time.
const BEIJING = 8 * HOUR

// backAt is when a notice's "下个月 恢复为你服务" says the allowance is
// back, in ms: the start of next month, tomorrow or next Monday on Beijing's
// clock. 0 when it doesn't say.
export function backAt(when, now = Date.now()) {
  const d = new Date(now + BEIJING) // read in UTC, its fields are Beijing's
  const y = d.getUTCFullYear(), m = d.getUTCMonth(), day = d.getUTCDate()
  if (when === "下个月" || when === "下月") return Date.UTC(y, m + 1, 1) - BEIJING
  if (when === "明天" || when === "明日") return Date.UTC(y, m, day + 1) - BEIJING
  if (when === "下周") return Date.UTC(y, m, day + 7 - ((d.getUTCDay() + 6) % 7)) - BEIJING
  return 0
}

// spentError is the doubao_quota error for a notice: a 429 with Doubao's
// words and, when it says, the time it is back (resetsAt, ms).
export function spentError(notice, now = Date.now()) {
  const at = backAt(notice.when, now)
  return new DoubaoError("豆包工作：" + notice.words, "doubao_quota", { status: 429, ...(at > now ? { resetsAt: at } : {}) })
}

// CACHE is the models.json format: 4 since 147.0.7727.149 replaced 自动 with
// the 轻快 / 均衡 / 深入 档位 — a v3 cache still lists 自动, which the new
// client's menu doesn't have, so it must be read again before an explicit
// 自动 is trusted; 3 since the list's tag_list gives each model's 倍率
// (0.1.20); 2 was the list from brief_list.
const CACHE = 4

// CHAT_ONLY are the 对话 menu's models, which 0.1.9 could list
const CHAT_ONLY = ["快速", "专家"]

// rateIn finds the multiple the model menu shows for the model named label:
// its row is the one with that name, or that name and a badge ("Kimi K3
// 0.65x") when no other model has the longer name.
export function rateIn(menu, label, rows = []) {
  for (const r of menu ?? []) {
    const l = String(r?.label ?? "").trim()
    if (l === label) return Number(r.rate) || rateOf(r.lines)
  }
  for (const r of menu ?? []) {
    const l = String(r?.label ?? "").trim()
    if (l.startsWith(label + " ") && !rows.some((o) => o.label !== label && l.startsWith(o.label) && o.label.length > label.length))
      return Number(r.rate) || rateOf([l.slice(label.length), ...(r.lines ?? [])])
  }
  return 0
}

export class DoubaoError extends Error {
  constructor(message, code, extra = {}) {
    super(message)
    Object.assign(this, { code }, extra)
  }
}

// Doubao drives the app. One request runs at a time: there is one window.
// queryWait is how long a check-in waits for the app's own first call after a
// window that has only just opened: a cold launch here took 6.4s from the
// window answering to its first request, so 8s had little room, and magpie
// gives a check-in 25s. menuWindowMs/menuAttemptMs/menuGapMs bound the model
// menu read (see readModelMenu); tests shorten them to stay in milliseconds.
export class Doubao {
  constructor({ app, openPage = Page.open, poll = 150, idle = 180000, fresh = 6 * 60 * 60 * 1000, queryWait = 15000, sendTimeout = 15000, menuWindowMs = MENU_WINDOW_MS, menuAttemptMs = MENU_ATTEMPT_MS, menuGapMs = MENU_GAP_MS, concurrency = 1, pagePool = null, channel, log = (...a) => console.error("[doubao-acp]", ...a) } = {}) {
    if (!app) {
      const c = choose(process.platform, os.homedir(), fs.existsSync, systemHints, { channel })
      // 后台页面默认被 Chromium 节流（隐藏页面定时器降频），多开页面并行时
      // 一个 8s 的任务会拖到 200s+。禁用三种后台节流，让多页面并行可用。
      app = new App({
        binary: c.binary,
        dataDir: c.dataDir,
        owns,
        args: [
          "--disable-background-timer-throttling",
          "--disable-renderer-backgrounding",
          "--disable-backgrounding-occluded-windows",
        ],
      })
    }
    this.app = app
    Object.assign(this, { openPage, poll, idle, fresh, queryWait, sendTimeout, menuWindowMs, menuAttemptMs, menuGapMs })
    this.missAt = 0
    this.readAt = 0
    this.cacheFile = this.app?.dataDir ? path.join(this.app.dataDir, "models.json") : ""
    this.table = null
    this.tableAt = 0
    // liveVerified says this process has read the client's own list (LIST or
    // its menu) at least once. A table loaded from models.json or the
    // built-in MODELS is for showing candidates only: an explicit 自动 is
    // confirmed against a live read before it is picked (see resolveModel).
    this.liveVerified = false
    this.page = null
    this.queue = Promise.resolve()
    // concurrency > 1 lets turns of different works run at once, each on a
    // page leased from the cross-process page pool; 1 is the serial path.
    this.concurrency = concurrency
    this.pool = pagePool
    this.log = log
  }

  // parallel says this adapter may lease pages for concurrent turns: asked
  // for, and the app can be started and has a data directory for the leases.
  get parallel() {
    return this.concurrency > 1 && typeof this.app?.start === "function" && !!this.app?.dataDir
  }

  // borrow gives the page one turn runs on. On the serial path it is the one
  // window connect() gives. Otherwise it is a lease from the page pool: the
  // primary window only (primaryOnly) or any page, the one already on this
  // work's dialog first. The caller releases it when the turn is over.
  async borrow(signal, { workScope, primaryOnly = false, timeoutMs = 0, excludeTargetIds = null } = {}) {
    if (!this.parallel) return { page: await this.connect(signal), lease: null, degraded: false, release: async () => {} }
    const port = await this.app.start({ signal })
    scheduleHideWindow(this.app?.binary)
    this.pool ??= createPagePool(this.app.dataDir, { maxConcurrency: this.concurrency, log: this.log })
    const conversationId = workScope ? (readWorkConversationId(this, workScope)?.conversationId || "") : ""
    return this.pool.acquire({ port, workKey: workScope ? workKeyOf(workScope) : "", conversationId, primaryOnly: primaryOnly || !workScope, signal, timeoutMs, excludeTargetIds })
  }

  // modelList is what the plugin offers: the list read last time, or the
  // fallback before it has ever been read. It never opens the app — the
  // list is read by discover(), on sign-in and on a stale request. A
  // models.json older than CACHE is not used: up to 0.1.9 it could hold the
  // 对话 menu's 快速 and 专家, so it is read again.
  modelList() {
    if (this.table) return this.table
    try {
      const d = JSON.parse(fs.readFileSync(this.cacheFile, "utf8"))
      if (d?.v === CACHE && d?.models && typeof d.at === "number" && Object.keys(d.models).length) {
        this.table = d.models
        this.tableAt = d.at
        return this.table
      }
      // an older one keeps its models, less the 对话 menu's, until the
      // next read (#1117: a model picked from it was dropped when an
      // update made it unreadable); it counts as never read
      const old = Object.fromEntries(Object.entries(d?.models ?? {}).filter(([, m]) => m?.label && !CHAT_ONLY.includes(m.label)))
      if (Object.keys(old).length) {
        this.table = old
        this.tableAt = 0
        return this.table
      }
    } catch {}
    this.table = { ...MODELS }
    this.tableAt = 0
    return this.table
  }

  stale() {
    this.modelList()
    return !this.tableAt || Date.now() - this.tableAt > this.fresh
  }

  #save(table) {
    this.table = table
    this.tableAt = Date.now()
    if (!this.cacheFile) return
    try {
      writeFileAtomicSync(this.cacheFile, JSON.stringify({ v: CACHE, at: this.tableAt, models: table }, null, 1))
    } catch {}
  }

  // discover reads the models Doubao's 工作任务 offers and keeps them. It
  // asks Doubao's own list first (LIST), the one the page builds its menu
  // from, after the page has made its own first call (a window that only just
  // opened has not). When two reads of that list fail, it falls back to the
  // model menu of a new work task: the page may sit on a 对话 page, whose menu
  // (快速, 专家) is another list. A menu that is also empty or broken is a
  // doubao_ui error; the built-in table is never returned or written back as
  // if it had been read. Nothing is sent, so no task runs. inTask says the
  // page is on a new work task already (ask), so its menu is read too, for the
  // multiple each model costs, which only the menu shows.
  async discover({ signal, inTask = false, launch = true, page: providedPage = null } = {}) {
    const page = providedPage ?? await this.connect(signal, { launch })
    const old = this.modelList()
    await this.ownQuery(page, { signal })
    let rows = null
    let listError = null
    try { rows = await listRows(page, { signal }) } catch (e) { listError = e }
    let menu = null
    if (!rows || inTask) {
      if (!inTask) {
        const why = await page.eval(NEW_TASK)
        if (why && !rows) throw new DoubaoError("豆包读取模型列表失败：" + why, "doubao_ui")
      }
      if (rows) {
        // 已有 LIST 行、只补每个模型的倍率：菜单读一次就够，读不到不影响结果
        let read
        try { read = await page.eval(MENU) } catch (e) { read = { error: String(e?.message ?? e) } }
        menu = read?.rows ?? null
      } else {
        // 菜单是唯一数据源：给满窗口（冷客户端 25.6s 才出 20 行），窗口内
        // 逐轮关菜单重开；窗口耗尽仍空则判 doubao_ui，不回退内置表。
        const read = await readModelMenu(page, { signal, windowMs: this.menuWindowMs, attemptMs: this.menuAttemptMs, gapMs: this.menuGapMs })
        if (!read?.rows?.length) throw new DoubaoError(`豆包读取模型列表失败：${listError ? listError.message + "；" : ""}模型菜单${read?.error ? "报错（" + read.error + "）" : "为空"}`, "doubao_ui")
        menu = read.rows
      }
    }
    if (!rows) rows = menu
    else if (menu) rows = rows.map((r) => ({ ...r, rate: rateIn(menu, r.label, rows) }))
    if (!rows || !rows.length) throw new DoubaoError(`豆包读取模型列表失败：${listError ? listError.message + "；" : ""}模型菜单为空`, "doubao_ui")
    const table = tableFrom(rows)
    this.liveVerified = true
    // a model whose multiple the menu didn't show this time keeps the one
    // it showed before
    for (const m of Object.values(table)) {
      const was = Object.values(old).find((o) => o?.label === m.label)
      if (!(m.rate > 0) && was?.rate > 0) m.rate = was.rate
    }
    this.#save(table)
    return table
  }

  // ensureList reads the menu once when it has never been read, for an
  // account that signed in before the plugin read menus (or whose sign-in
  // read failed): without it the list stays at the three built-in models
  // until the first request. It reads it only from a window already open:
  // a model list is no reason to bring Doubao up (#1117), so a closed one
  // is read on the next request. A failed read is tried again after a
  // minute. It queues behind a running ask.
  async ensureList({ signal } = {}) {
    this.modelList()
    if (this.tableAt || !this.app?.running || !this.cacheFile) return
    if (Date.now() - this.readAt < 60000) return
    this.readAt = Date.now()
    const run = this.queue.then(() => this.tableAt || this.discover({ signal, launch: false }))
    this.queue = run.catch(() => {})
    try { await run } catch {}
  }

  // known says whether Doubao offers model. A model the list read last
  // doesn't have sends the plugin back to the menu at once (Doubao adds
  // models between reads, #1048), at most once a minute, so a client
  // asking for a name Doubao never had doesn't open the menu each time.
  // The read waits its turn behind a running ask: both press the same
  // controls.
  async known(model, { signal } = {}) {
    if (lookup(this.modelList(), model)) return true
    if (!this.app?.start || Date.now() - this.missAt < 60000) return false
    this.missAt = Date.now()
    const run = this.queue.then(() => this.discover({ signal }))
    this.queue = run.catch(() => {})
    try { await run } catch { return false }
    return !!lookup(this.modelList(), model)
  }

  // quota reads the plan's allowance through the app's page, from a
  // window already open only: a usage read never brings Doubao up
  // (#1117), it says the window is closed instead.
  async quota({ signal } = {}) {
    if (!(this.page && !this.page.closed)) {
      if (!this.app?.start) throw new DoubaoError("没有找到豆包。", "app_missing")
      if (this.app.dataDir && !fs.existsSync(this.app.dataDir)) throw new DoubaoError("还没有登录过豆包工作窗口。", "doubao_signin")
    }
    const page = await this.connect(signal, { launch: false })
    return page.eval(QUOTA)
  }

  // checkin presses Doubao's daily 签到 through the app's page, from a
  // window already open only, as quota reads: a check-in never brings
  // Doubao up (#1117).
  async checkin({ signal } = {}) {
    if (!(this.page && !this.page.closed)) {
      if (!this.app?.start) throw new DoubaoError("没有找到豆包。", "app_missing")
      if (this.app.dataDir && !fs.existsSync(this.app.dataDir)) throw new DoubaoError("还没有登录过豆包工作窗口。", "doubao_signin")
    }
    const page = await this.connect(signal, { launch: false })
    // a window that has only just opened has made no call of its own yet, and
    // the query the page can build alone lacks runtime_version, which the
    // campaign's detail needs to answer for this account: wait a moment for
    // the app's first call, and say `complete` when there was one
    const complete = await this.#ownQuery(page, signal)
    return checkinOf((p, body) => page.eval(ALICE(p, body)), { complete })
  }

  // #ownQuery waits up to queryWait for the page to make a call of its own
  // (OWN_QUERY), and says whether it did. A document being replaced by a
  // navigation is not an error here: the next look finds the new one.
  async #ownQuery(page, signal) {
    return this.ownQuery(page, { signal })
  }

  // ownQuery is the wait above with its own limits: doctor.model-list waits
  // 8000 ms for the page's first call, discover its queryWait (15000 ms).
  async ownQuery(page, { signal, timeoutMs = this.queryWait, pollMs = 250 } = {}) {
    for (const until = Date.now() + timeoutMs; ; ) {
      try { if (await page.eval(OWN_QUERY)) return true } catch {}
      if (Date.now() >= until) return false
      await sleep(Math.min(pollMs, Math.max(0, until - Date.now())), signal)
    }
  }

  // connect gives the page of the app's chat window, starting the app
  // when launch says so; without it a closed app is the app_closed error
  async connect(signal, { launch = true } = {}) {
    if (this.page && !this.page.closed) return this.page
    let port
    if (launch) {
      port = await this.app.start({ signal })
      // 由适配器拉起时：把窗口最小化并从任务栏隐藏（纯后台）。DOUBAO_HIDE_WINDOW=0 关闭。
      scheduleHideWindow(this.app?.binary)
    } else {
      port = this.app?.running ? await this.app.running() : 0
      if (!port) throw new DoubaoError("豆包工作窗口没有打开：额度和模型列表在它打开时读取，下一次请求会打开它。", "app_closed")
    }
    this.page = await this.openPage(port, (t) => isChat(t.url))
    if (!this.page) throw new DoubaoError("豆包的对话窗口没有打开。请在豆包里打开一个对话窗口后再试。", "doubao_no_window")
    return this.page
  }

  async state(signal) {
    const page = await this.connect(signal)
    return page.eval(STATE)
  }

  // waitSignedIn opens the app and waits until the user has signed in to
  // it, for a first sign-in.
  async waitSignedIn({ timeout = 300000, signal } = {}) {
    const until = Date.now() + timeout
    for (;;) {
      let s
      // the app not starting is said at once; a window still loading is
      // waited for
      try { s = await this.state(signal) } catch (e) { if (String(e?.code ?? "").startsWith("app_") || signal?.aborted) throw e; s = null }
      if (s?.signedIn && s.name) return s
      if (Date.now() > until) return null
      await sleep(1500, signal)
    }
  }

  // ask runs one prompt in a new task. onUpdate gets each new read of the
  // reply ({text, reasoning}); it returns the finished read. Without a work
  // scope, or on the serial path (concurrency 1), a cross-process lock
  // guarantees two Doubao agents never drive the single app window at the
  // same time. With a work scope and concurrency > 1 the turn holds the
  // work's own lock (one dialog is never driven twice) and a page leased
  // from the page pool, so different works run at once.
  ask(prompt, opts = {}) {
    const dataDir = this.app?.dataDir || os.tmpdir()
    if (this.parallel && opts.workScope) {
      const workLock = makeWorkLock(dataDir, JSON.stringify(opts.workScope))
      return (async () => {
        await workLock.acquire({ signal: opts.signal, timeoutMs: opts.lockTimeoutMs ?? 0 })
        try {
          return await this.#ask(prompt, opts)
        } finally {
          workLock.release()
        }
      })()
    }
    const lock = makeLock(dataDir)
    const run = this.queue.then(async () => {
      // 等锁不设固定上限：直到前一个任务释放或调用方取消（signal abort）。
      await lock.acquire({ signal: opts.signal, timeoutMs: opts.lockTimeoutMs ?? 0 })
      try {
        return await this.#ask(prompt, opts)
      } finally {
        lock.release()
      }
    })
    this.queue = run.catch(() => {})
    return run
  }

  // draw asks a new task for n pictures (drawPrompt) and gives the URLs
  // of what it drew, at full size. The task runs on the default model (see
  // resolveModel), as the agent only calls Doubao's image tool (Seedream).
  async draw({ prompt, n = 1, size = "", signal } = {}) {
    const r = await this.ask(drawPrompt({ prompt, n, size }), { signal, images: true })
    return { images: r.images.slice(0, Math.min(Math.max(1, Math.floor(Number(n)) || 1), IMAGES_MAX)), text: r.text }
  }

  // reload loads the chat page again: a running app keeps the model menu
  // it loaded when it started, and Doubao adds models in between.
  async #reload(page, signal) {
    await page.call("Page.reload", { ignoreCache: true })
    for (const until = Date.now() + 30000; Date.now() < until; ) {
      await sleep(500, signal)
      let s
      try { s = await page.eval(STATE) } catch { continue }
      if (s?.input) return
    }
    throw new DoubaoError("豆包的页面重新加载后没有打开。", "doubao_ui")
  }

  // effort is the client's reasoning_effort ("low" ... "max"); "" is the
  // model's own default.
  async #ask(prompt, { model = "", effort = "", permit = "", signal, onUpdate = () => {}, images = false, workScope, onResumeMissing, sendTimeout = this.sendTimeout }) {
    signal?.throwIfAborted()
    const excludeTargetIds = new Set()
    const maxRetries = this.parallel ? Math.max(1, (this.concurrency || 2) - 1) : 0
    for (let attempt = 0; ; attempt++) {
      const borrowed = await this.borrow(signal, {
        workScope,
        ...(excludeTargetIds.size ? { excludeTargetIds, timeoutMs: 15000 } : {}),
      })
      const page = borrowed.page
      const conversation = workConversation(this, workScope, {
        onResumeMissing,
        resumeTimeoutMs: Math.min(20000, Math.max(1000, (sendTimeout ?? 15000) * 2)),
      })
      let skippedBusy = false
      try {
        const s = await waitPageReady(page, { signal })
        if (!s.signedIn) throw new DoubaoError("豆包没有登录。请在 magpie 里重新登录豆包工作。", "doubao_signed_out", { signIn: "expired" })
        if (!s.input) throw new DoubaoError("豆包的输入框还没有加载出来（页面尚未就绪）。", "doubao_ui")
        return await this.#askOn(page, { borrowed, model, effort, permit, signal, onUpdate, images, conversation, prompt, sendTimeout })
      } catch (err) {
        const canRetry = attempt < maxRetries
          && err instanceof DoubaoError
          && err.code === "doubao_resume_unavailable"
          && String(err.message || "").startsWith("当前对话仍在运行")
          && !!borrowed.lease?.targetId
        if (canRetry) {
          excludeTargetIds.add(borrowed.lease.targetId)
          skippedBusy = true
          this.log?.(`cloud resume busy tab skipped: target=${borrowed.lease.targetId} attempt=${attempt + 1}/${maxRetries}`)
        } else {
          throw err
        }
      } finally {
        // the conversation the page shows matters to the pool's warm pick only
        const lastUrl = borrowed.lease ? (await page.eval(STATE, { timeoutMs: 3000 }).catch(() => null))?.url : ""
        await borrowed.release({
          conversationId: conversationIdOf(lastUrl),
          ...(skippedBusy ? { busyCooldownMs: 5000 } : {}),
        })
      }
      if (!skippedBusy) break
    }
  }

  async #askOn(page, { borrowed, model, effort, permit, signal, onUpdate, images, conversation, prompt, sendTimeout }) {
    const previous = await conversation?.resume(page, signal)
    const step = async (expr, what) => {
      const why = await page.eval(expr)
      if (why) throw new DoubaoError(`豆包${what}失败：${why}`, "doubao_ui")
    }
    // 发送前的准备阶段：瞬时 UI 失败（菜单没开、按钮没渲染）重试一次，
    // 重试前 reload 页面。
    let sentBaseline = 0
    const prepare = async () => {
      if (!previous) {
        const why = await ensureFreshTask(page, { isPrimary: !borrowed.lease || borrowed.lease.isPrimary, signal })
        if (why) throw new DoubaoError(`豆包新建任务失败：${why}`, "doubao_ui")
        await step(CLOUD, "切换到云电脑")
      }
      if (permit) { try { await page.eval(SET_AUTH(permit)) } catch {} }
      // refresh the list while here when it has not been read for a while
      // (only on the page this process owns: a pooled page may be the one
      // window another turn is driving)
      if (!borrowed.lease && this.cacheFile && this.stale()) { try { await this.discover({ signal, inTask: true, page }) } catch {} }
      // 模型表里没有所请求的模型时刷新一次菜单；仍没有则报错，不静默降级到
      // 「自动」。未指定模型时按默认解析（glm-5.4 → 自动）；显式 auto 必须由
      // 本进程实读确认——147.0.7727.149 的列表里没有「自动」。
      const m = await resolveModel(this, model, { signal, inTask: true, page })
      const label = m.label
      let picked = await page.eval(pickModel(label))
      if (!previous && /^no .* in the model menu$/.test(picked)) {
        // the list has it and the menu doesn't: the menu is the one the page
        // loaded with, older than the list. Load the page again, once.
        await this.#reload(page, signal)
        const why = await ensureFreshTask(page, { isPrimary: !borrowed.lease || borrowed.lease.isPrimary, signal })
        if (why) throw new DoubaoError(`豆包新建任务失败：${why}`, "doubao_ui")
        await step(CLOUD, "切换到云电脑")
        picked = await page.eval(pickModel(label))
      }
      if (picked === "upgrade") throw new DoubaoError(`${label} 需要升级豆包会员。`, "doubao_upgrade", { status: 403 })
      if (picked) throw new DoubaoError(`豆包选择模型失败：${picked}`, "doubao_ui")
      // no effort asked: the model's own default, not the level the last
      // request left the app on (the app keeps that)
      // Replica fix: a model whose default 推理强度 is 自动 (e.g. 自动) has no
      // selectable level of that name — only EFFORTS names are real levels. Skip
      // it so the app keeps its own auto default instead of failing EFFORT("自动").
      const level =
        effortFor(effort, m.efforts) ||
        (m.efforts?.includes(m.effort) && EFFORTS.some(([n]) => n === m.effort) ? m.effort : "")
      if (level) await step(EFFORT(level), "设置推理强度")
      const n = await page.eval(fill(prompt))
      if (n < 0) throw new DoubaoError("豆包的输入框没有找到。", "doubao_ui")
      signal?.throwIfAborted()
      // 记下发送前的已发送条数：续聊时这里带着历史记录，条数必须先越过它才
      // 说明本轮真的发出去了——否则静默失败会被误判为已发送。
      sentBaseline = await page.eval(SEND_COUNT)
      // the send button, as a person sends; Enter when there is none. Enter
      // alone was seen not to send while a menu of the page stayed open.
      if (!(await page.eval(SEND))) await page.key("Enter", { keyCode: 13, text: "\r" })
    }
    try {
      await prepare()
    } catch (e) {
      if (!previous && e instanceof DoubaoError && e.code === "doubao_ui") {
        await this.#reload(page, signal)
        await prepare()
      } else {
        throw e
      }
    }
    // a task left running goes on without anyone reading it, and Doubao's
    // agent can act in it: whatever ends the read before the reply did
    // (an abort, a timeout, an agent that acts) stops the task too
    let done = false
    try {
      const reply = await this.#follow(page, signal, onUpdate, () => (done = true), images, previous, sentBaseline, sendTimeout)
      if (!previous) await conversation?.record(page)
      return reply
    } finally {
      if (!done) { try { await page.eval(STOP, { timeoutMs: 3000 }) } catch {} }
    }
  }

  // drawing is a task asked for pictures: what it drew is its answer, and
  // an agent that goes on to act after drawing is stopped (by #ask, as the
  // task isn't finished) with the pictures kept.
  async #follow(page, signal, onUpdate, finished, drawing = false, previous, sentBaseline = 0, sendTimeout = this.sendTimeout) {
    let last = null
    let changed = Date.now()
    let sawBusy = false
    const start = Date.now()
    const maxPoll = Math.min(600, Math.max(this.poll, this.poll * 4))
    for (let sent = false; ; ) {
      const idleFor = Date.now() - changed
      const delay = idleFor > 3000 ? maxPoll : this.poll
      await sleep(delay, signal)
      const r = await page.eval(previous ? readAfter(previous) : READ)
      // 护栏已关闭：智能体执行动作（r.acts）或模式漂移不再强杀任务，照常等待
      // 回复完成；acts 仍会出现在读取结果里供上层记录。
      if (!sent) {
        const newReply = Boolean(r.reply && (!previous || (r.id && r.id !== previous)))
        if (r.sends > sentBaseline || r.busy || newReply) sent = true
        else if (Date.now() - start > sendTimeout) throw new DoubaoError("豆包没有发出这条消息。", "doubao_ui")
        else continue
      }
      // 停止按钮可见 = 任务活着：即使长时间不吐字（深度思考/限流排队）也继续等。
      // 与本地模式（local-project）同一判活信号。
      if (r.busy) {
        sawBusy = true
        changed = Date.now()
      }
      if (!r.reply) {
        if (sawBusy && !r.busy && Date.now() - changed > 30000) {
          throw new DoubaoError("任务疑似意外终止：停止按钮消失且 30s 未出现回复", "doubao_failed", { status: 502 })
        }
        if (!sawBusy && Date.now() - start > 120000) throw new DoubaoError("豆包两分钟没有回复。", "doubao_timeout", { status: 504 })
        continue
      }
      if (!last || r.text !== last.text || r.reasoning !== last.reasoning || r.images?.length !== last.images?.length) {
        changed = Date.now()
        onUpdate(r)
      }
      last = r
      if (r.finished) {
        finished()
        const spent = spentNotice(r.text)
        if (spent) throw spentError(spent)
        if (drawing && !r.images?.length) {
          const said = r.text.trim().slice(0, 300)
          const why = r.refused ? "豆包拒绝了这次生图" : "豆包这次没有生成图片"
          throw new DoubaoError(said ? `${why}：${said}` : `${why}。`, "doubao_no_image", { status: r.refused ? 400 : 502 })
        }
        if (!r.text && !r.reasoning && (r.error || !/^succeed/i.test(r.reason || "succeed")))
          throw new DoubaoError(`豆包没有回复（${r.status || r.reason || r.error || "unknown"}）`, "doubao_failed", { status: 502 })
        return r
      }
      if (Date.now() - changed > this.idle) throw new DoubaoError(`豆包的回复停了 ${Math.round(this.idle / 60000)} 分钟。`, "doubao_timeout", { status: 504 })
    }
  }
}
