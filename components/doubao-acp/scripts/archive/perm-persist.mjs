import { Doubao } from "../src/doubao.mjs"
const db = new Doubao()
const page = await db.connect(AbortSignal.timeout(15000), { launch: false })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const read = () =>
  page.eval(`(() => {
    const box = document.querySelector('[data-testid=chat_input]');
    return { stored: localStorage.getItem('doubao-authorization-mode'), composer: box ? (box.innerText||'').trim().replace(/\\n+/g,' | ') : '(none)', url: location.href };
  })()`)
try {
  console.log("before:", JSON.stringify(await read()))
  await page.call("Page.reload", { ignoreCache: false })
  await sleep(3000)
  console.log("after reload:", JSON.stringify(await read()))
} finally {
  await sleep(150)
  page.close()
}
