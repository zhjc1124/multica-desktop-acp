import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createGeminiDriver } from "../harness/drivers/gemini-driver.mjs"
import { parseRuntimeArgs } from "../harness/acp-runtime.mjs"
import {
  collectGitSnapshot,
  executeProxyRequests,
  loadGeminiAssistConfig,
  normalizeGeminiAssistConfig,
  parseProxyRequests,
  resolveAssistRepoDir,
  resolveVerifyCommands,
  stripProxyBlocks,
} from "../harness/gemini-assist.mjs"

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-assist-test-"))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function safeGit(repoDir, args) {
  return ["-c", `safe.directory=${String(repoDir).replace(/\\/g, "/")}`, ...args]
}

function initTempGitRepo(dir, files = { "README.md": "# demo\n", "app.js": "export const val = 1\n" }) {
  fs.mkdirSync(dir, { recursive: true })
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content, "utf8")
  }
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" })
  execFileSync("git", safeGit(dir, ["config", "user.name", "Test User"]), { cwd: dir, stdio: "ignore" })
  execFileSync("git", safeGit(dir, ["config", "user.email", "test@example.com"]), { cwd: dir, stdio: "ignore" })
  execFileSync("git", safeGit(dir, ["add", "."]), { cwd: dir, stdio: "ignore" })
  execFileSync("git", safeGit(dir, ["commit", "-m", "initial commit"]), { cwd: dir, stdio: "ignore" })
}

test("parseRuntimeArgs accepts --no-gemini-assist flag", () => {
  assert.equal(parseRuntimeArgs(["--driver", "gemini"]).geminiAssistEnabled, null)
  assert.equal(parseRuntimeArgs(["--driver", "gemini", "--no-gemini-assist"]).geminiAssistEnabled, false)
})

test("resolveAssistRepoDir resolves direct cwd, worktree path in prompt, rejects outside root, and returns empty for casual chat", (t) => {
  const root = makeTempDir(t)
  const repoA = path.join(root, "worktrees", "repo-a")
  const subA = path.join(repoA, "src")
  initTempGitRepo(repoA)
  fs.mkdirSync(subA, { recursive: true })

  const outsideRoot = makeTempDir(t)
  const repoOutside = path.join(outsideRoot, "secret-repo")
  initTempGitRepo(repoOutside)

  // Direct git subdir cwd
  assert.equal(resolveAssistRepoDir({ cwd: subA, attachFolder: root, env: {} }), repoA)

  // Prompt referencing worktree inside attachFolder
  const taskDir = path.join(root, "task-workdir")
  fs.mkdirSync(taskDir, { recursive: true })
  const promptWithWt = `项目信息：\n- 工作树：${repoA}\n请帮我审查改动。`
  assert.equal(resolveAssistRepoDir({ cwd: taskDir, attachFolder: root, prompt: promptWithWt, env: {} }), repoA)

  // Reject repo outside allowedRoots
  const promptOutside = `项目信息：\n- 工作树：${repoOutside}\n请审查`
  assert.equal(resolveAssistRepoDir({ cwd: taskDir, attachFolder: root, prompt: promptOutside, env: {} }), "")

  // Casual chat with non-git folder returns empty
  assert.equal(resolveAssistRepoDir({ cwd: taskDir, attachFolder: root, prompt: "你好，今天天气如何", env: {} }), "")
})

