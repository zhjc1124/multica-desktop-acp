// Live end-to-end: drive the real Doubao through the ACP adapter over stdio.
// Sends ONE small prompt; reassembles agent_message_chunk into the reply.
import { spawn } from "node:child_process"
const args = process.argv.slice(2)
const prompt = args.join(" ").trim() || "只回复两个字：收到"
const child = spawn(process.execPath, ["bin/doubao-acp.mjs", "--mode", "cloud"], { stdio: ["pipe", "pipe", "pipe"] })
let buf = ""
let sid = null
let text = ""
let reason = ""
let stop = null
child.stdout.on("data", (d) => {
  buf += d.toString()
  let i
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i)
    buf = buf.slice(i + 1)
    if (!line.trim()) continue
    const m = JSON.parse(line)
    if (m.id === 1) child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: process.cwd(), mcpServers: [] } }) + "\n")
    else if (m.id === 2) {
      sid = m.result.sessionId
      console.log("[acp] session:", sid)
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: sid, prompt: [{ type: "text", text: prompt }] } }) + "\n")
    } else if (m.method === "session/update") {
      const u = m.params.update
      if (u.sessionUpdate === "agent_message_chunk") {
        text += u.content.text
        process.stderr.write(".")
      } else if (u.sessionUpdate === "agent_thought_chunk") reason += u.content.text
    } else if (m.id === 3) {
      stop = m.result.stopReason
      console.log("\n[acp] reply:", JSON.stringify(text))
      if (reason) console.log("[acp] reasoning:", JSON.stringify(reason))
      console.log("[acp] stopReason:", stop)
      child.stdin.end()
      child.kill()
    }
  }
})
child.stderr.on("data", (d) => process.stderr.write("[adapter] " + d.toString()))
child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } }) + "\n")
setTimeout(() => {
  if (stop === null) {
    console.log("\n[acp] TIMEOUT; partial reply:", JSON.stringify(text))
    try { child.kill() } catch {}
    process.exitCode = 1
  }
}, 220000)
