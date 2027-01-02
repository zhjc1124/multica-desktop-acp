import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { askLocalProject, LOCAL, ATTACH_PROJECT, SELECT_PROJECT_ANY, SEND_DIAG } from "../src/local-project.mjs"
import { STATE, NEW_TASK, READ, readAfter, SEND_COUNT, STOP, READ_AUTH, READ_CONFIRM, CLICK_CONFIRM, PERMIT, PERMIT_LABELS, fill, SEND, pickModel, Doubao } from "../src/doubao.mjs"
import { workKeyOf } from "../src/page-pool.mjs"
import { DEFAULT_LOCAL_PARALLEL } from "../src/concurrency.mjs"

const prompt = "test prompt"
const card = { cardId: "card-1" }

function fixture(t, { permit = "full", uiPermit = permit, storedPermit = permit, cards = [], clickResult = { ok: true } } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "local-project-test-"))
  t.after(() => fs.rmdirSync(dataDir))
  const calls = []
  const logs = []
  let index = 0
  const values = new Map([
    [STATE, { signedIn: true, input: true }], [NEW_TASK, ""], [LOCAL, ""], [READ_AUTH, { uiPermit, storedPermit }],
    [PERMIT(PERMIT_LABELS[permit]), { ok: uiPermit === permit }], [pickModel("自动"), ""],
    [fill(prompt), prompt.length], [SEND_COUNT, 0], [SEND, true], [STOP, ""], [CLICK_CONFIRM("reject", card.cardId), clickResult],
  ])
  const db = {
    app: { dataDir }, modelList: () => ({ auto: { label: "自动" } }),
    connect: async () => ({ eval: async (source) => {
      calls.push(source)
      if (source === READ || source === readAfter()) return { sends: 1, reply: true, finished: index >= cards.length, text: "done" }
      if (source === READ_CONFIRM) return cards[index++] ?? null
      if (values.has(source)) return values.get(source)
      throw new Error("unexpected page expression")
    } }),
  }
  return { calls, logs, run: (confirmPolicy) => askLocalProject(db, prompt, { permit, confirmPolicy, log: (message) => logs.push(message), poll: 1 }) }
}

for (const [permit, uiPermit, storedPermit, reason] of [
  ["ask", "unknown", "ask", "ui_permit_unverified"],
  ["ask", "full", "ask", "permit_exceeds_requested"],
  ["auto", "auto", "full", "permit_exceeds_requested"],
]) {
  test(`no fill or send for noncompliant ${permit}/${uiPermit}/${storedPermit}`, async (t) => {
    const { run, calls } = fixture(t, { permit, uiPermit, storedPermit })
    await assert.rejects(run(), (error) => error.code === "doubao_permit_mismatch" && error.message.includes(reason))
    assert.ok(calls.includes(READ_AUTH))
    assert.equal(calls.includes(fill(prompt)), false)
    assert.equal(calls.includes(SEND), false)
  })
}

test("full may degrade and no card means no reject", async (t) => {
  const { run, calls, logs } = fixture(t, { uiPermit: "auto" })
  assert.equal((await run()).text, "done")
  assert.equal(calls.filter((source) => source === SEND).length, 1)
  assert.equal(calls.filter((source) => source.includes('"invalid_action"')).length, 0)
  assert.match(logs[0], /permit fallback/)
})

for (const ok of [true, false]) {
  test(`fail fast attempts reject then stops (reject ok=${ok})`, async (t) => {
    const { run, calls } = fixture(t, { cards: [card], clickResult: { ok } })
    await assert.rejects(run("fail"), { code: "doubao_confirm_blocked" })
    assert.deepEqual(calls.slice(-2), [CLICK_CONFIRM("reject", card.cardId), STOP])
    assert.equal(calls.filter((source) => source.includes('"invalid_action"')).length, 1)
  })
}

test("manual waits without clicks and logs each card once", async (t) => {
  const { run, calls, logs } = fixture(t, { cards: [card, card, { cardId: "card-2" }] })
  assert.equal((await run("manual")).text, "done")
  assert.deepEqual(logs, ["confirm_waiting: card-1", "confirm_waiting: card-2"])
  assert.equal(calls.filter((source) => source.includes('"invalid_action"')).length, 0)
  assert.equal(calls.includes(STOP), false)
})