test("collectGitSnapshot includes branch/HEAD/status/log/diff, git show HEAD on clean review, and truncates", async (t) => {
  const repo = makeTempDir(t)
  initTempGitRepo(repo, { "src/a.js": "export const a = 1\n", "src/b.js": "export const b = 2\n" })

  // Clean review turn includes git show HEAD
  const cleanReviewSnap = await collectGitSnapshot(repo, {
    prompt: "请独立审查 HEAD 的代码改动",
    config: normalizeGeminiAssistConfig({ maxSnapshotChars: 12000, maxDiffChars: 8000 }),
  })
  assert.match(cleanReviewSnap, /\[本地 Git 快照/)
  assert.match(cleanReviewSnap, /initial commit/)
  assert.match(cleanReviewSnap, /git show HEAD/)

  // Clean casual prompt omits git show HEAD
  const cleanNormalSnap = await collectGitSnapshot(repo, {
    prompt: "解释目录结构",
    config: normalizeGeminiAssistConfig({}),
  })
  assert.doesNotMatch(cleanNormalSnap, /git show HEAD/)

  // Dirty working tree includes git diff and honors truncation
  fs.writeFileSync(path.join(repo, "src/a.js"), `export const a = 2\n${"// pad line\n".repeat(120)}`, "utf8")
  const dirtySnap = await collectGitSnapshot(repo, {
    prompt: "查看改动",
    config: normalizeGeminiAssistConfig({ maxSnapshotChars: 1000, maxDiffChars: 600 }),
  })
  assert.match(dirtySnap, /git status --short/)
  assert.match(dirtySnap, /git diff/)
  assert.ok(dirtySnap.length <= 1000)
})

test("parseProxyRequests and stripProxyBlocks support all 3 formats, invalid JSON, and command cap", () => {
  const tagText = [
    "先查一下：",
    "[[HARNESS_EXEC]]",
    '{"requests":[{"action":"git_status"},{"action":"git_log"},{"action":"list_files"},{"action":"git_diff"}]}',
    "[[/HARNESS_EXEC]]",
    "后续说明。",
  ].join("\n")
  const r1 = parseProxyRequests(tagText, 2)
  assert.equal(r1.found, true)
  assert.equal(r1.error, "")
  assert.equal(r1.requests.length, 2)
  assert.equal(r1.requests[0].action, "git_status")
  assert.equal(r1.requests[1].action, "git_log")
  assert.equal(stripProxyBlocks(tagText), "先查一下：\n\n后续说明。")

  const fenceText = "```gemini-harness-exec\n{\"action\":\"rg_search\",\"query\":\"hello\"}\n```\n正文"
  const r2 = parseProxyRequests(fenceText, 3)
  assert.equal(r2.found, true)
  assert.equal(r2.requests.length, 1)
  assert.equal(r2.requests[0].action, "rg_search")
  assert.equal(stripProxyBlocks(fenceText), "正文")

  const jsonFlagText = "```json\n{\"harness_exec\":true,\"requests\":[{\"action\":\"run_verify\"}]}\n```\n收尾"
  const r3 = parseProxyRequests(jsonFlagText, 3)
  assert.equal(r3.found, true)
  assert.equal(r3.requests[0].action, "run_verify")
  assert.equal(stripProxyBlocks(jsonFlagText), "收尾")

  // Unrelated json block is untouched
  const normalJson = "```json\n{\"foo\":\"bar\"}\n```"
  assert.equal(parseProxyRequests(normalJson).found, false)
  assert.equal(stripProxyBlocks(normalJson), normalJson)

  // Invalid JSON reports error
  const bad = "[[HARNESS_EXEC]]\n{not json}\n[[/HARNESS_EXEC]]"
  const rBad = parseProxyRequests(bad)
  assert.equal(rBad.found, true)
  assert.equal(rBad.requests.length, 0)
  assert.match(rBad.error, /Invalid JSON/)
})

test("executeProxyRequests enforces whitelist, blocks flag/path injection, and runs safe read/verify actions", async (t) => {
  const repo = makeTempDir(t)
  initTempGitRepo(repo, {
    "package.json": JSON.stringify({ name: "demo", scripts: { test: "node -e \"console.log('ok')\"" } }),
    "src/hello.js": "export function greet() { return 'needle_token' }\n",
  })
  fs.writeFileSync(path.join(repo, "src/hello.js"), "export function greet() { return 'needle_token_v2' }\n", "utf8")

  const cfg = normalizeGeminiAssistConfig({
    maxCommandsPerRound: 5,
    verifyCommands: {
      "*": [{ name: "custom_check", command: process.execPath, args: ["-e", "console.log('VERIFY_OK')"] }],
    },
  })

  const out = await executeProxyRequests([
    { action: "powershell", command: "whoami" },
    { action: "exec", command: "rm -rf /" },
    { action: "git_diff", ref: "--output=pwn" },
    { action: "rg_search", query: "x", path: "../escape" },
    { action: "rg_search", query: "x", glob: "--pre=cmd" },
  ], { repoDir: repo, config: cfg })
  assert.match(out.outputText, /powershell — REJECTED/)
  assert.match(out.outputText, /exec — REJECTED/)
  assert.match(out.outputText, /Invalid git ref/)
  assert.match(out.outputText, /Path traversal/)
  assert.match(out.outputText, /Invalid glob/)

  // Verify default cap (3 commands per round)
  const cappedOut = await executeProxyRequests([
    { action: "git_status" },
    { action: "git_log", count: 5 },
    { action: "list_files", maxDepth: 2 },
    { action: "git_diff" },
  ], { repoDir: repo, config: normalizeGeminiAssistConfig({}) })
  assert.match(cappedOut.outputText, /### #3 list_files/)
  assert.doesNotMatch(cappedOut.outputText, /### #4/)

  const safeOut1 = await executeProxyRequests([
    { action: "git_status" },
    { action: "git_diff", path: "src/hello.js" },
    { action: "git_log", count: 5 },
    { action: "git_show", ref: "HEAD", statOnly: true },
  ], { repoDir: repo, config: cfg })
  assert.match(safeOut1.outputText, /src\/hello\.js/)
  assert.match(safeOut1.outputText, /initial commit/)

  const safeOut2 = await executeProxyRequests([
    { action: "list_files", maxDepth: 2 },
    { action: "rg_search", query: "needle_token_v2", path: "src", glob: "*.js" },
    { action: "run_verify", target: "custom_check" },
  ], { repoDir: repo, config: cfg })
  assert.match(safeOut2.outputText, /needle_token_v2/)
  assert.match(safeOut2.outputText, /VERIFY_OK/)
  assert.equal(safeOut2.ranVerify, true)
  assert.equal(safeOut2.verifyResult.allPassed, true)
})

test("resolveVerifyCommands skips doc-only changes and filters by touched extension", (t) => {
  const repo = makeTempDir(t)
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }))
  fs.mkdirSync(path.join(repo, "tests"), { recursive: true })
  fs.writeFileSync(path.join(repo, "tests", "test_sample.py"), "import unittest\n")

  const cfg = normalizeGeminiAssistConfig({})
  assert.deepEqual(resolveVerifyCommands(repo, cfg, { touchedFiles: ["README.md", "docs/guide.txt"] }), [])
  assert.deepEqual(resolveVerifyCommands(repo, cfg, { touchedFiles: ["tests/test_sample.py"] }).map((c) => c.name), ["py_unittest"])
  assert.deepEqual(resolveVerifyCommands(repo, cfg, { touchedFiles: ["src/index.js"] }).map((c) => c.name), ["npm_test"])
})

