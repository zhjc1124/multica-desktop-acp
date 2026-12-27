import { Doubao } from "../src/doubao.mjs"
import { askLocalProject } from "../src/local-project.mjs"
const db = new Doubao()
const t0 = Date.now()
try {
  const r = await askLocalProject(db, "只回复两个字：收到", {
    project: "demo-app",
    model: "deepseek-v4.1-flash",
    permit: "full",
    total: 60000,
    idle: 20000,
  })
  console.log("OK", JSON.stringify({ text: r.text, finished: r.finished, mode: r.mode, ms: Date.now() - t0 }))
} catch (e) {
  console.log("ERR", String(e?.message ?? e), "ms", Date.now() - t0)
}
