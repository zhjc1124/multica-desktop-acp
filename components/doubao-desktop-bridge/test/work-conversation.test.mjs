import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Doubao, CLOUD, STATE, NEW_TASK, READ, readAfter, SEND_COUNT, STOP, READ_AUTH, READ_CONFIRM, SEND, fill, pickModel, PERMIT, PERMIT_LABELS, LIST, MENU, OWN_QUERY, DoubaoError, conversationIdOf, workConversation, OPEN_CONVERSATION, ensureFreshTask } from "../src/doubao.mjs"
import { createHash } from "node:crypto"
import { askLocalProject, LOCAL } from "../src/local-project.mjs"
import { workKeyOf } from "../src/page-pool.mjs"

// A minimal Doubao page mock shared by the work-conversation cases. Each chat
// keeps its own finished reply so a resume can find it by id. `baseline` is the
// history's send count; `page.sendWorks` false makes the send button silently do
// nothing (no count rises), which the resume path must report as "消息没有发出".
function conversationPage(t, { sendWorks = true, models = ["自动"] } = {}) {
  const chats = new Map()   // route -> finished message of that chat
  const calls = []
  const picked = []         // model labels pickModel was asked for
  const route = (id) => `doubaowork://doubaowork-chat/chat/${id}`
  const state = { current: route(0), input: "", queued: undefined, baseline: 0 }
  const notReply = () => ({ sends: state.baseline, reply: false })
  // A settled chat reads as its finished reply (so a resume can find it by id
  // and see it finished); an empty one reads as no reply yet.
  const settled = () => ({ ...(chats.get(state.current) ?? { sends: state.baseline, reply: false, finished: true }) })
  const page = {
    sendWorks,
    async call(method, params = {}) {
      if (method === "Page.reload") { calls.push("reload"); return }
      assert.equal(method, "Page.navigate")
      calls.push(params.url)
      state.current = params.url
    },
    async eval(source) {
      const old = chats.get(state.current)
      if (source === STATE) return { url: state.current, signedIn: true, input: true }
      if (source === NEW_TASK) { calls.push("new"); state.current = route(chats.size + 1); return "" }
      if ([LOCAL, CLOUD].includes(source)) return ""
      for (const label of models) if (source === pickModel(label)) { picked.push(label); return "" }
      if (source === READ_CONFIRM) return null
      if (source === READ_AUTH) return { uiPermit: "auto", storedPermit: "auto" }
      if (source === PERMIT(PERMIT_LABELS.auto)) return { ok: true }
      if (source === SEND_COUNT) return state.baseline
      if (source === SEND) {
        calls.push([state.current, state.input])
        if (page.sendWorks) {
          state.baseline += 1
          state.queued = { id: state.input, text: state.input, sends: state.baseline, reply: true, finished: true }
        }
        return true
      }
      if (source === READ) {
        if (state.queued && !state.queued.waited) { state.queued.waited = true; return notReply() }
        if (state.queued) { chats.set(state.current, state.queued); state.queued = undefined }
        return settled()
      }
      if (old && source === readAfter(old.id)) {
        if (state.queued && !state.queued.waited) { state.queued.waited = true; return notReply() }
        if (state.queued) { chats.set(state.current, state.queued); state.queued = undefined }
        return settled()
      }
      for (const text of ["first", "second", "follow", "third", "hi"]) {
        if (source === fill(text)) { state.input = text; return text.length }
      }
      throw new Error("unexpected page expression")
    },
  }
  return { page, calls, state, route, picked }
}

test("cloud: an unknown explicit model rejects without sending", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "work-conversation-"))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const { page, calls, state } = conversationPage(t)
  const db = new Doubao({ app: { dataDir } })
  db.connect = async () => page
  db.modelList = () => ({ auto: { label: "自动" } })
  db.stale = () => false
  db.discover = async () => {}

  await assert.rejects(db.ask("first", { model: "demo-24-nonexistent" }), {
    code: "doubao_model",
    message: /模型表里没有.*demo-24-nonexistent/,
  })
  assert.deepEqual(calls, ["new"])
  assert.equal(state.input, "")
})

