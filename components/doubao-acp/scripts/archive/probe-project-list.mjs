import { Doubao } from "../src/doubao.mjs"
const db = new Doubao()
const p = await db.connect(AbortSignal.timeout(15000), { launch: false })
const r = await p.eval(`(async () => {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const press = (el) => { for (const t of ['pointerdown','mousedown','pointerup','mouseup','click']) el.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window })); };
  // open an existing conversation to reach a task page (had chat_input + 项目 chip)
  const item = $('[data-testid=conversation-list-v2-item]');
  if (item) { press(item); await wait(2600); }
  const box = $('[data-testid=chat_input]');
  const composer = box ? (box.innerText || '').trim().replace(/\\n+/g, ' | ') : '(none)';
  const btn = box ? [...box.querySelectorAll('button,[role=button]')].find((e) => (e.getAttribute('title')||'') === '项目' || (e.getAttribute('aria-label')||'') === '项目' || (e.innerText||'').trim() === '项目') : null;
  if (!btn) {
    const btns = box ? [...box.querySelectorAll('button,[role=button]')].map((e) => (e.getAttribute('title')||e.getAttribute('aria-label')||(e.innerText||'').trim()||e.getAttribute('data-testid')||'?').slice(0,14)) : [];
    return { composer, err: 'no 项目 button', btns };
  }
  press(btn); await wait(800);
  const items = $$('[role=menuitem],[role=option]').map((e) => (e.innerText || '').trim().replace(/\\n+/g, ' \u23ce ').slice(0, 100));
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  return { composer, items };
})()`)
console.log(JSON.stringify(r, null, 2))
try { p.close() } catch {}
