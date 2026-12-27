// READ-ONLY: find any "attach / choose folder" entry on the current task page.
import { Doubao } from "../src/doubao.mjs"
const db = new Doubao()
const page = await db.connect(AbortSignal.timeout(15000), { launch: false })
try {
  const out = await page.eval(`(() => {
    const res = { url: location.href, mode: (document.querySelector('[data-testid=chat_input_action_mode]')||{}).innerText || '', hits: [], composerTestids: [], uploadCtx: [] };
    const want = /文件夹|项目|目录|添加|关联|打开|本地|工作区|附件|上传|拖放|folder|directory|attach|workspace|open|upload/i;
    for (const el of document.querySelectorAll('button,[role=button],[role=menuitem],[role=option],a,[title],[aria-label]')) {
      const tx = (el.innerText || '').trim();
      const title = el.getAttribute('title') || '';
      const aria = el.getAttribute('aria-label') || '';
      const tid = el.getAttribute('data-testid') || '';
      const hay = [tx, title, aria, tid].join(' | ');
      if (want.test(hay) && (tx.length <= 24 || title || aria)) {
        res.hits.push({ tag: el.tagName.toLowerCase(), tid, title: title.slice(0, 40), aria: aria.slice(0, 40), text: tx.slice(0, 30) });
      }
      if (res.hits.length >= 40) break;
    }
    // composer area: dump testids of the input's nearest container
    let ed = document.querySelector('.ProseMirror');
    let box = ed;
    for (let i = 0; i < 6 && box; i++) box = box.parentElement;
    if (box) res.composerTestids = [...box.querySelectorAll('[data-testid]')].map(e => e.getAttribute('data-testid')).slice(0, 50);
    for (const t of ['upload_file_button','file_drop_area']) {
      const el = document.querySelector('[data-testid=' + t + ']');
      if (el) { let p = el.parentElement; const chain = []; for (let i=0;i<3&&p;i++){ chain.push(p.getAttribute('data-testid')||p.tagName.toLowerCase()); p=p.parentElement; } res.uploadCtx.push({ t, parentChain: chain }); }
    }
    return res;
  })()`)
  console.log(JSON.stringify(out, null, 2))
} finally {
  await new Promise((r) => setTimeout(r, 120))
  page.close()
}
