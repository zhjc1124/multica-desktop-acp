import { Doubao, STATE } from "../src/doubao.mjs"
const db = new Doubao()
for (let i = 0; i < 8; i++) {
  try {
    const page = await db.connect(AbortSignal.timeout(8000), { launch: false })
    const st = await page.eval(STATE)
    console.log(i, JSON.stringify({ signedIn: st.signedIn, name: st.name, input: st.input, sends: st.sends, url: st.url }))
    page.close()
    if (st.signedIn) break
  } catch (e) {
    console.log(i, "err", String(e?.message || e))
  }
  await new Promise((r) => setTimeout(r, 2000))
}
const port = db.app?.savedPort?.() || 0
try {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
  console.log("targets:", list.filter((t) => t.type === "page").map((t) => t.url))
} catch {}
