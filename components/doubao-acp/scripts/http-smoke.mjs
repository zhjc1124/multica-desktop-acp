// HTTP smoke test against the running replica server, using Node fetch so the
// Chinese body is UTF-8 (PowerShell's Invoke-WebRequest mangles it). Proves the
// full OpenAI-compatible path: non-stream + SSE stream.
const BASE = process.env.BASE || "http://127.0.0.1:8787"
const prompt = process.argv[2] || "请只回复两个字：你好"

async function nonStream() {
  const r = await fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: prompt }] }),
  })
  const j = await r.json()
  console.log("[non-stream] status:", r.status)
  console.log("[non-stream] content:", JSON.stringify(j.choices?.[0]?.message?.content))
  console.log("[non-stream] reasoning:", JSON.stringify(j.choices?.[0]?.message?.reasoning_content || ""))
  console.log("[non-stream] finish:", j.choices?.[0]?.finish_reason, "usage:", JSON.stringify(j.usage))
}

async function stream() {
  const r = await fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "auto", stream: true, messages: [{ role: "user", content: prompt }] }),
  })
  console.log("[stream] status:", r.status, "content-type:", r.headers.get("content-type"))
  const reader = r.body.getReader()
  const dec = new TextDecoder()
  let buf = ""
  let content = ""
  let reasoning = ""
  let done = false
  while (!done) {
    const { value, done: d } = await reader.read()
    if (d) break
    buf += dec.decode(value, { stream: true })
    let i
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const frame = buf.slice(0, i).trim()
      buf = buf.slice(i + 2)
      if (!frame.startsWith("data:")) continue
      const data = frame.slice(5).trim()
      if (data === "[DONE]") {
        done = true
        break
      }
      try {
        const j = JSON.parse(data)
        const delta = j.choices?.[0]?.delta || {}
        if (delta.content) content += delta.content
        if (delta.reasoning_content) reasoning += delta.reasoning_content
      } catch {}
    }
  }
  console.log("[stream] content:", JSON.stringify(content))
  console.log("[stream] reasoning:", JSON.stringify(reasoning))
}

const which = process.argv[3] || "both"
if (which === "non" || which === "both") await nonStream()
if (which === "stream" || which === "both") await stream()
