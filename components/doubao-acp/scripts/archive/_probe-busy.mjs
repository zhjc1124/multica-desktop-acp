import { Doubao, STATE, READ } from "../src/doubao.mjs"
const db = new Doubao()
const p = await db.connect(AbortSignal.timeout(20000), { launch: false })
const st = await p.eval(STATE)
const r = await p.eval(READ)
console.log("state:", JSON.stringify({ signedIn: st.signedIn, url: (st.url || "").slice(-30) }))
console.log("read:", JSON.stringify({ busy: r.busy, finished: r.finished, text: (r.text || "").slice(0, 60), status: r.status || "" }))
process.exit(0)
