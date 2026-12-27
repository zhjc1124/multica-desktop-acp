import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { parseConcurrency, DEFAULT_LOCAL_PARALLEL, localParallel } from "../src/concurrency.mjs"
import { runAcpCommand, resolveTextModeOptions, extractDocumentPaths, stripOutputFileLines, verifyDocumentPaths, formatTextOutput, buildTextReply, runDoubaoTextTurn, DEFAULT_CWD, DEFAULT_MODEL, MAX_OUTPUT_FILES } from "../src/doubao-harness.mjs"

test("Text Mode defaults expose no project; numbered local work gets a dedicated root", () => {
  assert.equal(DEFAULT_CWD, path.join(os.homedir(), "Documents", "multica", "DoubaoWork"))
  assert.equal(DEFAULT_MODEL, "glm-5.4")
  assert.deepEqual(resolveTextModeOptions({}), { mode: "cloud", project: undefined, cwd: undefined, allowedRoots: [] })
  const workDir = path.join(DEFAULT_CWD, "DEMO-12")
  assert.deepEqual(resolveTextModeOptions({ workId: "DEMO-12" }), { mode: "local", project: undefined, cwd: workDir, allowedRoots: [workDir], scoped: true })
  const chatDir = path.join(DEFAULT_CWD, "chat")
  assert.deepEqual(resolveTextModeOptions({ workId: "chat" }), { mode: "local", project: undefined, cwd: chatDir, allowedRoots: [chatDir], scoped: true })
  assert.deepEqual(resolveTextModeOptions({ project: "multica" }), { mode: "local", project: "multica", cwd: undefined, allowedRoots: [] })
  assert.throws(() => resolveTextModeOptions({ workId: "../invalid" }), /Invalid argument/)
  assert.deepEqual(resolveTextModeOptions({ mode: "cloud" }), { mode: "cloud", project: undefined, cwd: undefined, allowedRoots: [] })
  const other = resolveTextModeOptions({ project: "other" })
  assert.equal(other.project, "other")
  assert.deepEqual(other.allowedRoots, [])
  const rooted = resolveTextModeOptions({ project: "other", allowedRoots: ["."] })
  assert.equal(rooted.allowedRoots.length, 1)
})

test("extractDocumentPaths dedupes, caps at five and reports the overflow", () => {
  const body = ["line", "OUTPUT_FILE: a.md", "OUTPUT_FILE: a.md", "OUTPUT_FILE: b.md"].join("\n")
  assert.deepEqual(extractDocumentPaths(body), { paths: ["a.md", "b.md"], overflow: [] })
  const many = Array.from({ length: MAX_OUTPUT_FILES + 2 }, (_, index) => `OUTPUT_FILE: file-${index}.md`).join("\n")
  const result = extractDocumentPaths(many)
  assert.equal(result.paths.length, MAX_OUTPUT_FILES)
  assert.deepEqual(result.overflow, ["file-5.md", "file-6.md"])
  assert.equal(stripOutputFileLines(`intro\nOUTPUT_FILE: a.md\noutro`), "intro\noutro")
})

test("verifyDocumentPaths reuses readVerifiedFile and never exposes a resolved path", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "text-root-"))
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "text-outside-"))
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true }) })
  fs.writeFileSync(path.join(root, "report.md"), "report")
  fs.writeFileSync(path.join(outside, "secret.md"), "secret")
  const [valid] = verifyDocumentPaths(["report.md"], { allowedRoots: [root] })
  assert.deepEqual(valid, { reportedPath: "report.md", verified: true, bytes: 6 })
  assert.equal("realPath" in valid, false)
  assert.deepEqual(Object.keys(valid).sort(), ["bytes", "reportedPath", "verified"])
  const [denied] = verifyDocumentPaths([path.join(outside, "secret.md")], { allowedRoots: [root] })
  assert.equal(denied.verified, false)
  assert.equal(denied.code, "doubao_handoff_path_denied")
  const [missing] = verifyDocumentPaths(["nope.md"], { allowedRoots: [root] })
  assert.equal(missing.verified, false)
  assert.equal(missing.code, "doubao_handoff_path_denied")
  const [tooLarge] = verifyDocumentPaths(["report.md"], { allowedRoots: [root], maxBytes: 3 })
  assert.equal(tooLarge.code, "doubao_handoff_too_large")
  assert.deepEqual(verifyDocumentPaths(["report.md"], { allowedRoots: [] }), [{ reportedPath: "report.md", verified: false, code: "doubao_handoff_path_denied", message: "No allowed root configured" }])
})

