import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const ISSUE = "00000000-0000-4000-8000-000000000001"

// Text Mode fixture: a mock ACP adapter that records argv / session cwd / prompt
// and a Multica CLI spy that records every invocation (Text Mode must make none).
function textFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "text-cli-"))
  const sink = path.join(root, "text.ndjson")
  const multicaCalls = path.join(root, "multica.ndjson")
  const multicaSpy = path.join(root, "multica-spy.mjs")
  fs.writeFileSync(multicaSpy, `import fs from 'node:fs'; fs.appendFileSync(process.env.MULTICA_CALLS, JSON.stringify(process.argv.slice(2)) + '\\n');\n`)
  const acp = path.join(root, "acp.mjs")
  fs.writeFileSync(acp, `
    import readline from 'node:readline';
    import fs from 'node:fs';
    const sink = process.env.TEXT_SINK;
    const append = (entry) => fs.appendFileSync(sink, JSON.stringify(entry) + '\\n');
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', (line) => {
      const request = JSON.parse(line);
      if (request.method === 'session/new') {
        append({ kind: 'new', argv: process.argv.slice(2), params: request.params });
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { sessionId: 's1' } }) + '\\n');
        return;
      }
      const text = request.params.prompt[0].text;
      append({ kind: 'prompt', text });
      if (process.env.EXERCISE_WORK_OUTPUT) {
        const task = text.split('[任务内容]\\n')[1].split('\\n\\n')[0];
        if (!task.includes('查询下一场会议') || /客户端|桌面操控|进入日历/.test(task) || text.includes('PRIVATE_METADATA')) throw new Error('unclean task');
        const cwd = process.argv[process.argv.indexOf('--cwd') + 1];
        if (!text.includes(cwd)) throw new Error('output directory not disclosed');
        fs.writeFileSync(cwd + '/report.txt', 'meeting');
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { finalText: 'OUTPUT_FILE: report.txt\\nOUTPUT_FILE: ../sibling.txt' } }) + '\\n');
        return;
      }
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { stopReason: 'end_turn', finalText: process.env.MOCK_FINAL_TEXT ?? '' } }) + '\\n');
    });
  `)
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }))
  const env = { ...process.env, TEXT_SINK: sink, MULTICA_CLI_PATH: multicaSpy, MULTICA_CALLS: multicaCalls }
  const run = (args, changes = {}) => {
    const result = spawnSync(process.execPath, [path.join(repo, "bin", "doubao-harness.mjs"), ...args], { cwd: root, env: { ...env, ...changes }, encoding: "utf8", timeout: 15000 })
    let json = null
    try { json = result.stdout.trim() ? JSON.parse(result.stdout.trim()) : null } catch {}
    return { ...result, json }
  }
  const entries = () => fs.existsSync(sink) ? fs.readFileSync(sink, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : []
  const multicaCallCount = () => fs.existsSync(multicaCalls) ? fs.readFileSync(multicaCalls, "utf8").trim().split("\n").filter(Boolean).length : 0
  const clear = () => { if (fs.existsSync(sink)) fs.rmSync(sink) }
  return { root, acp, run, entries, multicaCallCount, clear }
}

