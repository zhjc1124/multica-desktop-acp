import { Doubao } from "../src/doubao.mjs"
const db = new Doubao()
const page = await db.connect(AbortSignal.timeout(15000), { launch: false })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
try {
  console.log("auth:", await page.eval(`localStorage.getItem("doubao-authorization-mode")`))
  const clicked = await page.eval(`(() => {
    const item = document.querySelector('[data-testid=conversation-list-v2-item]');
    if (!item) return 'no conversation item';
    for (const t of ['pointerdown','mousedown','pointerup','mouseup','click']) item.dispatchEvent(new MouseEvent(t,{bubbles:true,cancelable:true,view:window}));
    return 'clicked';
  })()`)
  console.log("click:", clicked)
  await sleep(2600)
  const out = await page.eval(`(() => {
    const box = document.querySelector('[data-testid=chat_input]');
    const perm = box ? [...box.querySelectorAll('button,[role=button]')].map(e => (e.getAttribute('title')||e.getAttribute('aria-label')||(e.innerText||'').trim())).filter(s=>/始终询问|按需确认|全部允许/.test(s)) : [];
    return { url: location.href, composer: box?(box.innerText||'').trim().replace(/\\n+/g,' | '):'(no chat_input)', permissionChips: perm };
  })()`)
  console.log(JSON.stringify(out, null, 2))
} finally {
  await sleep(150)
  page.close()
}
