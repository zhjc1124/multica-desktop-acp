// 长驻进程验证：connect(launch) → 本进程内等 25s 让隐藏轮询跑完 → 报告窗口状态。
// （之前测试失败是因为启动器进程立即退出，把隐藏轮询一起带走了。）
import { Doubao } from "../src/doubao.mjs"
import { windowState } from "../src/hidewin.mjs"
const db = new Doubao()
const p = await db.connect(AbortSignal.timeout(60000), { launch: true })
console.log("launched, waiting 25s for hide poll...")
await new Promise((r) => setTimeout(r, 25000))
console.log("window:", await windowState("DoubaoWork"))
process.exit(0)