test("gemini driver injects snapshot on git repo and stays untouched on non-git dir or disabled assist", async (t) => {
  const repo = makeTempDir(t)
  initTempGitRepo(repo, { "app.js": "export const x = 1\n" })
  const plainDir = makeTempDir(t)
  const prompts = []

  const driver = createGeminiDriver({
    pollIntervalMs: 5,
    workDir: plainDir,
    assistConfig: { enabled: true },
    runBridge: async (args) => {
      if (args[0] === "task") {
        prompts.push(fs.readFileSync(args[args.indexOf("--prompt-file") + 1], "utf8"))
        return { job_id: `gd-${prompts.length}`, status: "completed", answer: "done" }
      }
      throw new Error(`unexpected: ${args.join(" ")}`)
    },
  })
  const session = await driver.createSession()

  // Non-git dir -> zero snapshot / zero proxy guide
  const rPlain = await driver.runTurn({ sessionId: "s-plain", session, prompt: "你好", cwd: plainDir, signal: new AbortController().signal })
  assert.equal(rPlain.finalText, "done")
  assert.doesNotMatch(prompts[0], /本地 Git 快照/)
  assert.doesNotMatch(prompts[0], /\[\[HARNESS_EXEC\]\]/)

  // Git repo -> injects snapshot and proxy guide
  const rRepo = await driver.runTurn({ sessionId: "s-repo", session, prompt: "审查一下", cwd: repo, scopeKey: "k1", signal: new AbortController().signal })
  assert.equal(rRepo.finalText, "done")
  assert.match(prompts[1], /本地 Git 快照/)
  assert.match(prompts[1], /Harness 白名单只读查码与单测代理/)

  // Disabled assist -> zero snapshot / zero proxy guide
  const disabledDriver = createGeminiDriver({
    pollIntervalMs: 5,
    workDir: plainDir,
    assistConfig: { enabled: false },
    runBridge: async (args) => {
      if (args[0] === "task") {
        prompts.push(fs.readFileSync(args[args.indexOf("--prompt-file") + 1], "utf8"))
        return { job_id: `gd-${prompts.length}`, status: "completed", answer: "disabled-ok" }
      }
      throw new Error(`unexpected: ${args.join(" ")}`)
    },
  })
  const rDis = await disabledDriver.runTurn({ sessionId: "s-dis", session, prompt: "审查一下", cwd: repo, signal: new AbortController().signal })
  assert.equal(rDis.finalText, "disabled-ok")
  assert.doesNotMatch(prompts[2], /本地 Git 快照/)
})

