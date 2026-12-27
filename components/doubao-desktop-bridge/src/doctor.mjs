// doctor 的页面步骤：自检 6 步里的 state / new-task / model-menu / model-list。
// 单独成模块，离线用例就能直接驱动它们，而不用拉起整个 CLI。每一步只读页面，
// 不改任何东西；失败以 DoubaoError 抛出，由调用方记成 ok:false。
import { NEW_TASK, waitPageReady, readModelMenu, MENU_WINDOW_MS, MENU_ATTEMPT_MS, MENU_GAP_MS, listRows, DoubaoError } from "./doubao.mjs"

// doctorState waits for the page to be signed in and mounted (30 s by
// default: a cold client was measured at 19.9 s), then reports it. Never
// signed in is doubao_signed_out; signed in without its editor is doubao_ui —
// a half-loaded page is not "ok".
export async function doctorState(page, { signal, timeoutMs = 30000, pollMs = 300 } = {}) {
  const s = await waitPageReady(page, { signal, timeoutMs, pollMs })
  if (!s?.signedIn) throw new DoubaoError(`没有登录态（name=${s?.name || ""}）`, "doubao_signed_out")
  if (!s?.input) throw new DoubaoError("输入框没有就绪（页面尚未加载完）", "doubao_ui")
  return { signedIn: true, account: s.name, url: s.url }
}

export async function doctorNewTask(page) {
  const why = await page.eval(NEW_TASK)
  if (why) throw new DoubaoError(why, "doubao_ui")
  return {}
}

// doctorModelMenu reads the model menu itself rather than brief_list, over the
// cold-start window (a client that has only just started shows it at ~25 s).
// A menu that is still at zero rows when the window is spent is a failure,
// never "ok with rows: 0": it is the step that exposes a renamed selector
// right after a client update.
export async function doctorModelMenu(page, { signal, windowMs = MENU_WINDOW_MS, attemptMs = MENU_ATTEMPT_MS, gapMs = MENU_GAP_MS } = {}) {
  const read = await readModelMenu(page, { signal, windowMs, attemptMs, gapMs })
  const rows = read?.rows ?? []
  if (rows.length) return { rows: rows.length, labels: rows.map((r) => r.label) }
  throw new DoubaoError(read?.error ? `模型菜单读取失败：${read.error}` : "模型菜单读到 0 行（菜单选择器可能又变了）", "doubao_ui")
}

// doctorModelList checks the brief_list channel alone: it waits up to 8 s for
// the page's own first call, then reads the list with one retry. Two failed
// reads fail this step — it never falls back to the menu (discover does that
// for a running request; a self-check must say the interface is broken).
export async function doctorModelList(db, page, { signal, queryWaitMs = 8000 } = {}) {
  const own = await db.ownQuery(page, { signal, timeoutMs: queryWaitMs })
  try {
    const rows = await listRows(page, { signal })
    return { models: rows.length, ...(own ? {} : { ownQuery: false }) }
  } catch (e) {
    throw new DoubaoError(`${e?.message ?? e}${own ? "" : "（页面还没有发出自己的请求）"}`, e?.code ?? "doubao_ui")
  }
}

// doctorExitCode is what the CLI exits with: 1 when any step failed.
export const doctorExitCode = (steps) => (steps.every((s) => s.ok) ? 0 : 1)