// 探测：豆包窗口能不能开第二个页面（Target.createTarget）→ 决定能否真并行。
import { Doubao } from "../src/doubao.mjs"
import { targets } from "../src/cdp.mjs"
const db = new Doubao()
const page = await db.connect(AbortSignal.timeout(20000), { launch: false })
try {
  const port = await db.app.running()
  console.log("port:", port)
  const list = (await targets(port)) || []
  console.log("targets before:", JSON.stringify(list.map((t) => ({ type: t.type, url: (t.url || "").slice(0, 60) })), null, 1))

  // 尝试通过当前 page 的 CDP session 建一个新 target
  try {
    const res = await page.call("Target.createTarget", { url: "chrome://doubaowork-chat/chat" })
    console.log("createTarget OK:", JSON.stringify(res))
  } catch (e) {
    console.log("createTarget FAILED:", String(e?.message || e))
  }
  await new Promise((r) => setTimeout(r, 2500))
  const after = (await targets(port)) || []
  console.log("targets after:", JSON.stringify(after.map((t) => ({ type: t.type, url: (t.url || "").slice(0, 60) })), null, 1))

  // 每个 target 里是否都有 chat_input（=独立可驱动的输入区）
  for (const t of after.filter((x) => x.type === "page")) {
    try {
      const p2 = await (await import("../src/cdp.mjs")).Page.open(port, (x) => x.id === t.id)
      if (!p2) { console.log("target", t.id, "open failed"); continue }
      const st = await p2.eval(`(() => { const b=document.querySelector('[data-testid=chat_input]'); return { hasInput: !!b, url: location.href, composer: b ? (b.innerText||'').trim().replace(/\\n+/g,' | ').slice(0,60) : '' } })()`)
      console.log("target", t.id, JSON.stringify(st))
      p2.close()
    } catch (e) {
      console.log("target", t.id, "ERR", String(e?.message || e))
    }
  }
} finally {
  try { page.close() } catch {}
}
