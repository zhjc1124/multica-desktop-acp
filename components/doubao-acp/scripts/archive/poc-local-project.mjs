// PoC: run one task in 本地电脑 + project demo-app, ask Doubao (read-only) to report
// where it is working. Sends ONE message; instructs it to not modify anything.
import { Doubao } from "../src/doubao.mjs"
import { askLocalProject } from "../src/local-project.mjs"

const project = process.argv[2] || "demo-app"
const prompt =
  process.argv.slice(3).join(" ") ||
  "只读探针：请不要创建/修改/删除任何文件。请用一句话告诉我：你现在是在本地电脑还是云电脑上运行？" +
    "如果你关联到了一个项目或文件夹，把它的绝对路径原样贴出来；如果没有，就说没有。不要执行任何写操作。"

const db = new Doubao()
const t0 = Date.now()
try {
  const r = await askLocalProject(db, prompt, { project, model: "auto", onUpdate: (u) => process.stderr.write(`\r[..${u.text.length} chars]`) })
  process.stderr.write("\n")
  console.log(JSON.stringify({ project, mode: r.mode, finished: r.finished, acts: r.acts, secs: ((Date.now() - t0) / 1000).toFixed(1), text: r.text, reasoning: r.reasoning }, null, 2))
} catch (e) {
  console.log(JSON.stringify({ error: String(e?.message || e) }))
  process.exitCode = 1
} finally {
  try {
    db.page?.close?.()
  } catch {}
}
