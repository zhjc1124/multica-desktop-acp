import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createDesktopHarness } from "../harness/desktop-harness.mjs"
import { createMulticaIssueBridge } from "../adapters/multica/bridge.mjs"
import { createContextLedger, resolveLedgerDir, ledgerFileName } from "../adapters/multica/context-ledger.mjs"
import { createGeminiDriver } from "../harness/drivers/gemini-driver.mjs"
import { captureRepoFingerprint, repoFingerprintKey, isPriorSnapshotUnchanged, buildUnchangedSnapshotLine } from "../harness/gemini-assist.mjs"
import { parseRuntimeArgs } from "../harness/acp-runtime.mjs"

// ---- fixtures -----------------------------------------------------------------

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ctx-delta-"))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

const ISSUE_ID = "01a2bb00-0000-7000-8000-000000000136"
const PARENT_ISSUE_ID = "01a2bb00-0000-7000-8000-000000000001"
const C1 = "01a2bb00-0000-7000-8000-00000000c001"
const C2 = "01a2bb00-0000-7000-8000-00000000c002"
const TRIGGER_ID = "01a2bb00-0000-7000-8000-00000000c003"

const ROLE_TEXT = "你是独立交叉审席位，严禁修改源码"
const SKILL_BODY = "输出单行 JSON: verdict/blockers/majors/minors"

function writeSkill(dir, name, body, extraFiles = []) {
  const skillDir = path.join(dir, ".agents", "skills", name)
  fs.mkdirSync(skillDir, { recursive: true })
  fs.writeFileSync(path.join(skillDir, "SKILL.md"), body, "utf8")
  for (const f of extraFiles) {
    fs.mkdirSync(path.dirname(path.join(skillDir, f)), { recursive: true })
    fs.writeFileSync(path.join(skillDir, f), "ref", "utf8")
  }
}

// An issue-mode cwd: task context, role file and one skill.
function makeIssueDir(t, { skillBody = SKILL_BODY, extraFiles = [] } = {}) {
  const dir = makeTempDir(t)
  fs.mkdirSync(path.join(dir, ".multica"))
  fs.writeFileSync(path.join(dir, ".multica", "daemon_task_context.json"), JSON.stringify({ issue_id: ISSUE_ID, agent_id: "a1" }))
  fs.writeFileSync(
    path.join(dir, "AGENTS.md"),
    ["<!-- BEGIN MULTICA-RUNTIME -->", "# Multica Agent Runtime", "## Agent Identity", `**You are: Agent-Fast** (ID: \`abc\`)`, ROLE_TEXT, "## Output", "Use multica issue comment add.", "<!-- END MULTICA-RUNTIME -->"].join("\n"),
  )
  writeSkill(dir, "review-report", ["---", "name: review-report", "description: 评审报告输出格式", "---", "# 评审报告规范", SKILL_BODY].join("\n"), extraFiles)
  return dir
}

const TRIGGER_TEXT = `Triggering comment ${TRIGGER_ID}\n请按 review-report 审查`
const RAW_PROMPT = `multica issue comment add ${ISSUE_ID} --parent ${TRIGGER_ID} --content-file reply.md\n${TRIGGER_TEXT}`

// A cli runner whose issue, parent and thread can be changed between calls.
function makeWorld({ status = "in_progress", parentStatus = "open", description = "修复边界 bug", comments } = {}) {
  const state = { status, parentStatus, description, comments: comments ?? [
    { id: C1, author_type: "member", content: "必须只读审查 C1BODY", created_at: "2026-12-26T01:00:00Z" },
    { id: C2, author_type: "agent", content: "[@Agent-Fast](mention://agent/x) 请按 review-report 只读审 C2BODY", created_at: "2026-12-26T01:05:00Z" },
    { id: TRIGGER_ID, author_type: "member", content: TRIGGER_TEXT, created_at: "2026-12-26T01:10:00Z" },
  ] }
  const cliRunner = async (args) => {
    if (args[0] === "issue" && args[1] === "get" && args[2] === ISSUE_ID) {
      return JSON.stringify({ identifier: "DEMO-136", title: "增量上下文", status: state.status, parent_issue_id: PARENT_ISSUE_ID, description: state.description })
    }
    if (args[0] === "issue" && args[1] === "get" && args[2] === PARENT_ISSUE_ID) {
      return JSON.stringify({ identifier: "DEMO-1", title: "父单", status: state.parentStatus, description: "父单描述 PARENTBODY" })
    }
    if (args[0] === "issue" && args[1] === "comment" && args[2] === "list" && args.includes("--roots-only")) {
      return JSON.stringify(state.comments.map((c) => ({ id: c.id, author_type: c.author_type, content: "root", created_at: c.created_at })))
    }
    if (args[0] === "issue" && args[1] === "comment" && args[2] === "list" && args.includes("--thread")) {
      return JSON.stringify(state.comments)
    }
    throw new Error(`unexpected cli call: ${args.join(" ")}`)
  }
  return { state, cliRunner }
}

function makeBridge(cliRunner, { maxPromptChars = 40000, bridgeConfig = {} } = {}) {
  return createMulticaIssueBridge({ bridgeConfig, cliRunner, maxPromptChars, env: {} })
}

// ---- bridge: full prompt is byte-identical whatever the switch does ----------

test("bridge: without a ledger, or when forced, the full prompt is byte-identical and no manifest is produced", async (t) => {
  const dir = makeIssueDir(t)
  const world = makeWorld()
  const bridge = makeBridge(world.cliRunner)
  const base = await bridge.prepare({ cwd: dir, rawPrompt: RAW_PROMPT, driverName: "doubao" })
  assert.equal(base.contextMode, "full")
  assert.equal(base.contextReason, "no-ledger")
  assert.equal(base.contextManifest, null)
  assert.match(base.prompt, /DEMO-136 · 增量上下文/)
  assert.match(base.prompt, /评审报告规范/)

  for (const [deltaContext, reason] of [[{ forceFull: true }, "force-full"], ["ledger", "no-ledger"], [42, "no-ledger"]]) {
    const res = await bridge.prepare({ cwd: dir, rawPrompt: RAW_PROMPT, driverName: "doubao", deltaContext })
    assert.equal(res.prompt, base.prompt)
    assert.equal(res.fullPrompt, base.prompt)
    assert.equal(res.contextMode, "full")
    assert.equal(res.contextReason, reason)
    assert.equal(res.contextManifest, null)
  }
  assert.equal(base.prompt, base.fullPrompt)
})

// ---- bridge: incremental assembly -------------------------------------------

test("bridge: a first turn is the baseline assembly byte for byte and records what it sent; a second unchanged turn sends only role, anchor and trigger", async (t) => {
  const dir = makeIssueDir(t)
  const world = makeWorld()
  const bridge = makeBridge(world.cliRunner)
  const base = await bridge.prepare({ cwd: dir, rawPrompt: RAW_PROMPT, driverName: "doubao" })

  const first = await bridge.prepare({ cwd: dir, rawPrompt: RAW_PROMPT, driverName: "doubao", deltaContext: { prior: {} } })
  // Nothing has been delivered yet, so there is nothing to omit: the first
  // turn is exactly the prompt the switch-off path sends, down to the trigger
  // that duplicates a thread comment being dropped from the trigger section.
  assert.equal(first.contextMode, "full")
  assert.equal(first.contextReason, "no-prior")
  assert.equal(first.prompt, base.prompt)
  assert.equal(first.fullPrompt, base.fullPrompt)
  assert.match(first.prompt, /评审报告规范/)
  assert.match(first.prompt, /C2BODY/)
  assert.match(first.prompt, /修复边界 bug/)
  const manifest = first.contextManifest
  assert.ok(manifest)
  // The parent line of the task section carries the live parent status, which
  // the hashed task body leaves out; it still counts as delivered.
  assert.ok(manifest.sections.taskBody)
  assert.deepEqual(Object.keys(manifest.comments).sort(), [C1, C2, TRIGGER_ID].sort())
  assert.deepEqual(Object.keys(manifest.skills), ["review-report"])
  assert.deepEqual(first.fullContextManifest, manifest)

  const second = await bridge.prepare({ cwd: dir, rawPrompt: RAW_PROMPT, driverName: "doubao", deltaContext: { prior: manifest } })
  assert.equal(second.contextMode, "delta")
  assert.equal(second.contextReason, null)
  assert.ok(second.prompt.length < first.prompt.length)
  assert.match(second.prompt, /\[上下文锚点\]/)
  assert.match(second.prompt, /工单：DEMO-136 · 增量上下文/)
  assert.match(second.prompt, /当前状态：in_progress/)
  assert.match(second.prompt, /父单：DEMO-1 · 父单 \(open\)/)
  assert.match(second.prompt, /生效规范（skill）：review-report/)
  assert.match(second.prompt, /上述规范与文档已在本会话前文完整送达且未变化/)
  assert.match(second.prompt, /请按 review-report 审查/)
  assert.match(second.prompt, /Triggering comment/)
  assert.doesNotMatch(second.prompt, /评审报告规范/)
  assert.doesNotMatch(second.prompt, /C1BODY|C2BODY/)
  assert.doesNotMatch(second.prompt, /修复边界 bug/)
  // The role block is never hashed, never omitted and always opens the prompt:
  // a delta turn carries the whole of it.
  assert.ok(second.prompt.startsWith("[角色与边界]"))
  assert.ok(second.prompt.includes(ROLE_TEXT))
  assert.deepEqual(second.contextManifest, manifest)
})

