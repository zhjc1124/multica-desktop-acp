// Client smoke: spawn the ACP adapter and do an initialize + session/new handshake
// over real stdio (NDJSON), exactly as an ACP client (T3 Code) would.
import { spawn } from "node:child_process"
const child = spawn(process.execPath, ["bin/doubao-acp.mjs", "--mode", "cloud"], { stdio: ["pipe", "pipe", "pipe"] })
let buf = ""
const lines = []
child.stdout.on("data", (d) => {
  buf += d.toString()
  let i
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i)
    buf = buf.slice(i + 1)
    if (line.trim()) console.log("<-", line)
  }
})
child.stderr.on("data", (d) => process.stderr.write("[adapter] " + d.toString()))
const w = (o) => child.stdin.write(JSON.stringify(o) + "\n")
w({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } })
setTimeout(() => w({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: process.cwd(), mcpServers: [] } }), 300)
setTimeout(() => {
  child.stdin.end()
  child.kill()
  console.log("[smoke] done")
}, 1500)
