import { Doubao } from "../src/doubao.mjs"
const db = new Doubao()
const page = await db.connect(AbortSignal.timeout(15000), { launch: false })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
try {
  const res = await page.eval(`(async () => {
    const $=(s,r=document)=>r.querySelector(s);
    const $$=(s,r=document)=>[...r.querySelectorAll(s)];
    const wait=(ms)=>new Promise(r=>setTimeout(r,ms));
    const press=(el)=>{ if(!el) return; for (const t of ['pointerdown','mousedown','pointerup','mouseup','click']) el.dispatchEvent(new MouseEvent(t,{bubbles:true,cancelable:true,view:window})); };
    const esc=()=>document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
    const log=[];
    esc(); await wait(200);
    let box=$('[data-testid=chat_input]')||document;
    log.push({url:location.href, composer:(box.innerText||'').trim().replace(/\\n+/g,' | ')});
    let triggers=[...box.querySelectorAll('button,[role=button]')].filter(e=>{
      const tid=e.getAttribute('data-testid')||'';
      return tid!=='upload_file_button' && (e.getAttribute('aria-haspopup')==='menu'||e.getAttribute('data-slot')==='dropdown-menu-trigger');
    });
    let found=null, permTrigger=-1;
    for(let i=0;i<triggers.length;i++){
      press(triggers[i]); await wait(500);
      const items=$$('[role=menuitem],[role=option]').map(e=>({el:e,text:(e.innerText||'').trim()}));
      log.push({trigger:i, items:items.map(x=>x.text.replace(/\\n+/g,' / ').slice(0,28))});
      const allow=items.find(x=>x.text.includes('全部允许'));
      if(allow){ found=allow; permTrigger=i; break; }
      esc(); await wait(200);
    }
    if(!found) return {ok:false, reason:'no 全部允许 in any menu', log};
    press(found.el); await wait(700);
    const dlg=$('[role=dialog],[role=alertdialog]');
    const dlgText=dlg?(dlg.innerText||'').trim().replace(/\\n+/g,' | ').slice(0,140):'';
    const dlgButtons=dlg?$$('button,[role=button]',dlg).map(e=>({el:e,text:(e.innerText||'').trim()})):[];
    log.push({dialog:{present:!!dlg,text:dlgText,buttons:dlgButtons.map(b=>b.text)}});
    let confirmed=false;
    if(dlg){
      const ok=dlgButtons.find(b=>/确定|确认|允许|开启|是/.test(b.text)) || dlgButtons[dlgButtons.length-1];
      if(ok){ press(ok.el); confirmed=true; }
      await wait(900);
    }
    const stored=localStorage.getItem('doubao-authorization-mode');
    const composer2=(($('[data-testid=chat_input]')||{}).innerText||'').trim().replace(/\\n+/g,' | ');
    return {ok:true, permTrigger, confirmed, dialogText:dlgText, stored, composer:composer2, log};
  })()`)
  console.log(JSON.stringify(res, null, 2))
} finally {
  await sleep(150)
  page.close()
}
