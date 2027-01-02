// 本地项目模式（本复刻新增，非上游原代码）。
//
// 与上游默认的「云电脑 + 禁止动手」相反：这里是「本地电脑 + 指定项目」，
// 让豆包在工作任务里直接读写该项目的文件夹。为此：
//   - 不切云电脑（保持/切回 本地电脑）；
//   - 先按名字选中侧栏里一个已有的「项目」（该项目已由人一次性绑定到某文件夹）；
//   - 轮询回复时【不再】因 ACTS 动作块或本地模式中止（这正是本地干活需要的行为）。
//
// 注意：这会放弃上游 doubao_acted 的保护，豆包会真改该文件夹。请只给专用文件夹，
// 并让 harness 在交出任务后停手。
import os from "node:os"
import { STATE, NEW_TASK, READ, readAfter, SEND_COUNT, STOP, pickModel, EFFORT, fill, SEND, effortFor, READ_AUTH, PERMIT, PERMIT_LABELS, READ_CONFIRM, CLICK_CONFIRM, MODE_SWITCH, DoubaoError, spentNotice, spentError, pageJs, workConversation, resolveModel, ensureFreshTask } from "./doubao.mjs"
import { checkPermitCompliance, evaluateConfirmCard } from "./confirm.mjs"
import { makeLock, makeWorkLock } from "./lock.mjs"
import { localParallel, MAX_CONCURRENCY } from "./concurrency.mjs"
import { conversationIdOf } from "./chat-url.mjs"
import { sleep } from "./cdp.mjs"

// 把模式切成 label（已是则不动）。与 doubao.mjs 的 CLOUD 同一实现。
export const LOCAL = MODE_SWITCH("本地电脑")

// 发送超时时的只读 DOM 诊断快照（不含正文内容），用于区分冷启动未发出与已创建会话。
export const SEND_DIAG = pageJs(`
  const ed = $(".ProseMirror") && $(".ProseMirror").editor;
  const btn = $("[data-testid=chat_input_send_button]");
  const toasts = $$("[role=alert],[class*=toast],[class*=Toast],[class*=notice]")
    .map((e) => (e.innerText || "").trim())
    .filter(Boolean)
    .slice(0, 3);
  return {
    url: location.href,
    editorLen: ed ? ed.getText({ blockSeparator: "\\n" }).length : -1,
    sendBtn: btn
      ? { disabled: !!btn.disabled, ariaDisabled: btn.getAttribute("aria-disabled") || "", hidden: btn.offsetParent === null }
      : null,
    sends: $$("[data-testid=send_message]").length,
    toasts,
  };
`)

export async function ensurePermit(page, requested, log = console.error) {
  const label = Object.hasOwn(PERMIT_LABELS, requested) ? PERMIT_LABELS[requested] : null
  const permitRes = label ? await page.eval(PERMIT(label)).catch((err) => ({ ok: false, error: err?.message ?? String(err) })) : null
  const state = (permitRes && typeof permitRes === "object" && "uiPermit" in permitRes && "storedPermit" in permitRes)
    ? { uiPermit: permitRes.uiPermit, storedPermit: permitRes.storedPermit }
    : await page.eval(READ_AUTH).catch(() => null)
  const { uiPermit = "unknown", storedPermit = "unknown" } = state ?? {}
  const compliance = checkPermitCompliance({ requested, uiPermit, storedPermit })
  if (!compliance.ok) {
    if (permitRes && permitRes.ok === false) log(`permit switch warning: requested=${requested} error=${permitRes.error || "unknown"}`)
    throw new DoubaoError(`权限核验失败 (${compliance.reason}): requested=${requested} UI=${uiPermit} stored=${storedPermit}`, "doubao_permit_mismatch")
  }
  if (compliance.degraded) log(`permit fallback: requested=${requested} UI=${uiPermit} stored=${storedPermit}`)
  if (permitRes && permitRes.ok === false) log(`permit switch warning: requested=${requested} error=${permitRes.error || "unknown"}`)
  return compliance
}