test("gemini driver runs multi-round command proxy loop reusing scopeKey and strips tags", async (t) => {
  const repo = makeTempDir(t)
  initTempGitRepo(repo, { "src/a.js": "export const token = 'ALPHA_42'\n" })
  const calls = []
  let turn = 0

  const driver = createGeminiDriver({
    pollIntervalMs: 5,
    workDir: repo,
    assistConfig: { enabled: true, maxProxyRounds: 2, postVerify: true },
    runBridge: async (args) => {
      if (args[0] === "task") {
        turn += 1
        const prompt = fs.readFileSync(args[args.indexOf("--prompt-file") + 1], "utf8")
        const scope = args[args.indexOf("--scope") + 1]
        calls.push({ turn, scope, prompt })
        if (turn === 1) {
          return {
            job_id: "gd-p1",
            status: "completed",
            answer: '我先搜索一下。\n[[HARNESS_EXEC]]\n{"requests":[{"action":"rg_search","query":"ALPHA_42","path":"src"}]}\n[[/HARNESS_EXEC]]',
          }
        }
        return {
          job_id: "gd-p2",
          status: "completed",
          answer: "找到了常量 ALPHA_42，位于 src/a.js。",
        }
      }
      throw new Error(`unexpected: ${args.join(" ")}`)
    },
  })

  const session = await driver.createSession()
  const res = await driver.runTurn({
    sessionId: "s-proxy",
    session,
    prompt: "查找 ALPHA_42 在哪里定义",
    cwd: repo,
    scopeKey: "agent:issue:proxy1",
    signal: new AbortController().signal,
  })
  assert.equal(turn, 2)
  assert.equal(calls[0].scope, "agent:issue:proxy1")
  assert.equal(calls[1].scope, "agent:issue:proxy1")
  assert.match(calls[1].prompt, /ALPHA_42/)
  assert.match(calls[1].prompt, /Do not search for files or folders on this device/)
  assert.match(calls[1].prompt, /You may read and write files inside the attached folder only/)
  assert.doesNotMatch(res.finalText, /HARNESS_EXEC/)
  assert.equal(res.finalText, "找到了常量 ALPHA_42，位于 src/a.js。")
})

