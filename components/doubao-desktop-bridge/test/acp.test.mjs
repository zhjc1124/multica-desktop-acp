import test from "node:test"
import assert from "node:assert/strict"
import { createAcpAgent, PROTOCOL_VERSION, stripRolePrefix } from "../src/acp.mjs"

function harness(runTurn, opts = {}) {
  const out = []
  const agent = createAcpAgent({ runTurn, send: (o) => out.push(o), log: () => {}, ...opts })
  return { agent, out }
}

const req = (id, method, params) => ({ jsonrpc: "2.0", id, method, params })

test("initialize 返回协议版本 1 与能力", async () => {
  const { agent, out } = harness(async () => ({ text: "" }))
  await agent.handleMessage(req(1, "initialize", { protocolVersion: 1, clientCapabilities: {} }))
  assert.equal(out[0].id, 1)
  assert.equal(out[0].result.protocolVersion, PROTOCOL_VERSION)
  assert.equal(out[0].result.agentCapabilities.loadSession, false)
})

test("session/new 返回 sessionId", async () => {
  const { agent, out } = harness(async () => ({ text: "" }))
  await agent.handleMessage(req(2, "session/new", { cwd: "C:\\x", mcpServers: [] }))
  assert.match(out[0].result.sessionId, /^sess_/)
})

test("session/prompt 流式发 agent_message_chunk / agent_thought_chunk，最后 end_turn", async () => {
  const { agent, out } = harness(async (text, { onUpdate }) => {
    assert.equal(text, "你好")
    onUpdate({ text: "你", reasoning: "" })
    onUpdate({ text: "你好", reasoning: "想" })
    return { text: "你好", reasoning: "想" }
  })
  await agent.handleMessage(req(3, "session/new", { cwd: "/x" }))
  const sid = out[0].result.sessionId
  out.length = 0
  await agent.handleMessage(req(4, "session/prompt", { sessionId: sid, prompt: [{ type: "text", text: "你好" }] }))
  const chunks = out.filter((o) => o.method === "session/update").map((o) => o.params.update)
  const textOut = chunks.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join("")
  const reasonOut = chunks.filter((u) => u.sessionUpdate === "agent_thought_chunk").map((u) => u.content.text).join("")
  assert.equal(textOut, "你好")
  assert.equal(reasonOut, "想")
  const resp = out.find((o) => o.id === 4)
  assert.equal(resp.result.stopReason, "end_turn")
})

test("session/cancel → stopReason cancelled", async () => {
  const { agent, out } = harness(
    (text, { signal }) =>
      new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })))
      }),
  )
  await agent.handleMessage(req(5, "session/new", { cwd: "/x" }))
  const sid = out[0].result.sessionId
  out.length = 0
  const p = agent.handleMessage(req(6, "session/prompt", { sessionId: sid, prompt: [{ type: "text", text: "长任务" }] }))
  await new Promise((r) => setTimeout(r, 20))
  await agent.handleMessage({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: sid } })
  await p
  const resp = out.find((o) => o.id === 6)
  assert.equal(resp.result.stopReason, "cancelled")
})

test("未知方法返回 -32601；图片块被占位", async () => {
  const { agent, out } = harness(async (text) => {
    assert.equal(text, "[image omitted]hi")
    return { text: "ok" }
  })
  await agent.handleMessage(req(7, "session/new", { cwd: "/x" }))
  const sid = out[0].result.sessionId
  out.length = 0
  await agent.handleMessage(req(8, "nope/whatever", {}))
  assert.equal(out.find((o) => o.id === 8).error.code, -32601)
  await agent.handleMessage(req(9, "session/prompt", { sessionId: sid, prompt: [{ type: "image" }, { type: "text", text: "hi" }] }))
  assert.equal(out.find((o) => o.id === 9).result.stopReason, "end_turn")
})