// 通过输入区的「项目」按钮，把一个【已存在的、已绑定本地文件夹的】项目挂到当前任务上。
// 这个列表是页面内的 listbox（每项形如 "demo-app / ~\\path\\to\\folder"），纯 DOM，CDP 可直接选；
// 只有「通过本地文件夹创建项目」那条才会弹系统原生文件夹对话框（本函数不碰它）。
// 147.0.7727.149 把控件挪进 config-action-toolbar 并延迟渲染：这里对按钮做
// 5 秒 / 200 毫秒的有界轮询，不再读一次就判缺失。
export const ATTACH_PROJECT = (name, exact = false) =>
  pageJs(`
  const name = ${JSON.stringify(name)};
  const box = $("[data-testid=chat_input]");
  if (!box) return "no chat_input";
  const esc = () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  const first = (e) => ((e.innerText || e.textContent || "").split("\\n")[0] || "").trim();
  const isVisible = (el) => {
    if (!el || typeof el.getBoundingClientRect !== "function") return false;
    const style = window.getComputedStyle ? window.getComputedStyle(el) : null;
    if (style && (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0)) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const findMenu = (requireText = true) => {
    const menus = $$('[role=listbox],[role=menu]').filter((m) => $$('[role=menuitem],[role=option]', m).length);
    if (!menus.length) return null;
    const visible = menus.filter(isVisible);
    if (!requireText) return visible[visible.length - 1] || menus[menus.length - 1] || null;
    const withText = menus.filter((m) => $$('[role=menuitem],[role=option]', m).some((it) => first(it).length > 0));
    if (!withText.length) return null;
    const visibleWithText = withText.filter(isVisible);
    return visibleWithText[visibleWithText.length - 1] || withText[withText.length - 1] || null;
  };
  const enabled = (e) => !e.disabled && e.getAttribute("aria-disabled") !== "true";
  const labelled = (e, label) => [e.getAttribute("title"), e.getAttribute("aria-label"), first(e)].includes(label);
  const inComposer = () => [...box.querySelectorAll("button,[role=button]")].find((e) => enabled(e) && labelled(e, "项目"));
  const inToolbar = () => {
    const bar = $("[data-testid=config-action-toolbar], [class*=config-action-toolbar]");
    return bar ? [...bar.querySelectorAll("button,[role=button]")].find((e) => enabled(e) && labelled(e, "项目")) : null;
  };
  let btn = null;
  for (let i = 0; i < 25 && !btn; i++) {
    btn = inComposer() || inToolbar();
    if (btn) break;
    await wait(200);
  }
  if (!btn) return "no 项目 button in composer";
  // 已经是目标项目时按钮就写着项目名，不必再点一次
  if (first(btn) === name || (btn.innerText || btn.textContent || "").trim() === name) return "";
  let list;
  for (let attempt = 0; attempt < 3 && !list; attempt++) {
    press(btn);
    for (let i = 0; i < 20 && !list; i++) { await wait(100); list = findMenu(true); }
    if (!list) await wait(300);
  }
  if (!list) list = findMenu(false);
  if (!list) return "no project list opened";
  await wait(80);
  const items = $$('[role=menuitem],[role=option]', list);
  const it = items.find((e) => first(e) === name) || (!${exact} && items.find((e) => (e.innerText || e.textContent || "").trim().startsWith(name)));
  if (!it) {
    esc();
    return "no project " + name + "（可选：" + items.map(first).join("、") + "）";
  }
  press(it);
  await wait(250);
  return "";
`)

export async function attachProject(page, name, exact = false) {
  const why = await page.eval(ATTACH_PROJECT(name, exact))
  if (why) throw new Error(why)
}