for (const mode of ["local", "cloud"]) {
  test(`${mode}: a fresh adapter resumes only the same work, not the active dialog`, async (t) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "work-conversation-"))
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
    const { page, calls, route } = conversationPage(t)
    const run = async (text, workId) => {
      const db = new Doubao({ app: { dataDir }, poll: 1 })
      db.connect = async () => page
      db.modelList = () => ({ auto: { label: "自动" } })
      db.stale = () => false
      const options = { workScope: [mode, workId], poll: 1, sendTimeout: 500 }
      return mode === "local" ? askLocalProject(db, text, options) : db.ask(text, options)
    }
    assert.equal((await run("first", "DEMO-12")).text, "first")
    assert.equal((await run("second", "DEMO-13")).text, "second")
    assert.equal((await run("follow", "DEMO-12")).text, "follow")
    assert.deepEqual(calls, ["new", [route(1), "first"], "new", [route(2), "second"], route(1), [route(1), "follow"]])
  })

  test(`${mode}: a resumed turn whose send silently fails reports 消息没有发出 instead of trusting history`, async (t) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "work-conversation-"))
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
    const { page, route, state } = conversationPage(t)
    const options = () => ({ workScope: [mode, "DEMO-12"], poll: 1, sendTimeout: 300 })
    const makeDb = () => {
      const db = new Doubao({ app: { dataDir }, poll: 1 })
      db.connect = async () => page
      db.modelList = () => ({ auto: { label: "自动" } })
      db.stale = () => false
      return db
    }
    const run = (db, text) => mode === "local" ? askLocalProject(db, text, options()) : db.ask(text, options())
    // First turn records the conversation; the history then holds one sent message.
    assert.equal((await run(makeDb(), "first")).text, "first")
    assert.equal(state.baseline, 1)
    // A resumed turn whose send button does nothing must fail fast: the send
    // count never rises above the history, so it is "not sent", not "no reply".
    page.sendWorks = false
    await assert.rejects(run(makeDb(), "third"), (e) => /没有发出/.test(e.message))
  })
}

// A page that answers the model-list probes: brief_list always times out (as
// the old 60 s CDP timeout did, now bounded to 45 s), the menu answers what
// the caller asked for, and the page's own query is already there.
function listPage({ menuRows, menuBatches = null } = {}) {
  const seen = []
  let menus = 0
  return {
    seen,
    async eval(source) {
      if (source === OWN_QUERY) { seen.push("own"); return true }
      if (source === LIST) { seen.push("list"); throw new Error("Runtime.evaluate: CDP 调用超时（> 45s）") }
      if (source === NEW_TASK) { seen.push("new"); return "" }
      if (source === MENU) {
        seen.push("menu")
        if (menuBatches) return menuBatches[Math.min(menus++, menuBatches.length - 1)]
        return menuRows === null ? { error: "no model menu", rows: [] } : { rows: menuRows }
      }
      throw new Error("unexpected page expression")
    },
  }
}

// The cold-start windows are 30 s; the cases inject milliseconds. The window
// is generous enough for a few real timer ticks (each sleep costs ~10 ms more
// than asked), so the retry count stays deterministic.
const MENU_SHORT = { menuWindowMs: 300, menuAttemptMs: 20, menuGapMs: 5 }

function emptyCache(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "work-conversation-"))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  return dataDir
}

for (const model of ["auto", "AUTO", "自动"]) {
  test(`cloud: an explicit ${model} in an old cache is rejected once the live list has none`, async (t) => {
    const { page, calls, state, picked } = conversationPage(t)
    const db = new Doubao({ app: { dataDir: emptyCache(t) } })
    db.connect = async () => page
    db.table = { auto: { label: "自动" } }
    db.stale = () => false
    db.discover = async () => { db.table = { "glm-5.4": { label: "GLM 5.4" } }; db.liveVerified = true }

    await assert.rejects(db.ask("hi", { model }), { code: "doubao_model", message: /模型表里没有.*(auto|自动)/i })
    assert.deepEqual(picked, [])
    assert.deepEqual(calls, ["new"])
    assert.equal(state.input, "")
  })

  test(`cloud: an explicit ${model} is still picked when the live list has it`, async (t) => {
    const { page, picked } = conversationPage(t)
    const db = new Doubao({ app: { dataDir: emptyCache(t) }, poll: 1 })
    db.connect = async () => page
    db.table = { auto: { label: "自动" } }
    db.stale = () => false
    db.discover = async () => { db.table = { auto: { label: "自动" }, "glm-5.4": { label: "GLM 5.4" } }; db.liveVerified = true }

    const reply = await db.ask("hi", { model, poll: 1 })
    assert.equal(reply.text, "hi")
    assert.deepEqual(picked, ["自动"])
  })
}

test("cloud: a failed live read for an explicit 自动 is not papered over with the cache", async (t) => {
  const { page, picked } = conversationPage(t)
  const db = new Doubao({ app: { dataDir: emptyCache(t) } })
  db.connect = async () => page
  db.table = { auto: { label: "自动" } }
  db.stale = () => false
  db.discover = async () => { throw new DoubaoError("豆包读取模型列表失败：brief_list fetch timeout（x）", "doubao_ui") }

  await assert.rejects(db.ask("hi", { model: "auto" }), { code: "doubao_ui", message: /brief_list fetch timeout/ })
  assert.deepEqual(picked, [])
})