// flowFixture drives one local-project turn with the project step under the
// test's control: `attach` answers each ATTACH_PROJECT read, `states` the
// successive STATE reads (a cold window answers signedIn without its editor
// first).
function flowFixture(t, { attach = () => "", selectAny = () => "no project row multica", states = [{ signedIn: true, input: true }], read = () => ({ sends: 1, reply: true, finished: true, text: "done", mode: "本地运行" }) } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "local-project-test-"))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const calls = []
  let reads = 0
  let reloads = 0
  const page = {
    async call(method) {
      if (method !== "Page.reload") throw new Error("unexpected cdp " + method)
      reloads += 1
      calls.push("reload")
    },
    async eval(source) {
      calls.push(source)
      if (source === STATE) return states[Math.min(reads++, states.length - 1)]
      if (source === NEW_TASK) return ""
      if (source === LOCAL) return ""
      if (source === ATTACH_PROJECT("multica", false) || source === ATTACH_PROJECT("multica", true)) return attach()
      if (source === SELECT_PROJECT_ANY("multica")) return selectAny()
      if (source === pickModel("自动")) return ""
      if (source === READ_AUTH) return { uiPermit: "full", storedPermit: "full" }
      if (source === PERMIT(PERMIT_LABELS.full)) return { ok: true }
      if (source === fill(prompt)) return prompt.length
      if (source === SEND_COUNT) return 0
      if (source === SEND) return true
      if (source === READ_CONFIRM) return null
      if (source === STOP) return ""
      if (source === READ || source === readAfter()) return read()
      throw new Error("unexpected page expression")
    },
  }
  const db = {
    app: { dataDir },
    table: { auto: { label: "自动" } },
    modelList() { return this.table },
    connect: async () => page,
  }
  return { calls, db, reloads: () => reloads }
}

test("prepare switches to local mode before it binds the project", async (t) => {
  const { calls, db } = flowFixture(t)
  assert.equal((await askLocalProject(db, prompt, { project: "multica", permit: "full", poll: 1 })).text, "done")
  const at = (source) => calls.indexOf(source)
  assert.ok(at(NEW_TASK) >= 0)
  assert.ok(at(NEW_TASK) < at(LOCAL), "NEW_TASK before LOCAL")
  assert.ok(at(LOCAL) < at(ATTACH_PROJECT("multica", false)), "LOCAL before ATTACH_PROJECT")
  assert.ok(at(ATTACH_PROJECT("multica", false)) < at(PERMIT(PERMIT_LABELS.full)), "project before permit")
  assert.ok(at(PERMIT(PERMIT_LABELS.full)) < at(READ_AUTH), "permit set before it is read back")
})

test("a project the list doesn't have is doubao_project, with no reload and no send", async (t) => {
  const { calls, db, reloads } = flowFixture(t, { attach: () => "no project multica（可选：other）" })
  await assert.rejects(askLocalProject(db, prompt, { project: "multica", poll: 1 }), { code: "doubao_project" })
  assert.equal(reloads(), 0)
  assert.equal(calls.includes(SEND), false)
})

test("a composer whose 项目 button hasn't rendered yet is retried after one reload", async (t) => {
  let attempt = 0
  const { db, reloads } = flowFixture(t, { attach: () => (++attempt === 1 ? "no 项目 button in composer" : "") })
  assert.equal((await askLocalProject(db, prompt, { project: "multica", permit: "full", poll: 1 })).text, "done")
  assert.equal(reloads(), 1)
  assert.equal(attempt, 2)
})

test("fallback SELECT_PROJECT_ANY success clears primary attachProject error and sends", async (t) => {
  const { calls, db, reloads } = flowFixture(t, {
    attach: () => "no project multica（可选：、、、、）",
    selectAny: () => "",
  })
  assert.equal((await askLocalProject(db, prompt, { project: "multica", permit: "full", poll: 1 })).text, "done")
  assert.equal(reloads(), 0)
  assert.equal(calls.includes(SEND), true)
})

test("empty project menu options trigger one reload and recover on retry", async (t) => {
  let attempt = 0
  const { db, reloads } = flowFixture(t, {
    attach: () => (++attempt === 1 ? "no project multica（可选：、、、、）" : ""),
    selectAny: () => "no project row multica",
  })
  assert.equal((await askLocalProject(db, prompt, { project: "multica", permit: "full", poll: 1 })).text, "done")
  assert.equal(reloads(), 1)
  assert.equal(attempt, 2)
})

test("persistent empty project menu options fail as doubao_ui after reload without sending", async (t) => {
  const { calls, db, reloads } = flowFixture(t, {
    attach: () => "no project multica（可选：、、、、）",
    selectAny: () => "no project row multica",
  })
  await assert.rejects(
    askLocalProject(db, prompt, { project: "multica", permit: "full", poll: 1 }),
    { code: "doubao_ui" },
  )
  assert.equal(reloads(), 1)
  assert.equal(calls.includes(SEND), false)
})

test("a cold window is waited for until signedIn && input", async (t) => {
  const { calls, db } = flowFixture(t, {
    states: [{ signedIn: true, input: false }, { signedIn: true, input: true }],
  })
  assert.equal((await askLocalProject(db, prompt, { project: "multica", permit: "full", poll: 1 })).text, "done")
  // two readiness reads, then ensureFreshTask reads the page once before NEW_TASK
  assert.equal(calls.filter((source) => source === STATE).length, 3)
  assert.ok(calls.indexOf(NEW_TASK) > 1, "the task is only started after the page is ready")
})

