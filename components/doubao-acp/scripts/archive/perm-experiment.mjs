import { Doubao } from "../src/doubao.mjs"
const db = new Doubao()
const page = await db.connect(AbortSignal.timeout(15000), { launch: false })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const read = () =>
  page.eval(`(() => {
    const v = localStorage.getItem("doubao-authorization-mode");
    const box = document.querySelector('[data-testid=chat_input]');
    const txt = box ? (box.innerText||'').trim().replace(/\\n+/g,' | ') : '';
    const has = (s)=>document.body.innerText.includes(s);
    return { value: v, composer: txt, hasAllowAll: has('全部允许'), hasAskRisky: has('按需确认'), hasAskAlways: has('始终询问') };
  })()`)
try {
  console.log("before:", JSON.stringify(await read()))
  await page.eval(`localStorage.setItem("doubao-authorization-mode", JSON.stringify({mode:"allow_all",confirmedAlwaysAllow:true})); localStorage.getItem("doubao-authorization-mode")`)
  console.log("wrote allow_all, reloading…")
  await page.call("Page.reload", { ignoreCache: false })
  await sleep(3000)
  console.log("after reload:", JSON.stringify(await read()))
} finally {
  await sleep(150)
  page.close()
}
