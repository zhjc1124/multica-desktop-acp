import { Doubao, NEW_TASK } from "../src/doubao.mjs"
const db = new Doubao()
const page = await db.connect(AbortSignal.timeout(15000), { launch: false })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
try {
  console.log("NEW_TASK:", JSON.stringify(await page.eval(NEW_TASK)))
  await sleep(1500)
  const pre = await page.eval(`(() => {
    const box = document.querySelector('[data-testid=chat_input]');
    const btns = box ? [...box.querySelectorAll('button,[role=button]')].map(e => ({ title:e.getAttribute('title')||'', aria:e.getAttribute('aria-label')||'', text:(e.innerText||'').trim().slice(0,16), exp:e.getAttribute('aria-expanded')||'', hp:e.getAttribute('aria-haspopup')||'' })) : null;
    return { url: location.href, hasBox: !!box, btns };
  })()`)
  console.log("PRE:", JSON.stringify(pre, null, 2))

  const clicked = await page.eval(`(async () => {
    const $=(s,r=document)=>r.querySelector(s); const $$=(s,r=document)=>[...r.querySelectorAll(s)]; const wait=(ms)=>new Promise(r=>setTimeout(r,ms));
    const press=(el)=>{ for (const t of ["pointerdown","mousedown","pointerup","mouseup","click"]) el.dispatchEvent(new MouseEvent(t,{bubbles:true,cancelable:true,view:window})); };
    const box=$('[data-testid=chat_input]');
    const btn=[...box.querySelectorAll('button,[role=button]')].find(e=>(e.getAttribute('title')||'')==='项目'||(e.getAttribute('aria-label')||'')==='项目'||(e.innerText||'').trim()==='项目');
    if(!btn) return {error:'no btn'};
    press(btn); await wait(1500);
    const popovers = $$('[role=listbox],[role=menu],[role=dialog],[data-radix-popper-content-wrapper]').map(d=>({role:d.getAttribute('role')||d.tagName.toLowerCase(), text:(d.innerText||'').trim().replace(/\\n+/g,' / ').slice(0,160), items:$$('[role=menuitem],[role=option],[role=treeitem]',d).length}));
    const opts = $$('[role=menuitem],[role=option],[role=treeitem]').map(e=>(e.innerText||'').trim().replace(/\\n+/g,' / ').slice(0,40)).filter(Boolean);
    return { btnExpanded: btn.getAttribute('aria-expanded'), popovers, opts: opts.slice(0,20) };
  })()`)
  console.log("CLICKED:", JSON.stringify(clicked, null, 2))
  await page.key("Escape", { keyCode: 27 })
} finally {
  await sleep(120)
  page.close()
}