// 显式 auto 的三种写法（auto / AUTO / 自动）指向同一张表里的同一条目。
for (const model of ["auto", "AUTO", "自动"]) {
  test(`local: an explicit ${model} sends when the live list has 自动`, async (t) => {
    const { calls, db } = flowFixture(t)
    db.table = { auto: { label: "自动" } }
    db.stale = () => false
    db.discover = async () => { db.table = { auto: { label: "自动" }, "glm-5.4": { label: "GLM 5.4" } }; db.liveVerified = true }
    assert.equal((await askLocalProject(db, prompt, { project: "multica", model, permit: "full", poll: 1 })).text, "done")
    assert.ok(calls.includes(pickModel("自动")), "it selects the 自动 row")
    assert.ok(calls.includes(SEND), "it sends")
  })

  test(`local: an explicit ${model} is rejected once the live list has none`, async (t) => {
    const { calls, db } = flowFixture(t)
    db.table = { auto: { label: "自动" } }
    db.stale = () => false
    db.discover = async () => { db.table = { "glm-5.4": { label: "GLM 5.4" } }; db.liveVerified = true }
    await assert.rejects(askLocalProject(db, prompt, { project: "multica", model, poll: 1 }), {
      code: "doubao_model",
      message: /模型表里没有.*(auto|自动)/i,
    })
    assert.equal(calls.includes(pickModel("自动")), false)
    assert.equal(calls.includes(fill(prompt)), false)
    assert.equal(calls.includes(SEND), false)
  })
}

test("exact project mode rejects a failed binding even when lenient is on", async (t) => {
  const { calls, db, reloads } = flowFixture(t, { attach: () => "no project multica（可选：other）" })
  await assert.rejects(
    askLocalProject(db, prompt, { project: "multica", exactProject: true, lenient: true, permit: "full", poll: 1 }),
    { code: "doubao_project", message: /no project multica/ },
  )
  assert.equal(calls.includes(SEND), false)
  assert.equal(calls.includes(fill(prompt)), false)
  assert.equal(reloads(), 0)
})

test("AC-5/AC-2: local work on a secondary page without NEW_TASK resets the page; a parallel local turn borrows the pool with the work's key", async (t) => {
  const { calls, db } = flowFixture(t)
  let navigated = 0
  const page = await db.connect()
  const eval0 = page.eval.bind(page)
  let blank = false
  page.eval = async (source) => {
    if (source === STATE) return blank ? { url: "chrome://doubaowork-chat/chat", signedIn: true, input: true, sends: 0 } : { url: "chrome://doubaowork-chat/chat/1", signedIn: true, input: true }
    if (source === NEW_TASK) return "no create_office_task_button"
    if (source === READ || source === readAfter()) { blank = false; return { sends: 1, reply: true, finished: true, text: "done", mode: "本地运行", id: "1" } }
    return eval0(source)
  }
  page.call = async (method, params) => { assert.equal(method, "Page.navigate"); assert.equal(params.url, "chrome://doubaowork-chat/chat"); navigated++; blank = true }
  const asked = []
  db.app.start = async () => 37055
  db.borrow = Doubao.prototype.borrow
  const handle = { page, lease: { targetId: "t2", isPrimary: false }, degraded: false, release: async () => {} }
  const pool = { acquire: async (o) => { asked.push(o); return handle } }
  const parallelDb = Object.create(db)
  Object.defineProperty(parallelDb, "parallel", { value: true })
  parallelDb.pool = pool
  Object.defineProperty(parallelDb, "concurrency", { value: 2 })
  const out = await askLocalProject(parallelDb, prompt, { project: "multica", permit: "full", poll: 1, workScope: ["local", "DEMO-57", "multica"] })
  assert.equal(out.text, "done")
  assert.equal(navigated, 1, "the page without the button is reset to the blank chat")
  assert.equal(asked.length, 1)
  assert.equal(asked[0].workKey, workKeyOf(["local", "DEMO-57", "multica"]))
  // DEFAULT_LOCAL_PARALLEL=false pins local turns to the primary window
  assert.equal(asked[0].primaryOnly, DEFAULT_LOCAL_PARALLEL === false)
})