// 兜底选择：composer 有时不渲染可见的「项目」按钮（图标/隐藏下拉状态）。
// 逐个打开 composer 的下拉触发器，找到含该项目名的菜单并选中；找不到返回原因。
export const SELECT_PROJECT_ANY = (name) => pageJs(`
  const name = ${JSON.stringify(name)};
  const box = $("[data-testid=chat_input]");
  if (!box) return "no chat_input";
  if ((box.innerText || box.textContent || "").includes(name)) return "";
  const esc = () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  const first = (e) => ((e.innerText || e.textContent || "").split("\\n")[0] || "").trim();
  const isVisible = (el) => {
    if (!el || typeof el.getBoundingClientRect !== "function") return false;
    const style = window.getComputedStyle ? window.getComputedStyle(el) : null;
    if (style && (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0)) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const openMenu = async (el) => {
    press(el);
    for (let i = 0; i < 15; i++) {
      await wait(100);
      const menus = $$("[role=menu],[role=listbox]").filter((m) => $$("[role=menuitem],[role=option]", m).some((it) => first(it).length > 0));
      if (menus.length) {
        const visible = menus.filter(isVisible);
        return visible[visible.length - 1] || menus[menus.length - 1] || null;
      }
    }
    return null;
  };
  const pickIn = async (list) => {
    if (!list) return false;
    const items = $$("[role=menuitem],[role=option]", list);
    const it = items.find((e) => first(e) === name) || items.find((e) => first(e).toLowerCase() === name.toLowerCase());
    if (!it) return false;
    press(it); await wait(250);
    return true;
  };
  const btn = [...box.querySelectorAll("button,[role=button]")].find((e) => (e.getAttribute("title") || "") === "项目" || (e.getAttribute("aria-label") || "") === "项目" || (e.innerText || "").trim() === "项目");
  if (btn) { if (await pickIn(await openMenu(btn))) { esc(); return ""; } esc(); await wait(200); }
  const triggers = [...box.querySelectorAll("[data-slot=dropdown-menu-trigger],button[aria-haspopup=menu],[role=button][aria-haspopup=menu]")]
    .filter((e) => e.getAttribute("data-testid") !== "upload_file_button" && e.getAttribute("data-testid") !== "chat_input_action_mode")
    // 新模式按钮（云端运行 / 本地运行）也在触发列表里：扫它只会切模式，不能碰
    .filter((e) => !/云端运行|本地运行|云电脑|本地电脑/.test(((e.innerText || "").split("\\n")[0] || "").trim()));
  for (const t of triggers) {
    if (await pickIn(await openMenu(t))) { esc(); return ""; }
    esc(); await wait(200);
  }
  return "no project row " + name;
`)

// reloadPage reloads the chat page and waits for the editor, for one retry
// of a failed setup phase.
async function reloadPage(page, signal) {
  await page.call("Page.reload", { ignoreCache: true })
  for (const until = Date.now() + 30000; Date.now() < until; ) {
    await sleep(500, signal)
    let s
    try { s = await page.eval(STATE) } catch { continue }
    if (s?.input) return
  }
  throw new DoubaoError("豆包的页面重新加载后没有打开。", "doubao_ui")
}

// 在「本地电脑 + 指定项目」下跑一次请求。返回 {text, reasoning, mode, acts, finished, images}。
export async function askLocalProject(db, prompt, {
  project = "",
  workScope,
  onResumeMissing,
  exactProject = false,
  model = "",
  effort = "",
  permit = "auto",
  confirmPolicy = "allow",
  log = console.error,
  signal,
  onUpdate = () => {},
  poll = 150,
  // 不传时用 runLocked 的默认值（idle 10 分钟 / sendTimeout 30 秒）。
  // 不设固定总时长上限：长任务靠 busy 判活持续运行，随时可手动取消。
  idle,
  sendTimeout,
  // true：项目绑定失败不阻塞（沿用豆包默认项目）；默认失败即失败，
  // 避免本地模式把文件写进错误的项目文件夹。DOUBAO_PROJECT_LENIENT=1 同义。
  lenient = process.env.DOUBAO_PROJECT_LENIENT === "1",
} = {}) {
  signal?.throwIfAborted()
  // 跨进程锁：DoubaoCode/DoubaoDoc 等多个智能体共享一个豆包窗口，
  // 并发驱动会互相踩（抢同一个「项目」下拉）。这里全局互斥，后来的排队等锁，
  // 不设固定等待上限，直到持有者释放或调用方取消（signal abort）。
  // 不同的工作（workScope）在并发模式下各持一把工作锁（同一对话不会被两个进程
  // 同时驱动），不同工作可以并行；无作用域或串行模式仍用全局锁。
  const parallel = db.parallel && !!workScope
  const lock = parallel
    ? makeWorkLock(db.app.dataDir, JSON.stringify(workScope))
    : makeLock(db.app?.dataDir || os.tmpdir())
  await lock.acquire({ signal })
  try {
    return await runLocked(db, prompt, { project, workScope, onResumeMissing, exactProject, model, effort, permit, confirmPolicy, log, signal, onUpdate, poll, idle, sendTimeout, lenient, primaryOnly: !localParallel() })
  } finally {
    lock.release()
  }
}