test("bridge: the role block opens every prompt — baseline, first turn, forced full, delta and an over-budget delta that falls back", async (t) => {
  const dir = makeIssueDir(t)
  const world = makeWorld()
  const bridge = makeBridge(world.cliRunner)
  const base = await bridge.prepare({ cwd: dir, rawPrompt: RAW_PROMPT, driverName: "doubao" })
  const first = await bridge.prepare({ cwd: dir, rawPrompt: RAW_PROMPT, driverName: "doubao", deltaContext: { prior: {} } })
  const forced = await bridge.prepare({ cwd: dir, rawPrompt: RAW_PROMPT, driverName: "doubao", deltaContext: { prior: first.contextManifest, forceFull: true } })
  const delta = await bridge.prepare({ cwd: dir, rawPrompt: RAW_PROMPT, driverName: "doubao", deltaContext: { prior: first.contextManifest } })
  assert.equal(forced.contextMode, "full")
  assert.equal(delta.contextMode, "delta")

  for (const [name, res] of [["baseline", base], ["first turn", first], ["forced full", forced]]) {
    assert.ok(res.prompt.includes("[角色与边界]"), `${name} must carry the role heading`)
    assert.ok(res.prompt.includes(ROLE_TEXT), `${name} must carry the whole role text`)
  }
  // The delta layout pins the role block first, ahead of the anchor.
  assert.ok(delta.prompt.startsWith("[角色与边界]"))
  assert.ok(delta.prompt.includes(ROLE_TEXT))
  assert.ok(delta.prompt.indexOf("[角色与边界]") < delta.prompt.indexOf("[上下文锚点]"))

  // An over-budget delta falls back to the bounded full prompt, and the role
  // block is the first thing the budget keeps.
  writeSkill(dir, "review-report", ["---", "name: review-report", "---", "# 评审报告规范", `BIGSKILL ${"规范正文。".repeat(200)}`].join("\n"))
  const bigDelta = await makeBridge(world.cliRunner).prepare({ cwd: dir, rawPrompt: RAW_PROMPT, driverName: "doubao", deltaContext: { prior: first.contextManifest } })
  assert.equal(bigDelta.contextMode, "delta")
  const tiny = makeBridge(world.cliRunner, { maxPromptChars: bigDelta.prompt.length - 1 })
  const overflow = await tiny.prepare({ cwd: dir, rawPrompt: RAW_PROMPT, driverName: "doubao", deltaContext: { prior: first.contextManifest } })
  assert.equal(overflow.contextMode, "full")
  assert.equal(overflow.contextReason, "delta-overflow")
  assert.equal(overflow.prompt, overflow.fullPrompt)
  assert.ok(overflow.prompt.includes("[角色与边界]"))
  assert.ok(overflow.prompt.includes(ROLE_TEXT))
})

test("bridge: the trigger is sent even when its comment is already in the ledger; status-only changes resend nothing", async (t) => {
  const dir = makeIssueDir(t)
  const world = makeWorld()
  const bridge = makeBridge(world.cliRunner)
  const first = await bridge.prepare({ cwd: dir, rawPrompt: RAW_PROMPT, driverName: "doubao", deltaContext: { prior: {} } })

  world.state.status = "in_review"
  world.state.parentStatus = "done"
  const second = await bridge.prepare({ cwd: dir, rawPrompt: RAW_PROMPT, driverName: "doubao", deltaContext: { prior: first.contextManifest } })
  assert.equal(second.contextMode, "delta")
  assert.match(second.prompt, /当前状态：in_review/)
  assert.match(second.prompt, /\(done\)/)
  assert.match(second.prompt, /请按 review-report 审查/)
  assert.doesNotMatch(second.prompt, /描述：/)
  assert.deepEqual(second.contextManifest.sections, first.contextManifest.sections)
})

test("bridge: an edited comment is resent alone; a comment without an id is always sent and never recorded", async (t) => {
  const dir = makeIssueDir(t)
  const world = makeWorld()
  const bridge = makeBridge(world.cliRunner)
  const first = await bridge.prepare({ cwd: dir, rawPrompt: RAW_PROMPT, driverName: "doubao", deltaContext: { prior: {} } })

  world.state.comments[1].content = "[@Agent-Fast](mention://agent/x) 编辑后的内容 C2EDIT"
  world.state.comments.push({ author_type: "member", content: "无 id 评论 NOIDBODY", created_at: "2026-12-26T02:00:00Z" })
  const second = await bridge.prepare({ cwd: dir, rawPrompt: RAW_PROMPT, driverName: "doubao", deltaContext: { prior: first.contextManifest } })
  assert.equal(second.contextMode, "delta")
  assert.match(second.prompt, /C2EDIT/)
  assert.doesNotMatch(second.prompt, /C2BODY|C1BODY/)
  assert.match(second.prompt, /NOIDBODY/)
  assert.notEqual(second.contextManifest.comments[C2], first.contextManifest.comments[C2])
  assert.equal(second.contextManifest.comments[C1], first.contextManifest.comments[C1])
  assert.ok(!Object.keys(second.contextManifest.comments).some((k) => k.startsWith("noid-")))

  // An unchanged turn still carries the id-less comment.
  const third = await bridge.prepare({ cwd: dir, rawPrompt: RAW_PROMPT, driverName: "doubao", deltaContext: { prior: second.contextManifest } })
  assert.match(third.prompt, /NOIDBODY/)
  assert.doesNotMatch(third.prompt, /C2EDIT/)
})

test("bridge: a changed skill or description is resent in full and rehashed; a delta over budget falls back to the full prompt and keeps the manifest", async (t) => {
  const dir = makeIssueDir(t)
  const world = makeWorld()
  const bridge = makeBridge(world.cliRunner)
  const first = await bridge.prepare({ cwd: dir, rawPrompt: RAW_PROMPT, driverName: "doubao", deltaContext: { prior: {} } })

  writeSkill(dir, "review-report", ["---", "name: review-report", "---", "# 评审报告规范", "SKILL_CHANGED_BODY"].join("\n"))
  world.state.description = "描述已变 DESCBODY"
  const second = await bridge.prepare({ cwd: dir, rawPrompt: RAW_PROMPT, driverName: "doubao", deltaContext: { prior: first.contextManifest } })
  assert.equal(second.contextMode, "delta")
  assert.match(second.prompt, /SKILL_CHANGED_BODY/)
  assert.match(second.prompt, /DESCBODY/)
  assert.notEqual(second.contextManifest.skills["review-report"], first.contextManifest.skills["review-report"])
  assert.notEqual(second.contextManifest.sections.taskBody, first.contextManifest.sections.taskBody)

  // Overflow: a ledger that already holds everything but a large new skill
  // body, with a budget just below the delta prompt, falls back to the bounded
  // full prompt, and the manifest still describes the conversation afterwards.
  writeSkill(dir, "review-report", ["---", "name: review-report", "---", "# 评审报告规范", `BIGSKILL ${"规范正文。".repeat(200)}`].join("\n"))
  const bigDelta = await makeBridge(world.cliRunner).prepare({ cwd: dir, rawPrompt: RAW_PROMPT, driverName: "doubao", deltaContext: { prior: first.contextManifest } })
  assert.equal(bigDelta.contextMode, "delta")
  const tiny = makeBridge(world.cliRunner, { maxPromptChars: bigDelta.prompt.length - 1 })
  const overflow = await tiny.prepare({ cwd: dir, rawPrompt: RAW_PROMPT, driverName: "doubao", deltaContext: { prior: first.contextManifest } })
  assert.equal(overflow.contextMode, "full")
  assert.equal(overflow.contextReason, "delta-overflow")
  assert.equal(overflow.prompt, overflow.fullPrompt)
  assert.ok(overflow.contextManifest)
  // With everything recorded, the next turn fits again and sends only the anchor.
  const third = await makeBridge(world.cliRunner).prepare({ cwd: dir, rawPrompt: RAW_PROMPT, driverName: "doubao", deltaContext: { prior: overflow.contextManifest } })
  assert.equal(third.contextMode, "delta")
  assert.match(third.prompt, /\[上下文锚点\]/)
})