test("cold start without a model picks glm-5.4, not the cached 自动", async (t) => {
  const { page, picked } = conversationPage(t, { models: ["GLM 5.4", "自动"] })
  const db = new Doubao({ app: { dataDir: emptyCache(t) }, poll: 1 })
  db.connect = async () => page
  db.table = { auto: { label: "自动" }, "doubao-2.1-pro": { label: "豆包 2.1 Pro" } }
  db.tableAt = 0
  db.discover = async () => { db.table = { auto: { label: "自动" }, "glm-5.4": { label: "GLM 5.4" } }; db.liveVerified = true }

  assert.equal((await db.ask("hi", { poll: 1 })).text, "hi")
  assert.deepEqual(picked, ["GLM 5.4"])
})

test("discover falls back to the menu when both LIST reads time out", async (t) => {
  const page = listPage({ menuRows: [{ label: "GLM 5.4" }, { label: "均衡" }] })
  const db = new Doubao({ app: { dataDir: emptyCache(t) }, ...MENU_SHORT })
  db.connect = async () => page

  const table = await db.discover({})
  assert.deepEqual(Object.keys(table).sort(), ["balanced", "glm-5.4"])
  assert.equal(db.liveVerified, true)
  assert.equal(page.seen.filter((step) => step === "list").length, 2)
})

test("discover reopens a cold menu until it has rows", async (t) => {
  const page = listPage({ menuBatches: [{ error: "no model menu", rows: [] }, { rows: [] }, { rows: [{ label: "GLM 5.4" }] }] })
  const db = new Doubao({ app: { dataDir: emptyCache(t) }, ...MENU_SHORT })
  db.connect = async () => page

  const table = await db.discover({})
  assert.deepEqual(Object.keys(table).sort(), ["glm-5.4"])
  assert.equal(page.seen.filter((step) => step === "menu").length, 3)
  assert.equal(db.liveVerified, true)
})

for (const [label, menuRows] of [["an empty menu", []], ["a broken menu", null]]) {
  test(`discover fails with doubao_ui when LIST times out and the menu is ${label}`, async (t) => {
    const page = listPage({ menuRows })
    const db = new Doubao({ app: { dataDir: emptyCache(t) }, ...MENU_SHORT })
    db.connect = async () => page

    await assert.rejects(db.discover({}), { code: "doubao_ui", message: /模型菜单/ })
    assert.equal(db.liveVerified, false)
    assert.equal(fs.existsSync(db.cacheFile), false)
    assert.deepEqual(Object.keys(db.modelList()).sort(), ["auto", "doubao-2.1-lite", "doubao-2.1-pro"])
    assert.ok(page.seen.filter((step) => step === "menu").length >= 2)
  })
}

test("conversationIdOf normalizes schemes and a trailing slash", () => {
  for (const url of [
    "doubaowork://doubaowork-chat/chat/12345",
    "chrome://doubaowork-chat/chat/12345",
    "chrome://doubaowork-chat/chat/12345/",
    "doubao://doubao-chat/chat/12345",
  ]) assert.equal(conversationIdOf(url), "12345", url)
  assert.equal(conversationIdOf("chrome://doubaowork-chat/chat"), "")
  assert.equal(conversationIdOf("https://example.com/chat/12345"), "")
  assert.match(OPEN_CONVERSATION("12345"), /12345/)
})

function mappingFixture(t, scope, raw) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "work-map-"))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const directory = path.join(dataDir, "work-conversations")
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  const key = createHash("sha256").update(JSON.stringify(scope)).digest("hex")
  const file = path.join(directory, key)
  if (raw !== undefined) fs.writeFileSync(file, raw, { mode: 0o600 })
  const db = new Doubao({ app: { dataDir } })
  return { db, file, directory, key }
}

function resumePage({ current, busy = false, finished = true, replyId = "12345" } = {}) {
  const page = {
    current: current || "doubaowork://doubaowork-chat/chat/999",
    navigated: [],
    async eval(source) {
      if (source === STATE) return { url: this.current, signedIn: true, input: true }
      if (source === READ) return { sends: 1, reply: true, finished, busy, id: replyId }
      return "conversation not in the history list"
    },
    async call(method, params) {
      assert.equal(method, "Page.navigate")
      this.navigated.push(params.url)
      this.current = params.url
      return {}
    },
  }
  return page
}