// poolDouble stands in for the page pool with one primary lease: a
// primaryOnly request that arrives while the window is leased queues until
// the holder releases. `asked` records what each borrow received, `held` is
// the number of leases live right now (must be 0 once every call returned).
// chatPage gives the fixture's page the url of a chat with an id, which the
// conversation record reads when the turn is over.
function chatPage(page) {
  const eval0 = page.eval.bind(page)
  page.eval = async (source) => (source === STATE ? { ...await eval0(source), url: "chrome://doubaowork-chat/chat/1" } : eval0(source))
  return page
}
function poolDouble(page) {
  const state = { asked: [], held: 0, queue: [] }
  const pump = () => { while (state.held === 0 && state.queue.length) state.queue.shift()() }
  const grant = (resolve) => {
    state.held += 1
    resolve({ page, lease: { targetId: "t1", isPrimary: true }, degraded: false, release: async () => { state.held -= 1; pump() } })
  }
  state.borrow = (signal, { workScope, primaryOnly, timeoutMs }) => new Promise((resolve, reject) => {
    state.asked.push({ workScope, primaryOnly, timeoutMs })
    const waiter = () => grant(resolve)
    // like pool.acquire: a waiter aborted by its caller leaves the queue
    signal?.addEventListener("abort", () => {
      const at = state.queue.indexOf(waiter)
      if (at >= 0) state.queue.splice(at, 1)
      reject(signal.reason)
    }, { once: true })
    if (primaryOnly && state.held > 0) state.queue.push(waiter)
    else waiter()
  })
  return state
}

const scopeA = ["local", "DEMO-57", "a"]
const scopeB = ["local", "DEMO-57", "b"]

test("AC-1/AC-2: two local turns of different works queue for the primary window, both run and both release their lease", { timeout: 10000 }, async (t) => {
  const { db } = flowFixture(t)
  const pool = poolDouble(chatPage(await db.connect()))
  const parallelDb = Object.create(db)
  Object.defineProperty(parallelDb, "parallel", { value: true })
  parallelDb.borrow = pool.borrow
  const acA = new AbortController()
  const acB = new AbortController()
  const pa = askLocalProject(parallelDb, prompt, { project: "multica", permit: "full", poll: 1, workScope: scopeA, signal: acA.signal })
  const pb = askLocalProject(parallelDb, prompt, { project: "multica", permit: "full", poll: 1, workScope: scopeB, signal: acB.signal })
  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(pool.asked.map((a) => a.primaryOnly), [true, true], "DEFAULT_LOCAL_PARALLEL=false pins both turns to the primary window")
  // no fixed wait bound is passed: a queued turn waits until the holder releases or its caller aborts
  assert.deepEqual(pool.asked.map((a) => a.timeoutMs), [undefined, undefined])
  assert.equal(pool.held, 1, "one primary lease at a time: the second turn waits for the first to release")
  const [a, b] = await Promise.all([pa, pb])
  assert.deepEqual([a.text, b.text], ["done", "done"])
  assert.equal(pool.held, 0, "no primary lease is left behind once both turns returned")
  assert.deepEqual(pool.queue, [])
})

test("AC-4: a queued local turn aborted by its caller never takes the primary lease it waited for", { timeout: 10000 }, async (t) => {
  const { db } = flowFixture(t)
  const pool = poolDouble(chatPage(await db.connect()))
  const parallelDb = Object.create(db)
  Object.defineProperty(parallelDb, "parallel", { value: true })
  parallelDb.borrow = pool.borrow
  const acA = new AbortController()
  const acB = new AbortController()
  const pa = askLocalProject(parallelDb, prompt, { project: "multica", permit: "full", poll: 1, workScope: scopeA, signal: acA.signal })
  const pb = askLocalProject(parallelDb, prompt, { project: "multica", permit: "full", poll: 1, workScope: scopeB, signal: acB.signal })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(pool.held, 1)
  acB.abort(new Error("caller gave up"))
  await assert.rejects(pb, /caller gave up/)
  assert.equal(pool.held, 1, "the abort only removes the waiter; the running turn keeps its lease")
  assert.equal((await pa).text, "done")
  assert.equal(pool.held, 0, "the aborted waiter is gone and the first turn's lease is released")
  assert.deepEqual(pool.queue, [])
})

test("retries SEND when first click does not increment sends and recovers", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "local-project-test-"))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  let sendCalls = 0
  let sentOk = false
  const page = {
    async call() { throw new Error("unexpected cdp call") },
    async key() {},
    async eval(source) {
      if (source === STATE) return { signedIn: true, input: true }
      if (source === NEW_TASK) return ""
      if (source === LOCAL) return ""
      if (source === ATTACH_PROJECT("multica", false)) return ""
      if (source === pickModel("自动")) return ""
      if (source === READ_AUTH) return { uiPermit: "full", storedPermit: "full" }
      if (source === PERMIT(PERMIT_LABELS.full)) return { ok: true }
      if (source === fill(prompt)) return prompt.length
      if (source === SEND_COUNT) return 0
      if (source === SEND) {
        sendCalls += 1
        if (sendCalls >= 2) sentOk = true
        return sendCalls >= 2
      }
      if (source === READ_CONFIRM) return null
      if (source === STOP) return ""
      if (source === READ || source === readAfter()) {
        return sentOk
          ? { sends: 1, reply: true, finished: true, text: "done", mode: "本地运行" }
          : { sends: 0, busy: false, reply: false, finished: false, text: "" }
      }
      throw new Error("unexpected page expression")
    },
  }
  const db = {
    app: { dataDir },
    table: { auto: { label: "自动" } },
    modelList() { return this.table },
    connect: async () => page,
  }
  const out = await askLocalProject(db, prompt, { project: "multica", permit: "full", poll: 10, sendTimeout: 1000 })
  assert.equal(out.text, "done")
  assert.ok(sendCalls >= 2, `expected SEND retry, got ${sendCalls}`)
})