test("bridge: only text that really went out is recorded when the bounded full prompt cuts a segment", async (t) => {
  const dir = makeIssueDir(t)
  const world = makeWorld()
  const probe = makeBridge(world.cliRunner)
  const full = await probe.prepare({ cwd: dir, rawPrompt: RAW_PROMPT, driverName: "doubao", deltaContext: { prior: {} } })
  assert.deepEqual(Object.keys(full.contextManifest.skills), ["review-report"])
  // A budget that only fits the role, the trigger and a cut of the skill: the
  // bounded assembly truncates the skill and drops the task and discussion
  // sections entirely.
  const bigBody = `BIGSKILL ${"规范正文。".repeat(300)}`
  writeSkill(dir, "review-report", ["---", "name: review-report", "---", "# 评审报告规范", bigBody].join("\n"))
  const cut = makeBridge(world.cliRunner, { maxPromptChars: 450 })
  const res = await cut.prepare({ cwd: dir, rawPrompt: RAW_PROMPT, driverName: "doubao", deltaContext: { prior: {} } })
  assert.equal(res.contextMode, "full")
  assert.equal(res.contextReason, "no-prior")
  assert.ok(!res.fullPrompt.includes(bigBody))
  assert.match(res.fullPrompt, /BIGSKILL[\s\S]*\.\.\.\(truncated\)/)
  assert.doesNotMatch(res.fullPrompt, /C2BODY/)
  assert.deepEqual(res.contextManifest.skills, {})
  assert.equal(res.contextManifest.sections.taskBody, undefined)
  assert.deepEqual(res.contextManifest.comments, {})
  assert.deepEqual(res.fullContextManifest, res.contextManifest)

  // What was cut is sent again on the next turn instead of being treated as delivered.
  const next = await cut.prepare({ cwd: dir, rawPrompt: RAW_PROMPT, driverName: "doubao", deltaContext: { prior: res.contextManifest } })
  assert.equal(next.contextMode, "full")
  assert.equal(next.contextReason, "no-prior")
})

test("bridge: the manifest kept for a full rebuild describes only what the bounded full prompt holds, whatever the delta sent", async (t) => {
  const dir = makeIssueDir(t)
  const bigBody = `BIGSKILL ${"规范正文。".repeat(400)}`
  writeSkill(dir, "review-report", ["---", "name: review-report", "description: 评审报告输出格式", "---", "# 评审报告规范", bigBody].join("\n"))
  const world = makeWorld()
  // A first turn with a budget that fits everything records the skill.
  const roomy = makeBridge(world.cliRunner, { bridgeConfig: { skillInjection: "hybrid" } })
  const first = await roomy.prepare({ cwd: dir, rawPrompt: RAW_PROMPT, driverName: "doubao", deltaContext: { prior: {} } })
  assert.ok(first.contextManifest.skills["review-report"])
  // The skill is unchanged, so a delta turn sends only its stub and fits a
  // budget that the full assembly — which inlines the body — does not: the
  // bounded full prompt of this turn carries only a cut of the skill.
  const probe = await roomy.prepare({ cwd: dir, rawPrompt: RAW_PROMPT, driverName: "doubao", deltaContext: { prior: first.contextManifest, skillInjection: "hybrid" } })
  assert.equal(probe.contextMode, "delta")
  assert.doesNotMatch(probe.prompt, /BIGSKILL/)
  const tight = makeBridge(world.cliRunner, { maxPromptChars: probe.prompt.length })
  const res = await tight.prepare({ cwd: dir, rawPrompt: RAW_PROMPT, driverName: "doubao", deltaContext: { prior: first.contextManifest, skillInjection: "hybrid" } })
  assert.equal(res.contextMode, "delta")
  // The manifest of the delta keeps the skill the ledger already held, but
  // the manifest for a full rebuild does not: a conversation that received
  // this turn's bounded full prompt never saw the whole body. It matches what
  // a fresh first turn at this state would record.
  assert.equal(res.contextManifest.skills["review-report"], first.contextManifest.skills["review-report"])
  assert.ok(!res.fullPrompt.includes(bigBody))
  assert.deepEqual(res.fullContextManifest.skills, {})
  const fresh = await tight.prepare({ cwd: dir, rawPrompt: RAW_PROMPT, driverName: "doubao", deltaContext: { prior: {} } })
  assert.deepEqual(res.fullContextManifest, fresh.contextManifest)
})

// ---- bridge: skill injection modes -----------------------------------------

test("bridge: hybrid sends a skill in full once and then a stub with its path and summary; reference never inlines; the inline list always inlines", async (t) => {
  const dir = makeIssueDir(t)
  const world = makeWorld()
  const bridge = makeBridge(world.cliRunner, { bridgeConfig: { skillInjection: "hybrid" } })
  const first = await bridge.prepare({ cwd: dir, rawPrompt: RAW_PROMPT, driverName: "doubao", deltaContext: { prior: {} } })
  assert.match(first.prompt, /输出单行 JSON/)
  assert.equal(first.skillInjection.mode, "hybrid")

  // Configured mode applies when the harness injects nothing: the second turn
  // sends the stub (name, path, frontmatter summary) and nothing else.
  const configured = await bridge.prepare({ cwd: dir, rawPrompt: RAW_PROMPT, driverName: "doubao", deltaContext: { prior: first.contextManifest } })
  assert.doesNotMatch(configured.prompt, /输出单行 JSON/)
  assert.match(configured.prompt, /摘要：评审报告输出格式/)

  // A whitelisted skill is inlined like in inline mode: full text once, then
  // only the anchor names it — it is never stubbed or materialized.
  const whitelistBridge = makeBridge(world.cliRunner, { bridgeConfig: { skillInjection: "hybrid", inlineSkills: ["review-report"] } })
  const whitelisted = await whitelistBridge.prepare({ cwd: dir, rawPrompt: RAW_PROMPT, driverName: "doubao", deltaContext: { prior: {} } })
  assert.match(whitelisted.prompt, /输出单行 JSON/)
  const whitelistedAgain = await whitelistBridge.prepare({ cwd: dir, rawPrompt: RAW_PROMPT, driverName: "doubao", deltaContext: { prior: whitelisted.contextManifest } })
  assert.doesNotMatch(whitelistedAgain.prompt, /摘要：|正文未内联/)
  assert.deepEqual(Object.keys(whitelistedAgain.contextManifest.skills), ["review-report"])

  const hybrid = await bridge.prepare({ cwd: dir, rawPrompt: RAW_PROMPT, driverName: "doubao", deltaContext: { prior: first.contextManifest, skillInjection: "hybrid" } })
  assert.equal(hybrid.contextMode, "delta")
  assert.doesNotMatch(hybrid.prompt, /输出单行 JSON/)
  assert.match(hybrid.prompt, /review-report/)
  assert.match(hybrid.prompt, /评审报告输出格式/)
  assert.match(hybrid.prompt, /SKILL\.md/)
  assert.deepEqual(hybrid.contextManifest.skills, first.contextManifest.skills)

  // Reference mode on a first turn: the baseline assembly inlines the body,
  // but nothing is recorded for it, so the next turn already points by path.
  const referenceFirst = await bridge.prepare({ cwd: dir, rawPrompt: RAW_PROMPT, driverName: "doubao", deltaContext: { prior: {}, skillInjection: "reference" } })
  assert.match(referenceFirst.prompt, /输出单行 JSON/)
  assert.deepEqual(referenceFirst.contextManifest.skills, {})
  const reference = await bridge.prepare({ cwd: dir, rawPrompt: RAW_PROMPT, driverName: "doubao", deltaContext: { prior: referenceFirst.contextManifest, skillInjection: "reference" } })
  assert.equal(reference.contextMode, "delta")
  assert.doesNotMatch(reference.prompt, /输出单行 JSON/)
  assert.match(reference.prompt, /按路径读取的规范（skill，正文未内联）：review-report/)
  assert.deepEqual(reference.contextManifest.skills, {})
  // Switching back to inline after reference sends the full text again.
  const back = await bridge.prepare({ cwd: dir, rawPrompt: RAW_PROMPT, driverName: "doubao", deltaContext: { prior: reference.contextManifest, skillInjection: "inline" } })
  assert.equal(back.contextMode, "delta")
  assert.match(back.prompt, /输出单行 JSON/)
  assert.deepEqual(Object.keys(back.contextManifest.skills), ["review-report"])
})

