import { Doubao } from "../src/doubao.mjs"
import { Page, targets } from "../src/cdp.mjs"
const db = new Doubao()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
try {
  const port = await db.app.running()
  for (let round = 1; round <= 12; round++) {
    const list = (await targets(port)) || []
    const chat = list.filter((t) => t.type === "page" && /doubaowork-chat\/chat/.test(t.url || ""))
    const rows = []
    for (const t of chat) {
      const p = await Page.open(port, (x) => x.id === t.id)
      if (!p) continue
      try {
        const d = await p.eval(`(() => {
          const els = [...document.querySelectorAll('[data-testid=receive_message]')];
          const last = els[els.length-1];
          const stop = document.querySelector('[data-testid=stop_generate]');
          const brk = [...document.querySelectorAll('[data-testid=chat_input_local_break_button]')].find(e => !String(e.className||'').split(/\\s+/).includes('!hidden'));
          return { n: els.length, txt: last ? (last.innerText||'').trim().replace(/\\n+/g,' | ').slice(0,80) : '', busy: !!(stop||brk) };
        })()`)
        rows.push({ id: t.id.slice(0,6), url: (t.url||'').split('/').pop(), ...d })
      } catch (e) { rows.push({ id: t.id.slice(0,6), err: String(e?.message||e).slice(0,40) }) }
      p.close()
    }
    console.log("round", round, JSON.stringify(rows))
    if (rows.every((r) => r.txt && !/正在工作中|思考中|生成中/.test(r.txt) && !r.busy)) break
    await sleep(5000)
  }
} catch (e) { console.log("ERR", String(e?.message || e)) }
process.exit(0)
