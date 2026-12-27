import { Doubao } from "../src/doubao.mjs"
const db = new Doubao()
const p = await db.connect(AbortSignal.timeout(15000), { launch: false })
const r = await p.eval(`(async () => {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const press = (el) => { for (const t of ['pointerdown','mousedown','pointerup','mouseup','click']) el.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window })); };
  const box = $('[data-testid=chat_input]');
  if (!box) return { err: 'no chat_input', url: location.href };
  const btns = $$('[data-testid],[role=button],button', box).map((e) => ({
    tid: e.getAttribute('data-testid') || '',
    ais: e.getAttribute('data-agent-input-suggestion-trigger') || '',
    title: e.getAttribute('title') || '',
    aria: e.getAttribute('aria-label') || '',
    text: (e.innerText || '').trim().slice(0, 12),
    slot: e.getAttribute('data-slot') || '',
  }));
  const trig = [...box.querySelectorAll('button,[role=button]')].find((e) =>
    e.getAttribute('data-testid') !== 'upload_file_button' &&
    (e.getAttribute('data-agent-input-suggestion-trigger') || e.getAttribute('aria-label') === '项目' || e.getAttribute('title') === '项目'));
  let items = null;
  if (trig) { press(trig); await wait(800); items = $$('[role=menuitem],[role=option]').map((e) => (e.innerText || '').trim().replace(/\\n+/g, ' \u23ce ').slice(0, 120)); document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); }
  return { composer: (box.innerText || '').trim().replace(/\\n+/g, ' | '), foundTrigger: !!trig, items, btns };
})()`)
console.log(JSON.stringify(r, null, 2))
try { p.close() } catch {}
