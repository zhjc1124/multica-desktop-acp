// DOM scripts of the adapter against 147.0.7727.149's structure: the model
// menu's 20 aria-haspopup rows, the 推理强度 submenu nested under the picked
// model, the config-action-toolbar mode button, and the composer's late 项目
// button. Each fixture is a tiny DOM the page scripts run against in a vm.
import test from "node:test"
import assert from "node:assert/strict"
import vm from "node:vm"
import { MENU, pickModel, EFFORT, MODE_SWITCH, READ, readModelMenu } from "../src/doubao.mjs"
import { ATTACH_PROJECT } from "../src/local-project.mjs"

class Element {
  constructor(attributes = {}, innerText = "", children = []) {
    Object.assign(this, { attributes, innerText, children, clicks: 0, isConnected: true })
    this.body = this
  }
  getAttribute(name) { return this.attributes[name] ?? null }
  getClientRects() { return this.hidden ? [] : [{}] }
  dispatchEvent(event) { if (event.type === "click") { this.clicks += 1; this.onClick?.(event) } return true }
  contains(node) { return node === this || this.children.some((child) => child.contains?.(node)) }
  matches(selector) { return String(selector).split(",").some((part) => matchOne(this, part.trim())) }
  querySelectorAll(selector) {
    const text = String(selector).trim()
    if (text.includes(",")) {
      const out = text.split(",").flatMap((part) => this.querySelectorAll(part.trim()))
      return [...new Set(out)]
    }
    const parts = text.split(/\s+/).filter(Boolean)
    if (parts.length > 1) {
      const [head, ...tail] = parts
      const roots = []
      const walk = (node) => { for (const child of node.children) { if (child.matches(head)) roots.push(child); walk(child) } }
      walk(this)
      const out = roots.flatMap((root) => root.querySelectorAll(tail.join(" ")))
      return [...new Set(out)]
    }
    const out = []
    const walk = (node) => { for (const child of node.children) { if (child.matches(selector)) out.push(child); walk(child) } }
    walk(this)
    return out
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null }
  getElementById(id) {
    let hit = null
    const walk = (node) => { for (const child of node.children) { if (child.getAttribute("id") === id) hit = child; walk(child) } }
    walk(this)
    return hit
  }
}

function matchOne(el, selector) {
  if (selector === "button") return el.attributes.tag === "button"
  if (selector === "[role=button]") return el.attributes.role === "button"
  const eq = /^\[([\w-]+)=["']?([^"'\]]*)["']?\]$/.exec(selector)
  if (eq) return el.getAttribute(eq[1]) === eq[2]
  const has = /^\[([\w-]+)\*=["']?([^"'\]]*)["']?\]$/.exec(selector)
  if (has) return String(el.getAttribute(has[1]) ?? "").includes(has[2])
  return false
}

const el = (attributes, innerText = "", children = []) => new Element(attributes, innerText, children)
const button = (text, extra = {}) => el({ tag: "button", ...extra }, text)
const item = (text, extra = {}) => el({ role: "menuitem", ...extra }, text)
const menu = (children, extra = {}) => el({ role: "menu", ...extra }, "", children)

// fixture builds a document and a vm context. `late` may add children on the
// n-th wait() the page script takes, to model a control that renders late.
function fixture(children, { late } = {}) {
  const document = el({}, "", children)
  let waits = 0
  const context = vm.createContext({
    document,
    window: {},
    setTimeout: (done) => { waits += 1; late?.(document, waits); done() },
    MouseEvent: class { constructor(type) { this.type = type } },
    KeyboardEvent: class { constructor(type, init = {}) { Object.assign(this, { type }, init) } },
    PointerEvent: class { constructor(type, init = {}) { Object.assign(this, { type }, init) } },
  })
  return { document, async run(source) { return JSON.parse(JSON.stringify(await vm.runInContext(source, context))) } }
}

// modelMenu builds the 147 model menu: 20 rows that all open a 推理强度
// submenu, plus the standalone row an older client had.
function modelMenu(labels, { withEffortRow = false } = {}) {
  const button = el({ "data-testid": "chat_input_action_model" }, "GLM 5.4\n高")
  const rows = labels.map((label) => item(label, { "aria-haspopup": "menu" }))
  const children = [button, menu([...rows, ...(withEffortRow ? [item("推理强度\n高", { "aria-haspopup": "menu" })] : [])])]
  return { button, rows, children }
}

