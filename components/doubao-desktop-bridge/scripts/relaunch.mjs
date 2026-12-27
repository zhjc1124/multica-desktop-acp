import { Doubao, STATE } from "../src/doubao.mjs"
const db = new Doubao()
try {
  const page = await db.connect(AbortSignal.timeout(90000), { launch: true })
  const st = await page.eval(STATE)
  let auth = "(n/a)"
  try { auth = await page.eval(`localStorage.getItem("doubao-authorization-mode")`) } catch {}
  console.log("state:", JSON.stringify(st))
  console.log("auth:", auth)
  try { page.close() } catch {}
} catch (e) {
  console.error("RELAUNCH FAIL:", e?.code || "", String(e?.message || e))
  process.exitCode = 1
}
