import { Doubao } from "../src/doubao.mjs"
const db = new Doubao()
const page = await db.connect(AbortSignal.timeout(15000), { launch: false })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const composer = () =>
  page.eval(`(() => { const b=document.querySelector('[data-testid=chat_input]'); return b?(b.innerText||'').trim().replace(/\\n+/g,' | '):'(none)' })()`)
async function setReload(mode) {
  await page.eval(`localStorage.setItem('doubao-authorization-mode', JSON.stringify({mode:${JSON.stringify(mode)},confirmedAlwaysAllow:${mode === "always_allow"}})); localStorage.getItem('doubao-authorization-mode')`)
  await page.call("Page.reload", { ignoreCache: false })
  await sleep(3200)
}
try {
  await setReload("ask_risky")
  console.log("ask_risky  ->", await composer())
  await setReload("always_allow")
  console.log("always_allow ->", await composer())
} finally {
  await sleep(150)
  page.close()
}
