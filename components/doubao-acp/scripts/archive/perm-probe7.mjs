import { Doubao } from "../src/doubao.mjs"
const db = new Doubao()
const page = await db.connect(AbortSignal.timeout(15000), { launch: false })
try {
  const out = await page.eval(`(() => {
    const labels = /始终询问|按需确认|全部允许|permission|allow|confirm|risk|approve/i;
    const res = { keys: [], hits: [] };
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      const v = localStorage.getItem(k) || "";
      res.keys.push(k);
      if (labels.test(k) || /始终询问|按需确认|全部允许/.test(v)) res.hits.push({ store: "local", k, v: v.slice(0, 160) });
    }
    for (let i = 0; i < sessionStorage.length; i++) {
      const k = sessionStorage.key(i);
      const v = sessionStorage.getItem(k) || "";
      if (labels.test(k) || /始终询问|按需确认|全部允许/.test(v)) res.hits.push({ store: "session", k, v: v.slice(0, 160) });
    }
    res.keys = res.keys.slice(0, 80);
    return res;
  })()`)
  console.log(JSON.stringify(out, null, 2))
} finally {
  await new Promise((r) => setTimeout(r, 120))
  page.close()
}
