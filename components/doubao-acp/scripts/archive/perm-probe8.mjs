import { Doubao } from "../src/doubao.mjs"
const db = new Doubao()
const page = await db.connect(AbortSignal.timeout(15000), { launch: false })
try {
  const out = await page.eval(`(() => {
    const pick = (k) => { try { return localStorage.getItem(k) } catch { return null } };
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (/authoriz|permission|mode|risk|confirm|allow/i.test(k)) keys.push({ k, v: pick(k) }); }
    return {
      doubao_authorization_mode: pick("doubao-authorization-mode"),
      mode_select_value: pick("mode_select_value"),
      related: keys,
    };
  })()`)
  console.log(JSON.stringify(out, null, 2))
} finally {
  await new Promise((r) => setTimeout(r, 120))
  page.close()
}
