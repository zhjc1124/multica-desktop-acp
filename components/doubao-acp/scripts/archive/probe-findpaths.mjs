import { Doubao } from "../src/doubao.mjs"
const db = new Doubao()
const p = await db.connect(AbortSignal.timeout(15000), { launch: false })
const out = await p.eval(`(async () => {
  const names = await indexedDB.databases();
  const res = [];
  for (const { name: n } of names) {
    if (!/^DoubaoPC_/.test(n || "")) continue;
    try {
      const db = await new Promise((res2, rej) => { const q = indexedDB.open(n); q.onsuccess = () => res2(q.result); q.onerror = () => rej(q.error); });
      const stores = [...db.objectStoreNames];
      if (!stores.includes("conversationListDataSnapshots")) { db.close(); continue }
      const tx = db.transaction("conversationListDataSnapshots", "readonly");
      const all = await new Promise((res2, rej) => { const rq = tx.objectStore("conversationListDataSnapshots").getAll(); rq.onsuccess = () => res2(rq.result || []); rq.onerror = () => rej(rq.error); });
      let hits = 0;
      for (const row of all) {
        const j = JSON.stringify(row) || "";
        if (!j.includes("conversation-list-data-project-v4")) continue;
        for (const pr of (((row.data || {}).projects) || [])) {
          for (const cv of (pr.conversations || [])) {
            let extra = {}; try { extra = JSON.parse(cv.extra || "{}") } catch {}
            const atp = String(extra.agent_task_param || "");
            const m = atp.match(/[A-Za-z]:\\\\[^\"]+/);
            if (m) { res.push({ proj: pr.name, path: m[0] }); hits++; }
          }
        }
      }
      res.push({ db: n, hits });
      db.close();
    } catch (e) { res.push({ db: n, err: String(e) }) }
  }
  return res;
})()`)
console.log(JSON.stringify(out, null, 2))
try { p.close() } catch {}
