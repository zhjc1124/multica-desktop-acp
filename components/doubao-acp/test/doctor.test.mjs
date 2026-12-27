// doctor 的页面步骤：同一场景下 doctor.model-list 判失败，discover 降级读菜单。
// 冷启动的窗口（MENU 30s / LIST 45s / 就绪 30s）在用例里注入成毫秒级。
import test from "node:test"
import assert from "node:assert/strict"
import { STATE, LIST, MENU, NEW_TASK, OWN_QUERY, Doubao, LIST_TIMEOUT_MS, MENU_WINDOW_MS } from "../src/doubao.mjs"
import { doctorState, doctorModelMenu, doctorModelList, doctorExitCode } from "../src/doctor.mjs"

const listConf = (names) => ({
  status: 200,
  code: 0,
  conf: { mode_list: { item_list: [{ mode_id: "3", model_list: { item_list: names.map((name, i) => ({ name, model_item_key: String(i + 1) })) } }] } },
})

// A page whose brief_list answers `listReply` (a thrown Error models the
// timeout), whose menu answers `menuBatches` in turn (the last entry repeats),
// and whose STATE answers `states` in turn.
function page({ states = [{ signedIn: true, input: true }], menuBatches = [{ rows: [] }], listReply = new Error("Runtime.evaluate: CDP 调用超时（> 60s）"), own = true } = {}) {
  const seen = []
  const evalTimeouts = []
  let reads = 0
  let menus = 0
  return {
    seen,
    evalTimeouts,
    async eval(source, opts = {}) {
      evalTimeouts.push(opts.timeoutMs)
      if (source === STATE) return states[Math.min(reads++, states.length - 1)]
      if (source === OWN_QUERY) { seen.push("own"); return own }
      if (source === LIST) {
        seen.push("list")
        if (listReply instanceof Error) throw listReply
        return listReply
      }
      if (source === NEW_TASK) { seen.push("new"); return "" }
      if (source === MENU) {
        seen.push("menu")
        return menuBatches[Math.min(menus++, menuBatches.length - 1)]
      }
      throw new Error("unexpected page expression")
    },
  }
}

const SHORT = { windowMs: 40, attemptMs: 15, gapMs: 5 }

test("the cold-start windows are the contract's", () => {
  assert.equal(LIST_TIMEOUT_MS, 45000)
  assert.equal(MENU_WINDOW_MS, 30000)
})

test("doctor.model-list fails its step when both brief_list reads time out", async () => {
  const p = page()
  await assert.rejects(doctorModelList({ ownQuery: async () => true }, p, { signal: AbortSignal.timeout(1000) }), {
    code: "doubao_ui",
    message: /brief_list fetch timeout/,
  })
  assert.equal(p.seen.filter((step) => step === "list").length, 2)
  // it never falls back to the menu: that is discover's job, not the check's
  assert.equal(p.seen.includes("menu"), false)
})

test("doctor.model-list reports the model count when the list reads", async () => {
  const p = page({ listReply: listConf(["轻快", "GLM 5.4"]) })
  assert.deepEqual(await doctorModelList({ ownQuery: async () => true }, p, { signal: AbortSignal.timeout(1000) }), { models: 2 })
  assert.equal(p.seen.filter((step) => step === "list").length, 1)
})

test("doctor.model-list says the page never made a call of its own", async () => {
  const p = page({ own: false, listReply: listConf(["GLM 5.4"]) })
  const read = await doctorModelList({ ownQuery: async () => false }, p, { signal: AbortSignal.timeout(1000) })
  assert.deepEqual(read, { models: 1, ownQuery: false })
})

test("doctor.model-menu reopens a cold menu and returns the rows it finds", async () => {
  const p = page({ menuBatches: [{ error: "no model menu", rows: [] }, { rows: [] }, { rows: [{ label: "轻快" }, { label: "GLM 5.4" }] }] })
  assert.deepEqual(await doctorModelMenu(p, SHORT), { rows: 2, labels: ["轻快", "GLM 5.4"] })
  assert.equal(p.seen.filter((step) => step === "menu").length, 3)
})

test("doctor.model-menu fails when the window is spent on zero rows", async () => {
  const p = page({ menuBatches: [{ rows: [] }] })
  await assert.rejects(doctorModelMenu(p, SHORT), { code: "doubao_ui", message: /0 行/ })
  assert.ok(p.seen.filter((step) => step === "menu").length >= 2)
})

test("doctor.model-menu reports a menu that never opened", async () => {
  const p = page({ menuBatches: [{ error: "no model menu", rows: [] }] })
  await assert.rejects(doctorModelMenu(p, SHORT), { code: "doubao_ui", message: /no model menu/ })
})

test("each menu evaluation is bounded by what is left of the window", async () => {
  const p = page({ menuBatches: [{ rows: [] }] })
  await doctorModelMenu(p, { windowMs: 60, attemptMs: 5000, gapMs: 5 }).catch(() => {})
  assert.ok(p.evalTimeouts.length >= 1)
  assert.ok(p.evalTimeouts.every((ms) => ms != null && ms <= 60), `timeouts: ${p.evalTimeouts}`)
})

test("doctor.state says which half of a cold page is missing", async () => {
  await assert.rejects(doctorState(page({ states: [{ signedIn: false, input: false }] }), { timeoutMs: 5, pollMs: 1 }), { code: "doubao_signed_out" })
  await assert.rejects(doctorState(page({ states: [{ signedIn: true, input: false }] }), { timeoutMs: 5, pollMs: 1 }), { code: "doubao_ui", message: /输入框/ })
  assert.deepEqual(await doctorState(page()), { signedIn: true, account: undefined, url: undefined })
})

test("doctor.state recovers when the page becomes ready inside the window", async () => {
  const p = page({ states: [{ signedIn: true, input: false }, { signedIn: true, input: false }, { signedIn: true, input: true, name: "acc" }] })
  assert.deepEqual(await doctorState(p, { timeoutMs: 200, pollMs: 1 }), { signedIn: true, account: "acc", url: undefined })
})

test("the state evaluation never falls back to the 60s CDP default", async () => {
  const p = page({ states: [{ signedIn: false, input: false }] })
  await doctorState(p, { timeoutMs: 20, pollMs: 1 }).catch(() => {})
  assert.ok(p.evalTimeouts.length >= 1)
  assert.ok(p.evalTimeouts.every((ms) => ms != null && ms <= 20), `timeouts: ${p.evalTimeouts}`)
})

test("doctor exits 1 when any step failed", () => {
  assert.equal(doctorExitCode([{ ok: true }, { ok: true }]), 0)
  assert.equal(doctorExitCode([{ ok: true }, { ok: false }]), 1)
})

// The same two-timeout page, read by discover: it degrades to the menu.
test("discover degrades to the menu for the same two-timeout page", async () => {
  const p = page({ menuBatches: [{ rows: [{ label: "轻快" }, { label: "GLM 5.4" }] }] })
  const db = new Doubao({ app: { dataDir: undefined } })
  db.connect = async () => p
  const table = await db.discover({})
  assert.deepEqual(Object.keys(table).sort(), ["glm-5.4", "quick"])
  assert.equal(db.liveVerified, true)
})