test("bridge: Gemini skills are materialized under the attached folder only when it is outside any git repository", async (t) => {
  const dir = makeIssueDir(t)
  writeSkill(dir, "multi-file", "---\nname: multi-file\n---\n# 多文件规范\nMULTIFILE_BODY", ["references/notes.md"])
  const world = makeWorld()
  const bridge = makeBridge(world.cliRunner)
  const attach = path.join(makeTempDir(t), "attach")
  fs.mkdirSync(attach)
  const materialized = path.join(attach, ".agents", "skills", "review-report", "SKILL.md")

  const res = await bridge.prepare({
    cwd: dir,
    rawPrompt: `${RAW_PROMPT} multi-file`,
    driverName: "gemini",
    deltaContext: { prior: {}, skillInjection: "reference", attachFolder: attach },
  })
  assert.ok(res.skillInjection)
  assert.ok(fs.existsSync(materialized))
  assert.ok(fs.readFileSync(materialized, "utf8").includes("输出单行 JSON"))
  assert.ok(!fs.readFileSync(materialized, "utf8").includes("BEGIN MULTICA-RUNTIME"))
  assert.ok(!fs.existsSync(path.join(attach, ".agents", "skills", "multi-file", "SKILL.md")))
  const fallback = res.skillInjection.inlineFallbacks.find((f) => f.name === "multi-file")
  assert.equal(fallback?.reason, "skill-dir-has-extra-files")
  assert.deepEqual(res.skillInjection.materialized.map((m) => m.name), ["review-report"])
  // No writes anywhere else: no repository metadata is touched.
  assert.ok(!fs.existsSync(path.join(attach, ".git")))
  assert.ok(!fs.existsSync(path.join(dir, ".git")))

  // The same turn in the next round points at the materialized path.
  const second = await bridge.prepare({
    cwd: dir,
    rawPrompt: `${RAW_PROMPT} multi-file`,
    driverName: "gemini",
    deltaContext: { prior: res.contextManifest, skillInjection: "reference", attachFolder: attach },
  })
  assert.equal(second.contextMode, "delta")
  assert.ok(second.prompt.includes(materialized))

  // An attached folder inside a git repository: nothing is written, skills stay inline.
  const repoAttach = path.join(makeTempDir(t), "repo")
  fs.mkdirSync(path.join(repoAttach, ".git"), { recursive: true })
  const inside = await bridge.prepare({
    cwd: dir,
    rawPrompt: `${RAW_PROMPT} multi-file`,
    driverName: "gemini",
    deltaContext: { prior: res.contextManifest, skillInjection: "reference", attachFolder: repoAttach },
  })
  assert.ok(!fs.existsSync(path.join(repoAttach, ".agents")))
  assert.match(inside.prompt, /输出单行 JSON/)
  assert.ok(inside.skillInjection.inlineFallbacks.every((f) => f.reason === "attach-folder-inside-git-repo"))
  assert.deepEqual(fs.readdirSync(path.join(repoAttach, ".git")), [])

  // No folder attached: Gemini cannot read local paths, so skills stay inline.
  const none = await bridge.prepare({
    cwd: dir,
    rawPrompt: `${RAW_PROMPT} multi-file`,
    driverName: "gemini",
    deltaContext: { prior: res.contextManifest, skillInjection: "reference" },
  })
  assert.match(none.prompt, /输出单行 JSON/)
  assert.ok(none.skillInjection.inlineFallbacks.every((f) => f.reason === "attach-folder-not-configured"))

  // Doubao never materializes: it reads the original path.
  const doubaoFirst = await bridge.prepare({ cwd: dir, rawPrompt: RAW_PROMPT, driverName: "doubao", deltaContext: { prior: {}, skillInjection: "reference", attachFolder: attach } })
  assert.deepEqual(doubaoFirst.skillInjection.materialized, [])
  const doubao = await bridge.prepare({ cwd: dir, rawPrompt: RAW_PROMPT, driverName: "doubao", deltaContext: { prior: doubaoFirst.contextManifest, skillInjection: "reference", attachFolder: attach } })
  assert.equal(doubao.contextMode, "delta")
  assert.deepEqual(doubao.skillInjection.materialized, [])
  assert.ok(doubao.prompt.includes(path.join(dir, ".agents", "skills", "review-report", "SKILL.md")))
})

test("bridge: an unsafe skill name, a blocked skill, a restricted body and a failed write never reach the attached folder", async (t) => {
  const dir = makeIssueDir(t)
  const world = makeWorld()
  writeSkill(dir, "evil..name", ["---", "name: evil..name", "---", "EVILBODY"].join("\n"))
  writeSkill(dir, "secret-skill", ["---", "name: secret-skill", "---", "SECRETBODY"].join("\n"))
  writeSkill(dir, "leaky-skill", ["---", "name: leaky-skill", "---", "LEAKYBODY 严禁转发到工作区外"].join("\n"))
  writeSkill(dir, "jam-skill", ["---", "name: jam-skill", "---", "JAMBODY"].join("\n"))
  const attach = path.join(makeTempDir(t), "attach")
  fs.mkdirSync(attach)
  // The target of jam-skill is already taken by a file, so creating its
  // directory fails on every platform.
  fs.mkdirSync(path.join(attach, ".agents", "skills"), { recursive: true })
  fs.writeFileSync(path.join(attach, ".agents", "skills", "jam-skill"), "not a directory")

  const bridge = makeBridge(world.cliRunner, { blockedDocTitlePatterns: ["secret-skill"] })
  const res = await bridge.prepare({
    cwd: dir,
    rawPrompt: `${RAW_PROMPT} 请按 evil..name、secret-skill、leaky-skill、jam-skill 审查`,
    driverName: "gemini",
    deltaContext: { prior: {}, skillInjection: "reference", attachFolder: attach },
  })

  const byName = new Map(res.skillInjection.inlineFallbacks.map((f) => [f.name, f.reason]))
  // The two failures that are not sensitive fall back to inline text ...
  assert.equal(byName.get("evil..name"), "unsafe-skill-name")
  assert.equal(byName.get("jam-skill"), "write-failed")
  assert.deepEqual([...byName.keys()].sort(), ["evil..name", "jam-skill"])
  // ... while a blocked or restricted skill is neither written nor inlined nor
  // recorded as delivered: it is only named with its original path.
  assert.ok(!res.contextManifest.skills["secret-skill"])
  assert.ok(!res.contextManifest.skills["leaky-skill"])
  // Only the plain skill is written next to the attached folder.
  assert.deepEqual(res.skillInjection.materialized.map((m) => m.name), ["review-report"])
  assert.deepEqual(fs.readdirSync(path.join(attach, ".agents", "skills")).sort(), ["jam-skill", "review-report"])
  assert.ok(fs.statSync(path.join(attach, ".agents", "skills", "jam-skill")).isFile())
  assert.ok(!fs.existsSync(path.join(attach, ".agents", "skills", "secret-skill")))
  assert.ok(!fs.existsSync(path.join(attach, ".agents", "skills", "leaky-skill")))
  assert.ok(!fs.existsSync(path.join(attach, ".agents", "skills", "evil..name")))
  assert.match(res.prompt, /EVILBODY/)
  assert.match(res.prompt, /JAMBODY/)
  // A full turn is the baseline assembly, which inlines every skill body; the
  // sensitive handling governs what is written and what a delta turn carries.

  // The next turn only names the original path of the two sensitive skills.
  const second = await bridge.prepare({
    cwd: dir,
    rawPrompt: `${RAW_PROMPT} 请按 evil..name、secret-skill、leaky-skill、jam-skill 审查`,
    driverName: "gemini",
    deltaContext: { prior: res.contextManifest, skillInjection: "reference", attachFolder: attach },
  })
  assert.equal(second.contextMode, "delta")
  assert.ok(second.prompt.includes(path.join(dir, ".agents", "skills", "secret-skill", "SKILL.md")))
  assert.ok(second.prompt.includes(path.join(dir, ".agents", "skills", "leaky-skill", "SKILL.md")))
  assert.doesNotMatch(second.prompt, /SECRETBODY|LEAKYBODY/)
})

test("bridge: a restricted phrase that only appears past the first 600 characters still blocks materialization", async (t) => {
  const dir = makeIssueDir(t)
  const world = makeWorld()
  const filler = "普通正文段落。".repeat(120)
  const body = `# late-skill\n${filler}\n严禁转发到工作区外`
  writeSkill(dir, "late-skill", ["---", "name: late-skill", "---", body].join("\n"))
  // The phrase sits far behind the first 600 characters of the body.
  assert.ok(body.indexOf("严禁转发到工作区外") > 600)
  const attach = path.join(makeTempDir(t), "attach")
  fs.mkdirSync(attach)
  const bridge = makeBridge(world.cliRunner)
  const res = await bridge.prepare({
    cwd: dir,
    rawPrompt: `${RAW_PROMPT} 请按 late-skill 审查`,
    driverName: "gemini",
    deltaContext: { prior: {}, skillInjection: "reference", attachFolder: attach },
  })
  // Neither written nor inlined, and not recorded as delivered.
  assert.deepEqual(res.skillInjection.materialized.map((m) => m.name), ["review-report"])
  assert.ok(!res.skillInjection.inlineFallbacks.some((f) => f.name === "late-skill"))
  assert.ok(!fs.existsSync(path.join(attach, ".agents", "skills", "late-skill")))
  assert.ok(!res.contextManifest.skills["late-skill"])

  // The next turn only names its original path.
  const second = await bridge.prepare({
    cwd: dir,
    rawPrompt: `${RAW_PROMPT} 请按 late-skill 审查`,
    driverName: "gemini",
    deltaContext: { prior: res.contextManifest, skillInjection: "reference", attachFolder: attach },
  })
  assert.equal(second.contextMode, "delta")
  assert.ok(second.prompt.includes(path.join(dir, ".agents", "skills", "late-skill", "SKILL.md")))
  assert.doesNotMatch(second.prompt, /严禁转发到工作区外/)
})