test("does not retry SEND when page is already busy before sends increments", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "local-project-test-"))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  let sendCalls = 0
  let sendAt = 0
  const page = {
    async call() { throw new Error("unexpected cdp call") },
    async key() {},
    async eval(source) {
      if (source === STATE) return { signedIn: true, input: true }
      if (source === NEW_TASK) return ""
      if (source === LOCAL) return ""
      if (source === ATTACH_PROJECT("multica", false)) return ""
      if (source === pickModel("自动")) return ""
      if (source === READ_AUTH) return { uiPermit: "full", storedPermit: "full" }
      if (source === PERMIT(PERMIT_LABELS.full)) return { ok: true }
      if (source === fill(prompt)) return prompt.length
      if (source === SEND_COUNT) return 0
      if (source === SEND) {
        sendCalls += 1
        sendAt = Date.now()
        return true
      }
      if (source === READ_CONFIRM) return null
      if (source === STOP) return ""
      if (source === READ || source === readAfter()) {
        const elapsed = Date.now() - sendAt
        return elapsed >= 250
          ? { sends: 1, reply: true, finished: true, text: "done", mode: "本地运行" }
          : { sends: 0, busy: true, reply: false, finished: false, text: "" }
      }
      throw new Error("unexpected page expression")
    },
  }
  const db = {
    app: { dataDir },
    table: { auto: { label: "自动" } },
    modelList() { return this.table },
    connect: async () => page,
  }
  const out = await askLocalProject(db, prompt, { project: "multica", permit: "full", poll: 10, sendTimeout: 1000 })
  assert.equal(out.text, "done")
  assert.equal(sendCalls, 1)
})

function sendTimeoutFixture(t, { diag, recoverOnReload = false } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "local-project-test-"))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  let reloads = 0
  let recovered = false
  const logs = []
  const page = {
    async call(method) {
      if (method !== "Page.reload") throw new Error("unexpected cdp " + method)
      reloads += 1
      if (recoverOnReload) recovered = true
    },
    async key() {},
    async eval(source) {
      if (source === STATE) return { signedIn: true, input: true }
      if (source === NEW_TASK) return ""
      if (source === LOCAL) return ""
      if (source === ATTACH_PROJECT("multica", false)) return ""
      if (source === pickModel("自动")) return ""
      if (source === READ_AUTH) return { uiPermit: "full", storedPermit: "full" }
      if (source === PERMIT(PERMIT_LABELS.full)) return { ok: true }
      if (source === fill(prompt)) return prompt.length
      if (source === SEND_COUNT) return 0
      if (source === SEND) return true
      if (source === SEND_DIAG) return diag
      if (source === READ_CONFIRM) return null
      if (source === STOP) return ""
      if (source === READ || source === readAfter()) {
        return recovered
          ? { sends: 1, reply: true, finished: true, text: "done", mode: "本地运行" }
          : { sends: 0, busy: false, reply: false, finished: false, text: "" }
      }
      throw new Error("unexpected page expression")
    },
  }
  const db = {
    app: { dataDir },
    table: { auto: { label: "自动" } },
    modelList() { return this.table },
    connect: async () => page,
  }
  const run = () => askLocalProject(db, prompt, {
    project: "multica",
    permit: "full",
    poll: 10,
    sendTimeout: 120,
    log: (msg) => logs.push(msg),
  })
  return { run, logs, reloads: () => reloads }
}

test("fresh-task send timeout reloads once with diagnostics and recovers", async (t) => {
  const { run, logs, reloads } = sendTimeoutFixture(t, {
    diag: {
      url: "chrome://doubaowork-chat/chat",
      editorLen: 11,
      sendBtn: { disabled: false, ariaDisabled: "", hidden: false },
      sends: 0,
      toasts: [],
    },
    recoverOnReload: true,
  })
  const out = await run()
  assert.equal(out.text, "done")
  assert.equal(reloads(), 1)
  assert.ok(logs.some((line) => line.includes("send_timeout:") && line.includes('"editorLen":11')))
})

test("fresh-task send timeout does not reload when SEND_DIAG indicates message may have been dispatched", async (t) => {
  const { run, logs, reloads } = sendTimeoutFixture(t, {
    diag: {
      url: "chrome://doubaowork-chat/chat/999",
      editorLen: 0,
      sendBtn: { disabled: false, ariaDisabled: "", hidden: false },
      sends: 0,
      toasts: [],
    },
    recoverOnReload: true,
  })
  await assert.rejects(run(), /消息没有发出/)
  assert.equal(reloads(), 0)
  assert.ok(logs.some((line) => line.includes("send_timeout:") && line.includes("chat/999")))
})