test("an old bare-URL mapping resumes by id, across a scheme and trailing slash change", async (t) => {
  const scope = ["cloud", "DEMO-56"]
  const { db, file } = mappingFixture(t, scope, "chrome://doubaowork-chat/chat/12345")
  const page = resumePage()
  const id = await workConversation(db, scope, { resumeTimeoutMs: 400 }).resume(page)
  assert.equal(id, "12345")
  assert.deepEqual(page.navigated, ["chrome://doubaowork-chat/chat/12345"])
  // resume is read-only; the caller's record upgrades the mapping to JSON.
  await workConversation(db, scope, { resumeTimeoutMs: 400 }).record(page)
  const data = JSON.parse(fs.readFileSync(file, "utf8"))
  assert.equal(data.v, 2)
  assert.equal(data.conversationId, "12345")
})

test("record writes versioned JSON and the same work resumes from it", async (t) => {
  const scope = ["local", "DEMO-56", "multica"]
  const { db } = mappingFixture(t, scope)
  const conv = workConversation(db, scope, { resumeTimeoutMs: 400 })
  const recording = resumePage({ current: "chrome://doubaowork-chat/chat/555/" })
  await conv.record(recording)
  const page = resumePage({ current: "doubaowork://doubaowork-chat/chat/999", replyId: "555" })
  assert.equal(await conv.resume(page), "555")
  assert.deepEqual(page.navigated, ["chrome://doubaowork-chat/chat/555/"])
})

test("an unavailable conversation fails closed by default and only recreates when asked", async (t) => {
  const scope = ["cloud", "DEMO-56"]
  const { db } = mappingFixture(t, scope, JSON.stringify({ v: 2, conversationId: "12345", url: "chrome://doubaowork-chat/chat/12345" }))
  const page = resumePage({ finished: false, replyId: "" })
  await assert.rejects(workConversation(db, scope, { resumeTimeoutMs: 300 }).resume(page), {
    code: "doubao_resume_unavailable",
    message: /12345.*消息未回填/,
  })
  assert.equal(await workConversation(db, scope, { onResumeMissing: "recreate", resumeTimeoutMs: 300 }).resume(page), false)
})

test("a busy conversation is rejected before a second write", async (t) => {
  const scope = ["cloud", "DEMO-56"]
  const { db } = mappingFixture(t, scope, JSON.stringify({ v: 2, conversationId: "12345", url: "chrome://doubaowork-chat/chat/12345" }))
  const page = resumePage({ current: "chrome://doubaowork-chat/chat/12345", busy: true })
  await assert.rejects(workConversation(db, scope, { resumeTimeoutMs: 300 }).resume(page), {
    code: "doubao_resume_unavailable",
    message: /仍在运行/,
  })
  assert.deepEqual(page.navigated, [], "no navigation or send on a busy conversation")
})

// --- AC-5: a page without the NEW_TASK button ---

// blankState is a page on /chat with nothing sent and its editor up.
const blankState = { url: "chrome://doubaowork-chat/chat", signedIn: true, input: true, sends: 0 }

test("ensureFreshTask: a blank secondary page needs no NEW_TASK button", async () => {
  const calls = []
  const page = { eval: async (s) => { calls.push(s); if (s === STATE) return blankState; throw new Error("should not read " + String(s).slice(0, 20)) } }
  assert.equal(await ensureFreshTask(page, { isPrimary: false }), "")
  assert.deepEqual(calls, [STATE])
})

test("ensureFreshTask: the primary page presses the button and reports its failure without navigating", async () => {
  const navigations = []
  let failing = false
  const page = {
    async call(method, params) { navigations.push([method, params]) },
    async eval(s) { if (s === STATE) return { ...blankState, url: "chrome://doubaowork-chat/chat/1", sends: 1 }; if (s === NEW_TASK) return failing ? "no create_office_task_button" : ""; throw new Error("unexpected") },
  }
  assert.equal(await ensureFreshTask(page, { isPrimary: true }), "")
  failing = true
  assert.match(await ensureFreshTask(page, { isPrimary: true }), /create_office_task_button/)
  assert.equal(navigations.length, 0)
})

test("ensureFreshTask: a secondary page without the button is navigated to the blank chat and waited for", async () => {
  const navigations = []
  let ready = false
  const page = {
    async call(method, params) { navigations.push([method, params]); ready = true },
    async eval(s) {
      if (s === STATE) return ready ? blankState : { ...blankState, url: "chrome://doubaowork-chat/chat/7", sends: 1 }
      if (s === NEW_TASK) return "no create_office_task_button"
      throw new Error("unexpected")
    },
  }
  assert.equal(await ensureFreshTask(page, { isPrimary: false, pollMs: 1 }), "")
  assert.deepEqual(navigations, [["Page.navigate", { url: "chrome://doubaowork-chat/chat" }]])
})

