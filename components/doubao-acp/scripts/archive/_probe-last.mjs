import { Doubao, READ } from "../src/doubao.mjs"
const db = new Doubao()
const p = await db.connect(AbortSignal.timeout(20000), { launch: false })
const r = await p.eval(READ)
console.log(JSON.stringify({ finished: r.finished, status: r.status || "", reason: r.reason || "", busy: r.busy, textLen: (r.text || "").length }, null, 1))
console.log("text:", (r.text || "").slice(0, 400))
process.exit(0)