// 等登录态：窗口冷启动时 webview 加载需要几秒~十几秒，期间 STATE.signedIn=false。
// 直接读一次会误报"没有登录"。这里轮询最多 60s，且要 signedIn 与输入框都已就绪
// 才放行——侧栏已现但输入区尚未挂载时进入 NEW_TASK 会读到半成品页面。
async function waitSignedInPage(page, signal, { maxMs = 60000, pollMs = 400 } = {}) {
  const start = Date.now()
  let s = { signedIn: false, input: false }
  for (;;) {
    try { s = await page.eval(STATE) } catch { s = { signedIn: false, input: false } }
    if (s?.signedIn && s?.input) return s
    if (Date.now() - start > maxMs) return s
    signal?.throwIfAborted()
    await sleep(pollMs, signal)
  }
}

// runLocked borrows the page for the turn (the one window, or a page of the
// pool when local work may run in parallel) and hands it back afterwards.
async function runLocked(db, prompt, options) {
  const { signal, workScope, primaryOnly = false, log = console.error } = options
  const excludeTargetIds = new Set()
  const maxRetries = !primaryOnly && db.borrow ? Math.max(1, (db.concurrency || MAX_CONCURRENCY) - 1) : 0
  for (let attempt = 0; ; attempt++) {
    let borrowed
    if (db.borrow) {
      // 等待页面在没有排除集合时无限排队；跳过忙页重借时给 15s 有界超时避免池耗尽死锁。
      borrowed = await db.borrow(signal, {
        workScope,
        primaryOnly,
        ...(excludeTargetIds.size ? { excludeTargetIds, timeoutMs: 15000 } : {}),
      })
      if (!borrowed?.page) borrowed = { page: borrowed, lease: null, degraded: false, release: async () => {} }
    } else {
      // a db without the pool (an older adapter) gives its one page through
      // connect, which has no queue to wait in: keep the 30s cap, and abort the
      // controller connect was given when it fires so nothing is left running.
      const ac = new AbortController()
      const onAbort = () => ac.abort(signal.reason)
      if (signal?.aborted) onAbort()
      else signal?.addEventListener("abort", onAbort, { once: true })
      let timer
      try {
        const page = await Promise.race([
          db.connect(ac.signal),
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              const why = new Error("连接豆包超时（>30s）")
              ac.abort(why)
              reject(why)
            }, 30000)
          }),
        ]).finally(() => clearTimeout(timer))
        borrowed = { page, lease: null, degraded: false, release: async () => {} }
      } finally {
        signal?.removeEventListener("abort", onAbort)
      }
    }
    let retryOtherPage = false
    try {
      return await runOnPage(db, borrowed.page, borrowed, prompt, options)
    } catch (err) {
      const canRetry = attempt < maxRetries
        && err instanceof DoubaoError
        && err.code === "doubao_resume_unavailable"
        && String(err.message || "").startsWith("当前对话仍在运行")
        && !!borrowed.lease?.targetId
      if (canRetry) {
        excludeTargetIds.add(borrowed.lease.targetId)
        retryOtherPage = true
        log(`resume busy tab skipped: target=${borrowed.lease.targetId} attempt=${attempt + 1}/${maxRetries}`)
      } else {
        throw err
      }
    } finally {
      // the conversation the page shows matters to the pool's warm pick only
      const lastUrl = borrowed.lease ? (await borrowed.page.eval(STATE, { timeoutMs: 3000 }).catch(() => null))?.url : ""
      await borrowed.release({
        conversationId: conversationIdOf(lastUrl),
        ...(retryOtherPage ? { busyCooldownMs: 5000 } : {}),
      })
    }
    if (!retryOtherPage) break
  }
}

