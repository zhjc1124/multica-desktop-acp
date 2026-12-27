import { Doubao } from "../src/doubao.mjs"
const db = new Doubao()
const p = await db.connect(AbortSignal.timeout(15000), { launch: false })
const out = await p.eval(`(async () => {
  const res = { local: [], idb: [] };
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    const v = localStorage.getItem(k) || '';
    if (/demo-app|sample-repo|sample-proj|Documents|project/i.test(k + v)) res.local.push({ k, v: v.slice(0, 200) });
  }
  try {
    const dbs = await indexedDB.databases();
    res.idb = (dbs || []).map((d) => d.name);
  } catch {}
  return res;
})()`)
console.log(JSON.stringify(out, null, 2))
try { p.close() } catch {}