test("session/new 上报模型列表(category=model)，默认模型正确", async () => {
  const { agent, out } = harness(async () => ({ text: "" }), {
    models: [
      { value: "auto", name: "自动" },
      { value: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
      { value: "glm-5.3", name: "GLM 5.3" },
    ],
    defaultModel: "deepseek-v4.1-flash",
  })
  await agent.handleMessage(req(10, "session/new", { cwd: "/x" }))
  const co = out[0].result.configOptions
  assert.equal(co[0].category, "model")
  assert.equal(co[0].currentValue, "deepseek-v4.1-flash")
  assert.deepEqual(co[0].options.map((o) => o.value), ["auto", "deepseek-v4.1-flash", "glm-5.3"])
})

test("set_config_option 切换模型：发 config_option_update，并按会话传给 runTurn", async () => {
  let seen = null
  const { agent, out } = harness(
    async (text, { model }) => {
      seen = model
      return { text: "ok" }
    },
    { models: [{ value: "deepseek-v4.1-flash", name: "x" }, { value: "glm-5.3", name: "y" }], defaultModel: "deepseek-v4.1-flash" },
  )
  await agent.handleMessage(req(11, "session/new", { cwd: "/x" }))
  const sid = out[0].result.sessionId
  out.length = 0
  await agent.handleMessage(req(12, "session/set_config_option", { sessionId: sid, configId: "model", value: "glm-5.3" }))
  const upd = out.find((o) => o.method === "session/update" && o.params.update.sessionUpdate === "config_option_update")
  assert.equal(upd.params.update.configOptions[0].currentValue, "glm-5.3")
  await agent.handleMessage(req(13, "session/prompt", { sessionId: sid, prompt: [{ type: "text", text: "hi" }] }))
  assert.equal(seen, "glm-5.3")
})

test("session/new 上报 effort/permit configOptions，切换后按会话传给 runTurn", async () => {
  const seen = []
  const { agent, out } = harness(
    async (text, { effort, permit }) => {
      seen.push({ effort, permit })
      return { text: "ok" }
    },
    { defaultModel: "m1" },
  )
  await agent.handleMessage(req(30, "session/new", { cwd: "/x" }))
  const co = out[0].result.configOptions
  assert.deepEqual(co.map((c) => c.id), ["model", "effort", "permit", "confirm"])
  assert.equal(co[1].category, "thought_level")
  const sid = out[0].result.sessionId
  out.length = 0
  await agent.handleMessage(req(31, "session/set_config_option", { sessionId: sid, configId: "effort", value: "high" }))
  await agent.handleMessage(req(32, "session/set_config_option", { sessionId: sid, configId: "permit", value: "ask" }))
  await agent.handleMessage(req(33, "session/prompt", { sessionId: sid, prompt: [{ type: "text", text: "hi" }] }))
  assert.deepEqual(seen[0], { effort: "high", permit: "ask" })
  // 非法值被忽略，保持当前值
  await agent.handleMessage(req(34, "session/set_config_option", { sessionId: sid, configId: "effort", value: "bogus" }))
  await agent.handleMessage(req(35, "session/prompt", { sessionId: sid, prompt: [{ type: "text", text: "hi" }] }))
  assert.equal(seen[1].effort, "high")
})

test("排队中的 prompt 可被取消（不再照跑）", async () => {
  let releaseA
  const gateA = new Promise((r) => {
    releaseA = r
  })
  const called = []
  const { agent, out } = harness(async (text) => {
    called.push(text)
    if (text === "A") await gateA
    return { text }
  })
  await agent.handleMessage(req(40, "session/new", {}))
  const sidA = out.at(-1).result.sessionId
  await agent.handleMessage(req(41, "session/new", {}))
  const sidB = out.at(-1).result.sessionId
  out.length = 0
  const pA = agent.handleMessage(req(42, "session/prompt", { sessionId: sidA, prompt: [{ type: "text", text: "A" }] }))
  const pB = agent.handleMessage(req(43, "session/prompt", { sessionId: sidB, prompt: [{ type: "text", text: "B" }] }))
  await new Promise((r) => setTimeout(r, 20))
  await agent.handleMessage({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: sidB } })
  releaseA()
  await pA
  await pB
  assert.deepEqual(called, ["A"], "取消的排队 turn 不应再执行 runTurn")
  assert.equal(out.find((o) => o.id === 42).result.stopReason, "end_turn")
  assert.equal(out.find((o) => o.id === 43).result.stopReason, "cancelled")
})

