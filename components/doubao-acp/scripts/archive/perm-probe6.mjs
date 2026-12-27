import { Doubao, NEW_TASK } from "../src/doubao.mjs"
const db = new Doubao()
const page = await db.connect(AbortSignal.timeout(15000), { launch: false })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const snap = () =>
  page.eval(`(() => {
    const box = document.querySelector('[data-testid=chat_input]');
    if (!box) return { url: location.href, chat: false };
    const btns = [...box.querySelectorAll('button,[role=button]')].map((e) => (e.getAttribute('title')||e.getAttribute('aria-label')||(e.innerText||'').trim()).slice(0,18)).filter(Boolean);
    return { url: location.href, chat: true, text: (box.innerText||'').trim().replace(/\\n+/g,' | '), btns };
  })()`)
try {
  console.log("0:", JSON.stringify(await snap()))
  console.log("NEW_TASK:", JSON.stringify(await page.eval(NEW_TASK)))
  for (let i = 1; i <= 8; i++) {
    await sleep(800)
    console.log(i + ":", JSON.stringify(await snap()))
  }
} finally {
  await sleep(120)
  page.close()
}
