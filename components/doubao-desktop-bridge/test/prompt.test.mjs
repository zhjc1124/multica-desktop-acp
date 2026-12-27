// Ported from upstream jsoncall.test.mjs (plugins#1114) plus flatten/stream cases.
// Verifies the text tool-call protocol: <tool_call>{json}</tool_call> blocks and a
// bare {"tool_calls":[…]} object are read back into OpenAI tool_calls, and are
// held (never shown) while the reply streams.
import test from "node:test"
import assert from "node:assert/strict"
import { flatten, heldFrom, parse } from "../src/prompt.mjs"
import { Streamer, completion } from "../src/openai.mjs"

const BARE =
  '{"tool_calls":[{"name":"read_file","arguments":{"path":"a.go"}},{"name":"viking_search","arguments":{"query":"x"}}]}'
const CALLS = [
  ["read_file", { path: "a.go" }],
  ["viking_search", { query: "x" }],
]
let n = 0
const id = () => "call_" + ++n
const named = (calls) => calls.map((c) => [c.function.name, JSON.parse(c.function.arguments)])

test('a bare {"tool_calls":[…]} reply is its calls', () => {
  const p = parse(BARE, id)
  assert.deepEqual(named(p.calls), CALLS)
  assert.equal(p.text, "")
  const q = parse(
    'I will read it.\n  {"tool_calls": [{"type":"function","function":{"name":"read_file","arguments":"{\\"path\\":\\"a.go\\"}"}}]}\n',
    id,
  )
  assert.deepEqual(named(q.calls), [CALLS[0]])
  assert.equal(q.text, "I will read it.")
  const c = completion({ id: "x", model: "m", final: { text: BARE }, promptTokens: 1, newId: id })
  assert.equal(c.choices[0].finish_reason, "tool_calls")
  assert.equal(c.choices[0].message.content, null)
  assert.deepEqual(named(c.choices[0].message.tool_calls), CALLS)
})

test("JSON that isn't such an object stays text", () => {
  for (const t of [
    'The API answers {"tool_calls":[{"name":"a","arguments":{}}]} here.',
    "```json\n" + BARE + "\n```",
    '{"tool_calls":[]}',
    '{"tool_calls":[{"name":"","arguments":{}}]}',
    '{"tool_calls":[{"name":"a","arguments":"not json"}]}',
    '{"other":1}',
    '{"tool_calls":[{"name":"a","arguments":{"x":1}}',
  ]) {
    const p = parse(t, id)
    assert.deepEqual(p.calls, [])
    assert.equal(p.text, t)
  }
})

test("the object is held, never shown, while the reply streams", () => {
  const st = new Streamer()
  const full = "Reading.\n" + BARE
  let shown = ""
  for (let k = 1; k <= full.length; k++) shown += st.update({ text: full.slice(0, k) }).content ?? ""
  assert.equal(shown, "Reading.\n")
  const f = st.finish({ text: full }, id)
  assert.equal(f.content, "")
  assert.deepEqual(named(f.calls), CALLS)
  assert.equal(heldFrom('{"tool'), 0)
  assert.equal(heldFrom('a\n{"to'), 2)
  assert.equal(heldFrom('{"total": 3}'), 12)
  const st2 = new Streamer()
  let out = ""
  const t = '{"total": 3}'
  for (let k = 1; k <= t.length; k++) out += st2.update({ text: t.slice(0, k) }).content ?? ""
  out += st2.finish({ text: t }, id).content
  assert.equal(out, t)
  assert.equal(heldFrom("```\n" + BARE), 4 + BARE.length)
})

test("<tool_call> blocks become tool_calls and the text around them is kept", () => {
  const text = 'Let me look.\n<tool_call>{"name":"read_file","arguments":{"path":"a.go"}}</tool_call>'
  const p = parse(text, id)
  assert.deepEqual(named(p.calls), [["read_file", { path: "a.go" }]])
  assert.equal(p.text, "Let me look.")
})

test("flatten writes tools as text and asks for <tool_call> blocks", () => {
  const body = {
    messages: [
      { role: "system", content: "You are terse." },
      { role: "user", content: "read a.go" },
    ],
    tools: [{ type: "function", function: { name: "read_file", description: "read a file", parameters: { type: "object", properties: { path: { type: "string" } } } } }],
    tool_choice: "required",
  }
  const msg = flatten(body)
  assert.match(msg, /You are the language model behind a client application/)
  assert.match(msg, /<tool_call>\{"name": "<tool>", "arguments": \{\.\.\.\}\}<\/tool_call>/)
  assert.match(msg, /# Instructions from the client\n\nYou are terse\./)
  assert.match(msg, /## read_file/)
  assert.match(msg, /You must call at least one tool now\./)
  assert.match(msg, /# Conversation so far\n\n\[user\]\nread a\.go/)
  assert.match(msg, /Write the next \[assistant\] turn now/)
})

test("flatten omits tool block when tool_choice is none and marks images omitted", () => {
  const body = {
    messages: [
      { role: "user", content: [{ type: "text", text: "describe" }, { type: "image_url", image_url: { url: "http://x/y.png" } }] },
    ],
    tools: [{ type: "function", function: { name: "t", parameters: {} } }],
    tool_choice: "none",
  }
  const msg = flatten(body)
  assert.doesNotMatch(msg, /# Tools/)
  assert.match(msg, /\[image omitted: only text reaches this model\]/)
})
