// 直接驱动豆包（不经过 ask()/askLocalProject 的锁），用于探测豆包能否并行。
// mode=cloud: db.ask 路径；mode=local: 手动 new task + send（不绑项目，减少干扰变量）
import { Doubao, STATE, NEW_TASK, READ, fill, SEND } from "../src/doubao.mjs"
const mode = process.argv[2] || "cloud"
const tag = process.argv[3] || "P"
const db = new Doubao()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const t0 = Date.now()
try {
  const page = await db.connect(AbortSignal.timeout(20000), { launch: false })
  const s = await page.eval(STATE)
  console.log(`[${tag}] state`, JSON.stringify(s))
  if (!s.signedIn) throw new Error("not signed in")
  const why = await page.eval(NEW_TASK)
  console.log(`[${tag}] newtask`, JSON.stringify(why), "at", Date.now() - t0)
  const n = await page.eval(fill(`只回复两个字：${tag}`))
  console.log(`[${tag}] fill`, n, "at", Date.now() - t0)
  const sent = await page.eval(SEND)
  console.log(`[${tag}] sent`, sent, "at", Date.now() - t0)
  for (let i = 0; i < 120; i++) {
    await sleep(500)
    const r = await page.eval(READ)
    if (r.finished) { console.log(`[${tag}] FINISHED at`, Date.now() - t0, JSON.stringify({ text: r.text, sends: r.sends })); break }
  }
} catch (e) {
  console.log(`[${tag}] ERROR at`, Date.now() - t0, String(e?.message || e))
}
process.exit(0)