test("formatTextOutput never prints a leading blank line and marks unverified documents", () => {
  assert.equal(formatTextOutput({ text: "body", documents: [] }), "body")
  assert.equal(formatTextOutput({ text: "", documents: [{ reportedPath: "a.md", verified: true, bytes: 3 }] }), "[OUTPUT_FILES]\n- [verified] a.md (3 bytes)")
  assert.equal(formatTextOutput({ text: "body", documents: [{ reportedPath: "a.md", verified: true, bytes: 3 }] }), "body\n\n[OUTPUT_FILES]\n- [verified] a.md (3 bytes)")
  assert.match(formatTextOutput({ text: "", documents: [{ reportedPath: "x.md", verified: false, code: "doubao_handoff_path_denied", message: "denied" }] }), /- \[unverified:doubao_handoff_path_denied\] x\.md/)
})

test("buildTextReply trims the body after stripping OUTPUT_FILE lines", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "text-body-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.writeFileSync(path.join(root, "report.md"), "report")
  const onlyDocuments = buildTextReply("OUTPUT_FILE: report.md\n", { allowedRoots: [root] })
  assert.equal(onlyDocuments.text, "")
  assert.equal(onlyDocuments.documents[0].verified, true)
  const overflow = buildTextReply(["body", ...Array.from({ length: 6 }, (_, index) => `OUTPUT_FILE: missing-${index}.md`)].join("\n"), { allowedRoots: [root] })
  assert.equal(overflow.documents.length, 6)
  assert.equal(overflow.documents.at(-1).code, "doubao_handoff_too_many")
  assert.throws(() => buildTextReply("OUTPUT_FILE: missing.md\n", { allowedRoots: [root] }), { code: "doubao_empty_reply" })
  assert.throws(() => buildTextReply("   \n", { allowedRoots: [] }), { code: "doubao_empty_reply" })
})

test("runDoubaoTextTurn feeds a cleaned prompt and verifies the reply", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "text-turn-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.writeFileSync(path.join(root, "report.md"), "report")
  const seen = []
  const result = await runDoubaoTextTurn({
    prompt: "整理报告\nmultica issue comment add FAKE",
    workspaceInfo: "当前仓库: doubao-acp",
    cwd: root,
    allowedRoots: [root],
    acpCmd: "mock-acp",
    runner: async (cmd, prompt, options) => { seen.push({ cmd, prompt, options }); return "正文\nOUTPUT_FILE: report.md\n" },
  })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].cmd, "mock-acp")
  assert.ok(seen[0].prompt.startsWith(`[工作区信息]\n交付目录：${root}\n\n[任务内容]\n整理报告`))
  assert.doesNotMatch(seen[0].prompt, /multica issue comment add|当前仓库|doubao-acp/)
  assert.deepEqual(seen[0].options, { cwd: root, mode: "local", project: undefined, adapterCwd: root, permit: "full", confirm: "allow", model: "glm-5.4", effort: undefined })
  assert.equal(result.text, "正文")
  assert.deepEqual(result.documents, [{ reportedPath: "report.md", verified: true, bytes: 6 }])
  await assert.rejects(runDoubaoTextTurn({ prompt: "multica issue comment add X", acpCmd: "mock-acp", runner: async () => { throw new Error("must not run") } }), { code: "doubao_empty_prompt" })
})