test("ensureFreshTask: a secondary page that stays unreadable is doubao_ui", async () => {
  const page = {
    async call() {},
    async eval(s) { if (s === STATE) return { ...blankState, input: false }; if (s === NEW_TASK) return "no create_office_task_button"; throw new Error("unexpected") },
  }
  await assert.rejects(ensureFreshTask(page, { isPrimary: false, waitMs: 20, pollMs: 5 }), { code: "doubao_ui" })
})

test("AC-5: a resumed work on a pooled page starts no new task and releases the page with its conversation", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "work-conversation-"))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const { page, calls } = conversationPage(t)
  const released = []
  const handle = { page, lease: { targetId: "t2", isPrimary: false }, degraded: false, release: async (o) => { released.push(o.conversationId) } }
  const asked = []
  const db = new Doubao({ app: { dataDir }, poll: 1, concurrency: 2, pagePool: { acquire: async (o) => { asked.push(o); return handle } } })
  db.app.start = async () => 37055
  db.modelList = () => ({ auto: { label: "自动" } })
  db.stale = () => false
  assert.equal((await db.ask("first", { workScope: ["cloud", "DEMO-57"], poll: 1, sendTimeout: 500 })).text, "first")
  assert.deepEqual(calls, ["new", [expectRoute(1), "first"]])
  assert.deepEqual(released, ["1"], "the page is handed back with the conversation it shows")
  assert.equal(asked.length, 1)
  assert.equal(asked[0].workKey, workKeyOf(["cloud", "DEMO-57"]))
  assert.equal(asked[0].primaryOnly, false)
})

function expectRoute(n) { return `doubaowork://doubaowork-chat/chat/${n}` }

test("cloud: resumed turn accepts send when virtualized list shrinks sends count while busy is true", async (t) => {
  const scope = ["cloud", "DEMO-VIRT"]
  const { db } = mappingFixture(t, scope, JSON.stringify({
    v: 2,
    conversationId: "12345",
    url: "chrome://doubaowork-chat/chat/12345",
  }))
  let reads = 0
  let stops = 0
  const page = {
    async call() { throw new Error("unexpected cdp call") },
    async eval(source) {
      if (source === STATE) return { url: "chrome://doubaowork-chat/chat/12345", signedIn: true, input: true }
      if (source === READ) return { sends: 4, reply: true, finished: true, busy: false, id: "msg-4" }
      if (source === pickModel("自动")) return ""
      if (source === fill("third")) return 5
      if (source === SEND_COUNT) return 4
      if (source === SEND) return true
      if (source === readAfter("msg-4")) {
        reads += 1
        return reads < 3
          ? { sends: 3, busy: true, reply: false, finished: false, text: "" }
          : { sends: 3, busy: false, reply: true, finished: true, id: "msg-5", text: "ok-virt", reason: "succeed" }
      }
      throw new Error("unexpected page expression")
    },
  }
  db.connect = async () => page
  db.modelList = () => ({ auto: { label: "自动" } })
  db.stale = () => false
  const out = await db.ask("third", { workScope: scope, poll: 5, sendTimeout: 300 })
  assert.equal(out.text, "ok-virt")
  assert.equal(stops, 0)
})

test("cloud: no fixed total cap; a long progressing turn ignores legacy total and finishes", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "work-conversation-"))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  let reads = 0
  const page = {
    async call() {},
    async eval(source) {
      if (source === STATE) return { url: "chrome://doubaowork-chat/chat/1", signedIn: true, input: true }
      if (source === NEW_TASK) return ""
      if (source === CLOUD) return ""
      if (source === pickModel("自动")) return ""
      if (source === READ_AUTH) return { uiPermit: "auto", storedPermit: "auto" }
      if (source === PERMIT(PERMIT_LABELS.auto)) return { ok: true }
      if (source === fill("long")) return 4
      if (source === SEND_COUNT) return 0
      if (source === SEND) return true
      if (source === READ_CONFIRM) return null
      if (source === READ) {
        reads += 1
        return reads < 4
          ? { sends: 1, reply: true, finished: false, busy: true, text: `step ${reads}` }
          : { sends: 1, reply: true, finished: true, busy: false, text: "long done", reason: "succeed" }
      }
      throw new Error("unexpected page expression")
    },
  }
  const db = new Doubao({ app: { dataDir }, poll: 5, total: 1 })
  db.connect = async () => page
  db.modelList = () => ({ auto: { label: "自动" } })
  db.stale = () => false
  const out = await db.ask("long", { poll: 5, total: 1, sendTimeout: 300 })
  assert.equal(out.text, "long done")
})