// ---- harness ----------------------------------------------------------------

function makeHarnessWorld(t, { contextDelta = true, driver: driverOverrides = {}, ledgerDir, ...harnessOpts } = {}) {
  const dir = makeIssueDir(t)
  const ledger = ledgerDir ? null : createContextLedger({ dir: makeTempDir(t) })
  const sent = []
  const turns = []
  const prepared = []
  const logs = []
  let deliverError = null
  let conversationId = "conv-1"
  let peeked = "conv-1"
  const FULL_TEXT = "[角色]\n[项目]\n[任务]\n触发"
  const issueBridge = {
    async prepare(args) {
      prepared.push(args)
      // The delta manifest carries what the ledger held plus the delta; the
      // manifest for a full rebuild is computed afresh and differs here so a
      // test can tell which one the ledger received.
      const manifest = { sections: { project: "p1", taskBody: "t1" }, comments: {}, skills: {}, docs: {} }
      const fullManifest = { sections: { project: "p1", taskBody: "t1" }, comments: { [C1]: "full-c1" }, skills: {}, docs: {} }
      const delta = args.deltaContext
      if (delta && delta.prior && Object.keys(delta.prior).length > 0 && !delta.forceFull && delta.prior.sections?.project === "p1") {
        return { isIssue: true, issueId: ISSUE_ID, parentCommentId: TRIGGER_ID, prompt: "[角色]\n[上下文锚点]\n触发", fullPrompt: FULL_TEXT, projectPaths: [], contextManifest: manifest, fullContextManifest: fullManifest, contextMode: "delta", contextReason: null }
      }
      return { isIssue: true, issueId: ISSUE_ID, parentCommentId: TRIGGER_ID, prompt: FULL_TEXT, fullPrompt: FULL_TEXT, projectPaths: [], contextManifest: delta ? fullManifest : null, fullContextManifest: delta ? fullManifest : null, contextMode: "full", contextReason: "no-ledger" }
    },
    async deliver() {
      if (deliverError) throw deliverError
    },
  }
  const baseRunTurn = async (args) => {
    if (args.prompt.includes("[上下文锚点]")) return { stopReason: "end_turn", finalText: "ok", conversationId: typeof conversationId === "function" ? conversationId(args) : conversationId }
    return { stopReason: "end_turn", finalText: "ok", conversationId: "conv-1", contextUsage: 50, gitSnapshot: { repoDir: "C:/repo", fingerprint: "fp1" } }
  }
  const driver = {
    name: "doubao",
    async createSession() { return { model: "auto", effort: "auto", configOptions: [] } },
    async peekConversation({ prior }) { return typeof peeked === "function" ? peeked(prior) : peeked },
    ...driverOverrides,
    async runTurn(args) {
      turns.push(args)
      return driverOverrides.runTurn ? driverOverrides.runTurn(args) : baseRunTurn(args)
    },
  }
  const harness = createDesktopHarness({
    driver,
    send: (msg) => sent.push(msg),
    issueBridge,
    contextDelta,
    contextLedger: ledger,
    ledgerDir,
    log: (line) => logs.push(line),
    ...harnessOpts,
  })
  const prompt = async (text = RAW_PROMPT) => {
    await harness.handleMessage({ id: 1, method: "session/new", params: { cwd: dir } })
    const sessionId = sent.find((m) => m.method !== "session/update" && m.result?.sessionId).result.sessionId
    sent.length = 0
    await harness.handleMessage({ id: 2, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text }] } })
    return { reply: sent.find((m) => m.id === 2), updates: sent.filter((m) => m.method === "session/update") }
  }
  const scopeKey = `a1:issue:${ISSUE_ID}`
  const readLedger = () => (ledger ? ledger.load(scopeKey) : createContextLedger({ dir: resolveLedgerDir({ dir: ledgerDir }) }).load(scopeKey))
  return { dir, sent, turns, prepared, logs, prompt, readLedger, scopeKey, ledger, set: { peek: (v) => { peeked = v }, conversation: (v) => { conversationId = v }, deliverError: (e) => { deliverError = e } } }
}

test("harness: with the switch off nothing of the ledger is used and the prompt is the baseline one", async (t) => {
  const w = makeHarnessWorld(t, { contextDelta: false })
  await w.prompt()
  assert.equal(w.prepared[0].deltaContext, undefined)
  assert.equal(w.turns[0].prompt.includes("[上下文锚点]"), false)
  assert.equal(w.readLedger(), null)
  assert.ok(!w.logs.some((l) => l.startsWith("context-delta ")))

  const envOff = makeHarnessWorld(t, { contextDelta: true, env: { DESKTOP_ACP_CONTEXT_DELTA: "0" } })
  await envOff.prompt()
  assert.equal(envOff.prepared[0].deltaContext, undefined)
  assert.equal(envOff.readLedger(), null)
})

test("harness: a first turn sends the full prompt and records the conversation; the next turn sends only the delta", async (t) => {
  const w = makeHarnessWorld(t)
  const first = await w.prompt()
  assert.equal(first.reply.result.stopReason, "end_turn")
  assert.deepEqual(w.prepared[0].deltaContext.prior, {})
  assert.equal(w.turns[0].prompt.includes("[上下文锚点]"), false)
  assert.equal(w.turns[0].priorGitSnapshot, undefined)
  const ledger = w.readLedger()
  assert.equal(ledger.conversationId, "conv-1")
  assert.equal(ledger.deltaTurns, 0)
  assert.equal(ledger.lastContextUsage, 50)
  assert.deepEqual(ledger.gitSnapshot, { repoDir: "C:/repo", fingerprint: "fp1" })
  assert.match(w.logs.find((l) => l.startsWith("context-delta ")), /mode=full reason=no-ledger/)

  const second = await w.prompt()
  assert.equal(second.reply.result.stopReason, "end_turn")
  assert.equal(w.prepared[1].deltaContext.prior.conversationId, "conv-1")
  assert.equal(w.turns[1].priorGitSnapshot.fingerprint, "fp1")
  assert.equal(w.turns[1].prompt.includes("[上下文锚点]"), true)
  assert.equal(w.readLedger().deltaTurns, 1)
  assert.match(w.logs.filter((l) => l.startsWith("context-delta ")).at(-1), /mode=delta/)
})

test("harness: a conversation that changed under the ledger is re-anchored in full without the previous snapshot, then recorded on its new id", async (t) => {
  const w = makeHarnessWorld(t)
  await w.prompt()
  w.set.peek("conv-2")
  await w.prompt()
  assert.equal(w.turns[1].prompt.includes("[上下文锚点]"), false)
  assert.equal(w.turns[1].priorGitSnapshot, undefined)
  assert.match(w.logs.filter((l) => l.startsWith("context-delta ")).at(-1), /mode=full reason=preflight-epoch/)
  assert.equal(w.readLedger().conversationId, "conv-1")
  // The re-anchored turn ran in conv-2 but reported the id only after it was
  // rebuilt: the ledger follows the conversation the full prompt landed in.
  assert.equal(w.turns.length, 2)
  // A driver without peek is never trusted with a delta.
  const noPeek = makeHarnessWorld(t, { driver: { peekConversation: undefined } })
  await noPeek.prompt()
  await noPeek.prompt()
  assert.equal(noPeek.turns[1].prompt.includes("[上下文锚点]"), false)
  assert.match(noPeek.logs.filter((l) => l.startsWith("context-delta ")).at(-1), /reason=preflight-unavailable/)
})

test("harness: a delta turn that lands in another conversation is discarded, rebuilt once in full, and never leaks its chunks", async (t) => {
  const w = makeHarnessWorld(t)
  await w.prompt()
  w.set.conversation((args) => (args.prompt.includes("[上下文锚点]") ? "conv-other" : "conv-1"))
  const second = await w.prompt()
  assert.equal(w.turns.length, 3)
  assert.equal(w.turns[1].prompt.includes("[上下文锚点]"), true)
  assert.equal(w.turns[2].prompt.includes("[上下文锚点]"), false)
  assert.equal(w.turns[2].priorGitSnapshot, undefined)
  assert.equal(second.reply.result.finalText, "ok")
  assert.ok(w.logs.some((l) => l.includes("context-delta dirty turn")))
  assert.equal(w.readLedger().conversationId, "conv-1")
  // The rebuild sent the full prompt, so the ledger holds the manifest of the
  // full assembly — not the delta the other conversation received.
  assert.deepEqual(w.readLedger().comments, { [C1]: "full-c1" })
  assert.equal(w.readLedger().deltaTurns, 0)

  // Rebuild that fails: error to the client, nothing delivered, ledger byte-identical.
  const before = JSON.stringify(w.readLedger())
  let fullTurns = 0
  const failing = makeHarnessWorld(t, {
    driver: {
      async runTurn(args) {
        if (args.prompt.includes("[上下文锚点]")) return { stopReason: "end_turn", finalText: "dirty", conversationId: "conv-other" }
        fullTurns += 1
        if (fullTurns === 1) return { stopReason: "end_turn", finalText: "ok", conversationId: "conv-1" }
        throw new Error("rebuild failed")
      },
    },
  })
  await failing.prompt()
  const ledgerBefore = JSON.stringify(failing.readLedger())
  const res = await failing.prompt()
  assert.equal(res.reply.error.code, -32000)
  assert.equal(failing.turns.length, 3)
  assert.equal(JSON.stringify(failing.readLedger()), ledgerBefore)
  assert.equal(JSON.stringify(w.readLedger()), before)
})