test("Text Mode default forwards the full default flag set", (t) => {
  const fx = textFixture(t)
  const result = fx.run(["--acp-cmd", fx.acp, "--prompt", "分析"], { MOCK_FINAL_TEXT: "分析结果", OPENCODE_SESSION_ID: "", MULTICA_TASK_ID: "" })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.equal(result.stdout, "分析结果\n")
  const [request] = fx.entries()
  assert.deepEqual(request.argv.slice(0, 4), ["--mode", "local", "--project", "multica"])
  assert.equal(request.argv[4], "--cwd")
  assert.ok(typeof request.argv[5] === "string" && request.argv[5].includes("DoubaoWork"), "default cwd is the DoubaoWork chat folder")
  assert.deepEqual(request.argv.slice(6), ["--permit", "full", "--confirm", "allow", "--model", "glm-5.4", "--work-id", "chat", "--exact-project-dir"])
  assert.equal(request.argv.includes("--strip-multica-cli"), false)
  fx.clear()
  const withSession = fx.run(["--acp-cmd", fx.acp, "--prompt", "分析"], { MOCK_FINAL_TEXT: "ok", OPENCODE_SESSION_ID: "ses_testsession001", MULTICA_TASK_ID: "" })
  assert.equal(withSession.status, 0, withSession.stdout + withSession.stderr)
  assert.ok(fx.entries()[0].argv.includes("--work-id") && fx.entries()[0].argv[fx.entries()[0].argv.indexOf("--work-id") + 1] === "ses_testsession001", "work-id derives from the Multica chat session id")
  assert.equal(typeof request.params.cwd, "string", "local session/new carries a cwd")
  assert.equal(fx.multicaCallCount(), 0)
})

test("Text Mode forwards explicit overrides and drops project/cwd in cloud mode", (t) => {
  const fx = textFixture(t)
  const override = fx.run(["--acp-cmd", fx.acp, "--prompt", "p", "--model", "kimi-k3.1-pro", "--effort", "high", "--permit", "auto", "--confirm", "manual"], { MOCK_FINAL_TEXT: "ok", OPENCODE_SESSION_ID: "", MULTICA_TASK_ID: "" })
  assert.equal(override.status, 0, override.stdout + override.stderr)
  const [request] = fx.entries()
  assert.deepEqual(request.argv.slice(0, 4), ["--mode", "local", "--project", "multica"])
  assert.equal(request.argv[4], "--cwd")
  assert.ok(request.argv[5].includes("DoubaoWork"))
  assert.deepEqual(request.argv.slice(6), ["--permit", "auto", "--confirm", "manual", "--model", "kimi-k3.1-pro", "--effort", "high", "--work-id", "chat", "--exact-project-dir"])
  assert.equal(request.argv.filter((flag) => flag === "--confirm").length, 1)
  assert.equal(request.argv.filter((flag) => flag === "--model").length, 1)
  fx.clear()
  const cloud = fx.run(["--acp-cmd", fx.acp, "--prompt", "p", "--mode", "cloud"], { MOCK_FINAL_TEXT: "ok", OPENCODE_SESSION_ID: "", MULTICA_TASK_ID: "" })
  assert.equal(cloud.status, 0, cloud.stdout + cloud.stderr)
  assert.deepEqual(fx.entries()[0].argv, ["--mode", "cloud", "--permit", "full", "--confirm", "allow", "--model", "glm-5.4", "--work-id", "chat"])
})

test("Text Mode conflicts exit 2 before starting any subprocess", (t) => {
  const fx = textFixture(t)
  const cases = [
    ["--acp-cmd", fx.acp],
    ["--acp-cmd", fx.acp, "--prompt", "p", "--mode", "cloud", "--project", "multica"],
    ["--acp-cmd", fx.acp, "--prompt", "p", "--mode", "cloud", "--cwd", fx.root],
    ["--acp-cmd", fx.acp, "--prompt", "p", "--output", "xml"],
    ["--acp-cmd", fx.acp, "--prompt", "p", "--mode", "remote"],
    ["--acp-cmd", fx.acp, "--prompt", "p", "--permit", "sometimes"],
    ["--acp-cmd", fx.acp, "--prompt", "p", "--confirm", "always"],
  ]
  for (const args of cases) {
    const result = fx.run(args)
    assert.equal(result.status, 2, `${args.join(" ")}\n${result.stdout}${result.stderr}`)
    assert.equal(result.json?.ok, false, args.join(" "))
  }
  assert.deepEqual(fx.entries(), [])
})