test("cloud: idle watchdog still aborts a stalled reply", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "work-conversation-"))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const page = {
    async call() {},
    async eval(source) {
      if (source === STATE) return { url: "chrome://doubaowork-chat/chat/1", signedIn: true, input: true }
      if (source === NEW_TASK) return ""
      if (source === CLOUD) return ""
      if (source === pickModel("自动")) return ""
      if (source === READ_AUTH) return { uiPermit: "auto", storedPermit: "auto" }
      if (source === PERMIT(PERMIT_LABELS.auto)) return { ok: true }
      if (source === fill("stall")) return 5
      if (source === SEND_COUNT) return 0
      if (source === SEND) return true
      if (source === READ_CONFIRM) return null
      if (source === READ) return { sends: 1, reply: true, finished: false, busy: false, text: "partial" }
      throw new Error("unexpected page expression")
    },
  }
  const db = new Doubao({ app: { dataDir }, poll: 5, idle: 40 })
  db.connect = async () => page
  db.modelList = () => ({ auto: { label: "自动" } })
  db.stale = () => false
  await assert.rejects(db.ask("stall", { poll: 5, sendTimeout: 300 }), {
    code: "doubao_timeout",
    message: /回复停了/,
  })
})

test("readAfter falls back to numeric BigInt comparison when previous message is virtualized out of DOM", () => {
  const expr = readAfter("1000")
  const runWithReplies = (ids) => {
    const elements = ids.map((id) => ({
      __reactFiber$test: {
        memoizedProps: {
          message: {
            message_id: id,
            content_blocks_v2: [{ block_type: 10000, content: { text_block: { text: `m${id}` } } }],
            ext: { is_finish: "1" },
          },
        },
      },
    }))
    const fakeDocument = {
      querySelector: () => null,
      querySelectorAll: (sel) => {
        if (sel === "[data-testid=send_message]") return [{}, {}, {}]
        if (sel === "[data-testid=receive_message]") return elements
        return []
      },
    }
    const fn = new Function("document", `return (${expr})`)
    return fn(fakeDocument)
  }
  // When "1000" is scrolled out of DOM, only numeric IDs > 1000 are kept.
  return Promise.all([
    runWithReplies(["999", "1001"]).then((res) => {
      assert.equal(res.reply, true)
      assert.equal(res.id, "1001")
      assert.equal(res.text, "m1001")
    }),
    runWithReplies(["998", "999"]).then((res) => {
      assert.equal(res.reply, false)
    }),
  ])
})

function fakeStopDom({ breakButtons = [], stopButtons = [], styles = new WeakMap() } = {}) {
  const clicked = []
  const makeEl = (spec = {}) => {
    const events = []
    const el = {
      isConnected: spec.isConnected ?? true,
      hidden: spec.hidden ?? false,
      parentElement: spec.parentElement ?? null,
      className: spec.className ?? "",
      innerText: spec.innerText ?? "",
      getAttribute(k) {
        if (k === "class") return spec.className ?? ""
        if (k === "aria-hidden") return spec.ariaHidden ?? null
        return null
      },
      getClientRects() {
        return spec.rects ?? [{}]
      },
      dispatchEvent(ev) {
        events.push(ev.type)
        if (ev.type === "click") clicked.push(spec.label || spec.className || "button")
      },
      _events: events,
    }
    if (spec.style) styles.set(el, spec.style)
    if (spec.parentStyle && spec.parentElement) styles.set(spec.parentElement, spec.parentStyle)
    return el
  }
  const brks = breakButtons.map(makeEl)
  const stops = stopButtons.map(makeEl)
  const document = {
    querySelector: (sel) => {
      if (sel === "[data-testid=stop_generate]") return stops[0] ?? null
      return null
    },
    querySelectorAll: (sel) => {
      if (sel === "[data-testid=chat_input_local_break_button]") return brks
      if (sel === "[data-testid=stop_generate]") return stops
      return []
    },
  }
  const window = {
    getComputedStyle: (el) => styles.get(el) ?? { display: "flex", visibility: "visible", opacity: "1" },
  }
  class FakeMouseEvent {
    constructor(type) { this.type = type }
  }
  return { document, window, MouseEvent: FakeMouseEvent, clicked }
}

