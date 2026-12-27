import { Doubao } from "../src/doubao.mjs"
const db = new Doubao()
const p = await db.connect(AbortSignal.timeout(15000), { launch: false })
const out = await p.eval(`(async () => {
  const n = 'DoubaoPC_79ac0a139107f1b1a3cfebcb5205a1ef';
  const db = await new Promise((res, rej) => { const q = indexedDB.open(n); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
  const stores = [...db.objectStoreNames];
  const res = [];
  for (const s of stores) {
    try {
      const tx = db.transaction(s, 'readonly');
      const all = await new Promise((res, rej) => { const rq = tx.objectStore(s).getAll(); rq.onsuccess = () => res(rq.result || []); rq.onerror = () => rej(rq.error); });
      for (const row of all) {
        const j = JSON.stringify(row);
        if (j && j.includes('conversation-list-data-project-v4')) {
          const data = row && row.data;
          const projects = (data && data.projects) || [];
          res.push({ store: s, n: projects.length, projects: projects.map((pr) => ({ projectId: pr.projectId, name: pr.name, folder: pr.folderPath || pr.folder || pr.path || pr.workDir || JSON.stringify(pr).match(/"[^"]*\\\\\\\\[^"]*"/)?.[0] || '' })) });
        }
      }
    } catch {}
  }
  db.close();
  return res;
})()`)
console.log(JSON.stringify(out, null, 2))
try { p.close() } catch {}