test("harness: the ledger is written only after delivery, never for a turn without a conversation id, and reset after the turn limit or a usage drop", async (t) => {
  const w = makeHarnessWorld(t)
  await w.prompt()
  const before = JSON.stringify(w.readLedger())
  w.set.deliverError(new Error("post failed"))
  const failed = await w.prompt()
  assert.equal(failed.reply.error.code, -32000)
  assert.equal(JSON.stringify(w.readLedger()), before)

  const noId = makeHarnessWorld(t, { driver: { async runTurn() { return { stopReason: "end_turn", finalText: "ok" } } } })
  await noId.prompt()
  assert.equal(noId.readLedger(), null)
  assert.ok(noId.logs.some((l) => l.includes("reason=no-conversation-id")))

  const limited = makeHarnessWorld(t, { maxDeltaTurns: 2 })
  await limited.prompt()
  await limited.prompt()
  assert.equal(limited.readLedger().deltaTurns, 1)
  await limited.prompt()
  assert.equal(limited.readLedger().deltaTurns, 2)
  await limited.prompt()
  assert.equal(limited.readLedger().deltaTurns, 0)
  assert.match(limited.logs.filter((l) => l.startsWith("context-delta ")).at(-1), /reason=max-delta-turns/)

  const dropping = makeHarnessWorld(t, { driver: { async runTurn(args) { return { stopReason: "end_turn", finalText: "ok", conversationId: "conv-1", contextUsage: args.prompt.includes("[上下文锚点]") ? 10 : 50 } } } })
  await dropping.prompt()
  const dropBefore = JSON.stringify(dropping.readLedger())
  await dropping.prompt()
  assert.equal(JSON.stringify(dropping.readLedger()), dropBefore)
  assert.ok(dropping.logs.some((l) => l.includes("reason=usage-drop")))
})

test("harness: after a usage drop the next turn re-anchors in full and its own usage becomes the baseline", async (t) => {
  const usages = [50, 10, 10, 12, 12]
  const w = makeHarnessWorld(t, { driver: { async runTurn(args) { return { stopReason: "end_turn", finalText: "ok", conversationId: "conv-1", contextUsage: usages[w.turns.length - 1] } } } })
  await w.prompt()
  assert.equal(w.readLedger().lastContextUsage, 50)
  // A delta turn that reports most of the context gone is delivered but not
  // recorded: the ledger stays as it was.
  await w.prompt()
  assert.equal(w.turns[1].prompt.includes("[上下文锚点]"), true)
  assert.equal(w.readLedger().lastContextUsage, 50)
  // The next turn must not trust that ledger for a delta: it sends the full
  // prompt, and records its (low) usage as the new baseline.
  await w.prompt()
  assert.equal(w.turns[2].prompt.includes("[上下文锚点]"), false)
  assert.match(w.logs.filter((l) => l.startsWith("context-delta ")).at(-1), /mode=full reason=usage-drop/)
  assert.equal(w.readLedger().lastContextUsage, 10)
  assert.equal(w.readLedger().deltaTurns, 0)
  // From there deltas resume: 12 against a baseline of 10 is no drop.
  await w.prompt()
  assert.equal(w.turns[3].prompt.includes("[上下文锚点]"), true)
  assert.equal(w.readLedger().deltaTurns, 1)
  await w.prompt()
  assert.equal(w.turns[4].prompt.includes("[上下文锚点]"), true)
  assert.equal(w.readLedger().lastContextUsage, 12)
})

test("harness: a turn that cannot be bound to a conversation keeps the scope on the full prompt until a commit succeeds", async (t) => {
  const outcomes = [
    { conversationId: "conv-1" }, // first turn
    {}, // delta lands nowhere identifiable
    {}, // and neither does the rebuild
    { conversationId: "conv-1" }, // full re-anchor
    { conversationId: "conv-1" }, // delta again
  ]
  const w = makeHarnessWorld(t, { driver: { async runTurn() { return { stopReason: "end_turn", finalText: "ok", contextUsage: 50, ...outcomes[w.turns.length - 1] } } } })
  await w.prompt()
  const before = JSON.stringify(w.readLedger())
  await w.prompt()
  assert.equal(w.turns.length, 3)
  assert.equal(w.turns[2].prompt.includes("[上下文锚点]"), false)
  assert.ok(w.logs.some((l) => l.includes("reason=no-conversation-id")))
  assert.equal(JSON.stringify(w.readLedger()), before)
  // The ledger still names conv-1 and the scope is still on conv-1, so a
  // delta would be trusted by the preflight alone: it must not be.
  await w.prompt()
  assert.equal(w.turns[3].prompt.includes("[上下文锚点]"), false)
  assert.match(w.logs.filter((l) => l.startsWith("context-delta ")).at(-1), /mode=full reason=no-conversation-id/)
  assert.equal(w.readLedger().deltaTurns, 0)
  await w.prompt()
  assert.equal(w.turns[4].prompt.includes("[上下文锚点]"), true)
  assert.equal(w.readLedger().deltaTurns, 1)
})

// A harness restart: a new harness on the same ledger directory. Its ledger
// still names conv-1 and the scope still peeks as conv-1, so the preflight
// alone would trust a delta; only the stored force-full mark keeps the scope on
// the full prompt.
const markStore = (ledgerDir, scopeKey) => createContextLedger({ dir: resolveLedgerDir({ dir: ledgerDir }) }).forceFull(scopeKey)

test("harness: the force-full mark outlives the harness — after a usage drop and a restart the next turn is still the full prompt", async (t) => {
  const ledgerDir = makeTempDir(t)
  const usages = [50, 10, 10, 12]
  let runs = 0
  const runTurn = async () => ({ stopReason: "end_turn", finalText: "ok", conversationId: "conv-1", contextUsage: usages[runs++] })
  const first = makeHarnessWorld(t, { ledgerDir, driver: { runTurn } })
  await first.prompt()
  await first.prompt()
  assert.equal(first.turns[1].prompt.includes("[上下文锚点]"), true)
  const ledgerBefore = JSON.stringify(first.readLedger())
  assert.equal(JSON.parse(ledgerBefore).lastContextUsage, 50)
  assert.equal(markStore(ledgerDir, first.scopeKey), "usage-drop")

  const restarted = makeHarnessWorld(t, { ledgerDir, driver: { runTurn } })
  assert.equal(JSON.stringify(restarted.readLedger()), ledgerBefore)
  await restarted.prompt()
  assert.equal(restarted.turns[0].prompt.includes("[上下文锚点]"), false)
  assert.match(restarted.logs.filter((l) => l.startsWith("context-delta ")).at(-1), /mode=full reason=usage-drop/)
  assert.equal(restarted.readLedger().lastContextUsage, 10)
  assert.equal(restarted.readLedger().deltaTurns, 0)
  assert.equal(markStore(ledgerDir, restarted.scopeKey), "")
  // The commit cleared the mark: deltas resume.
  await restarted.prompt()
  assert.equal(restarted.turns[1].prompt.includes("[上下文锚点]"), true)
  assert.equal(restarted.readLedger().deltaTurns, 1)
})

test("harness: the force-full mark outlives the harness — a turn without a conversation id keeps the restarted harness on the full prompt until a commit succeeds", async (t) => {
  const ledgerDir = makeTempDir(t)
  let withId = true
  const runTurn = async () => ({ stopReason: "end_turn", finalText: "ok", contextUsage: 50, ...(withId ? { conversationId: "conv-1" } : {}) })
  const first = makeHarnessWorld(t, { ledgerDir, driver: { runTurn } })
  await first.prompt()
  const ledgerBefore = JSON.stringify(first.readLedger())
  withId = false
  await first.prompt()
  assert.equal(first.turns.length, 3)
  assert.equal(JSON.stringify(first.readLedger()), ledgerBefore)
  assert.equal(markStore(ledgerDir, first.scopeKey), "no-conversation-id")

  withId = true
  const restarted = makeHarnessWorld(t, { ledgerDir, driver: { runTurn } })
  await restarted.prompt()
  assert.equal(restarted.turns[0].prompt.includes("[上下文锚点]"), false)
  assert.match(restarted.logs.filter((l) => l.startsWith("context-delta ")).at(-1), /mode=full reason=no-conversation-id/)
  assert.equal(restarted.readLedger().conversationId, "conv-1")
  assert.equal(restarted.readLedger().deltaTurns, 0)
  assert.equal(markStore(ledgerDir, restarted.scopeKey), "")
  await restarted.prompt()
  assert.equal(restarted.turns[1].prompt.includes("[上下文锚点]"), true)
  assert.equal(restarted.readLedger().deltaTurns, 1)
})

