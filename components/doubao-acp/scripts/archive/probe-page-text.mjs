import { Doubao } from "../src/doubao.mjs"
import { Page, targets } from "../src/cdp.mjs"
const db = new Doubao()
try {
  const port = await db.app.running()
  const list = (await targets(port)) || []
  const chat = list.filter((t) => t.type === "page" && /doubaowork-chat\/chat/.test(t.url || ""))
  for (const t of chat) {
    const p = await Page.open(port, (x) => x.id === t.id)
    if (!p) continue
    try {
      const dump = await p.eval(`(() => {
        const els = [...document.querySelectorAll('[data-testid=receive_message]')];
        return els.map((el) => {
          const txt = (el.innerText || '').trim().replace(/\\n+/g, ' | ').slice(0, 120);
          const blocks = [...el.querySelectorAll('*')].length;
          return { txt, blocks };
        });
      })()`)
      console.log(t.id, (t.url || "").slice(-32), JSON.stringify(dump))
    } catch (e) { console.log(t.id, "ERR", String(e?.message || e)) }
    p.close()
  }
} catch (e) { console.log("ERR", String(e?.message || e)) }
process.exit(0)
