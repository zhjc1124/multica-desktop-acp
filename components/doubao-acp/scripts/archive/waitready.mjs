import { Doubao, STATE } from "../src/doubao.mjs"
const db = new Doubao()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
try {
  const page = await db.connect(AbortSignal.timeout(60000), { launch: false })
  for (let i = 1; i <= 14; i++) {
    let st
    try { st = await page.eval(STATE) } catch (e) { st = { err: String(e?.message || e) } }
    console.log(i, JSON.stringify(st))
    if (st && st.signedIn && st.input) { console.log("READY"); break }
    await sleep(1500)
  }
  try { page.close() } catch {}
} catch (e) {
  console.error("FAIL:", String(e?.message || e), e?.code || "")
  process.exitCode = 1
}
