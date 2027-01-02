// cwdToProject: given a desired working directory, find an existing Doubao
// project bound to it (or with the same folder name) by reading the
// conversation snapshot IndexedDB. Returns {name, path} or null.
import { Page } from "./cdp.mjs"
import { isChat } from "./chat-url.mjs"

const isWin = process.platform === "win32"
const PROJECT_CACHE_TTL_MS = 60 * 1000
const projectRowsCache = new Map()

// norm makes a path comparable: absolute-ish, one separator kind, and on
// Windows (whose paths are case-insensitive) lowercased. On POSIX the case
// is kept and the separator is "/".
export const norm = (s) => {
  const t = String(s || "")
    .replace(/^~[\/\\]/, () => (process.env.USERPROFILE || process.env.HOME || "~") + (isWin ? "\\" : "/"))
    .trim()
  const out = t.replace(isWin ? /[\/\\]+/g : /\/+/, isWin ? "\\" : "/").replace(/[\\\/]+$/, "")
  return isWin ? out.toLowerCase() : out
}

// 页面侧只做“取数据”：把 project-v4 快照里每条会话的 extra.agent_task_param
// 原样带回（字符串里的路径是双重转义的 JSON，页面里不做正则）。
const FIND_PARAMS = `(async () => {
  const dbs = await indexedDB.databases();
  const out = [];
  for (const { name: n } of dbs) {
    if (!/^DoubaoPC_/.test(n || "")) continue;
    try {
      const db = await new Promise((res, rej) => { const q = indexedDB.open(n); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
      if (![...db.objectStoreNames].includes("conversationListDataSnapshots")) { db.close(); continue }
      const tx = db.transaction("conversationListDataSnapshots", "readonly");
      const all = await new Promise((res, rej) => { const rq = tx.objectStore("conversationListDataSnapshots").getAll(); rq.onsuccess = () => res(rq.result || []); rq.onerror = () => rej(rq.error); });
      for (const row of all) {
        const j = JSON.stringify(row) || "";
        if (!j.includes("conversation-list-data-project-v4")) continue;
        for (const pr of (((row.data || {}).projects) || [])) {
          for (const cv of (pr.conversations || [])) {
            let extra = {}; try { extra = JSON.parse(cv.extra || "{}") } catch {}
            if (extra.agent_task_param) out.push({ name: pr.name, atp: String(extra.agent_task_param) });
          }
        }
      }
      db.close();
    } catch {}
  }
  return out;
})()`

// agent_task_param 是一段 JSON 字符串（双重转义）。解析后取 folder_name / 本地路径。
function parseAtp(atp) {
  let o = null
  try { o = JSON.parse(atp) } catch {}
  if (!o || typeof o !== "object") return null
  const folderName = o.folder_name || o.folderName || ""
  const path = o.folder_path || o.folderPath || o.work_dir || o.workDir || o.local_dir || ""
  return { folderName, path }
}

export async function listProjectPaths(db, { signal, cacheTtlMs = PROJECT_CACHE_TTL_MS } = {}) {
  const cacheKey = db?.app?.dataDir || ""
  if (cacheKey && cacheTtlMs > 0) {
    const hit = projectRowsCache.get(cacheKey)
    if (hit && Date.now() - hit.at < cacheTtlMs) return hit.rows
  }
  let page = null
  let ownsPage = false
  if (db?.app?.start) {
    const port = await db.app.start({ signal })
    const open = typeof db.openPage === "function" ? db.openPage.bind(db) : Page.open
    page = await open(port, (t) => isChat(t.url))
    ownsPage = true
  } else {
    page = await db.connect(signal)
    ownsPage = page !== db.page
  }
  if (!page) return []
  let rows = []
  try {
    rows = (await page.eval(FIND_PARAMS)) || []
  } finally {
    if (ownsPage) {
      try { page.close?.() } catch {}
    }
  }
  // 每个项目可能有多条历史记录（含聊天草稿的垃圾路径）。优先选
  // folder_name===项目名 且路径不是豆包聊天暂存目录的那条。
  const isJunk = (p) => /(\.doubao[\/\\]|DoubaoWork[\/\\]chats)/i.test(String(p || ""))
  const per = new Map()
  const add = (name, cand) => {
    if (!name || !cand.path) return
    const list = per.get(name) || []
    list.push(cand)
    per.set(name, list)
  }
  for (const r of rows) {
    const parsed = parseAtp(r.atp || "")
    const winPath = parsed?.path || String(r.atp || "").match(/[A-Za-z]:\\[^"]+/)?.[0] || ""
    if (!r.name || !winPath) continue
    add(r.name, { name: r.name, path: winPath, folderName: parsed?.folderName || "" })
  }
  const out = []
  for (const [name, list] of per) {
    const best =
      list.find((c) => c.folderName === name && !isJunk(c.path)) ||
      list.find((c) => !isJunk(c.path)) ||
      list[0]
    out.push(best)
  }
  if (cacheKey && cacheTtlMs > 0) {
    projectRowsCache.set(cacheKey, { at: Date.now(), rows: out })
  }
  return out
}

export function clearProjectPathsCache() {
  projectRowsCache.clear()
}

// matchProject picks the project for a working directory, matching order:
// 1) exact path, 2) the cwd inside the project directory — the LONGEST such
// prefix wins, so nested projects pick the inner one, 3) the folder name,
// 4) the path ending with the folder name. Pure; exported for tests.
export function matchProject(rows, cwd, { norm: n = norm } = {}) {
  const want = n(cwd)
  const sep = isWin ? "\\" : "/"
  const base = want.split(sep).filter(Boolean).pop() || ""
  const inside = (r) => want.startsWith(n(r.path) + sep)
  const byExact = rows.filter((r) => n(r.path) === want)
  const byInside = rows.filter(inside).sort((a, b) => n(b.path).length - n(a.path).length)
  const byName = rows.filter((r) => (r.folderName || r.name) === base)
  const bySuffix = rows.filter((r) => n(r.path).endsWith(sep + base))
  const hit = byExact[0] || byInside[0] || byName[0] || bySuffix[0]
  return hit ? { name: hit.name, path: hit.path, how: byExact[0] ? "exact" : byInside[0] ? "prefix" : byName[0] ? "folder-name" : "suffix" } : null
}

// 按工作目录找项目（matchProject 的异步入口）。
export async function cwdToProject(db, cwd, { signal } = {}) {
  const rows = await listProjectPaths(db, { signal })
  const hit = matchProject(rows, cwd)
  return hit ? { name: hit.name, path: hit.path } : null
}
