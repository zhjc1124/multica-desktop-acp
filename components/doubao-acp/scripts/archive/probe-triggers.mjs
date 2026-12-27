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
  const out = [];
  for (let i = 0; i < triggers.length; i++) {
    press(triggers[i]);
    await wait(700);
    const items = $$('[role=menuitem],[role=option]').map((e) => (e.innerText || '').trim().replace(/\\n+/g, ' \u23ce ').slice(0, 130));
    out.push({ i, aria: triggers[i].getAttribute('aria-label') || '', items });
    esc(); await wait(250);
  }
  return { composer: (box.innerText || '').trim().replace(/\\n+/g, ' | '), out };
})()`)
console.log(JSON.stringify(r, null, 2))
try { p.close() } catch {}
