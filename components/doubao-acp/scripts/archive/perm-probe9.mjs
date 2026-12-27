import { Doubao } from "../src/doubao.mjs"
const db = new Doubao()
const page = await db.connect(AbortSignal.timeout(15000), { launch: false })
try {
  const out = await page.eval(`(() => {
    const key = Object.keys(localStorage).find((k) => k.startsWith("text.") && k.endsWith(".web.zh"));
    const res = { mode: localStorage.getItem("doubao-authorization-mode"), matches: [], authorizKeys: [] };
    if (key) {
      let j = {};
      try { j = JSON.parse(localStorage.getItem(key) || "{}") } catch {}
      for (const [k, v] of Object.entries(j)) {
        if (typeof v === "string" && /始终询问|按需确认|全部允许/.test(v)) res.matches.push({ k, v: v.slice(0, 60) });
        if (/authoriz|permission|allow_all|always_allow|ask_risky|ask_always/i.test(k)) res.authorizKeys.push({ k, v: String(v).slice(0, 60) });
      }
    }
    return res;
  })()`)
  console.log(JSON.stringify(out, null, 2))
} finally {
  await new Promise((r) => setTimeout(r, 120))
  page.close()
}