test("豆包改写已流出文本时，最终全文整体补发（内容不丢）", async () => {
  const { agent, out } = harness(async (text, { onUpdate }) => {
    onUpdate({ text: "AB", reasoning: "" })
    return { text: "XB" } // 前缀断裂的改写
  })
  await agent.handleMessage(req(50, "session/new", {}))
  const sid = out[0].result.sessionId
  out.length = 0
  await agent.handleMessage(req(51, "session/prompt", { sessionId: sid, prompt: [{ type: "text", text: "go" }] }))
  const textOut = out
    .filter((o) => o.method === "session/update" && o.params.update.sessionUpdate === "agent_message_chunk")
    .map((o) => o.params.update.content.text)
    .join("")
  assert.equal(textOut, "AB\n[豆包重写了回复，以下为完整内容]\nXB")
  assert.deepEqual(out.find((entry) => entry.id === 51).result, { stopReason: "end_turn", finalText: "XB" })
})

const messageText = (out) => out.filter((entry) => entry.params?.update?.sessionUpdate === "agent_message_chunk")
  .map((entry) => entry.params.update.content.text).join("")

async function sessionPrompt(runTurn, opts) {
  const { agent, out } = harness(runTurn, opts)
  await agent.handleMessage(req(1, "session/new", {}))
  const sessionId = out[0].result.sessionId
  const run = () => agent.handleMessage(req(2, "session/prompt", { sessionId, prompt: [{ type: "text", text: "go" }] }))
  return { agent, out, sessionId, run }
}

test("fragmented role prefixes never stream, and terminal suffix catches up", async () => {
  const { out, run } = await sessionPrompt(async (_, { onUpdate }) => {
    for (const text of ["[R", "[ROLE:QA", "[ROLE:QA] [ROLE:", "[ROLE:QA] [ROLE:DOC]\n  a"]) onUpdate({ text })
    return { text: "[ROLE:QA] [ROLE:DOC]\n  ab" }
  })
  await run()
  assert.equal(messageText(out), "\n  ab")
  assert.deepEqual(out.at(-1).result, { stopReason: "end_turn", finalText: "\n  ab" })
})

test("strips only leading valid role tags, including tag-only output", () => {
  assert.equal(stripRolePrefix("[text] [ROLE:QA]"), "[text] [ROLE:QA]")
  const overlong = "[ROLE:" + "x".repeat(65)
  assert.equal(stripRolePrefix(overlong), overlong)
  assert.equal(stripRolePrefix("  [ROLE:QA] [ROLE:DOC]\n  "), "")
  assert.equal(stripRolePrefix("[ROLE:QA]\n  content [ROLE:QA]"), "\n  content [ROLE:QA]")
})

test("cancelled turn never sends terminal catch-up even if the backend resolves", async () => {
  let finish, started
  const ready = new Promise((resolve) => { started = resolve })
  const { agent, out, run, sessionId } = await sessionPrompt(async (_, { onUpdate }) => {
    onUpdate({ text: "partial" })
    started()
    return new Promise((resolve) => { finish = resolve })
  })
  const completion = run()
  await ready
  await agent.handleMessage(req(undefined, "session/cancel", { sessionId }))
  finish({ text: "partial hidden suffix" })
  await completion
  assert.equal(messageText(out), "partial")
  assert.deepEqual(out.at(-1).result, { stopReason: "cancelled", finalText: "" })
})

