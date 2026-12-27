import { Doubao } from "../src/doubao.mjs"
const db = new Doubao()
const t0 = Date.now()
const p = await db.connect(AbortSignal.timeout(60000), { launch: true })
console.log("connect ok at", Date.now() - t0, "ms")
for (let i = 0; i < 6; i++) {
  try {
    const st = await p.eval((await import("../src/doubao.mjs")).STATE)
    console.log(`t+${Date.now() - t0}ms signedIn=${st.signedIn} input=${st.input}`)
    if (st.signedIn) break
  } catch (e) { console.log("t+" + (Date.now() - t0) + "ms ERR " + String(e?.message || e).slice(0, 60)) }
  await new Promise((r) => setTimeout(r, 3000))
}
process.exit(0)
