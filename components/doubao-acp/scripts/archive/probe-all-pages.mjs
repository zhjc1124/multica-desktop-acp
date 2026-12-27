import { Doubao } from "../src/doubao.mjs"
import { Page, targets } from "../src/cdp.mjs"
const db = new Doubao()
try {
  const port = await db.app.running()
  const list = (await targets(port)) || []
  const chat = list.filter((t) => t.type === "page" && /doubaowork-chat/.test(t.url || ""))
  console.log("chat-related targets:", chat.length)
  for (const t of chat) {
    const p = await Page.open(port, (x) => x.id === t.id)
    if (!p) { console.log(t.id.slice(0, 6), t.url, "open-fail"); continue }
    try {
      const st = await p.eval(`(() => {
        const b = document.querySelector('[data-testid=chat_input]');
        const s = document.querySelector('[data-testid=chat_input_action_mode]');
        return { url: location.href, input: !!b, mode: s ? s.innerText.trim() : '', vis: document.visibilityState };
      })()`)
      console.log(t.id.slice(0, 6), JSON.stringify(st))
    } catch (e) { console.log(t.id.slice(0, 6), "ERR", String(e?.message || e).slice(0, 50)) }
    p.close()
  }
} catch (e) { console.log("ERR", String(e?.message || e)) }
process.exit(0)
