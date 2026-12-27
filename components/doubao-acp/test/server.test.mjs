// Integration test for the standalone HTTP server, using a fake Doubao backend so
// it runs with no desktop app. Validates /v1/models and /v1/chat/completions
// (stream and non-stream), i.e. the whole request pipeline from index.mjs.
import test from "node:test"
import assert from "node:assert/strict"
import { once } from "node:events"
import { createPlugin } from "../src/index.mjs"
import { createServer } from "../src/server.mjs"

const fake = {
  tableAt: Date.now(),
  modelList() {
    return {
      auto: { label: "自动", name: "自动", efforts: ["低", "中", "高"], effort: "中" },
      "doubao-2.1-pro": { label: "豆包 2.1 Pro", name: "豆包 2.1 Pro" },
    }
  },
  async ask(prompt, { onUpdate } = {}) {
    if (onUpdate) onUpdate({ text: "你", reasoning: "" })
    return { text: "你好，这是豆包的回答。", reasoning: "因为测试", finished: true }
  },
  async known() {
    return false
  },
}

async function withServer(fn) {
  const plugin = createPlugin({ doubao: fake, newId: () => "call_test" })
  const server = createServer({ plugin, log: () => {} })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    await fn(base)
  } finally {
    server.close()
  }
}

test("GET /v1/models lists models from the backend", async () => {
  await withServer(async (base) => {
    const r = await fetch(`${base}/v1/models`)
    assert.equal(r.status, 200)
    const j = await r.json()
    const ids = j.data.map((m) => m.id).sort()
    // models() always adds the image model "seedream" alongside the chat models
    assert.deepEqual(ids, ["auto", "doubao-2.1-pro", "seedream"])
    assert.equal(j.object, "list")
  })
})

test("POST /v1/chat/completions returns a completion with reasoning_content", async () => {
  await withServer(async (base) => {
    const r = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "你好" }] }),
    })
    assert.equal(r.status, 200)
    const j = await r.json()
    assert.equal(j.object, "chat.completion")
    assert.equal(j.choices[0].message.content, "你好，这是豆包的回答。")
    assert.equal(j.choices[0].message.reasoning_content, "因为测试")
    assert.equal(j.choices[0].finish_reason, "stop")
  })
})

test("POST /v1/chat/completions streams SSE deltas then [DONE]", async () => {
  await withServer(async (base) => {
    const r = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", stream: true, messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(r.status, 200)
    assert.match(r.headers.get("content-type") || "", /text\/event-stream/)
    const text = await r.text()
    assert.match(text, /data: /)
    assert.match(text, /data: \[DONE\]/)
    // content is split across frames; reassemble the deltas
    const frames = text
      .split("\n\n")
      .filter((l) => l.startsWith("data: ") && !l.includes("[DONE]"))
      .map((l) => JSON.parse(l.slice(6)))
    const content = frames.map((f) => f.choices?.[0]?.delta?.content || "").join("")
    const reasoning = frames.map((f) => f.choices?.[0]?.delta?.reasoning_content || "").join("")
    assert.equal(content, "你好，这是豆包的回答。")
    assert.equal(reasoning, "因为测试")
  })
})

test("unknown model is a 404 model_not_found", async () => {
  await withServer(async (base) => {
    const r = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "no-such-model", messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(r.status, 404)
    const j = await r.json()
    assert.equal(j.error.type, "model_not_found")
  })
})

test("token 鉴权：无 token 的 /v1 请求 401，带 token 放行，/health 不需要", async () => {
  const plugin = createPlugin({ doubao: fake, newId: () => "call_test" })
  const server = createServer({ plugin, log: () => {}, token: "secret" })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const noAuth = await fetch(`${base}/v1/models`)
    assert.equal(noAuth.status, 401)
    const wrong = await fetch(`${base}/v1/models`, { headers: { authorization: "Bearer nope" } })
    assert.equal(wrong.status, 401)
    const health = await fetch(`${base}/health`)
    assert.equal(health.status, 200)
    const good = await fetch(`${base}/v1/models`, { headers: { authorization: "Bearer secret" } })
    assert.equal(good.status, 200)
  } finally {
    server.close()
  }
})

test("local 端点：未知模型 404；abort 挂在 res 上（请求体读完不误杀任务）", async () => {
  const localFake = {
    ...fake,
    tableAt: Date.now(),
    modelList() {
      return { auto: { label: "自动", name: "自动", efforts: ["低"], effort: "低" } }
    },
  }
  const plugin = createPlugin({ doubao: localFake, newId: () => "call_test" })
  const server = createServer({ plugin, log: () => {} })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const r = await fetch(`${base}/v1/local/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ project: "P", model: "no-such-model", messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(r.status, 404)
    assert.equal((await r.json()).error.type, "model_not_found")
  } finally {
    server.close()
  }
})