// A mark that cannot be written to disk is still a mark for the process that
// could not write it: the scope must not fall back to a delta in that process.
test("harness: a force-full mark that cannot be written still keeps the running harness on the full prompt", async (t) => {
  const ledgerDir = makeTempDir(t)
  const store = createContextLedger({ dir: resolveLedgerDir({ dir: ledgerDir }) })
  const unwritable = { ...store, markForceFull() { throw new Error("injected EACCES") } }
  const usages = [50, 10, 10, 12]
  let runs = 0
  const runTurn = async () => ({ stopReason: "end_turn", finalText: "ok", conversationId: "conv-1", contextUsage: usages[runs++] })
  const w = makeHarnessWorld(t, { ledgerDir, contextLedger: unwritable, driver: { runTurn } })
  await w.prompt()
  await w.prompt()
  assert.equal(w.turns[1].prompt.includes("[上下文锚点]"), true)
  assert.equal(w.readLedger().lastContextUsage, 50)
  // The write failed and nothing was left on disk.
  assert.equal(markStore(ledgerDir, w.scopeKey), "")
  assert.ok(w.logs.some((l) => l.includes("force-full mark failed")))

  await w.prompt()
  assert.equal(w.turns[2].prompt.includes("[上下文锚点]"), false)
  assert.match(w.logs.filter((l) => l.startsWith("context-delta ")).at(-1), /mode=full reason=usage-drop/)
  assert.equal(w.readLedger().lastContextUsage, 10)
  // The commit cleared the mark: deltas resume.
  await w.prompt()
  assert.equal(w.turns[3].prompt.includes("[上下文锚点]"), true)
  assert.equal(w.readLedger().deltaTurns, 1)
})

test("harness: the driver's attach folder reaches the bridge only on a delta turn", async (t) => {
  const w = makeHarnessWorld(t, { driver: { resolveAttachFolder: () => "C:/attach" } })
  await w.prompt()
  assert.equal(w.prepared[0].deltaContext.attachFolder, undefined)
  await w.prompt()
  assert.equal(w.prepared[1].deltaContext.attachFolder, "C:/attach")
  const throwing = makeHarnessWorld(t, { driver: { resolveAttachFolder: () => { throw new Error("nope") } } })
  await throwing.prompt()
  await throwing.prompt()
  assert.equal(throwing.prepared[1].deltaContext.attachFolder, undefined)
})

test("ledger: directory resolution, file naming and reset", (t) => {
  const home = makeTempDir(t)
  const explicit = makeTempDir(t)
  assert.equal(resolveLedgerDir({ dir: explicit, env: {}, homeDir: home }), explicit)
  assert.equal(resolveLedgerDir({ env: { DESKTOP_ACP_CONTEXT_LEDGER_DIR: home }, homeDir: home }), home)
  assert.equal(resolveLedgerDir({ env: { LOCALAPPDATA: home }, homeDir: home }), path.join(home, "multica-desktop-acp", "context-ledger"))
  assert.equal(resolveLedgerDir({ env: {}, homeDir: home }), path.join(home, "multica-desktop-acp", "context-ledger"))
  const dir = makeTempDir(t)
  const ledger = createContextLedger({ dir })
  assert.equal(ledger.load("s"), null)
  assert.equal(ledger.reset("s"), false)
  ledger.commit("s", { driver: "doubao", conversationId: "c", sections: {}, comments: {}, skills: {}, docs: {}, gitSnapshot: null, deltaTurns: 0 })
  assert.equal(fs.existsSync(path.join(dir, ledgerFileName("s"))), true)
  assert.equal(ledger.load("s").conversationId, "c")
  assert.equal(ledger.reset("s"), true)
  assert.equal(ledger.load("s"), null)
  assert.throws(() => ledger.commit("", { driver: "d", conversationId: "c" }), TypeError)
  fs.writeFileSync(path.join(dir, ledgerFileName("bad")), "{not json", "utf8")
  assert.equal(ledger.load("bad"), null)
})

// ---- Gemini snapshot fingerprint -------------------------------------------

