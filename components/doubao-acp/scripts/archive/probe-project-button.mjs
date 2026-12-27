// Probe: open the task composer's "项目" control and observe what UI it opens.
import { Doubao } from "../src/doubao.mjs"
const db = new Doubao()
const page = await db.connect(AbortSignal.timeout(15000), { launch: false })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
try {
  const pre = await page.eval(`(() => {
    const box = document.querySelector('[data-testid=chat_input]');
    const btns = [...(box ? box.querySelectorAll('button,[role=button]') : [])].map(e => ({ title: e.getAttribute('title')||'', aria: e.getAttribute('aria-label')||'', text: (e.innerText||'').trim().slice(0,20), tid: e.getAttribute('data-testid')||'' }));
    return { composerText: box ? (box.innerText||'').trim().replace(/\\n+/g,' | ') : '', buttons: btns };
  })()`)
  console.log("COMPOSER:", JSON.stringify(pre, null, 2))

  const opened = await page.eval(`(async () => {
    const $ = (s,r=document)=>r.querySelector(s); const $$=(s,r=document)=>[...r.querySelectorAll(s)];
    const wait=(ms)=>new Promise(r=>setTimeout(r,ms));
    const press=(el)=>{ for (const t of ["pointerdown","mousedown","pointerup","mouseup","click"]) el.dispatchEvent(new MouseEvent(t,{bubbles:true,cancelable:true,view:window})); };
    const box = $('[data-testid=chat_input]');
    const btn = [...box.querySelectorAll('button,[role=button]')].find(e => (e.getAttribute('title')||'')==='项目' || (e.getAttribute('aria-label')||'')==='项目' || (e.innerText||'').trim()==='项目');
    if (!btn) return { error: 'no 项目 button in composer' };
    press(btn);
    await wait(900);
    const dialogs = $$('[role=menu],[role=dialog],[role=listbox],[role=alertdialog]').map(d => ({ role: d.getAttribute('role'), text: (d.innerText||'').trim().replace(/\\n+/g,' / ').slice(0,200) }));
    const items = $$('[role=menuitem],[role=option],[role=treeitem]').map(e => (e.innerText||'').trim().replace(/\\n+/g,' / ').slice(0,40)).filter(Boolean);
    const inputs = $$('input').map(e => ({ type: e.type, tid: e.getAttribute('data-testid')||'', ph: e.getAttribute('placeholder')||'', wd: e.hasAttribute('webkitdirectory') }));
    const newTids = $$('[data-testid]').map(e=>e.getAttribute('data-testid')).filter(t=>/project|folder|attach|dir|recent|local/i.test(t));
    return { dialogs, items, inputs, newTids };
  })()`)
  console.log("AFTER CLICK:", JSON.stringify(opened, null, 2))
  await page.key("Escape", { keyCode: 27 })
  console.log("escaped")
} finally {
  await sleep(120)
  page.close()
}
