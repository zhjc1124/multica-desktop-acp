import { Doubao, READ, STATE } from "../src/doubao.mjs"
const db = new Doubao()
try {
  const page = await db.connect(AbortSignal.timeout(15000), { launch: false })
  let st = null, rd = null
  try { st = await page.eval(STATE) } catch (e) { st = { err: String(e?.message || e) } }
  try { rd = await page.eval(READ) } catch (e) { rd = { err: String(e?.message || e) } }
  const pick = rd && typeof rd === "object" ? { finish: rd.finish, busy: rd.busy, text: (rd.text || "").slice(-300), reasoningLen: (rd.reasoning || "").length } : rd
  console.log("STATE:", JSON.stringify(st))
  console.log("READ:", JSON.stringify(pick))
  try { page.close() } catch {}
} catch (e) {
  console.error("FAIL:", String(e?.message || e), e?.code || "")
  process.exitCode = 1
}