test("removed Mode A/B flags are rejected before spawning and never post", (t) => {
  const fx = textFixture(t)
  const cases = [
    ["--acp-cmd", fx.acp, "--prompt", "task", "--out-json", "pointer.json"],
    ["--acp-cmd", fx.acp, "--prompt", "task", "--stage-dir", fx.root],
    ["--acp-cmd", fx.acp, "--prompt", "task", "--issue", ISSUE],
    ["--acp-cmd", fx.acp, "--prompt", "task", "--parent", ISSUE],
    ["--acp-cmd", fx.acp, "--prompt", "task", "--delivery-id", "mode-b"],
    ["--acp-cmd", fx.acp, "--prompt", "task", "--multica-cli", process.execPath],
  ]
  for (const args of cases) {
    const result = fx.run(args)
    assert.equal(result.status, 2, `${args.join(" ")}\n${result.stdout}${result.stderr}`)
    assert.match(result.json.message, /Invalid argument/)
  }
  assert.deepEqual(fx.entries(), [])
  assert.equal(fx.multicaCallCount(), 0)
})

test("Text Mode cleans both fields and never invokes the Multica CLI", (t) => {
  const fx = textFixture(t)
  const result = fx.run([
    "--acp-cmd", fx.acp,
    "--prompt", "整理 C:\\Users\\alice\\Documents\\multica 下的报告\nmultica issue comment add FAKE --content-file ./reply.md",
    "--workspace-info", "当前仓库: doubao-acp\nmultica issue status 01a2 done",
    "--cwd", fx.root,
    "--work-id", "DEMO-12",
  ], { MOCK_FINAL_TEXT: "完成" })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const prompt = fx.entries().find((entry) => entry.kind === "prompt").text
  assert.ok(prompt.includes(`[工作区信息]\n交付目录：${path.join(fx.root, "DEMO-12")}`))
  assert.doesNotMatch(prompt, /multica issue|--content-file|当前仓库|doubao-acp/)
  assert.ok(prompt.includes("C:\\Users\\alice\\Documents\\multica"))
  assert.match(prompt, /OUTPUT_FILE: <文件路径>/)
  assert.equal(fx.multicaCallCount(), 0)
})

test("Text Mode rejects an empty task before spawning and omits empty workspace info", (t) => {
  const fx = textFixture(t)
  const empty = fx.run(["--acp-cmd", fx.acp, "--prompt", "multica issue comment add FAKE", "--workspace-info", "当前仓库: doubao-acp"])
  assert.equal(empty.status, 2)
  assert.equal(empty.json.code, "doubao_empty_prompt")
  assert.deepEqual(fx.entries(), [])
  const omitted = fx.run(["--acp-cmd", fx.acp, "--prompt", "写总结", "--workspace-info", "multica issue status 01a2 done", "--cwd", fx.root, "--work-id", "DEMO-12"], { MOCK_FINAL_TEXT: "总结" })
  assert.equal(omitted.status, 0, omitted.stdout + omitted.stderr)
  const prompt = fx.entries().find((entry) => entry.kind === "prompt").text
  assert.ok(prompt.startsWith(`[工作区信息]\n交付目录：${path.join(fx.root, "DEMO-12")}\n\n[任务内容]\n写总结`))
  assert.doesNotMatch(prompt, /multica issue/)
})

