import { Doubao } from "../src/doubao.mjs"
const db = new Doubao()
const page = await db.connect(AbortSignal.timeout(15000), { launch: false })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
try {
  const hits = await page.eval(`(() => {
    const out = [];
    const re = /始终询问|按需确认|全部允许|权限/;
    for (const el of document.querySelectorAll('button,[role=button],[role=menuitem],span,div,a')) {
      const s = (el.getAttribute('title') || '') + ' ' + (el.getAttribute('aria-label') || '') + ' ' + ((el.innerText || '').trim());
      const txt = (el.innerText || '').trim();
      if (re.test(s) && txt.length <= 40) out.push({ tag: el.tagName.toLowerCase(), testid: el.getAttribute('data-testid') || '', title: el.getAttribute('title') || '', aria: el.getAttribute('aria-label') || '', text: txt.slice(0, 30) });
      if (out.length >= 25) break;
    }
    return out;
  })()`)
  console.log("HITS:", JSON.stringify(hits, null, 2))
  // open 更多 menu
  const more = await page.eval(`(async () => {
    const $=(s,r=document)=>r.querySelector(s), $$=(s,r=document)=>[...r.querySelectorAll(s)], wait=(ms)=>new Promise(r=>setTimeout(r,ms));
    const press=(el)=>{ for (const t of ["pointerdown","mousedown","pointerup","mouseup","click"]) el.dispatchEvent(new MouseEvent(t,{bubbles:true,cancelable:true,view:window})); };
    const box = $('[data-testid=chat_input]') || document;
    const btn = [...box.querySelectorAll('button,[role=button]')].find(e => (e.getAttribute('aria-label')||'') === '更多');
    if (!btn) return { error: 'no 更多 button' };
    press(btn); await wait(600);
    const items = $$('[role=menuitem],[role=option]').map(e => (e.innerText||'').trim().replace(/\\n+/g,' / ').slice(0,40)).filter(Boolean);
    return { items };
  })()`)
  console.log("MORE MENU:", JSON.stringify(more, null, 2))
  await page.key("Escape", { keyCode: 27 })
} finally {
  await sleep(150)
  page.close()
}