test("fresh-task send timeout fails after exhausting the single reload retry", async (t) => {
  const { run, logs, reloads } = sendTimeoutFixture(t, {
    diag: {
      url: "chrome://doubaowork-chat/chat",
      editorLen: 11,
      sendBtn: { disabled: true, ariaDisabled: "true", hidden: false },
      sends: 0,
      toasts: ["发送失败"],
    },
    recoverOnReload: false,
  })
  await assert.rejects(run(), /消息没有发出/)
  assert.equal(reloads(), 1)
  assert.ok(logs.filter((line) => line.includes("send_timeout:")).length >= 2)
})

test("resumed turn accepts send when virtualized list shrinks sends count while busy is true", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "local-project-test-"))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const scope = ["local", "ZHAN-88", "multica"]
  const workDir = path.join(dataDir, "work-conversations")
  fs.mkdirSync(workDir, { recursive: true, mode: 0o700 })
  const { createHash } = await import("node:crypto")
  const key = createHash("sha256").update(JSON.stringify(scope)).digest("hex")
  fs.writeFileSync(
    path.join(workDir, key),
    JSON.stringify({ v: 2, conversationId: "38461700298575106", url: "chrome://doubaowork-chat/chat/38461700298575106" }),
  )
  let sendCalls = 0
  let stopCalls = 0
  let readCalls = 0
  const page = {
    async call() { throw new Error("unexpected cdp call") },
    async key() {},
    async eval(source) {
      if (source === STATE) return { url: "chrome://doubaowork-chat/chat/38461700298575106", signedIn: true, input: true }
      if (source === pickModel("自动")) return ""
      if (source === READ_AUTH) return { uiPermit: "full", storedPermit: "full" }
      if (source === PERMIT(PERMIT_LABELS.full)) return { ok: true }
      if (source === fill(prompt)) return prompt.length
      if (source === SEND_COUNT) return 4
      if (source === SEND) { sendCalls += 1; return true }
      if (source === READ_CONFIRM) return null
      if (source === STOP) { stopCalls += 1; return "" }
      if (source === READ) return { sends: 4, reply: true, finished: true, busy: false, id: "msg-4" }
      if (source === readAfter("msg-4")) {
        readCalls += 1
        return readCalls < 3
          ? { sends: 3, busy: true, reply: false, finished: false, text: "" }
          : { sends: 3, busy: false, reply: true, finished: true, id: "msg-5", text: "v2.4 done", mode: "本地运行" }
      }
      throw new Error("unexpected page expression")
    },
  }
  const db = {
    app: { dataDir },
    table: { auto: { label: "自动" } },
    modelList() { return this.table },
    connect: async () => page,
  }
  const out = await askLocalProject(db, prompt, {
    project: "multica",
    workScope: scope,
    permit: "full",
    poll: 10,
    sendTimeout: 1000,
  })
  assert.equal(out.text, "v2.4 done")
  assert.equal(sendCalls, 1)
  assert.equal(stopCalls, 0)
})

test("local: no fixed total cap; a long progressing turn ignores legacy total and finishes", async (t) => {
  let reads = 0
  const { db } = flowFixture(t, {
    read: () => {
      reads += 1
      return reads < 4
        ? { sends: 1, reply: true, finished: false, busy: true, text: `step ${reads}`, mode: "本地运行" }
        : { sends: 1, reply: true, finished: true, busy: false, text: "long done", mode: "本地运行" }
    },
  })
  const out = await askLocalProject(db, prompt, { project: "multica", permit: "full", poll: 5, total: 1 })
  assert.equal(out.text, "long done")
})

test("local: idle watchdog still aborts a turn that makes no progress", async (t) => {
  const { db } = flowFixture(t, {
    read: () => ({ sends: 1, reply: true, finished: false, busy: false, text: "partial", mode: "本地运行" }),
  })
  await assert.rejects(
    askLocalProject(db, prompt, { project: "multica", permit: "full", poll: 5, idle: 30 }),
    { code: "doubao_timeout", message: /没有检测到任务运行/ },
  )
})

