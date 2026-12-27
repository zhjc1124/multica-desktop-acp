// 清理：遍历所有 chat 页面，停掉正在运行的任务（按 STOP 按钮）
import { Doubao, STOP } from "../src/doubao.mjs"
import { Page, targets } from "../src/cdp.mjs"
import { sleep } from "../src/cdp.mjs"
const db = new Doubao()
try {
  const port = await db.app.running()
  const list = (await targets(port)) || []
  const chat = list.filter((t) => t.type === "page" && /doubaowork-chat/.test(t.url || ""))
  for (const t of chat) {
    const p = await Page.open(port, (x) => x.id === t.id)
    if (!p) continue
    try {
      const busy = await p.eval(`(() => {
        const stop = document.querySelector('[data-testid=stop_generate]');
        const brk = [...document.querySelectorAll('[data-testid=chat_input_local_break_button]')].find(e => !String(e.className||'').split(/\\s+/).includes('!hidden'));
        return !!(stop || brk);
      })()`)
      if (busy) {
        console.log("stopping task on", t.id.slice(0, 6), (t.url || "").slice(-30))
        const why = await p.eval(STOP)
        console.log("  stop:", JSON.stringify(why))
        await sleep(1500)
      } else {
        console.log("idle:", t.id.slice(0, 6))
      }
    } catch (e) { console.log(t.id.slice(0, 6), "ERR", String(e?.message || e).slice(0, 50)) }
    p.close()
  }
} catch (e) { console.log("ERR", String(e?.message || e)) }
process.exit(0)
