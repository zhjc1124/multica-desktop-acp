// Ensure a debug-enabled DoubaoWork window is up (spawns the plugin's own
// profile copy if none is listening), then print STATE. App keeps running.
import { Doubao, STATE } from "../src/doubao.mjs"
const db = new Doubao()
const page = await db.connect(AbortSignal.timeout(90000), { launch: true })
const st = await page.eval(STATE)
console.log(JSON.stringify({ signedIn: st.signedIn, name: st.name, input: st.input, url: st.url, port: db.app?.savedPort?.() }, null, 2))
await new Promise((r) => setTimeout(r, 150))
page.close()