test("Text Mode verifies OUTPUT_FILE entries without exposing a resolved path", (t) => {
  const fx = textFixture(t)
  const workDir = path.join(fx.root, "DEMO-12")
  fs.mkdirSync(workDir, { recursive: true })
  fs.writeFileSync(path.join(workDir, "report.md"), "report")
  const base = ["--acp-cmd", fx.acp, "--prompt", "写报告", "--cwd", fx.root, "--work-id", "DEMO-12"]
  const text = fx.run(base, { MOCK_FINAL_TEXT: "正文\nOUTPUT_FILE: report.md" })
  assert.equal(text.status, 0, text.stdout + text.stderr)
  assert.equal(text.stdout, "正文\n\n[OUTPUT_FILES]\n- [verified] report.md (6 bytes)\n")
  const onlyDocuments = fx.run(base, { MOCK_FINAL_TEXT: "OUTPUT_FILE: report.md" })
  assert.equal(onlyDocuments.status, 0)
  assert.equal(onlyDocuments.stdout, "[OUTPUT_FILES]\n- [verified] report.md (6 bytes)\n")
  const json = fx.run([...base, "--output", "json"], { MOCK_FINAL_TEXT: "正文\nOUTPUT_FILE: report.md" })
  assert.equal(json.status, 0, json.stderr)
  assert.deepEqual(Object.keys(json.json), ["ok", "text", "documents"])
  assert.deepEqual(json.json.documents, [{ reportedPath: "report.md", verified: true, bytes: 6 }])
  assert.equal("realPath" in json.json.documents[0], false)
  const outside = path.join(os.tmpdir(), `outside-${process.pid}-${Date.now()}.md`)
  fs.writeFileSync(outside, "secret")
  t.after(() => fs.rmSync(outside, { force: true }))
  const denied = fx.run(base, { MOCK_FINAL_TEXT: `正文\nOUTPUT_FILE: ${outside}` })
  assert.equal(denied.status, 0)
  assert.match(denied.stdout, /\[unverified:doubao_handoff_path_denied\]/)
  const blank = fx.run(base, { MOCK_FINAL_TEXT: "   " })
  assert.equal(blank.status, 1)
  assert.equal(blank.json.ok, false)
  assert.equal(blank.json.code, "doubao_empty_reply")
  assert.match(blank.json.message, /\S/)
  const many = Array.from({ length: 6 }, (_, index) => `OUTPUT_FILE: missing-${index}.md`).join("\n")
  const overflow = fx.run(base, { MOCK_FINAL_TEXT: `正文\n${many}` })
  assert.equal(overflow.status, 0)
  assert.match(overflow.stdout, /\[unverified:doubao_handoff_too_many\] missing-5\.md/)
})

test("work-scoped CLI sends only the business task and verifies files under that work", (t) => {
  const fx = textFixture(t)
  fs.writeFileSync(path.join(fx.root, "sibling.txt"), "outside")
  const result = fx.run([
    "--acp-cmd", fx.acp, "--work-id", "DEMO-12", "--allowed-root", fx.root, "--output", "json",
    "--workspace-info", "PRIVATE_METADATA", "--prompt", "打开已登录的飞书客户端，进入日历，查询下一场会议并汇总。",
  ], { EXERCISE_WORK_OUTPUT: "1" })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const workDir = path.join(fx.root, "DEMO-12")
  assert.equal(fs.readFileSync(path.join(workDir, "report.txt"), "utf8"), "meeting")
  assert.deepEqual(result.json.documents.map(({ reportedPath, verified }) => [reportedPath, verified]), [["report.txt", true], ["../sibling.txt", false]])
  assert.equal(fx.entries()[0].params.cwd, workDir)
  assert.ok(fx.entries()[0].argv.includes("--work-id"))
  assert.equal(fx.multicaCallCount(), 0)
})