test("local: runLocked skips a busy unrelated tab via excludeTargetIds and succeeds on a clean tab", async (t) => {
  const prevParallel = process.env.DOUBAO_LOCAL_PARALLEL
  process.env.DOUBAO_LOCAL_PARALLEL = "1"
  t.after(() => {
    if (prevParallel === undefined) delete process.env.DOUBAO_LOCAL_PARALLEL
    else process.env.DOUBAO_LOCAL_PARALLEL = prevParallel
  })
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "local-busy-tab-"))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const scope = ["local", "DEMO-BUSY-TAB", "multica"]
  const workDir = path.join(dataDir, "work-conversations")
  fs.mkdirSync(workDir, { recursive: true })
  const key = workKeyOf(scope)
  fs.writeFileSync(path.join(workDir, key), JSON.stringify({
    v: 2,
    conversationId: "999",
    url: "chrome://doubaowork-chat/chat/999",
  }))

  const busyPage = {
    async call() { return {} },
    async key() {},
    async eval(source) {
      if (source === STATE) return { url: "chrome://doubaowork-chat/chat/111", signedIn: true, input: true }
      if (source === READ) return { sends: 1, reply: true, finished: false, busy: true, id: "other-msg" }
      return ""
    },
  }
  const cleanPage = {
    async call() { return {} },
    async key() {},
    async eval(source) {
      if (source === STATE) return { url: "chrome://doubaowork-chat/chat/999", signedIn: true, input: true }
      if (source === READ) return { sends: 1, reply: true, finished: true, busy: false, id: "msg-999" }
      if (source === readAfter("msg-999")) return { sends: 2, reply: true, finished: true, busy: false, id: "msg-1000", text: "clean tab ok", mode: "本地运行" }
      if (source === pickModel("自动")) return ""
      if (source === READ_AUTH) return { uiPermit: "full", storedPermit: "full" }
      if (source === PERMIT(PERMIT_LABELS.full)) return { ok: true }
      if (source === fill(prompt)) return prompt.length
      if (source === SEND_COUNT) return 1
      if (source === SEND) return true
      if (source === READ_CONFIRM) return null
      if (source === STOP) return ""
      return ""
    },
  }

  const borrowCalls = []
  const released = []
  const db = {
    app: { dataDir },
    parallel: true,
    table: { auto: { label: "自动" } },
    modelList() { return this.table },
    async borrow(_signal, opts) {
      borrowCalls.push(opts)
      const excluded = opts?.excludeTargetIds
      const useClean = excluded?.has("tab-busy")
      const targetId = useClean ? "tab-clean" : "tab-busy"
      return {
        page: useClean ? cleanPage : busyPage,
        lease: { targetId, isPrimary: !useClean },
        degraded: false,
        release: async () => { released.push(targetId) },
      }
    },
  }
  const logs = []
  const out = await askLocalProject(db, prompt, {
    project: "multica",
    workScope: scope,
    permit: "full",
    poll: 5,
    log: (m) => logs.push(m),
  })
  assert.equal(out.text, "clean tab ok")
  assert.equal(borrowCalls.length, 2)
  assert.equal(borrowCalls[1].excludeTargetIds?.has("tab-busy"), true)
  assert.deepEqual(released, ["tab-busy", "tab-clean"])
  assert.ok(logs.some((l) => /resume busy tab skipped: target=tab-busy/.test(l)))
})

test("local: confirmPolicy allow auto-approves escalation card once and logs confirm_auto_approve", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "local-confirm-allow-"))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  let confirmChecks = 0
  let allowClicks = 0
  const page = {
    async call() { return {} },
    async key() {},
    async eval(source) {
      if (source === STATE) return { url: "chrome://doubaowork-chat/chat/200", signedIn: true, input: true }
      if (source === NEW_TASK) return ""
      if (source === LOCAL) return ""
      if (source === pickModel("自动")) return ""
      if (source === READ_AUTH) return { uiPermit: "full", storedPermit: "full" }
      if (source === PERMIT(PERMIT_LABELS.full)) return { ok: true }
      if (source === fill(prompt)) return prompt.length
      if (source === SEND_COUNT) return 0
      if (source === SEND) return true
      if (source === READ_CONFIRM) {
        confirmChecks += 1
        return confirmChecks <= 2 ? { cardId: "esc-1" } : null
      }
      if (source === CLICK_CONFIRM("allow", "esc-1")) {
        allowClicks += 1
        return { ok: true }
      }
      if (source === READ) return { sends: 1, reply: true, finished: confirmChecks > 2, busy: confirmChecks <= 2, id: "m1", text: "approved ok", mode: "本地运行" }
      if (source === STOP) return ""
      return ""
    },
  }
  const db = {
    app: { dataDir },
    table: { auto: { label: "自动" } },
    modelList() { return this.table },
    connect: async () => page,
  }
  const logs = []
  const out = await askLocalProject(db, prompt, {
    project: "multica",
    permit: "full",
    confirmPolicy: "allow",
    poll: 5,
    log: (m) => logs.push(m),
  })
  assert.equal(out.text, "approved ok")
  assert.equal(allowClicks, 2)
  assert.equal(logs.filter((l) => l === "confirm_auto_approve: esc-1").length, 1)
})

