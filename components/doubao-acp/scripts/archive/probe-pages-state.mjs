import { Doubao } from "../src/doubao.mjs"
import { Page, targets } from "../src/cdp.mjs"
import { STATE, READ } from "../src/doubao.mjs"
const db = new Doubao()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
try {
  const port = await db.app.running()
  const list = (await targets(port)) || []
  const chat = list.filter((t) => t.type === "page" && /doubaowork-chat\/chat/.test(t.url || ""))
  for (const t of chat) {
    const p = await Page.open(port, (x) => x.id === t.id)
    if (!p) { console.log(t.id, "open failed"); continue }
    try {
      const st = await p.eval(STATE)
      const r = await p.eval(READ)
      console.log(t.id, "| url:", (t.url || "").slice(-40), "| signedIn:", st.signedIn, "| input:", st.input, "| sends:", st.sends, "| recv:", (await p.eval(`document.querySelectorAll('[data-testid=receive_message]').length`)), "| text:", JSON.stringify((r.text || "").slice(0, 60)))
    } catch (e) { console.log(t.id, "ERR", String(e?.message || e)) }
    p.close()
  }
} catch (e) { console.log("ERR", String(e?.message || e)) }
process.exit(0)
