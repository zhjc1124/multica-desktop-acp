// Read-only live probe against an already-running plugin window: verify CDP attach,
// signed-in state, Doubao's own model list (brief_list) and the model menu.
// Sends nothing and spends nothing.
import { Doubao, STATE, LIST, MENU, listOf } from "../src/doubao.mjs"

const db = new Doubao()
const page = await db.connect(AbortSignal.timeout(15000), { launch: false })
try {
  const st = await page.eval(STATE)
  console.log("STATE:", JSON.stringify({ signedIn: st.signedIn, name: st.name, input: st.input, sends: st.sends, url: st.url }))

  const read = await page.eval(LIST)
  console.log("LIST:", JSON.stringify({ status: read?.status, code: read?.code, msg: read?.msg || read?.error || "" }))
  const rows = listOf(read)
  console.log("listOf: ", rows ? `${rows.length} models` : "null")
  if (rows) for (const r of rows.slice(0, 20)) console.log("  -", r.label, "| key=" + r.key, "| efforts=" + r.efforts.join("/"), "| def=" + r.effort, r.lines ? "| tag=" + r.lines.join(",") : "")

  const menu = await page.eval(MENU)
  console.log("MENU:  ", menu?.error ? "error " + menu.error : `${menu?.rows?.length} rows`)
} finally {
  await new Promise((r) => setTimeout(r, 120))
  page.close()
}