test("local: persistent auto-approve confirm card stops after bounded attempts instead of hanging", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "local-project-cap-"))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  let clicks = 0
  const page = {
    async eval(source) {
      if (source === STATE) return { signedIn: true, input: true }
      if (source === NEW_TASK || source === LOCAL || source === pickModel("自动") || source === STOP) return ""
      if (source === PERMIT(PERMIT_LABELS.full)) return { ok: true, uiPermit: "full", storedPermit: "full" }
      if (source === READ_AUTH) throw new Error("should not reopen menu when PERMIT returned verified state")
      if (source === fill(prompt)) return prompt.length
      if (source === SEND_COUNT) return 0
      if (source === SEND) return true
      if (source === READ_CONFIRM) return { cardId: "stuck-1" }
      if (source === CLICK_CONFIRM("allow", "stuck-1")) { clicks += 1; return { ok: false, error: "not_clickable" } }
      if (source === READ) return { sends: 1, reply: false, busy: true }
      return ""
    },
  }
  const db = {
    app: { dataDir },
    table: { auto: { label: "自动" } },
    modelList() { return this.table },
    connect: async () => page,
  }
  await assert.rejects(
    askLocalProject(db, prompt, { permit: "full", confirmPolicy: "allow", poll: 5, log: () => {} }),
    (err) => err.code === "doubao_confirm_blocked" && err.message.includes("stuck-1"),
  )
  assert.equal(clicks, 5)
})

test("local: !r.reply after sawBusy exits with doubao_failed instead of hanging forever", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "local-project-sawbusy-"))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  let nowMs = 1_000_000
  const origNow = Date.now
  Date.now = () => nowMs
  t.after(() => { Date.now = origNow })
  let reads = 0
  const page = {
    async eval(source) {
      if (source === STATE) return { signedIn: true, input: true }
      if (source === NEW_TASK || source === LOCAL || source === pickModel("自动") || source === STOP) return ""
      if (source === PERMIT(PERMIT_LABELS.full)) return { ok: true, uiPermit: "full", storedPermit: "full" }
      if (source === fill(prompt)) return prompt.length
      if (source === SEND_COUNT) return 0
      if (source === SEND) return true
      if (source === READ_CONFIRM) return null
      if (source === READ) {
        reads += 1
        if (reads === 1) return { sends: 1, reply: false, busy: true }
        nowMs += 31_000
        return { sends: 1, reply: false, busy: false }
      }
      return ""
    },
  }
  const db = {
    app: { dataDir },
    table: { auto: { label: "自动" } },
    modelList() { return this.table },
    connect: async () => page,
  }
  await assert.rejects(
    askLocalProject(db, prompt, { permit: "full", poll: 1, log: () => {} }),
    (err) => err.code === "doubao_failed" && /停止按钮消失/.test(err.message),
  )
  assert.equal(reads, 2)
})

test("local: excludeTargetIds re-borrow uses bounded timeout to prevent infinite deadlock", async (t) => {
  const prevLocalParallel = process.env.DOUBAO_LOCAL_PARALLEL
  process.env.DOUBAO_LOCAL_PARALLEL = "1"
  t.after(() => {
    if (prevLocalParallel === undefined) delete process.env.DOUBAO_LOCAL_PARALLEL
    else process.env.DOUBAO_LOCAL_PARALLEL = prevLocalParallel
  })
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "local-project-exclude-"))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const scope = ["local", "DEMO-EXCL", "multica"]
  const mapDir = path.join(dataDir, "work-conversations")
  fs.mkdirSync(mapDir, { recursive: true })
  const { createHash } = await import("node:crypto")
  fs.writeFileSync(
    path.join(mapDir, createHash("sha256").update(JSON.stringify(scope)).digest("hex")),
    JSON.stringify({ v: 2, conversationId: "555", url: "chrome://doubaowork-chat/chat/555" }),
  )
  const borrowCalls = []
  const busyPage = {
    async eval(source) {
      if (source === STATE) return { signedIn: true, input: true, url: "chrome://doubaowork-chat/chat/999" }
      if (source === READ) return { sends: 1, reply: false, busy: true }
      return ""
    },
  }
  const db = {
    app: { dataDir },
    concurrency: 2,
    table: { auto: { label: "自动" } },
    modelList() { return this.table },
    async borrow(signal, opts) {
      borrowCalls.push(opts)
      if (opts.excludeTargetIds?.size) {
        throw Object.assign(new Error("等待空闲的豆包页面超过 15 秒"), { code: "doubao_pool_timeout" })
      }
      return { page: busyPage, lease: { targetId: "t-busy", isPrimary: false }, degraded: false, release: async () => {} }
    },
  }
  await assert.rejects(
    askLocalProject(db, prompt, { project: "multica", permit: "full", workScope: scope, poll: 1, log: () => {} }),
    { code: "doubao_pool_timeout" },
  )
  assert.equal(borrowCalls.length, 2)
  assert.equal(borrowCalls[1].timeoutMs, 15000)
  assert.equal(borrowCalls[1].excludeTargetIds.has("t-busy"), true)
})