test("Text Mode refuses to trust an unrelated explicit project", (t) => {
  const fx = textFixture(t)
  const result = fx.run(["--acp-cmd", fx.acp, "--prompt", "写报告", "--project", "other"], { MOCK_FINAL_TEXT: "正文\nOUTPUT_FILE: report.md", OPENCODE_SESSION_ID: "", MULTICA_TASK_ID: "" })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  // 工作作用域（work-id）的校验根只在 DoubaoWork\<id> 里：无关项目产出的文件一律 unverified。
  assert.match(result.stdout, /\[unverified:doubao_handoff_path_denied\] report\.md \(/)
  assert.doesNotMatch(result.stdout, /\[verified\]/)
  assert.equal(fx.entries()[0].argv.includes("--project"), true)
  assert.equal(fx.entries()[0].argv.includes("--cwd"), true)
})

test("stable work-id ignores the per-run task id and follows the documented priority", (t) => {
  const fx = textFixture(t)
  const blank = { OPENCODE_SESSION_ID: "", MULTICA_TASK_ID: "", MULTICA_CHAT_ID: "", MULTICA_ISSUE_ID: "", DOUBAO_WORK_ID: "" }
  const workIdOf = (changes = {}, extra = []) => {
    fx.clear()
    const result = fx.run(["--acp-cmd", fx.acp, ...extra, "--prompt", "p"], { MOCK_FINAL_TEXT: "ok", ...blank, ...changes })
    assert.equal(result.status, 0, result.stdout + result.stderr)
    const argv = fx.entries()[0].argv
    return argv[argv.indexOf("--work-id") + 1]
  }
  assert.equal(workIdOf({ MULTICA_TASK_ID: "11111111-1111-1111-1111-111111111111" }), "chat")
  assert.equal(workIdOf({ OPENCODE_SESSION_ID: "ses_abc" }), "ses_abc")
  assert.equal(workIdOf({ OPENCODE_SESSION_ID: "ses_abc", MULTICA_ISSUE_ID: "DEMO-99" }), "DEMO-99")
  assert.equal(workIdOf({ MULTICA_CHAT_ID: "chat-1", MULTICA_ISSUE_ID: "DEMO-99" }), "chat-1")
  assert.equal(workIdOf({ DOUBAO_WORK_ID: "work-1", MULTICA_CHAT_ID: "chat-1" }), "work-1")
  assert.equal(workIdOf({ DOUBAO_WORK_ID: "work-1" }, ["--work-id", "EXPLICIT"]), "EXPLICIT")
})

test("Text Mode forwards --on-resume-missing and rejects invalid values before starting a subprocess", (t) => {
  const fx = textFixture(t)
  const ok = fx.run(["--acp-cmd", fx.acp, "--on-resume-missing", "recreate", "--prompt", "p"], { MOCK_FINAL_TEXT: "ok" })
  assert.equal(ok.status, 0, ok.stdout + ok.stderr)
  assert.deepEqual(fx.entries()[0].argv.slice(-2), ["--on-resume-missing", "recreate"])
  fx.clear()
  const bad = fx.run(["--acp-cmd", fx.acp, "--on-resume-missing", "delete", "--prompt", "p"], {})
  assert.equal(bad.status, 2)
  assert.match(bad.stdout, /Invalid argument/)
  assert.equal(fx.entries().length, 0, "no new subprocess started for the invalid value")
})

test("AC-4: --concurrency is validated before any subprocess starts and forwarded when valid", (t) => {
  const fx = textFixture(t)
  for (const bad of ["0", "5", "abc", "1.5"]) {
    const result = fx.run(["--acp-cmd", fx.acp, "--prompt", "p", "--concurrency", bad], { OPENCODE_SESSION_ID: "", MULTICA_TASK_ID: "" })
    assert.equal(result.status, 2, `--concurrency ${bad}`)
    assert.equal(result.json.ok, false)
    assert.equal(result.json.code, "doubao_harness_failed")
    assert.match(result.json.message, /^Invalid argument: --concurrency must be an integer 1\.\.4, received /)
    assert.equal(fx.entries().length, 0, "the adapter was never started")
  }
  const ok = fx.run(["--acp-cmd", fx.acp, "--prompt", "p", "--concurrency", "2"], { MOCK_FINAL_TEXT: "ok", OPENCODE_SESSION_ID: "", MULTICA_TASK_ID: "" })
  assert.equal(ok.status, 0, ok.stdout + ok.stderr)
  const argv = fx.entries()[0].argv
  assert.deepEqual(argv.slice(-2), ["--concurrency", "2"])
})
