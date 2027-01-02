import test from "node:test"
import assert from "node:assert/strict"
import vm from "node:vm"
import { randomUUID } from "node:crypto"
import { READ_AUTH, PERMIT, READ_CONFIRM, CLICK_CONFIRM } from "../src/doubao.mjs"

class Element {
  constructor(attributes, innerText = "", children = []) {
    Object.assign(this, { attributes, innerText, children, clicks: 0, isConnected: true })
  }
  getAttribute(name) { return this.attributes[name] ?? null }
  getClientRects() { return this.hidden ? [] : [{}] }
  dispatchEvent(event) { if (event.type === "click") { this.clicks++; this.onClick?.() } }
  matches(selectors) {
    return selectors.split(",").some((selector) => {
      if (selector === "button") return this.attributes.tag === "button"
      const [, attr, value] = /^\[([^=]+)="?([^"\]]+)"?\]$/.exec(selector) ?? []
      return attr != null && this.getAttribute(attr) === value
    })
  }
  querySelectorAll(selector) { return this.children.flatMap((child) => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]) }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null }
}

const byId = (id, children) => new Element({ "data-testid": id }, "", children)
const button = (text) => new Element({ tag: "button" }, text)
const card = (text = "确认执行") => new Element({ "data-block-type": "10041" }, text, [button("拒绝")])

function fixture(...children) {
  const document = new Element({}, "", children)
  const context = vm.createContext({
    document, window: {}, crypto: { randomUUID }, setTimeout: (done) => done(),
    MouseEvent: class { constructor(type) { this.type = type } },
    localStorage: { getItem: () => '{"mode":"ask_risky"}' },
  })
  return { document, async run(source) { return JSON.parse(JSON.stringify(await vm.runInContext(source, context))) } }
}

test("historical card is ignored while current reply is pending", async () => {
  const old = card()
  const ui = fixture(byId("receive_message", [old]), byId("send_message", []))
  assert.equal(await ui.run(READ_CONFIRM), null)
  assert.equal(old.children[0].clicks, 0)
})

test("reply body button with the same label is ignored", async () => {
  const bodyButton = button("拒绝")
  const ui = fixture(byId("receive_message", [bodyButton]))
  assert.equal(await ui.run(READ_CONFIRM), null)
  assert.equal(bodyButton.clicks, 0)
})

for (const text of ["不同确认", "确认执行"]) {
  test(`replacement card is not clicked: ${text}`, async () => {
    const original = card()
    const reply = byId("receive_message", [original])
    const ui = fixture(reply)
    const { cardId } = await ui.run(READ_CONFIRM)
    assert.ok(cardId)
    assert.equal((await ui.run(READ_CONFIRM)).cardId, cardId)
    const replacement = card(text)
    reply.children = [replacement]
    assert.deepEqual(await ui.run(CLICK_CONFIRM("reject", cardId)), { ok: false, error: "card_replaced" })
    assert.equal(replacement.children[0].clicks, 0)
    assert.equal(original.children[0].clicks, 0)
  })
}

test("unavailable reject button is not clicked, and approve is never accepted", async () => {
  const active = card()
  const reject = active.children[0]
  reject.disabled = true
  const ui = fixture(byId("receive_message", [active]))
  const { cardId } = await ui.run(READ_CONFIRM)
  assert.deepEqual(await ui.run(CLICK_CONFIRM("reject", cardId)), { ok: false, error: "button_unavailable" })
  reject.disabled = false
  assert.deepEqual(await ui.run(CLICK_CONFIRM("approve", cardId)), { ok: false, error: "invalid_action" })
  assert.equal(reject.clicks, 0)
  assert.deepEqual(await ui.run(CLICK_CONFIRM("reject", cardId)), { ok: true })
  assert.equal(reject.clicks, 1)
})

