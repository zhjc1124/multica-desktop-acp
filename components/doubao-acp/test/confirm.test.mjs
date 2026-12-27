import test from "node:test"
import assert from "node:assert/strict"
import { PERMIT_RANK, CONFIRM_POLICIES, checkPermitCompliance, evaluateConfirmCard } from "../src/confirm.mjs"

test("permit ranks and confirmation policies", () => {
  assert.deepEqual(PERMIT_RANK, { ask: 0, auto: 1, full: 2 })
  assert.deepEqual(CONFIRM_POLICIES, ["allow", "fail", "manual"])
})

for (const [requested, uiPermit, storedPermit, expected] of [
  ["ask", "unknown", "ask", { ok: false, reason: "ui_permit_unverified" }],
  ["ask", "full", "ask", { ok: false, reason: "permit_exceeds_requested" }],
  ["auto", "auto", "full", { ok: false, reason: "permit_exceeds_requested" }],
  ["full", "auto", "full", { ok: true, degraded: true }],
  ["auto", "unknown", "auto", { ok: false, reason: "ui_permit_unverified" }],
  ["auto", "auto", "ask", { ok: true, degraded: false }],
  ["full", "unknown", "full", { ok: true, degraded: true }],
]) {
  test(`permit: requested=${requested}, UI=${uiPermit}, stored=${storedPermit}`, () => {
    assert.deepEqual(checkPermitCompliance({ requested, uiPermit, storedPermit }), expected)
  })
}

test("confirmation policy decides the card outcome", () => {
  const card = { cardId: "card-1" }
  assert.equal(evaluateConfirmCard(null, "allow"), "none")
  assert.equal(evaluateConfirmCard(card), "approve")
  assert.equal(evaluateConfirmCard(card, "allow"), "approve")
  assert.equal(evaluateConfirmCard(card, "manual"), "wait")
  assert.equal(evaluateConfirmCard(card, "fail"), "reject")
  assert.equal(evaluateConfirmCard(card, "unknown"), "reject")
})
