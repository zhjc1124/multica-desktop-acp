import { Doubao, STATE, NEW_TASK, READ, STOP, pickModel, fill, SEND, lookup, SET_AUTH } from "../src/doubao.mjs"
import { ATTACH_PROJECT, LOCAL } from "../src/local-project.mjs"
import { sleep } from "../src/cdp.mjs"
const G = (p, ms, label) => Promise.race([p, new Promise((_, r) => setTimeout(() => r(new Error("TIMEOUT:" + label)), ms))])
const T0 = Date.now()
const L = (s, o) => console.log(String(Date.now() - T0).padStart(6), s, o === undefined ? "" : JSON.stringify(o))
const db = new Doubao()
try {
  const page = await G(db.connect(AbortSignal.timeout(20000), { launch: false }), 25000, "connect"); L("connect ok")
  L("state", await G(page.eval(STATE), 5000, "state"))
  L("newtask", await G(page.eval(NEW_TASK), 8000, "newtask")); await sleep(1200)
  L("composer", await page.eval(`(() => { const b=document.querySelector('[data-testid=chat_input]'); return b?(b.innerText||'').replace(/\\n/g,' | '):'(none)' })()`))
  L("attach", await G(page.eval(ATTACH_PROJECT("demo-app")), 12000, "attach")); await sleep(400)
  L("local", await G(page.eval(LOCAL), 5000, "local"))
  L("auth", await G(page.eval(SET_AUTH("full")), 4000, "auth"))
  const table = db.modelList(); const m = lookup(table, "deepseek-v4.1-flash") || table.auto
  L("model", m.label)
  L("pick", await G(page.eval(pickModel(m.label)), 12000, "pick"))
  L("fill", await G(page.eval(fill("只回复两个字：收到")), 6000, "fill"))
  L("send", await G(page.eval(SEND), 5000, "send"))
  let done = false, last = "", start = Date.now()
  while (Date.now() - start < 45000) {
    await sleep(300)
    const r = await G(page.eval(READ), 5000, "read")
    if (r.text !== last) last = r.text
    if (r.finished) { L("FINISHED", { text: r.text, status: r.status }); done = true; break }
  }
  if (!done) { L("NOT_FINISHED lastText", last); try { await page.eval(STOP) } catch {} }
  try { page.close() } catch {}
} catch (e) { L("ERROR", String(e?.message || e)); process.exitCode = 1 }