test("READ uses real whitespace regex and detects hidden stop/break controls accurately", async () => {
  assert.equal(/\.split\(\/s\+\/\)/.test(READ), false, "READ must not unescape \\s+ to /s+/")
  assert.match(READ, /\.split\(\/\\s\+\/\)/, "READ must split classes on whitespace")

  const evalRead = async (dom) => {
    const fn = new Function("document", "window", `return (${READ})`)
    return fn(dom.document, dom.window)
  }

  // Directly reproduces the production bug: "!hidden" alongside other Tailwind classes containing "s"
  assert.equal(
    (await evalRead(fakeStopDom({ breakButtons: [{ className: "flex items-center justify-center !hidden" }] }))).busy,
    false,
  )
  // stop_generate hidden via !hidden, computed display:none, empty rects, or hidden ancestor
  assert.equal(
    (await evalRead(fakeStopDom({ stopButtons: [{ className: "btn !hidden" }] }))).busy,
    false,
  )
  assert.equal(
    (await evalRead(fakeStopDom({ stopButtons: [{ className: "btn", style: { display: "none", visibility: "visible", opacity: "1" } }] }))).busy,
    false,
  )
  assert.equal(
    (await evalRead(fakeStopDom({ stopButtons: [{ className: "btn", rects: [] }] }))).busy,
    false,
  )
  assert.equal(
    (await evalRead(fakeStopDom({
      stopButtons: [{
        className: "btn",
        parentElement: {
          hidden: false,
          getAttribute: (k) => (k === "class" ? "wrapper !hidden" : null),
          parentElement: null,
        },
      }],
    }))).busy,
    false,
  )
  assert.equal(
    (await evalRead(fakeStopDom({
      stopButtons: [{
        className: "btn",
        parentElement: {
          hidden: false,
          getAttribute: () => null,
          parentElement: null,
        },
        parentStyle: { display: "none", visibility: "visible", opacity: "1" },
      }],
    }))).busy,
    false,
  )

  // Visible break/stop controls (including responsive "hidden sm:flex" with computed display:flex) report busy
  assert.equal(
    (await evalRead(fakeStopDom({ breakButtons: [{ className: "hidden sm:flex items-center", style: { display: "flex", visibility: "visible", opacity: "1" } }] }))).busy,
    true,
  )
  assert.equal(
    (await evalRead(fakeStopDom({ stopButtons: [{ className: "btn flex", style: { display: "flex", visibility: "visible", opacity: "1" } }] }))).busy,
    true,
  )
})

test("STOP ignores hidden break/stop buttons and clicks a visible one", async () => {
  const evalStop = async (dom) => {
    const fn = new Function("document", "window", "MouseEvent", `return (${STOP})`)
    return fn(dom.document, dom.window, dom.MouseEvent)
  }

  const hiddenDom = fakeStopDom({
    breakButtons: [{ label: "hidden-brk", className: "flex items-center !hidden" }],
    stopButtons: [{ label: "hidden-stop", className: "btn !hidden" }],
  })
  assert.equal(await evalStop(hiddenDom), "no stop button")
  assert.deepEqual(hiddenDom.clicked, [])

  const visibleDom = fakeStopDom({
    breakButtons: [{ label: "hidden-brk", className: "flex items-center !hidden" }],
    stopButtons: [{ label: "visible-stop", className: "btn flex", style: { display: "flex", visibility: "visible", opacity: "1" } }],
  })
  assert.equal(await evalStop(visibleDom), "")
  assert.deepEqual(visibleDom.clicked, ["visible-stop"])
})

test("workConversation.resume recovers from transient busy flicker and still rejects persistent busy", async (t) => {
  const scope = ["cloud", "DEMO-GRACE"]
  const { db } = mappingFixture(t, scope, JSON.stringify({
    v: 2,
    conversationId: "12345",
    url: "chrome://doubaowork-chat/chat/12345",
  }))

  let polls = 0
  const flickerPage = {
    current: "chrome://doubaowork-chat/chat/12345",
    navigated: [],
    async eval(source) {
      if (source === STATE) return { url: this.current, signedIn: true, input: true }
      if (source === READ) {
        polls += 1
        return polls <= 2
          ? { sends: 1, reply: true, finished: false, busy: true, id: "msg-1" }
          : { sends: 1, reply: true, finished: true, busy: false, id: "msg-1" }
      }
      return "conversation not in the history list"
    },
    async call(method, params) {
      this.navigated.push([method, params])
      return {}
    },
  }
  assert.equal(await workConversation(db, scope, { resumeTimeoutMs: 3000 }).resume(flickerPage), "msg-1")
  assert.equal(polls, 3)
  assert.deepEqual(flickerPage.navigated, [])

  const stuckPage = resumePage({ current: "chrome://doubaowork-chat/chat/12345", busy: true, finished: false, replyId: "msg-1" })
  await assert.rejects(workConversation(db, scope, { resumeTimeoutMs: 1200 }).resume(stuckPage), {
    code: "doubao_resume_unavailable",
    message: /仍在运行/,
  })
  assert.deepEqual(stuckPage.navigated, [])
})