test("gemini driver detects edit, auto self-heals on verify failure, and skips verify on dirty-before-turn review", async (t) => {
  const repo = makeTempDir(t)
  initTempGitRepo(repo, { "calc.js": "export const add = (a, b) => a - b\n" })
  const prompts = []
  let turn = 0

  const verifyScript = "import('./calc.js').then(m => { if (m.add(2, 3) !== 5) { console.error('EXPECTED_5'); process.exit(1); } console.log('ALL_PASS'); })"
  const assistCfg = {
    enabled: true,
    maxSelfHealRounds: 2,
    verifyCommands: {
      "*": [{ name: "calc_test", command: process.execPath, args: ["--input-type=module", "-e", verifyScript] }],
    },
  }

  const driver = createGeminiDriver({
    pollIntervalMs: 5,
    workDir: repo,
    assistConfig: assistCfg,
    runBridge: async (args) => {
      if (args[0] === "task") {
        turn += 1
        prompts.push(fs.readFileSync(args[args.indexOf("--prompt-file") + 1], "utf8"))
        if (turn === 1) {
          // Bad edit (still wrong formula)
          fs.writeFileSync(path.join(repo, "calc.js"), "export const add = (a, b) => a * b\n", "utf8")
          return { job_id: "gd-h1", status: "completed", answer: "我改了 calc.js。" }
        }
        if (turn === 2) {
          // Self-heal fixes formula
          fs.writeFileSync(path.join(repo, "calc.js"), "export const add = (a, b) => a + b\n", "utf8")
          return { job_id: "gd-h2", status: "completed", answer: "已修复 calc.js 的加法实现。" }
        }
        // Turn 3: dirty-before-turn review without touching any file
        return { job_id: "gd-h3", status: "completed", answer: "只读审查通过。" }
      }
      throw new Error(`unexpected: ${args.join(" ")}`)
    },
  })

  const session = await driver.createSession()
  const res = await driver.runTurn({
    sessionId: "s-heal",
    session,
    prompt: "修复 calc.js 中的 add",
    cwd: repo,
    scopeKey: "agent:issue:heal1",
    signal: new AbortController().signal,
  })
  assert.equal(turn, 2)
  assert.match(prompts[1], /自动校验未通过/)
  assert.match(prompts[1], /EXPECTED_5/)
  assert.match(prompts[1], /Do not search for files or folders on this device/)
  assert.match(prompts[1], /You may read and write files inside the attached folder only/)
  assert.match(res.finalText, /已修复 calc\.js/)
  assert.match(res.finalText, /\[Harness 本地校验回执\]/)
  assert.match(res.finalText, /通过/)
  assert.match(res.finalText, /自动自修 1 轮/)

  // Dirty-before-turn review (repo is already dirty from previous turn, no new edits made)
  const reviewRes = await driver.runTurn({
    sessionId: "s-rev",
    session,
    prompt: "审查当前工作区改动",
    cwd: repo,
    scopeKey: "agent:issue:rev1",
    signal: new AbortController().signal,
  })
  assert.equal(turn, 3)
  assert.equal(reviewRes.finalText, "只读审查通过。")
  assert.doesNotMatch(reviewRes.finalText, /\[Harness 本地校验回执\]/)
})

test("gemini driver returns cancelled cleanly when aborted mid-proxy loop", async (t) => {
  const repo = makeTempDir(t)
  initTempGitRepo(repo, { "a.js": "export const x = 1\n" })
  const controller = new AbortController()
  let calls = 0

  const driver = createGeminiDriver({
    pollIntervalMs: 5,
    workDir: repo,
    assistConfig: { enabled: true, maxProxyRounds: 2 },
    assistExecImpl: async () => {
      if (calls >= 1) {
        controller.abort()
        return { ok: true, code: 0, stdout: "", stderr: "", timedOut: false, aborted: true, durationMs: 1 }
      }
      return { ok: true, code: 0, stdout: "", stderr: "", timedOut: false, aborted: false, durationMs: 1 }
    },
    runBridge: async (args) => {
      if (args[0] === "task") {
        calls += 1
        return {
          job_id: "gd-abort",
          status: "completed",
          answer: '[[HARNESS_EXEC]]\n{"requests":[{"action":"git_status"}]}\n[[/HARNESS_EXEC]]',
        }
      }
      throw new Error(`unexpected: ${args.join(" ")}`)
    },
  })
  const session = await driver.createSession()
  const res = await driver.runTurn({
    sessionId: "s-abort",
    session,
    prompt: "查状态",
    cwd: repo,
    signal: controller.signal,
  })
  assert.equal(res.stopReason, "cancelled")
  assert.equal(calls, 1)
})

