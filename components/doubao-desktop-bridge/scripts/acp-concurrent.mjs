// Concurrency probe: spawn K independent ACP adapter processes at once against the
// SAME Doubao window; each sends a distinct short prompt; report per-child reply/timing.
import { spawn } from "node:child_process"
const K = Math.max(1, Number(process.argv[2] || 2))
const mode = process.argv[3] || "local"

function runChild(i) {
  return new Promise((resolve) => {
    const prompt = `只回复数字 ${i + 1}，不要输出任何别的字符。`
    const argv = ["bin/doubao-acp.mjs", "--mode", mode]
    if (mode === "local") argv.push("--project", "demo-app")
    argv.push("--model", "deepseek-v4.1-flash", "--permit", "full")
    const child = spawn(
      process.execPath,
      argv,
      { stdio: ["pipe", "pipe", "pipe"] },
    )
    let buf = "", text = "", stop = null, sid = null, err = ""
    const t0 = Date.now()
    let settled = false
    const done = (extra = {}) => {
      if (settled) return
      settled = true
      try { child.kill() } catch {}
      resolve({ i: i + 1, prompt, reply: text, stop, ms: Date.now() - t0, ...extra })
    }
    child.stdout.on("data", (d) => {
      buf += d.toString()
      let idx
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx); buf = buf.slice(idx + 1)
        if (!line.trim()) continue
        let m; try { m = JSON.parse(line) } catch { continue }
        if (m.id === 1) child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: process.cwd(), mcpServers: [] } }) + "\n")
        else if (m.id === 2) {
          sid = m.result.sessionId
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: sid, prompt: [{ type: "text", text: prompt }] } }) + "\n")
        } else if (m.method === "session/update") {
          const u = m.params.update
          if (u.sessionUpdate === "agent_message_chunk") text += u.content.text
        } else if (m.id === 3) { stop = m.result.stopReason; done() }
      }
    })
    child.stderr.on("data", (d) => { err += d.toString() })
    child.on("exit", () => { if (stop === null) done({ exitedEarly: true, errTail: err.slice(-200) }) })
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } }) + "\n")
    setTimeout(() => { if (stop === null) done({ timeout: true, errTail: err.slice(-300) }) }, 200000)
  })
}

const t0 = Date.now()
const all = await Promise.all(Array.from({ length: K }, (_, i) => runChild(i)))
console.log(`\n=== concurrency K=${K}, total ${Date.now() - t0}ms ===`)
for (const r of all) console.log(JSON.stringify(r))
