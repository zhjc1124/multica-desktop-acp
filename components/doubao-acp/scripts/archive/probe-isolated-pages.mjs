// 验证两个页面是否独立会话：页面A(新建) 发 AAA，页面B(原窗口) 发 BBB，
// 各自读自己的回复 —— 若不串台，说明"每会话一个页面"可行。
import { Doubao } from "../src/doubao.mjs"
import { Page, targets } from "../src/cdp.mjs"
import { STATE, NEW_TASK, READ, fill, SEND } from "../src/doubao.mjs"

const db = new Doubao()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function sendIn(page, tag) {
  const why = await page.eval(NEW_TASK)
  const n = await page.eval(fill(`只回复三个字母：${tag}`))
  const sent = await page.eval(SEND)
  return { why, n, sent }
}
async function waitDone(page, tag) {
  for (let i = 0; i < 160; i++) {
    await sleep(400)
    try {
      const r = await page.eval(READ)
      if (r.finished) return { tag, text: r.text, url: await page.eval("location.href") }
    } catch {}
  }
  return { tag, text: "(timeout)" }
}

try {
  const pageA = await db.connect(AbortSignal.timeout(20000), { launch: false }) // 原窗口 chat 页
  const port = await db.app.running()

  // 新建第二个页面
  const created = await pageA.call("Target.createTarget", { url: "chrome://doubaowork-chat/chat" })
  await sleep(3000)
  const list = (await targets(port)) || []
  const chatPages = list.filter((t) => t.type === "page" && /doubaowork-chat\/chat/.test(t.url || ""))
  console.log("chat pages:", chatPages.map((t) => t.id + " " + t.url).join(" | "))

  // 为每个页面开一个 Page 会话（用 id 精确挑）
  const opened = []
  for (const t of chatPages) {
    const p = await Page.open(port, (x) => x.id === t.id)
    if (!p) continue
    const st = await p.eval(`(() => { const b=document.querySelector('[data-testid=chat_input]'); return { hasInput: !!b, url: location.href } })()`)
    console.log("page", t.id, JSON.stringify(st))
    if (st.hasInput) opened.push({ id: t.id, p })
  }
  console.log("pages with input:", opened.length)
  if (opened.length < 2) { console.log("不足两个可用页面，无法验证"); process.exit(0) }

  const [A, B] = opened
  console.log("A.send:", JSON.stringify(await sendIn(A.p, "AAA")))
  console.log("B.send:", JSON.stringify(await sendIn(B.p, "BBB")))
  const [ra, rb] = await Promise.all([waitDone(A.p, "AAA"), waitDone(B.p, "BBB")])
  console.log("A result:", JSON.stringify(ra))
  console.log("B result:", JSON.stringify(rb))
  console.log("独立会话?", ra.text.includes("AAA") && rb.text.includes("BBB") ? "YES 独立" : "NO 串台")
  for (const { p } of opened) { try { p.close() } catch {} }
} catch (e) {
  console.log("ERR", String(e?.message || e))
}
process.exit(0)