test("loadGeminiAssistConfig reads geminiAssist section and applies env overrides", (t) => {
  const dir = makeTempDir(t)
  const cfgPath = path.join(dir, "bridge.json")
  fs.writeFileSync(cfgPath, JSON.stringify({
    geminiAssist: {
      enabled: true,
      maxProxyRounds: 5,
      maxSelfHealRounds: 1,
    },
  }))
  const loaded = loadGeminiAssistConfig({
    configPath: cfgPath,
    env: { GEMINI_ASSIST_AUTO_SELF_HEAL: "false" },
  })
  assert.equal(loaded.enabled, true)
  assert.equal(loaded.maxProxyRounds, 5)
  assert.equal(loaded.maxSelfHealRounds, 1)
  assert.equal(loaded.autoSelfHeal, false)
})

test("gemini driver recovers ghost job on submit timeout and stops it when aborted", async (t) => {
  const dir = makeTempDir(t)
  const stateDir = makeTempDir(t)
  const ghostId = "gd-0123456789abcdef0123456789abcdef"
  const calls = []
  const driver = createGeminiDriver({
    pollIntervalMs: 5,
    submitTimeoutMs: 50,
    workDir: dir,
    stateDir,
    assistConfig: { enabled: false },
    runBridge: async (args) => {
      calls.push(args)
      if (args[0] === "task") {
        fs.writeFileSync(
          path.join(stateDir, `${ghostId}.json`),
          JSON.stringify({
            job_id: ghostId,
            status: "running",
            scope: "agent:issue:ghost1",
            queued_ns: Date.now() * 1_000_000,
          }),
        )
        throw new Error("Gemini bridge command timed out after 50ms.")
      }
      if (args[0] === "get" && args[1] === ghostId) {
        return { job_id: ghostId, status: "completed", answer: "recovered ok" }
      }
      if (args[0] === "stop" && args[1] === ghostId) {
        return { job_id: ghostId, status: "cancelled" }
      }
      throw new Error(`unexpected: ${args.join(" ")}`)
    },
  })
  const session = await driver.createSession()
  const res = await driver.runTurn({
    sessionId: "s-ghost",
    session,
    prompt: "hello",
    cwd: dir,
    scopeKey: "agent:issue:ghost1",
    signal: new AbortController().signal,
  })
  assert.equal(res.stopReason, "end_turn")
  assert.equal(res.finalText, "recovered ok")
  assert.ok(calls.some((c) => c[0] === "get" && c[1] === ghostId))
})

test("gemini driver serializes concurrent Assist turns on the same git repo", async (t) => {
  const repo = makeTempDir(t)
  initTempGitRepo(repo, { "a.js": "export const x = 1\n" })
  let active = 0
  let maxActive = 0
  const driver = createGeminiDriver({
    pollIntervalMs: 5,
    workDir: repo,
    assistConfig: { enabled: true, preSnapshot: true, postVerify: false, commandProxy: false },
    runBridge: async (args) => {
      if (args[0] === "task") {
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise((r) => setTimeout(r, 40))
        active -= 1
        return { job_id: `gd-${Math.random().toString(16).slice(2, 10)}`, status: "completed", answer: "ok" }
      }
      throw new Error(`unexpected: ${args.join(" ")}`)
    },
  })
  const s1 = await driver.createSession()
  const s2 = await driver.createSession()
  const [r1, r2] = await Promise.all([
    driver.runTurn({ sessionId: "s1", session: s1, prompt: "first", cwd: repo, scopeKey: "k1", signal: new AbortController().signal }),
    driver.runTurn({ sessionId: "s2", session: s2, prompt: "second", cwd: repo, scopeKey: "k2", signal: new AbortController().signal }),
  ])
  assert.equal(r1.stopReason, "end_turn")
  assert.equal(r2.stopReason, "end_turn")
  assert.equal(maxActive, 1)
})