test("failed turn has no authoritative result", async () => {
  const { out, run } = await sessionPrompt(async () => { throw new Error("blocked") })
  await run()
  assert.equal(out.at(-1).error.code, -32000)
  assert.equal(Object.hasOwn(out.at(-1), "result"), false)
})

test("mode and config updates agree, and auto does not raise ask", async () => {
  const seen = []
  const { agent, out, sessionId, run } = await sessionPrompt(async (_, { permit, confirmPolicy }) => {
    seen.push({ permit, confirmPolicy })
    return { text: "ok" }
  }, { defaultPermit: "ask" })
  const setMode = (modeId) => agent.handleMessage(req(3, "session/set_mode", { sessionId, modeId }))
  const session = agent.sessions.get(sessionId)
  await setMode("auto")
  assert.equal(session.permit, "ask")
  await setMode("supervised")
  assert.equal(session.confirmPolicy, "manual")
  const start = out.length
  await agent.handleMessage(req(4, "session/set_config_option", { sessionId, configId: "permit", value: "full" }))
  assert.equal(session.mode, "custom")
  assert.deepEqual(out.slice(start).filter((entry) => entry.method).map((entry) => entry.params.update.sessionUpdate),
    ["current_mode_update", "config_option_update"])
  await setMode("ask")
  await run()
  assert.deepEqual(seen, [{ permit: "ask", confirmPolicy: "allow" }])
})


// --- 多会话并发（maxConcurrentTurns）与取消隔离 ---

// gateTurn gives a runTurn whose turns end only when their name is released.
function gatedTurn() {
  const started = []
  const gates = new Map()
  const runTurn = (text, { signal }) => new Promise((resolve, reject) => {
    started.push(text)
    const finish = (cause, value) => { gates.delete(text); cause ? reject(cause) : resolve(value) }
    gates.set(text, finish)
    signal?.addEventListener("abort", () => finish(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true })
  })
  const open = (text) => gates.get(text)?.(null, { text })
  return { runTurn, started, open }
}

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms))

test("AC-3: two sessions run at once (maxConcurrentTurns 2), one session's prompts stay FIFO", async () => {
  const g = gatedTurn()
  const { agent, out } = harness(g.runTurn, { maxConcurrentTurns: 2 })
  await agent.handleMessage(req(1, "session/new", {}))
  await agent.handleMessage(req(2, "session/new", {}))
  const [a, b] = out.map((o) => o.result.sessionId)
  out.length = 0
  const pa = agent.handleMessage(req(10, "session/prompt", { sessionId: a, prompt: [{ type: "text", text: "a1" }] }))
  const pb = agent.handleMessage(req(11, "session/prompt", { sessionId: b, prompt: [{ type: "text", text: "b1" }] }))
  const pa2 = agent.handleMessage(req(12, "session/prompt", { sessionId: a, prompt: [{ type: "text", text: "a2" }] }))
  await tick()
  assert.deepEqual([...g.started].sort(), ["a1", "b1"], "both sessions entered runTurn together")
  assert.ok(!g.started.includes("a2"), "the same session's second prompt waits for its first")
  g.open("a1"); await pa; await tick()
  assert.ok(g.started.includes("a2"), "a2 ran once a1 ended")
  g.open("b1"); g.open("a2")
  await Promise.all([pb, pa2])
  assert.equal(out.find((o) => o.id === 10).result.stopReason, "end_turn")
  assert.equal(out.find((o) => o.id === 11).result.stopReason, "end_turn")
  assert.equal(out.find((o) => o.id === 12).result.stopReason, "end_turn")
})

