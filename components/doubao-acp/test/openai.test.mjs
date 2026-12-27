import test from "node:test"
import assert from "node:assert/strict"
import { Streamer, completion, usage } from "../src/openai.mjs"

let n = 0
const id = () => "call_" + ++n

test("usage estimates the reply: CJK ≈ 1 token/char, rest ≈ 1 per 4 chars", () => {
  assert.equal(usage(10, "abcdef", "").completion_tokens, 2)
  // 中文按字计：3 个汉字 ≈ 3 tokens（旧的 3 字符=1 token 会低估成 1）
  assert.equal(usage(10, "你好世界", "").completion_tokens, 4)
  const u = usage(10, "abcdef", "ghi")
  assert.equal(u.prompt_tokens, 10)
  assert.equal(u.completion_tokens, 3)
  assert.equal(u.total_tokens, 13)
  const mixed = usage(10, "你好世界abc", "")
  assert.equal(mixed.completion_tokens, 5) // 4 CJK + ceil(3/4)
})

test("Streamer emits successive content and reasoning deltas", () => {
  const st = new Streamer()
  assert.equal(st.update({ text: "你", reasoning: "" }).content, "你")
  assert.equal(st.update({ text: "你好", reasoning: "想" }).content, "好")
  assert.equal(st.update({ text: "你好", reasoning: "想了想" }).reasoning, "了想")
  const { content, calls } = st.finish({ text: "你好", reasoning: "想了想" }, id)
  assert.equal(content, "")
  assert.deepEqual(calls, [])
})

test("completion builds an OpenAI chat completion without a call", () => {
  const c = completion({ id: "x", model: "auto", final: { text: "你好", reasoning: "因为" }, promptTokens: 5, newId: id })
  assert.equal(c.object, "chat.completion")
  assert.equal(c.model, "auto")
  assert.equal(c.choices[0].message.content, "你好")
  assert.equal(c.choices[0].message.reasoning_content, "因为")
  assert.equal(c.choices[0].finish_reason, "stop")
})

test("completion returns tool_calls and null content when the reply is a call", () => {
  const final = { text: '<tool_call>{"name":"f","arguments":{"x":1}}</tool_call>' }
  const c = completion({ id: "x", model: "auto", final, promptTokens: 1, newId: id })
  assert.equal(c.choices[0].message.content, null)
  assert.equal(c.choices[0].finish_reason, "tool_calls")
  assert.deepEqual(JSON.parse(c.choices[0].message.tool_calls[0].function.arguments), { x: 1 })
})
