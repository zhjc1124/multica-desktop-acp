import { Doubao } from "../src/doubao.mjs"
const db = new Doubao()
const p = await db.connect(AbortSignal.timeout(15000), { launch: false })
const r = await p.eval(`(async () => {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const press = (el) => { for (const t of ['pointerdown','mousedown','pointerup','mouseup','click']) el.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window })); };
  const esc = () => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  const box = $('[data-testid=chat_input]');
  if (!box) return { err: 'no chat_input' };
  const triggers = [...box.querySelectorAll('[data-slot=dropdown-menu-trigger],button[aria-haspopup=menu],[role=button][aria-haspopup=menu]')]
    .filter((e) => e.getAttribute('data-testid') !== 'upload_file_button');
  // try each trigger; the PROJECT menu is the one whose items contain a row with 创建新项目 or a name+path pair
  for (let i = 0; i < triggers.length; i++) {
    press(triggers[i]);
    await wait(700);
    const rows = $$('[role=menuitem],[role=option]').map((e) => {
      const lines = (e.innerText || '').split('\\n').map((s) => s.trim()).filter(Boolean);
      const sub = [...e.querySelectorAll('*')].map((el) => (el.getAttribute && (el.getAttribute('title') || '')) || '').filter((t) => t && t.includes('\\\\'));
      return { first: lines[0] || '', lines, titles: sub.slice(0, 2), full: (e.innerText || '').trim().slice(0, 160) };
    });
    const hasProject = rows.some((x) => /创建新项目|通过本地文件夹创建项目|demo-app|sample-repo/.test(x.full));
    esc(); await wait(250);
    if (hasProject) return { triggerIndex: i, rows: rows.slice(0, 14) };
  }
  return { err: 'no project-like menu found' };
})()`)
console.log(JSON.stringify(r, null, 2))
try { p.close() } catch {}
