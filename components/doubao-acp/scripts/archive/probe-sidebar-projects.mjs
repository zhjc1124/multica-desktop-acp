import { Doubao } from "../src/doubao.mjs"
const db = new Doubao()
const p = await db.connect(AbortSignal.timeout(15000), { launch: false })
const r = await p.eval(`(() => {
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const els = $$('[data-testid=conversation-list-v2-item], [data-testid=project-grouped-section] [role=button], [data-testid=conversation-list-v2-project] [role=button], [data-testid=conversation-list-v2-project] *');
  const out = [];
  for (const e of els) {
    const t = (e.getAttribute && e.getAttribute('title')) || '';
    const txt = (e.innerText || '').trim().replace(/\\n+/g, ' \u23ce ');
    if ((t && t.includes('\\\\')) || /~\\./.test(t) || /demo-app|sample-repo|sample-proj/.test(txt)) {
      out.push({ tag: e.tagName, tid: e.getAttribute('data-testid') || '', title: t.slice(0, 160), text: txt.slice(0, 60) });
    }
    if (out.length >= 20) break;
  }
  return out;
})()`)
console.log(JSON.stringify(r, null, 2))
try { p.close() } catch {}
