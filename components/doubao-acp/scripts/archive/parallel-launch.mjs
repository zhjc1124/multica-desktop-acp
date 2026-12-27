// 并行能力探测：不使用我们的锁，两个进程同时驱动同一个豆包窗口。
// A: 走 db.ask（cloud 模式）；B: 走 askLocalProject（local 模式 + 项目绑定）。
// 目的：验证豆包物理上能否并行（而非我们的锁是否生效）。
import { spawn } from "node:child_process"
import path from "node:path"

const root = path.resolve(process.argv[2] || ".")
const script = path.join(root, "scripts", "_parallel-probe.mjs")

const child = spawn(process.execPath, [script, process.argv[3] || "cloud"], { stdio: ["inherit", "inherit", "inherit"] })
child.on("exit", (c) => process.exit(c ?? 0))
