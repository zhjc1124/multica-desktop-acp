import { Doubao } from "../src/doubao.mjs"
const db = new Doubao()
const p = await db.connect(AbortSignal.timeout(15000), { launch: false })
// 项目↔路径映射在 DoubaoPC_* IndexedDB 里找
const out = await p.eval(`(async () => {
  const names = ['DoubaoPC_79ac0a139107f1b1a3cfebcb5205a1ef', 'DoubaoPC_cfcd208495d565ef66e7dff9f98764da'];
  const found = [];
  for (const n of names) {
    try {
      const db = await new Promise((res, rej) => { const q = indexedDB.open(n); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
      const stores = [...db.objectStoreNames];
      for (const s of stores) {
        try {
          const tx = db.transaction(s, 'readonly');
          const all = await new Promise((res, rej) => { const rq = tx.objectStore(s).getAll(); rq.onsuccess = () => res(rq.result || []); rq.onerror = () => rej(rq.error); });
          for (const row of all) {
            const j = JSON.stringify(row);
            if (j && (j.includes('demo-app') || /project_?folder|folder_?path|work_?dir/i.test(j))) {
              found.push({ db: n, store: s, sample: j.slice(0, 300) });
              if (found.length >= 6) return { stores, found };
            }
          }
        } catch {}
      }
      db.close();
    } catch (e) { found.push({ db: n, err: String(e) }); }
  }
  return { found };
})()`)
console.log(JSON.stringify(out, null, 2))
try { p.close() } catch {}