async function runOnPage(db, page, borrowed, prompt, {
  project = "",
  workScope,
  onResumeMissing,
  exactProject,
  model = "",
  effort = "",
  permit = "auto",
  confirmPolicy = "allow",
  log = console.error,
  signal,
  onUpdate = () => {},
  poll = 150,
  idle = 600000,   // 10 分钟无新文本才判停（豆包内部限流下 Kimi/GLM 思考几分钟很正常）
  sendTimeout = 30000, // 发送后 30 秒仍未见条数上涨 = 消息没有发出
  lenient = false,
} = {}) {
  const s = await waitSignedInPage(page, signal)
  if (!s.signedIn) {
    throw new Error("豆包没有登录：请先在该窗口登录（窗口拉起后等了 60 秒仍未检测到登录态）。" +
      "若窗口刚重启，这是冷启动竞态；请打开豆包窗口确认登录，然后重试。")
  }
  const conversation = workConversation(db, workScope, {
    onResumeMissing,
    resumeTimeoutMs: Math.min(20000, Math.max(1000, (sendTimeout ?? 30000) * 2)),
  })
  const previous = await conversation?.resume(page, signal)

  // 发送前的准备阶段（新建任务→切本地模式→绑项目→权限→模型→强度→填入）：
  // 瞬时 UI 失败（菜单没开、按钮没渲染）重试一次，重试前 reload 页面。
  let sentBaseline = 0
  const prepare = async () => {
    if (!previous) {
      const whyNew = await ensureFreshTask(page, { isPrimary: !borrowed.lease || borrowed.lease.isPrimary, signal })
      if (whyNew) throw new DoubaoError("新建任务失败：" + whyNew, "doubao_ui")
      // 先切本地模式再绑项目：新任务停在「云端运行」时输入区不渲染「项目」按钮。
      const whyLocal = await page.eval(LOCAL)
      if (whyLocal) throw new DoubaoError("切换到本地电脑失败：" + whyLocal, "doubao_ui")
    }
    if (!previous && project) {
      // 绑定已有项目：可见「项目」按钮 → 工具栏 → 隐藏下拉触发器扫描。默认失败即失败
      // （本地模式会真改文件，绑错项目 = 写错文件夹）；lenient 才沿用豆包默认项目。
      // 失败分两类：控件/容器没渲染（瞬时，可 reload 重试一次）与列表里没有该项目
      // （确定性配置错误，重试也没用）。
      let lastErr = ""
      let primary = ""
      try {
        await attachProject(page, project, exactProject)
      } catch (e) {
        primary = String(e?.message ?? e)
        lastErr = primary
        if (!exactProject) {
          try {
            const why = await page.eval(SELECT_PROJECT_ANY(project))
            lastErr = why ? why : ""
          } catch (e2) {
            lastErr = String(e2?.message ?? e2)
          }
        }
      }
      if (lastErr) {
        // 精确模式是硬门禁：绑不上就绝不发送。lenient（显式或环境变量开启）
        // 不能绕过它——本地模式会真改文件，绑错项目就是写错文件夹。
        if (!lenient || exactProject) {
          const isTransientProjectUi =
            /^(?:no chat_input|no 项目 button in composer|no project list opened)$/.test(primary) ||
            /^no project .*（可选：[、\s]*）$/.test(primary)
          if (isTransientProjectUi) {
            const state = await page.eval(STATE).catch(() => null)
            const read = await page.eval(READ).catch(() => null)
            throw new DoubaoError(`绑定豆包项目「${project}」失败：${lastErr}（页面控件尚未就绪；url=${state?.url || "?"} mode=${read?.mode || "?"}）`, "doubao_ui")
          }
          throw new DoubaoError(`绑定豆包项目「${project}」失败：${lastErr}。` +
            "请在豆包窗口确认该项目存在（名字完全一致）后重试；确要忽略绑定失败继续执行，设 DOUBAO_PROJECT_LENIENT=1。", "doubao_project")
        }
        // lenient（非精确模式）：沿用豆包默认/上次的项目，不中断。
        await sleep(100, signal)
      } else {
        await sleep(100, signal)
      }
    }
    // 模型表：缓存里没有该模型时，读一次豆包菜单（此刻就在新任务页，inTask=true
    // 不需要再点新任务），仍没有则报错——不静默降级到「自动」。未指定模型时按
    // 默认解析（glm-5.4 → 自动）；显式 auto 必须由本进程实读确认。
    const m = await resolveModel(db, model, { signal, inTask: true, page })
    const picked = await page.eval(pickModel(m.label))
    if (picked === "upgrade") throw new DoubaoError(`${m.label} 需要升级会员`, "doubao_upgrade", { status: 403 })
    if (picked) throw new DoubaoError("选择模型失败：" + picked, "doubao_ui")
    const level = effortFor(effort, m.efforts) || ""
    if (level) {
      const why = await page.eval(EFFORT(level))
      if (why) throw new DoubaoError("设置推理强度失败：" + why, "doubao_ui")
    }

    await ensurePermit(page, permit, log)
    signal?.throwIfAborted()
    const n = await page.eval(fill(prompt))
    if (n < 0) throw new DoubaoError("输入框没有找到", "doubao_ui")
    signal?.throwIfAborted()
    // 记下发送前的已发送条数：续聊带着历史记录，条数需越过它才证明本轮发出。
    sentBaseline = await page.eval(SEND_COUNT)
    if (!(await page.eval(SEND))) await page.key("Enter", { keyCode: 13, text: "\r" })
  }
  let preparedReloaded = false
  try {
    await prepare()
  } catch (e) {
    // 重试一次：reload 页面后完整重走准备阶段（仅瞬时 UI 错误值得重试）。
    if (!previous && e instanceof DoubaoError && e.code === "doubao_ui") {
      preparedReloaded = true
      await reloadPage(page, signal)
      await prepare()
    } else {
      throw e
    }
  }

  let done = false
  const acts = new Set()
  let last = null
  let changed = Date.now()
  let sawBusy = false
  let start = Date.now()
  let lastSendAttempt = start
  let sendRetries = 0
  let reloadedForSend = false
  const sendRetryIntervalMs = Math.max(200, Math.min(3000, Math.floor(sendTimeout / 5)))
  const waitingCards = new Set()
  const approvedCards = new Set()
  const approveAttempts = new Map()
  const maxPoll = Math.min(600, Math.max(poll, poll * 4))
  try {
    for (let sent = false; ; ) {
      const idleFor = Date.now() - changed
      const delay = idleFor > 3000 ? maxPoll : poll
      await sleep(delay, signal)
      const r = await page.eval(previous ? readAfter(previous) : READ)
      for (const a of r.acts || []) acts.add(a)
      if (!sent) {
        if (r.busy) sawBusy = true
        const newReply = Boolean(r.reply && (!previous || (r.id && r.id !== previous)))
        if (r.sends > sentBaseline || r.busy || newReply) {
          sent = true
        } else if (Date.now() - start > sendTimeout) {
          const diag = await page.eval(SEND_DIAG).catch(() => null)
          log(`send_timeout: sends=${r.sends}/${sentBaseline} busy=${Boolean(r.busy)} sawBusy=${sawBusy} retries=${sendRetries} diag=${diag ? JSON.stringify(diag) : "unavailable"}`)
          const maybeDispatched = Boolean(diag && conversationIdOf(diag.url) && diag.editorLen === 0)
          if (!previous && !preparedReloaded && !reloadedForSend && !sawBusy && !r.busy && !maybeDispatched && typeof page.call === "function") {
            reloadedForSend = true
            log("send_timeout: reloading fresh page to retry send once")
            await reloadPage(page, signal)
            await prepare()
            start = Date.now()
            changed = start
            lastSendAttempt = start
            sendRetries = 0
            continue
          }
          throw new Error("消息没有发出")
        } else {
          if (!r.busy && sendRetries < 3 && Date.now() - lastSendAttempt >= sendRetryIntervalMs) {
            lastSendAttempt = Date.now()
            sendRetries += 1
            const clicked = await page.eval(SEND).catch(() => false)
            if (!clicked && typeof page.key === "function") {
              await page.key("Enter", { keyCode: 13, text: "\r" }).catch(() => {})
            }
          }
          continue
        }
      }
      const card = await page.eval(READ_CONFIRM)
      const decision = evaluateConfirmCard(card, confirmPolicy)
      if (decision === "approve") {
        const tries = (approveAttempts.get(card.cardId) || 0) + 1
        approveAttempts.set(card.cardId, tries)
        if (tries > 5) {
          throw new DoubaoError(`自动批准确认卡失败（卡片未消失: ${card.cardId}）`, "doubao_confirm_blocked")
        }
        if (!approvedCards.has(card.cardId)) {
          approvedCards.add(card.cardId)
          log(`confirm_auto_approve: ${card.cardId}`)
        }
        try {
          const clickRes = await page.eval(CLICK_CONFIRM("allow", card.cardId))
          if (clickRes && clickRes.ok === false) log(`confirm allow failed: ${clickRes.error || "unknown"}`)
        } catch (error) {
          log(`confirm allow failed: ${error.message}`)
        }
        changed = Date.now()
        await sleep(400, signal)
        continue
      }
      if (decision === "reject") {
        try { await page.eval(CLICK_CONFIRM("reject", card.cardId)) } catch (error) { log(`confirm reject failed: ${error.message}`) }
        throw new DoubaoError(`等待操作确认 (${card.cardId})`, "doubao_confirm_blocked")
      }
      if (decision === "wait") {
        if (!waitingCards.has(card.cardId)) {
          waitingCards.add(card.cardId)
          log(`confirm_waiting: ${card.cardId}`)
        }
        changed = Date.now()
        continue
      }
      if (!r.reply) {
        if (r.busy) {
          sawBusy = true // 还没出现回复块，但停止按钮在 = 任务已受理
          changed = Date.now()
        } else if (sawBusy && Date.now() - changed > 30000) {
          throw new DoubaoError("任务疑似意外终止：停止按钮消失且 30s 未出现回复", "doubao_failed", { status: 502 })
        } else if (!sawBusy && Date.now() - start > 120000) {
          throw new Error("两分钟没有回复")
        }
        continue
      }
      // 停止按钮可见 = 任务活着：即使长时间不吐字（深度思考/限流排队）也继续等
      if (r.busy) {
        sawBusy = true
        changed = Date.now()
      }
      if (!last || r.text !== last.text || r.reasoning !== last.reasoning || (r.images?.length || 0) !== (last.images?.length || 0)) {
        changed = Date.now()
        onUpdate(r)
      }
      last = r
      if (r.finished) {
        done = true
        // 额度耗尽的通知文本不是回复：与云端一致抛 doubao_quota，客户端才会重试/换模型。
        const spent = spentNotice(r.text)
        if (spent) throw spentError(spent)
        if (!previous) await conversation?.record(page)
        return { text: r.text, reasoning: r.reasoning, mode: r.mode, acts: [...acts], finished: true, images: r.images || [], usage: r.usage || "" }
      }
      if (r.error) throw new DoubaoError("豆包任务出错: " + r.error, "doubao_failed", { status: 502 })
      // 意外终止：运行过（见过停止按钮）→ 按钮消失 + 没有 finished 标记 + 30 秒无变化
      if (sawBusy && !r.busy && Date.now() - changed > 30000) {
        throw new DoubaoError(`任务疑似意外终止：停止按钮消失且 30s 未完成（status=${r.status || "?"} reason=${r.reason || "?"}）`, "doubao_failed", { status: 502 })
      }
      // 兜底 1：从未见到运行态且长时间无变化（发送未受理/UI 卡死）
      if (!sawBusy && Date.now() - changed > idle) throw new DoubaoError(`没有检测到任务运行，且 ${Math.round(idle / 60000)} 分钟无变化`, "doubao_timeout", { status: 504 })
    }
  } finally {
    if (!done) {
      try {
        await page.eval(STOP, { timeoutMs: 3000 })
      } catch {}
    }
  }
}