test("AC-3: cancelling sessA leaves sessB to finish with end_turn; runTurn sees its sessionId", async () => {
  const seen = []
  const runTurn = (text, { signal, sessionId }) => new Promise((resolve, reject) => {
    seen.push([text, sessionId])
    signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true })
    if (text === "b") setTimeout(() => resolve({ text: "B done" }), 40)
  })
  const { agent, out } = harness(runTurn, { maxConcurrentTurns: 2 })
  await agent.handleMessage(req(1, "session/new", {}))
  await agent.handleMessage(req(2, "session/new", {}))
  const [a, b] = out.map((o) => o.result.sessionId)
  out.length = 0
  const pa = agent.handleMessage(req(10, "session/prompt", { sessionId: a, prompt: [{ type: "text", text: "a" }] }))
  const pb = agent.handleMessage(req(11, "session/prompt", { sessionId: b, prompt: [{ type: "text", text: "b" }] }))
  await tick()
  await agent.handleMessage({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: a } })
  await Promise.all([pa, pb])
  assert.equal(out.find((o) => o.id === 10).result.stopReason, "cancelled")
  assert.equal(out.find((o) => o.id === 11).result.stopReason, "end_turn")
  assert.deepEqual(seen, [["a", a], ["b", b]])
})

test("AC-3: a third session waits for a slot and can be cancelled while waiting", async () => {
  const g = gatedTurn()
  const { agent, out } = harness(g.runTurn, { maxConcurrentTurns: 2 })
  const ids = []
  for (const id of [1, 2, 3]) { await agent.handleMessage(req(id, "session/new", {})); ids.push(out.find((o) => o.id === id).result.sessionId) }
  out.length = 0
  const p1 = agent.handleMessage(req(10, "session/prompt", { sessionId: ids[0], prompt: [{ type: "text", text: "c1" }] }))
  const p2 = agent.handleMessage(req(11, "session/prompt", { sessionId: ids[1], prompt: [{ type: "text", text: "c2" }] }))
  const p3 = agent.handleMessage(req(12, "session/prompt", { sessionId: ids[2], prompt: [{ type: "text", text: "c3" }] }))
  await tick()
  assert.deepEqual([...g.started].sort(), ["c1", "c2"], "the third turn is queued behind the two slots")
  await agent.handleMessage({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: ids[2] } })
  await p3
  assert.equal(out.find((o) => o.id === 12).result.stopReason, "cancelled")
  assert.ok(!g.started.includes("c3"), "a turn cancelled while queued never reaches runTurn")
  g.open("c1"); g.open("c2")
  await Promise.all([p1, p2])
})

test("AC-3: idle() resolves only after every session's chain settled", async () => {
  const g = gatedTurn()
  const { agent, out } = harness(g.runTurn, { maxConcurrentTurns: 2 })
  await agent.handleMessage(req(1, "session/new", {}))
  await agent.handleMessage(req(2, "session/new", {}))
  const [a, b] = out.map((o) => o.result.sessionId)
  out.length = 0
  const pa = agent.handleMessage(req(10, "session/prompt", { sessionId: a, prompt: [{ type: "text", text: "i1" }] }))
  const pb = agent.handleMessage(req(11, "session/prompt", { sessionId: b, prompt: [{ type: "text", text: "i2" }] }))
  let idle = false
  const done = agent.idle().then(() => { idle = true })
  await tick()
  assert.equal(idle, false)
  g.open("i1"); await pa; await tick()
  assert.equal(idle, false, "one session still running keeps idle pending")
  g.open("i2"); await pb; await done
  assert.equal(idle, true)
})

test("maxConcurrentTurns must be an integer 1..4", () => {
  for (const bad of [0, 5, 1.5, "2", NaN]) assert.throws(() => createAcpAgent({ runTurn: async () => ({}), send: () => {}, log: () => {}, maxConcurrentTurns: bad }), RangeError)
})

// --- 槽位计数不泄漏（blocker 回归） ---

