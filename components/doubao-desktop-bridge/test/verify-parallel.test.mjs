import test from "node:test"
import assert from "node:assert/strict"
import {
  parseVerifyArgs,
  evaluateCancelVerdict,
  evaluateCrossProjectVerdict,
  evaluateCrossPermitVerdict,
} from "../scripts/verify-parallel.mjs"

test("parseVerifyArgs accepts stress flags and allows --skip-probe with any runtime segment", () => {
  for (const argv of [
    ["--runtime-parallel", "--skip-probe"],
    ["--cancel-mid-turn", "--skip-probe"],
    ["--cross-project", "proj-b", "--project-dir-b", "C:\\proj-b", "--skip-probe"],
    ["--cross-permit", "ask", "--permit-a", "full", "--skip-probe"],
  ]) {
    const parsed = parseVerifyArgs(argv)
    assert.equal(parsed.skipProbe, true)
    assert.equal(parsed.hasRuntimeSegment, true)
  }
})

test("parseVerifyArgs rejects invalid flag combinations", () => {
  assert.throws(() => parseVerifyArgs(["--skip-probe"]), /--skip-probe requires/)
  assert.throws(() => parseVerifyArgs(["--runtime-mode", "bad"]), /--runtime-mode/)
  assert.throws(() => parseVerifyArgs(["--project", "multica", "--cross-project", "multica"]), /must differ from --project/)
  assert.throws(() => parseVerifyArgs(["--cross-permit", "invalid"]), /--cross-permit must be/)
  assert.throws(() => parseVerifyArgs(["--permit-a", "invalid"]), /--permit-a must be/)
  assert.throws(() => parseVerifyArgs(["--cross-permit", "full", "--permit-a", "full"]), /must differ from --permit-a/)
})

test("evaluateCancelVerdict requires cancelled A, completed isolated follow-up B and clean state", () => {
  const base = {
    errors: [],
    checks: { cancelledA: true, completedB: true, isolatedB: true, followUpB: true, cleanAfter: true },
  }
  assert.equal(evaluateCancelVerdict(base), "PASS")
  assert.equal(evaluateCancelVerdict({ ...base, errors: ["err"] }), "FAIL")
  assert.equal(evaluateCancelVerdict({ ...base, checks: { ...base.checks, cancelledA: false } }), "FAIL")
  assert.equal(evaluateCancelVerdict({ ...base, checks: { ...base.checks, followUpB: false } }), "FAIL")
  assert.equal(evaluateCancelVerdict({ ...base, checks: { ...base.checks, cleanAfter: false } }), "FAIL")
})

test("evaluateCrossProjectVerdict checks overlap, file isolation, distinct dialogs and manifests", () => {
  const base = {
    errors: [],
    checks: {
      endTurn: true,
      twoBusyPages: true,
      overlap: true,
      isolated: true,
      fileIsolation: true,
      distinctDialogs: true,
      cleanAfter: true,
      projectManifests: true,
    },
  }
  assert.equal(evaluateCrossProjectVerdict(base), "PASS")
  assert.equal(evaluateCrossProjectVerdict({ ...base, checks: { ...base.checks, fileIsolation: false } }), "FAIL")
  assert.equal(evaluateCrossProjectVerdict({ ...base, checks: { ...base.checks, projectManifests: false } }), "FAIL")
  assert.equal(evaluateCrossProjectVerdict({ ...base, errors: ["boom"] }), "FAIL")
})

test("evaluateCrossPermitVerdict distinguishes PASS, CONFLICT_DETECTED and FAIL", () => {
  assert.equal(
    evaluateCrossPermitVerdict({
      errors: [],
      permitMismatchObserved: false,
      crossReplyLeak: false,
      checks: { endTurn: true, isolated: true, cleanAfter: true },
    }),
    "PASS",
  )
  assert.equal(
    evaluateCrossPermitVerdict({
      errors: ["doubao_permit_mismatch"],
      permitMismatchObserved: true,
      crossReplyLeak: false,
      checks: { endTurn: false, isolated: false, cleanAfter: true },
    }),
    "CONFLICT_DETECTED",
  )
  assert.equal(
    evaluateCrossPermitVerdict({
      errors: ["doubao_permit_mismatch"],
      permitMismatchObserved: true,
      crossReplyLeak: true,
      checks: { endTurn: false, isolated: false, cleanAfter: true },
    }),
    "FAIL",
  )
  assert.equal(
    evaluateCrossPermitVerdict({
      errors: ["other error"],
      permitMismatchObserved: false,
      crossReplyLeak: false,
      checks: { endTurn: false, isolated: false, cleanAfter: true },
    }),
    "FAIL",
  )
})