test("workConversation.resume waits up to busyWaitMs for a finishing turn", async (t) => {
  const scope = ["cloud", "DEMO-BUSY-WAIT"]
  const { db } = mappingFixture(t, scope, JSON.stringify({
    v: 2,
    conversationId: "12345",
    url: "chrome://doubaowork-chat/chat/12345",
  }))

  let polls = 0
  const page = {
    current: "chrome://doubaowork-chat/chat/12345",
    async eval(source) {
      if (source === STATE) return { url: this.current, signedIn: true, input: true }
      if (source === READ) {
        polls += 1
        return polls <= 4
          ? { sends: 1, reply: true, finished: false, busy: true, id: "msg-9" }
          : { sends: 1, reply: true, finished: true, busy: false, id: "msg-9" }
      }
      return "conversation not in the history list"
    },
    async call() { return {} },
  }
  assert.equal(await workConversation(db, scope, { resumeTimeoutMs: 400, busyWaitMs: 3000 }).resume(page), "msg-9")
  assert.ok(polls >= 5)
})

test("workConversation.resume reports busy instead of missing when a poll overshoots deadline", async (t) => {
  const scope = ["cloud", "DEMO-BUSY-OVERSHOOT"]
  const { db } = mappingFixture(t, scope, JSON.stringify({
    v: 2,
    conversationId: "12345",
    url: "chrome://doubaowork-chat/chat/12345",
  }))

  const slowBusyPage = {
    current: "chrome://doubaowork-chat/chat/12345",
    async eval(source) {
      if (source === STATE) return { url: this.current, signedIn: true, input: true }
      if (source === READ) {
        await new Promise((r) => setTimeout(r, 80))
        return { sends: 1, reply: true, finished: false, busy: true, id: "msg-1" }
      }
      return "conversation not in the history list"
    },
    async call() { return {} },
  }
  await assert.rejects(
    workConversation(db, scope, { onResumeMissing: "recreate", resumeTimeoutMs: 50 }).resume(slowBusyPage),
    { code: "doubao_resume_unavailable", message: /仍在运行/ },
  )
})

test("resolveModel passes leased page into discover without calling db.connect", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "doubao-leased-discover-"))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const leasedPage = { id: "leased-tab", async eval() { return null } }
  let seenPage = null
  let connectCalled = false
  const db = new Doubao({ app: { dataDir } })
  db.connect = async () => { connectCalled = true; throw new Error("must not call db.connect") }
  db.modelList = () => ({})
  db.discover = async ({ page, inTask }) => {
    seenPage = page
    assert.equal(inTask, true)
    db.modelList = () => ({ "glm-5.4": { label: "GLM 5.4" } })
    db.liveVerified = true
  }
  const { resolveModel } = await import("../src/doubao.mjs")
  const m = await resolveModel(db, "", { inTask: true, page: leasedPage })
  assert.equal(m.label, "GLM 5.4")
  assert.equal(seenPage, leasedPage)
  assert.equal(connectCalled, false)
})

test("Doubao#borrow forwards stored conversationId to page pool acquire", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "doubao-borrow-conv-"))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const scope = ["cloud", "DEMO-WARM"]
  const mapDir = path.join(dataDir, "work-conversations")
  fs.mkdirSync(mapDir, { recursive: true })
  const key = createHash("sha256").update(JSON.stringify(scope)).digest("hex")
  fs.writeFileSync(path.join(mapDir, key), JSON.stringify({
    v: 2,
    conversationId: "987654",
    url: "chrome://doubaowork-chat/chat/987654",
  }))
  const db = new Doubao({ app: { dataDir, start: async () => 37055 } })
  Object.defineProperty(db, "parallel", { value: true })
  Object.defineProperty(db, "concurrency", { value: 2 })
  let captured = null
  db.pool = {
    async acquire(opts) {
      captured = opts
      return { page: {}, lease: { targetId: "t1", isPrimary: true }, degraded: false, release: async () => {} }
    },
  }
  const borrowed = await db.borrow(undefined, { workScope: scope })
  assert.equal(captured.conversationId, "987654")
  assert.equal(captured.workKey, workKeyOf(scope))
  await borrowed.release()
})