test("MENU reads every model row even though each opens a submenu, and drops 推理强度", async () => {
  const labels = ["轻快", "均衡", "深入", "豆包 2.1 Lite", "GLM 5.4", "Kimi K3.1 Pro 高速"]
  const { children } = modelMenu(labels, { withEffortRow: true })
  const ui = fixture(children)
  const read = await ui.run(MENU)
  assert.deepEqual(read.rows.map((r) => r.label), labels)
  assert.equal(read.rows.length, 6)
})

// readModelMenu drives MENU over a window: a client that has only just
// started has no menu yet, and a menu left open at zero rows must be closed
// and reopened rather than waited on.
test("readModelMenu reopens a cold menu until it has rows", async () => {
  const button = el({ "data-testid": "chat_input_action_model" }, "GLM 5.4")
  const ui = fixture([button])
  const timeouts = []
  let opens = 0
  button.onClick = () => {
    opens += 1
    if (opens === 3) ui.document.children.push(menu([item("GLM 5.4"), item("均衡")]))
  }
  const page = { eval: (source, opts) => { timeouts.push(opts?.timeoutMs); return ui.run(source) } }
  const read = await readModelMenu(page, { windowMs: 200, attemptMs: 20, gapMs: 5 })
  assert.deepEqual(read.rows.map((r) => r.label), ["GLM 5.4", "均衡"])
  assert.equal(opens, 3)
  assert.ok(timeouts.every((ms) => ms != null && ms <= 200), `timeouts: ${timeouts}`)
})

test("readModelMenu reports the last failure when the window is spent", async () => {
  const button = el({ "data-testid": "chat_input_action_model" }, "GLM 5.4")
  const ui = fixture([button])
  const timeouts = []
  const page = { eval: (source, opts) => { timeouts.push(opts?.timeoutMs); return ui.run(source) } }
  const started = Date.now()
  const read = await readModelMenu(page, { windowMs: 40, attemptMs: 10, gapMs: 5 })
  assert.deepEqual(read.rows, [])
  assert.equal(read.error, "no model menu")
  assert.ok(Date.now() - started < 1000)
  assert.ok(timeouts.every((ms) => ms != null && ms <= 40), `timeouts: ${timeouts}`)
})

test("readModelMenu stops early when the menu never opens", async () => {
  const ui = fixture([])
  const page = { eval: (source, opts) => ui.run(source) }
  const read = await readModelMenu(page, { windowMs: 20, attemptMs: 5, gapMs: 5 })
  assert.equal(read.error, "no model button")
})

test("pickModel picks a row that is a submenu trigger", async () => {
  const { button, rows, children } = modelMenu(["均衡", "GLM 5.4"])
  rows[0].onClick = () => { button.innerText = "均衡" }
  const ui = fixture(children)
  assert.equal(await ui.run(pickModel("均衡")), "")
  assert.equal(button.innerText, "均衡")
  assert.equal(rows[0].clicks, 1)
  assert.equal(rows[1].clicks, 0)
})

test("pickModel says so when the menu has no such model", async () => {
  const { children } = modelMenu(["均衡"])
  const ui = fixture(children)
  assert.match(await ui.run(pickModel("Kimi K3.1 Pro")), /no Kimi K3\.1 Pro in the model menu/)
})

test("EFFORT opens the picked model's 推理强度 submenu and picks the level", async () => {
  const button = el({ "data-testid": "chat_input_action_model" }, "GLM 5.4\n高")
  const modelRow = item("GLM 5.4\n高", { "aria-haspopup": "menu", "aria-controls": "sub-effort" })
  const effortRow = item("推理强度\n高", { "aria-haspopup": "menu", "aria-controls": "sub-levels" })
  const levels = ["低", "高", "最高"].map((name) => {
    const level = item(name)
    level.onClick = () => { button.innerText = `GLM 5.4\n${name}` }
    return level
  })
  const ui = fixture([
    button,
    menu([modelRow]),
    menu([effortRow], { id: "sub-effort" }),
    menu(levels, { id: "sub-levels" }),
  ])
  assert.equal(await ui.run(EFFORT("低")), "")
  assert.equal(button.innerText, "GLM 5.4\n低")
  assert.equal(levels[0].clicks, 1)
})

