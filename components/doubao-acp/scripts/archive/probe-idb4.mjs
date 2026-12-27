import { Doubao } from "../src/doubao.mjs"
const db = new Doubao()
const p = await db.connect(AbortSignal.timeout(15000), { launch: false })
// agent_task_param 里可能有 folder/path；把每个 project 的 conversations[].extra 解析后搜本地路径
const out = await p.eval(`(async () => {
  const n = 'DoubaoPC_79ac0a139107f1b1a3cfebcb5205a1ef';
  const db = await new Promise((res, rej) => { const q = indexedDB.open(n); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
  const tx = db.transaction('conversationListDataSnapshots', 'readonly');
  const all = await new Promise((res, rej) => { const rq = tx.objectStore('conversationListDataSnapshots').getAll(); rq.onsuccess = () => res(rq.result || []); rq.onerror = () => rej(rq.error); });
  const found = [];
  for (const row of all) {
    const j = JSON.stringify(row) || '';
    if (!j.includes('conversation-list-data-project-v4')) continue;
    for (const pr of (((row.data || {}).projects) || [])) {
      for (const cv of (pr.conversations || [])) {
        let extra = {}; try { extra = JSON.parse(cv.extra || '{}') } catch {}
        const atp = extra.agent_task_param || '';
        let m = String(atp).match(/[A-Za-z]:\\\\\\\\[^"\\\\]*(?:\\\\\\\\[^"\\\\]*)*/);
        const folder = (String(atp).match(/folder[^,}]*/i) || [''])[0];
        if (m || /folder/i.test(folder)) found.push({ proj: pr.name, conv: cv.name, m: m && m[0], folder: folder.slice(0, 160) });
        if (found.length >= 8) { db.close(); return found; }
      }
    }
  }
  db.close();
  return found;
})()`)
console.log(JSON.stringify(out, null, 2))
try { p.close() } catch {}
