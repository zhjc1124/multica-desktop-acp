// Diagnose the new-task + 云电脑 switch WITHOUT sending. Creates an empty task only.
import { Doubao, NEW_TASK, CLOUD, READ } from "../src/doubao.mjs"

const db = new Doubao()
const page = await db.connect(AbortSignal.timeout(15000), { launch: false })
const modeText = `(() => { const b = document.querySelector('[data-testid=chat_input_action_mode]'); return b ? b.innerText.trim() : '(no mode button)'; })()`
try {
  console.log("mode before:", JSON.stringify(await page.eval(modeText)))
  console.log("NEW_TASK:", JSON.stringify(await page.eval(NEW_TASK)))
  await new Promise((r) => setTimeout(r, 500))
  console.log("mode after new task:", JSON.stringify(await page.eval(modeText)))
  console.log("CLOUD:", JSON.stringify(await page.eval(CLOUD)))
  await new Promise((r) => setTimeout(r, 500))
  console.log("mode after CLOUD:", JSON.stringify(await page.eval(modeText)))
  const r = await page.eval(READ)
  console.log("READ.mode:", JSON.stringify(r.mode), "acts:", r.acts, "sends:", r.sends, "reply:", r.reply)
} finally {
  await new Promise((r) => setTimeout(r, 120))
  page.close()
}
