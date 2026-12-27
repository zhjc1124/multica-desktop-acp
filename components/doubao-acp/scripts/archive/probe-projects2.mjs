import { Doubao } from "../src/doubao.mjs"
import { LOCAL } from "../src/local-project.mjs"
const db = new Doubao()
const p = await db.connect(AbortSignal.timeout(15000), { launch: false })
const LIB = `const $=(s,r=document)=>r.querySelector(s);const $$=(s,r=document)=>[...r.querySelectorAll(s)];const wait=(ms)=>new Promise(r=>setTimeout(r,ms));const press=(el)=>{for(const t of ['pointerdown','mousedown','pointerup','mouseup','click'])el.dispatchEvent(new MouseEvent(t,{bubbles:true,cancelable:true,view:window}));};`
const r = await p.eval(`(async () => {
  ${LIB}
  const local = ${JSON.stringify(String(LOCAL))};
  const whyLocal = await eval(local.slice(local.indexOf('(async')));
  const box = $('[data-testid=chat_input]');
  const composer = box ? (box.innerText||'').trim().replace(/\\n+/g,' | ') : '(none)';
  const trig = box ? [...box.querySelectorAll('button,[role=button]')].find((e) =>
    e.getAttribute('data-testid') !== 'upload_file_button' &&
    (e.getAttribute('data-agent-input-suggestion-trigger') === 'true' || e.getAttribute('aria-label') === '项目' || e.getAttribute('title') === '项目')) : null;
  if (!trig) return { whyLocal, composer, err: 'no 项目 trigger after local mode' };
  press(trig); await wait(900);
  const lists = $$('[role=listbox],[role=menu]').filter((m) => $$('[role=menuitem],[role=option]', m).length);
  const items = $$('[role=menuitem],[role=option]').map((e) => (e.innerText || '').trim().replace(/\\n+/g, ' \u23ce ').slice(0, 140));
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  return { whyLocal, composer, items };
})()`)
console.log(JSON.stringify(r, null, 2))
try { p.close() } catch {}