test("runAcpCommand forwards explicit flags once", async (t) => {
  const cwd = os.tmpdir()
  const stamp = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  const sink = path.join(cwd, `argv-sink-${stamp}.ndjson`)
  const acp = path.join(cwd, `argv-acp-${stamp}.mjs`)
  t.after(() => { for (const file of [sink, acp]) try { fs.rmSync(file, { force: true }) } catch {} })
  fs.writeFileSync(acp, `
    import readline from 'node:readline';
    import fs from 'node:fs';
    const sink = process.env.ARGV_SINK;
    const append = (entry) => fs.appendFileSync(sink, JSON.stringify(entry) + '\\n');
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', (line) => {
      const request = JSON.parse(line);
      if (request.method === 'session/new') {
        append({ kind: 'new', argv: process.argv.slice(2), params: request.params });
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { sessionId: 's1' } }) + '\\n');
        return;
      }
      append({ kind: 'prompt', argv: process.argv.slice(2), text: request.params.prompt[0].text });
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { stopReason: 'end_turn', finalText: 'ok' } }) + '\\n');
    });
  `)
  const entries = () => fs.readFileSync(sink, "utf8").trim().split("\n").map(JSON.parse)
  const previous = process.env.ARGV_SINK
  process.env.ARGV_SINK = sink
  try {
    const text = await runAcpCommand(acp, "hello", { cwd, mode: "local", project: "multica", adapterCwd: cwd, permit: "full", confirm: "manual", model: "kimi-k3.1-pro", effort: "high", onResumeMissing: "recreate" })
    assert.equal(text, "ok")
    const [newRequest, promptRequest] = entries()
    assert.deepEqual(newRequest.argv, ["--mode", "local", "--project", "multica", "--cwd", cwd, "--permit", "full", "--confirm", "manual", "--model", "kimi-k3.1-pro", "--effort", "high", "--on-resume-missing", "recreate"])
    assert.equal(newRequest.argv.filter((flag) => flag === "--confirm").length, 1)
    assert.equal(newRequest.params.cwd, cwd)
    assert.equal(promptRequest.text, "hello")
  } finally {
    if (previous === undefined) delete process.env.ARGV_SINK
    else process.env.ARGV_SINK = previous
  }
})

test("--work-id accepts a 36-character UUID and rejects path-like or overlong ids", () => {
  const uuid = "01a29b9a-c5a0-7a99-99c5-ea6a5f528ba6"
  const dir = path.join(DEFAULT_CWD, uuid)
  assert.deepEqual(resolveTextModeOptions({ workId: uuid }), { mode: "local", project: undefined, cwd: dir, allowedRoots: [dir], scoped: true })
  for (const bad of ["../invalid", "a/b", "a\\b", "a b", "x".repeat(65)]) {
    assert.throws(() => resolveTextModeOptions({ workId: bad }), /Invalid argument/, bad)
  }
})

test("runDoubaoTextTurn forwards --on-resume-missing to the runner", async () => {
  const seen = []
  await runDoubaoTextTurn({
    prompt: "hi",
    acpCmd: "mock-acp",
    onResumeMissing: "recreate",
    runner: async (cmd, prompt, options) => { seen.push(options); return "ok" },
  })
  assert.deepEqual(seen[0].onResumeMissing, "recreate")
})

test("--concurrency is forwarded to the adapter when given, and omitted otherwise", async (t) => {
  const seen = []
  const runner = async (acp, text, options) => { seen.push(options); return "" }
  const base = { prompt: "p", mode: "cloud", acpCmd: "x", runner }
  await runDoubaoTextTurn({ ...base, allowedRoots: [] }).catch(() => {})
  await runDoubaoTextTurn({ ...base, concurrency: 3, allowedRoots: [] }).catch(() => {})
  assert.equal(seen[0].concurrency, undefined)
  assert.equal(seen[1].concurrency, 3)
})

test("parseConcurrency: --concurrency > DOUBAO_MAX_CONCURRENCY > 2, 1..4 only", () => {
  assert.equal(parseConcurrency(undefined, { env: {} }), 2)
  assert.equal(parseConcurrency(undefined, { env: { DOUBAO_MAX_CONCURRENCY: "3" } }), 3)
  assert.equal(parseConcurrency("1", { env: { DOUBAO_MAX_CONCURRENCY: "3" } }), 1)
  for (const bad of ["0", "5", "abc", "1.5", "-1"]) {
    assert.throws(() => parseConcurrency(bad, { env: {} }), /Invalid argument: --concurrency must be an integer 1\.\.4/)
  }
})

test("localParallel: DOUBAO_LOCAL_PARALLEL overrides the measured default", () => {
  assert.equal(DEFAULT_LOCAL_PARALLEL, false, "local mode stays on the primary window until the real-client gate passes")
  assert.equal(localParallel({ env: {} }), false)
  assert.equal(localParallel({ env: { DOUBAO_LOCAL_PARALLEL: "1" } }), true)
  assert.equal(localParallel({ env: { DOUBAO_LOCAL_PARALLEL: "0" } }), false)
})