test("EFFORT still reads the standalone 推理强度 row of an older client", async () => {
  const button = el({ "data-testid": "chat_input_action_model" }, "自动\n中")
  const effortRow = item("推理强度\n中", { "aria-haspopup": "menu", "aria-controls": "sub-levels" })
  const level = item("高")
  level.onClick = () => { button.innerText = "自动\n高" }
  const ui = fixture([button, menu([effortRow]), menu([level], { id: "sub-levels" })])
  assert.equal(await ui.run(EFFORT("高")), "")
  assert.equal(button.innerText, "自动\n高")
})

test("EFFORT reports a level the model doesn't offer", async () => {
  const button = el({ "data-testid": "chat_input_action_model" }, "GLM 5.4\n高")
  const modelRow = item("GLM 5.4\n高", { "aria-haspopup": "menu", "aria-controls": "sub-effort" })
  const effortRow = item("推理强度\n高", { "aria-haspopup": "menu", "aria-controls": "sub-levels" })
  const ui = fixture([button, menu([modelRow]), menu([effortRow], { id: "sub-effort" }), menu([item("低"), item("高")], { id: "sub-levels" })])
  assert.match(await ui.run(EFFORT("最高")), /no 最高 under 推理强度/)
})

function toolbarFixture(modeText, extra = []) {
  const mode = button(modeText, { "aria-label": modeText })
  const bar = el({ "data-testid": "config-action-toolbar" }, "", [mode, button("项目", { "aria-label": "项目" }), ...extra])
  const cloud = item("在云端运行")
  const local = item("在本地电脑运行")
  cloud.onClick = () => { mode.innerText = "云端运行"; mode.attributes["aria-label"] = "云端运行" }
  local.onClick = () => { mode.innerText = "本地运行"; mode.attributes["aria-label"] = "本地运行" }
  return { mode, bar, menu: menu([cloud, local]), cloud, local }
}

test("MODE_SWITCH drives the config-action-toolbar button of 147.0.7727.149", async () => {
  const f = toolbarFixture("云端运行")
  const ui = fixture([f.bar, f.menu])
  assert.equal(await ui.run(MODE_SWITCH("本地电脑")), "")
  assert.equal(f.mode.innerText, "本地运行")
  assert.equal(f.local.clicks, 1)
  // already there: nothing is pressed again
  assert.equal(await ui.run(MODE_SWITCH("本地电脑")), "")
  assert.equal(f.local.clicks, 1)
  assert.equal(await ui.run(MODE_SWITCH("云电脑")), "")
  assert.equal(f.mode.innerText, "云端运行")
})

test("MODE_SWITCH keeps the old chat_input_action_mode button", async () => {
  const old = button("云电脑", { "data-testid": "chat_input_action_mode" })
  const local = item("本地电脑")
  local.onClick = () => { old.innerText = "本地电脑" }
  const ui = fixture([old, menu([item("云电脑"), local])])
  assert.equal(await ui.run(MODE_SWITCH("本地电脑")), "")
  assert.equal(old.innerText, "本地电脑")
})

test("MODE_SWITCH reports a missing and an ambiguous mode button", async () => {
  const empty = fixture([el({ "data-testid": "chat_input" }, "", [button("项目")])])
  assert.equal(await empty.run(MODE_SWITCH("云电脑")), "no mode button")
  const one = toolbarFixture("云端运行")
  const twin = button("云端运行", { "aria-label": "云端运行" })
  const ui = fixture([el({ "data-testid": "config-action-toolbar" }, "", [one.mode, twin]), one.menu])
  assert.equal(await ui.run(MODE_SWITCH("本地电脑")), "ambiguous mode button")
})

test("READ reports the mode from either structure", async () => {
  const old = button("云电脑", { "data-testid": "chat_input_action_mode" })
  assert.equal((await fixture([old]).run(READ)).mode, "云电脑")
  const f = toolbarFixture("本地运行")
  assert.equal((await fixture([f.bar]).run(READ)).mode, "本地运行")
})

