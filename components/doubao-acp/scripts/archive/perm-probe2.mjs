import { Doubao, PERMIT, NEW_TASK } from "../src/doubao.mjs"
const db = new Doubao()
const page = await db.connect(AbortSignal.timeout(15000), { launch: false })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const read = () =>
  page.eval(`(() => {
    const box = document.querySelector('[data-testid=chat_input]');
    if (!box) return { chatInput: false, url: location.href };
    const btns = [...box.querySelectorAll('button,[role=button]')].map((e) => ({ title: e.getAttribute('title')||'', aria: e.getAttribute('aria-label')||'', text: (e.innerText||'').trim().slice(0,16) }));
    const pb = btns.find((b) => /始终询问|按需确认|全部允许/.test(b.title + b.aria + b.text));
    return { chatInput: true, permission: pb || null, btns };
  })()`)
try {
  console.log("url/state:", JSON.stringify(await page.eval(`({url: location.href, input: !!document.querySelector('.ProseMirror')})`)))
  console.log("NEW_TASK:", JSON.stringify(await page.eval(NEW_TASK)))
  await sleep(1500)
  console.log("composer:", JSON.stringify(await read()))
  const target = process.argv[2] || "全部允许"
  console.log("set:", JSON.stringify(await page.eval(PERMIT(target))))
  await sleep(300)
  console.log("after:", JSON.stringify(await read()))
} finally {
  await sleep(150)
  page.close()
}
