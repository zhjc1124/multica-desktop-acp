export const PERMIT_RANK = Object.freeze({ ask: 0, auto: 1, full: 2 })
export const CONFIRM_POLICIES = Object.freeze(["allow", "fail", "manual"])

export function checkPermitCompliance({ requested, uiPermit, storedPermit }) {
  if (!Object.hasOwn(PERMIT_RANK, requested)) return { ok: false, reason: "invalid_requested_permit" }
  const uiVerified = Object.hasOwn(PERMIT_RANK, uiPermit)
  if (!uiVerified && requested !== "full") return { ok: false, reason: "ui_permit_unverified" }
  const rank = PERMIT_RANK[requested]
  if ([uiPermit, storedPermit].some((permit) => Object.hasOwn(PERMIT_RANK, permit) && PERMIT_RANK[permit] > rank)) {
    return { ok: false, reason: "permit_exceeds_requested" }
  }
  return { ok: true, degraded: uiPermit !== requested }
}

export function evaluateConfirmCard(card, policy = "allow") {
  if (!card) return "none"
  return policy === "manual" ? "wait" : policy === "allow" ? "approve" : "reject"
}