// 并发跑几轮：每轮每会话发一次 prompt，全部必须以 end_turn 结束，
// 且每轮最多 maxConcurrentTurns 个 turn 同时进入 runTurn。
async function runRounds(agent, out, sessions, { rounds, g, tag }) {
  let id = 100
  for (let round = 0; round < rounds; round++) {
    const pending = sessions.map((sessionId) => {
      id += 1
      return { id, p: agent.handleMessage(req(id, "session/prompt", { sessionId, prompt: [{ type: "text", text: `${tag}${round}-${sessionId}` }] })) }
    })
    await tick()
    for (let i = 0; i < sessions.length; i++) { await tick(); g.open(`${tag}${round}-${sessions[i]}`) }
    for (const { id: rid, p } of pending) {
      await p
      assert.equal(out.find((o) => o.id === rid).result.stopReason, "end_turn", `round ${round} prompt ${rid} ended`)
    }
  }
}

test("AC-3 regression: after a queued turn completes, the slot is reused over many concurrent rounds (no used leak)", { timeout: 10000 }, async () => {
  const g = gatedTurn()
  const { agent, out } = harness(g.runTurn, { maxConcurrentTurns: 1 })
  await agent.handleMessage(req(1, "session/new", {}))
  await agent.handleMessage(req(2, "session/new", {}))
  const sessions = out.map((o) => o.result.sessionId)
  out.length = 0
  // round 0 queues sessB behind sessA; every later round must still run both.
  await runRounds(agent, out, sessions, { rounds: 4, g, tag: "q" })
  assert.equal(g.started.length, 8, "every prompt reached runTurn exactly once")
  // 两个槽位、三个会话：累计排队两次以上也不得死锁
  const g2 = gatedTurn()
  const two = harness(g2.runTurn, { maxConcurrentTurns: 2 })
  for (const id of [1, 2, 3]) await two.agent.handleMessage(req(id, "session/new", {}))
  const three = two.out.map((o) => o.result.sessionId)
  two.out.length = 0
  await runRounds(two.agent, two.out, three, { rounds: 3, g: g2, tag: "r" })
  assert.equal(g2.started.length, 9)
})

test("AC-3 regression: after a queued turn is cancelled, the slot is reused over many concurrent rounds (no used leak)", { timeout: 10000 }, async () => {
  const g = gatedTurn()
  const { agent, out } = harness(g.runTurn, { maxConcurrentTurns: 1 })
  await agent.handleMessage(req(1, "session/new", {}))
  await agent.handleMessage(req(2, "session/new", {}))
  await agent.handleMessage(req(3, "session/new", {}))
  const [a, b, c] = out.map((o) => o.result.sessionId)
  out.length = 0
  // a 占槽位，b 排队；取消 b（排队中）→ 槽位不得被吞掉
  const pa = agent.handleMessage(req(10, "session/prompt", { sessionId: a, prompt: [{ type: "text", text: "c-a0" }] }))
  const pb = agent.handleMessage(req(11, "session/prompt", { sessionId: b, prompt: [{ type: "text", text: "c-b0" }] }))
  await tick()
  await agent.handleMessage({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: b } })
  await pb
  assert.equal(out.find((o) => o.id === 11).result.stopReason, "cancelled")
  g.open("c-a0")
  await pa
  assert.equal(out.find((o) => o.id === 10).result.stopReason, "end_turn")
  // 再排队取消一次（maxConcurrentTurns=2 的旧代码累计两次就会死锁）
  const pa2 = agent.handleMessage(req(12, "session/prompt", { sessionId: a, prompt: [{ type: "text", text: "c-a1" }] }))
  const pc = agent.handleMessage(req(13, "session/prompt", { sessionId: c, prompt: [{ type: "text", text: "c-c1" }] }))
  await tick()
  await agent.handleMessage({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: c } })
  await pc
  assert.equal(out.find((o) => o.id === 13).result.stopReason, "cancelled")
  g.open("c-a1")
  await pa2
  assert.deepEqual(g.started, ["c-a0", "c-a1"], "cancelled queued turns never reach runTurn")
  // 后续多轮并发全部正常完成
  await runRounds(agent, out, [a, b, c], { rounds: 3, g, tag: "k" })
  assert.equal(g.started.length, 11, "the two cancelled turns plus nine later prompts")
})