const GIT = process.env.GIT_BIN || "git"
function gitIn(repo, args) {
  return execFileSync(GIT, ["-c", `safe.directory=${repo.replace(/\\/g, "/")}`, ...args], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
}
const gitExecImpl = (command, args, { cwd }) => {
  try {
    return Promise.resolve({ ok: true, stdout: gitIn(cwd, args), stderr: "", code: 0, timedOut: false })
  } catch (e) {
    return Promise.resolve({ ok: false, stdout: e.stdout ?? "", stderr: String(e.stderr ?? e.message), code: e.status ?? 1, timedOut: false })
  }
}
const SNAP_HEAD = "近期提交（git log"
const SNAP_STATUS = "工作区状态"

test("gemini: an unchanged repository replaces the git snapshot by one line; any change sends the full snapshot again", async (t) => {
  const root = makeTempDir(t)
  const repo = path.join(root, "repo")
  fs.mkdirSync(repo)
  gitIn(repo, ["init"])
  gitIn(repo, ["config", "user.name", "T"])
  gitIn(repo, ["config", "user.email", "t@example.com"])
  fs.writeFileSync(path.join(repo, "README.md"), "# demo\n")
  gitIn(repo, ["add", "."])
  gitIn(repo, ["commit", "-m", "initial"])
  const head = gitIn(repo, ["rev-parse", "HEAD"]).trim()

  const fp = await captureRepoFingerprint(repo, { execImpl: gitExecImpl })
  const key = repoFingerprintKey(fp)
  assert.equal(fp.available, true)
  assert.match(key, /^[0-9a-f]{64}$/)
  assert.equal(repoFingerprintKey({ available: false }), "")
  assert.equal(isPriorSnapshotUnchanged({ repoDir: repo, fingerprint: key }, fp, repo), true)
  assert.equal(isPriorSnapshotUnchanged({ repoDir: repo.toUpperCase() + path.sep, fingerprint: key }, fp, repo), true)
  assert.equal(isPriorSnapshotUnchanged({ repoDir: repo, fingerprint: "other" }, fp, repo), false)
  assert.equal(isPriorSnapshotUnchanged({ repoDir: path.join(root, "elsewhere"), fingerprint: key }, fp, repo), false)
  assert.equal(isPriorSnapshotUnchanged({ repoDir: repo }, fp, repo), false)
  assert.equal(isPriorSnapshotUnchanged(null, fp, repo), false)
  assert.ok(buildUnchangedSnapshotLine(repo, fp).includes(`Git 状态同上一轮（HEAD ${head.slice(0, 12)}）`))

  const prompts = []
  const driver = createGeminiDriver({
    defaultFolder: root,
    pollIntervalMs: 5,
    workDir: root,
    stateDir: "",
    assistConfig: { enabled: true, preSnapshot: true, commandProxy: false, postVerify: false },
    assistExecImpl: gitExecImpl,
    runBridge: async (args) => {
      if (args[0] === "task") {
        prompts.push(fs.readFileSync(args[args.indexOf("--prompt-file") + 1], "utf8"))
        return { job_id: "job-snap", status: "completed", answer: "ok" }
      }
      throw new Error(`unexpected: ${args.join(" ")}`)
    },
  })
  const session = { model: "auto", effort: "auto" }
  const first = await driver.runTurn({ sessionId: "s1", session, prompt: "审查 README", cwd: repo, signal: new AbortController().signal })
  assert.match(prompts[0], new RegExp(SNAP_HEAD))
  assert.match(prompts[0], new RegExp(SNAP_STATUS))
  assert.deepEqual(first.gitSnapshot, { repoDir: repo, fingerprint: key })

  const second = await driver.runTurn({ sessionId: "s2", session, prompt: "继续", cwd: repo, signal: new AbortController().signal, priorGitSnapshot: first.gitSnapshot })
  assert.match(prompts[1], /Git 状态同上一轮/)
  assert.doesNotMatch(prompts[1], new RegExp(SNAP_HEAD))
  assert.ok(prompts[1].length < prompts[0].length)
  assert.deepEqual(second.gitSnapshot, first.gitSnapshot)

  fs.writeFileSync(path.join(repo, "README.md"), "# demo\n\nchanged\n")
  const third = await driver.runTurn({ sessionId: "s3", session, prompt: "继续", cwd: repo, signal: new AbortController().signal, priorGitSnapshot: first.gitSnapshot })
  assert.match(prompts[2], new RegExp(SNAP_HEAD))
  assert.match(prompts[2], /未暂存改动摘要/)
  assert.notEqual(third.gitSnapshot.fingerprint, key)

  // No prior (new conversation or ledger reset), a failed turn and a cancelled
  // turn: the full snapshot goes out, and nothing is recorded for the failures.
  const noPrior = await driver.runTurn({ sessionId: "s4", session, prompt: "继续", cwd: repo, signal: new AbortController().signal })
  assert.match(prompts[3], new RegExp(SNAP_HEAD))
  assert.equal(noPrior.gitSnapshot.fingerprint, third.gitSnapshot.fingerprint)
  const controller = new AbortController()
  const cancelling = createGeminiDriver({
    defaultFolder: root,
    pollIntervalMs: 5,
    workDir: root,
    stateDir: "",
    assistConfig: { enabled: true, preSnapshot: true, commandProxy: false, postVerify: false },
    assistExecImpl: gitExecImpl,
    runBridge: async (args) => {
      if (args[0] === "task") {
        controller.abort()
        return { job_id: "job-cancel", status: "running" }
      }
      if (args[0] === "stop") return { job_id: "job-cancel", status: "cancelled" }
      throw new Error(`unexpected: ${args.join(" ")}`)
    },
  })
  const cancelled = await cancelling.runTurn({ sessionId: "s5", session, prompt: "继续", cwd: repo, signal: controller.signal, priorGitSnapshot: third.gitSnapshot })
  assert.equal(cancelled.stopReason, "cancelled")
  assert.equal("gitSnapshot" in cancelled, false)
})

test("acp runtime: --context-delta and --no-context-delta are parsed and kept out of the passthrough", () => {
  const parsed = parseRuntimeArgs(["--context-delta", "--foo", "bar"])
  assert.equal(parsed.contextDelta, true)
  assert.ok(!parsed.passthrough.includes("--context-delta"))
  assert.equal(parseRuntimeArgs(["--foo"]).contextDelta, false)

  const disabled = parseRuntimeArgs(["--context-delta", "--no-context-delta", "--foo"])
  assert.equal(disabled.contextDelta, false)
  assert.ok(!disabled.passthrough.includes("--no-context-delta"))

  const reenabled = parseRuntimeArgs(["--context-delta", "--no-context-delta", "--context-delta"])
  assert.equal(reenabled.contextDelta, true)
})

test("default launcher scripts enable --context-delta before user arguments", () => {
  const repoRoot = path.resolve(import.meta.dirname, "..")
  for (const rel of ["scripts/doubao-isolated-acp.cmd", "scripts/gemini-acp.cmd"]) {
    const content = fs.readFileSync(path.join(repoRoot, rel), "utf8")
    assert.match(content, /acp-runtime\.mjs"\s+--driver\s+(?:doubao|gemini)\s+--context-delta\s+%\*/)
  }
})

test("bridge: blocked and restricted skills are never inlined for Gemini even inside a git repo or without attachFolder", async (t) => {
  const world = makeWorld()
  const dir = makeIssueDir(t)
  writeSkill(dir, "s2-secret", "---\nname: s2-secret\n---\n# 机密\nSSH_KEY_MATERIAL_SHOULD_NOT_LEAK")
  const repoAttach = fs.mkdtempSync(path.join(os.tmpdir(), "delta-git-attach-"))
  fs.mkdirSync(path.join(repoAttach, ".git"))
  t.after(() => fs.rmSync(repoAttach, { recursive: true, force: true }))
  const bridge = makeBridge(world.cliRunner, {
    bridgeConfig: {
      skillInjection: "reference",
      driverBlockedDocTitlePatterns: { gemini: ["s2-secret"] },
    },
  })
  const first = await bridge.prepare({ cwd: dir, rawPrompt: RAW_PROMPT, driverName: "gemini", deltaContext: { prior: {}, skillInjection: "reference" } })
  const insideRepo = await bridge.prepare({
    cwd: dir,
    rawPrompt: RAW_PROMPT,
    driverName: "gemini",
    deltaContext: { prior: first.contextManifest, skillInjection: "reference", attachFolder: repoAttach },
  })
  assert.doesNotMatch(insideRepo.prompt, /SSH_KEY_MATERIAL_SHOULD_NOT_LEAK/)
  const noAttach = await bridge.prepare({
    cwd: dir,
    rawPrompt: RAW_PROMPT,
    driverName: "gemini",
    deltaContext: { prior: first.contextManifest, skillInjection: "reference" },
  })
  assert.doesNotMatch(noAttach.prompt, /SSH_KEY_MATERIAL_SHOULD_NOT_LEAK/)
})

test("bridge: materializeSkillBody never overwrites source SKILL.md in place when attachFolder equals cwd", async (t) => {
  const world = makeWorld()
  const dir = makeIssueDir(t)
  const origContent = "---\nname: review-report\ndescription: keep frontmatter\n---\n# 审查规范\n输出单行 JSON。\n"
  const skillPath = path.join(dir, ".agents", "skills", "review-report", "SKILL.md")
  fs.writeFileSync(skillPath, origContent, "utf8")
  const bridge = makeBridge(world.cliRunner, { bridgeConfig: { skillInjection: "reference" } })
  await bridge.prepare({
    cwd: dir,
    rawPrompt: RAW_PROMPT,
    driverName: "gemini",
    deltaContext: { prior: {}, skillInjection: "reference", attachFolder: dir },
  })
  assert.equal(fs.readFileSync(skillPath, "utf8"), origContent)
})

test("gemini: delta turn with non-git cwd still resolves repoDir via priorGitSnapshot.repoDir", async (t) => {
  const root = makeTempDir(t)
  const workdir = path.join(root, "zhan-999", "workdir")
  const repo = path.join(root, "repos", "demo")
  fs.mkdirSync(workdir, { recursive: true })
  fs.mkdirSync(repo, { recursive: true })
  gitIn(repo, ["init"])
  gitIn(repo, ["config", "user.email", "test@example.com"])
  gitIn(repo, ["config", "user.name", "Test"])
  fs.writeFileSync(path.join(repo, "README.md"), "# demo\n")
  gitIn(repo, ["add", "README.md"])
  gitIn(repo, ["commit", "-m", "init"])

  const fp = await captureRepoFingerprint(repo, { execImpl: gitExecImpl })
  const key = repoFingerprintKey(fp)
  const prompts = []
  const driver = createGeminiDriver({
    defaultFolder: root,
    pollIntervalMs: 5,
    workDir: root,
    stateDir: "",
    assistConfig: { enabled: true, preSnapshot: true, commandProxy: false, postVerify: false },
    assistExecImpl: gitExecImpl,
    runBridge: async (args) => {
      if (args[0] === "task") {
        prompts.push(fs.readFileSync(args[args.indexOf("--prompt-file") + 1], "utf8"))
        return { job_id: "job-nongit", status: "completed", answer: "ok" }
      }
      throw new Error(`unexpected: ${args.join(" ")}`)
    },
  })
  const res = await driver.runTurn({
    sessionId: "s-delta",
    session: { model: "auto", effort: "auto" },
    prompt: "[上下文锚点]\n工单：demo\n[本轮补充说明]\n继续审查",
    cwd: workdir,
    signal: new AbortController().signal,
    priorGitSnapshot: { repoDir: repo, fingerprint: key },
  })
  assert.match(prompts[0], /Git 状态同上一轮/)
  assert.deepEqual(res.gitSnapshot, { repoDir: repo, fingerprint: key })
})

test("harness: two concurrent ACP sessions on the same scope serialize cleanly without clobbering the ledger", async (t) => {
  const world = makeWorld()
  const dir = makeIssueDir(t)
  const ledgerDir = makeTempDir(t)
  const bridge = makeBridge(world.cliRunner)
  const order = []
  let active = 0
  let maxActive = 0
  const replies = []
  const driver = {
    name: "doubao",
    models: [{ value: "m1", name: "m1" }],
    defaultModel: "m1",
    async peekConversation() { return "conv-same" },
    async runTurn({ sessionId }) {
      active += 1
      maxActive = Math.max(maxActive, active)
      order.push(`start:${sessionId}`)
      await new Promise((r) => setTimeout(r, 30))
      order.push(`end:${sessionId}`)
      active -= 1
      return { stopReason: "end_turn", finalText: `reply:${sessionId}`, conversationId: "conv-same" }
    },
  }
  const harness = createDesktopHarness({
    driver,
    issueBridge: bridge,
    maxConcurrency: 4,
    contextDelta: true,
    ledgerDir,
    send: (msg) => replies.push(msg),
    log: () => {},
  })
  await harness.handleMessage({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: dir } })
  await harness.handleMessage({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: dir } })
  const s1 = replies.find((m) => m.id === 1).result.sessionId
  const s2 = replies.find((m) => m.id === 2).result.sessionId
  await Promise.all([
    harness.handleMessage({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: s1, prompt: [{ type: "text", text: RAW_PROMPT }] } }),
    harness.handleMessage({ jsonrpc: "2.0", id: 4, method: "session/prompt", params: { sessionId: s2, prompt: [{ type: "text", text: RAW_PROMPT }] } }),
  ])
  assert.equal(maxActive, 1)
  assert.deepEqual(order, [`start:${s1}`, `end:${s1}`, `start:${s2}`, `end:${s2}`])
})