for (const label of ["全部允许", "始终询问"]) {
  test(`only the full permission setting confirms its dialog: ${label}`, async () => {
    const trigger = button("按需确认")
    const ui = fixture(byId("chat_input", [trigger]))
    const option = new Element({ role: "menuitem" }, label)
    const confirmation = button("确定")
    const dialog = new Element({ role: "dialog" }, label, [confirmation])
    trigger.onClick = () => ui.document.children.push(option)
    option.onClick = () => {
      if (label !== "全部允许") trigger.innerText = label
      ui.document.children.push(dialog)
    }
    confirmation.onClick = () => { trigger.innerText = label }
    assert.deepEqual(await ui.run(READ_AUTH), { uiPermit: "auto", storedPermit: "auto" })
    const full = label === "全部允许"
    assert.deepEqual(await ui.run(PERMIT(label)), { ok: true, error: "", dialogConfirmed: full, uiPermit: full ? "full" : "ask", storedPermit: "auto" })
    assert.equal(confirmation.clicks, full ? 1 : 0)
    assert.deepEqual(await ui.run(READ_AUTH), { uiPermit: full ? "full" : "ask", storedPermit: "auto" })
  })
}

test("147.0.7727.149 hosted permission submenu reads and switches to 全部允许", async () => {
  const modeBtn = button("本地运行")
  const toolbar = new Element({ "data-testid": "config-action-toolbar" }, "", [modeBtn])
  const subTrigger = new Element({ "data-testid": "multi-env-permission-menu-trigger", role: "menuitem" }, "权限\n按需确认")
  const fullItem = new Element({ role: "menuitem" }, "全部允许")
  const modeList = new Element({ "data-testid": "multi-env-permission-mode-list", role: "menu" }, "", [fullItem])
  const confirmBtn = button("开启全部允许")
  const confirmDialog = new Element({ role: "dialog" }, "确定要切换到全部允许模式吗？", [confirmBtn])

  const ui = fixture(byId("chat_input", [toolbar]))
  modeBtn.onClick = () => {
    if (!ui.document.children.includes(subTrigger)) ui.document.children.push(subTrigger)
  }
  subTrigger.onClick = () => {
    if (!ui.document.children.includes(modeList)) ui.document.children.push(modeList)
  }
  fullItem.onClick = () => {
    if (!ui.document.children.includes(confirmDialog)) ui.document.children.push(confirmDialog)
  }
  confirmBtn.onClick = () => {
    subTrigger.innerText = "权限\n全部允许"
    ui.document.children = ui.document.children.filter((el) => el !== confirmDialog && el !== modeList)
  }

  assert.deepEqual(await ui.run(READ_AUTH), { uiPermit: "auto", storedPermit: "auto" })
  assert.deepEqual(await ui.run(PERMIT("全部允许")), { ok: true, error: "", dialogConfirmed: true, uiPermit: "full", storedPermit: "auto" })
  assert.equal(confirmBtn.clicks, 1)
  assert.deepEqual(await ui.run(READ_AUTH), { uiPermit: "full", storedPermit: "auto" })
})

test("floating DNO bash/ssh escalation panel is detected and clicked deterministically", async () => {
  const allowBtn = button("允许")
  const allowSameBtn = button("允许此类命令")
  const rejectBtn = button("拒绝")
  const panel = new Element(
    { role: "dialog" },
    "Agent\n需要确认后才能继续执行\nAgent 需要执行以下命令，请确认是否允许。\nssh s2-cq12",
    [rejectBtn, allowSameBtn, allowBtn],
  )
  const ui = fixture(byId("receive_message", []), panel)

  const found = await ui.run(READ_CONFIRM)
  assert.ok(found?.cardId)
  assert.deepEqual(await ui.run(CLICK_CONFIRM("allow", found.cardId)), { ok: true })
  assert.equal(allowBtn.clicks, 1)
  assert.equal(allowSameBtn.clicks, 0)
  assert.equal(rejectBtn.clicks, 0)

  assert.deepEqual(await ui.run(CLICK_CONFIRM("reject", found.cardId)), { ok: true })
  assert.equal(rejectBtn.clicks, 1)
})

test("permission mode switch modal is not mistaken for an escalation confirm card", async () => {
  const cancelBtn = button("取消")
  const enableBtn = button("开启全部允许")
  const modal = new Element(
    { role: "dialog" },
    "确定要切换到全部允许模式吗？\n开启全部允许后可编辑文件",
    [cancelBtn, enableBtn],
  )
  const ui = fixture(byId("receive_message", []), modal)
  assert.equal(await ui.run(READ_CONFIRM), null)
  assert.equal(enableBtn.clicks, 0)
  assert.equal(cancelBtn.clicks, 0)
})
