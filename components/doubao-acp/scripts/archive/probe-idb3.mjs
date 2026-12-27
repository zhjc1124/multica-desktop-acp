import { Doubao } from "../src/doubao.mjs"
const db = new Doubao()
const p = await db.connect(AbortSignal.timeout(15000), { launch: false })
const out = await p.eval(`(async () => {
  const n = 'DoubaoPC_79ac0a139107f1b1a3cfebcb5205a1ef';
  const db = await new Promise((res, rej) => { const q = indexedDB.open(n); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
  const tx = db.transaction('conversationListDataSnapshots', 'readonly');
  const all = await new Promise((res, rej) => { const rq = tx.objectStore('conversationListDataSnapshots').getAll(); rq.onsuccess = () => res(rq.result || []); rq.onerror = () => rej(rq.error); });
  const hits = [];
  for (const row of all) {
    const j = JSON.stringify(row);
    if (j && j.includes('conversation-list-data-project-v4')) {
      const projects = ((row.data || {}).projects) || [];
      const pr = projects.find((x) => x.name === 'demo-app');
      if (pr) hits.push({ keys: Object.keys(pr), full: JSON.stringify(pr).slice(0, 2400) });
    }
  }
  db.close();
  return hits;
})()`)
console.log(JSON.stringify(out, null, 2))
try { p.close() } catch {}
