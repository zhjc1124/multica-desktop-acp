import { Doubao } from "../src/doubao.mjs"
const db = new Doubao()
const page = await db.connect(AbortSignal.timeout(15000), { launch: false })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
try {
  const out = await page.eval(`(() => {
    const box = document.querySelector('[data-testid=chat_input]');
    if (!box) return { error: 'no chat_input', url: location.href };
    const btns = [...box.querySelectorAll('button,[role=button]')].map((e, i) => ({
      i,
      testid: e.getAttribute('data-testid') || '',
      title: e.getAttribute('title') || '',
      aria: e.getAttribute('aria-label') || '',
      text: (e.innerText || '').trim().slice(0, 20),
      html: (e.outerHTML || '').replace(/\\s+/g, ' ').slice(0, 220),
    }));
    const tids = [...box.querySelectorAll('[data-testid]')].map((e) => e.getAttribute('data-testid'));
    return { url: location.href, innerText: (box.innerText || '').trim().replace(/\\n+/g, ' | '), btns, tids };
  })()`)
  console.log(JSON.stringify(out, null, 2))
} finally {
  await sleep(120)
  page.close()
}