test("ATTACH_PROJECT waits for the composer's late 项目 button", async () => {
  const project = button("项目", { "aria-label": "项目" })
  const target = item("multica")
  target.onClick = () => { project.innerText = "multica" }
  const bar = el({ "data-testid": "config-action-toolbar" }, "", [button("本地运行", { "aria-label": "本地运行" })])
  const box = el({ "data-testid": "chat_input" }, "", [bar])
  const ui = fixture([box, menu([target])], {
    late: (document, waits) => { if (waits === 2) bar.children.push(project) },
  })
  assert.equal(await ui.run(ATTACH_PROJECT("multica")), "")
  assert.equal(target.clicks, 1)
})

test("ATTACH_PROJECT reports a composer without the button and a missing project", async () => {
  const box = el({ "data-testid": "chat_input" }, "", [el({ "data-testid": "config-action-toolbar" }, "", [button("本地运行")])])
  assert.equal(await fixture([box]).run(ATTACH_PROJECT("multica")), "no 项目 button in composer")
  const project = button("项目", { "aria-label": "项目" })
  const box2 = el({ "data-testid": "chat_input" }, "", [project])
  const why = await fixture([box2, menu([item("other")])]).run(ATTACH_PROJECT("multica"))
  assert.equal(why, "no project multica（可选：other）")
})

test("MODE_SWITCH waits for toolbar mode button to leave aria-disabled", async () => {
  const already = toolbarFixture("本地运行")
  already.mode.attributes["aria-disabled"] = "true"
  const uiAlready = fixture([already.bar, already.menu], {
    late: (document, waits) => { if (waits === 3) already.mode.attributes["aria-disabled"] = "" },
  })
  assert.equal(await uiAlready.run(MODE_SWITCH("本地电脑")), "")
  assert.equal(already.local.clicks, 0)

  const switching = toolbarFixture("云端运行")
  switching.mode.attributes["aria-disabled"] = "true"
  const uiSwitch = fixture([switching.bar, switching.menu], {
    late: (document, waits) => { if (waits === 3) switching.mode.attributes["aria-disabled"] = "" },
  })
  assert.equal(await uiSwitch.run(MODE_SWITCH("本地电脑")), "")
  assert.equal(switching.mode.innerText, "本地运行")
  assert.equal(switching.local.clicks, 1)
})

test("ATTACH_PROJECT waits for 项目 button to leave aria-disabled", async () => {
  const project = button("项目", { "aria-label": "项目", "aria-disabled": "true" })
  const target = item("multica")
  target.onClick = () => { project.innerText = "multica" }
  const bar = el({ "data-testid": "config-action-toolbar" }, "", [button("本地运行", { "aria-label": "本地运行" }), project])
  const box = el({ "data-testid": "chat_input" }, "", [bar])
  const ui = fixture([box, menu([target])], {
    late: (document, waits) => { if (waits === 3) project.attributes["aria-disabled"] = "" },
  })
  assert.equal(await ui.run(ATTACH_PROJECT("multica")), "")
  assert.equal(target.clicks, 1)
})

test("pickModel waits for late chat_input_action_model button", async () => {
  const { button: modelBtn, rows, children } = modelMenu(["均衡", "GLM 5.4"])
  rows[0].onClick = () => { modelBtn.innerText = "均衡" }
  const ui = fixture(children.slice(1), {
    late: (document, waits) => { if (waits === 3) document.children.unshift(modelBtn) },
  })
  assert.equal(await ui.run(pickModel("均衡")), "")
  assert.equal(modelBtn.innerText, "均衡")
  assert.equal(rows[0].clicks, 1)
})

test("pickModel reopens a cold menu that renders rows on the second open", async () => {
  const modelBtn = el({ "data-testid": "chat_input_action_model" }, "GLM 5.4")
  const targetRow = item("Qwen 4 Max", { "aria-haspopup": "menu" })
  targetRow.onClick = () => { modelBtn.innerText = "Qwen 4 Max" }
  const ui = fixture([modelBtn])
  let opens = 0
  modelBtn.onClick = () => {
    opens += 1
    if (opens === 2) ui.document.children.push(menu([targetRow]))
  }
  assert.equal(await ui.run(pickModel("Qwen 4 Max")), "")
  assert.equal(opens, 2)
  assert.equal(modelBtn.innerText, "Qwen 4 Max")
  assert.equal(targetRow.clicks, 1)
})