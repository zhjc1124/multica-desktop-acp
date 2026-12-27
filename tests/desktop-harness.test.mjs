import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { createDesktopHarness, sanitizeDesktopPrompt, scrubMulticaEnv } from "../harness/desktop-harness.mjs"
import { createGeminiDriver, parseGeminiQuotaNotice, formatQuotaTag, buildQuotaSummary, resolveGeminiFolder } from "../harness/drivers/gemini-driver.mjs"
import {
  createDoubaoDriver,
  parseDoubaoErrorStatus,
  formatDoubaoStatusTag,
} from "../harness/drivers/doubao-driver.mjs"
import { checkGeminiHealth, checkDoubaoHealth } from "../harness/desktop-health.mjs"
import { parseRuntimeArgs, buildDoubaoArgs } from "../harness/acp-runtime.mjs"
import {
  loadBridgeConfig,
  detectMulticaTaskContext,
  parseIssueTriggerFromPrompt,
  extractMulticaReferences,
  extractProjectAndRepoContext,
  extractReferencedSkills,
  stripPlatformNoise,
  createMulticaIssueBridge,
} from "../harness/multica-issue-bridge.mjs"

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-harness-test-"))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

test("parseRuntimeArgs accepts hermes-style positional acp argument and flags", () => {
  const parsed = parseRuntimeArgs(["--driver", "gemini", "acp", "--model", "neon", "--timeout-ms", "5000", "--concurrency", "1"])
  assert.equal(parsed.driver, "gemini")
  assert.equal(parsed.adapter, "multica")
  assert.equal(parsed.model, "neon")
  assert.equal(parsed.timeoutMs, 5000)
  const rawAcp = parseRuntimeArgs(["--driver", "gemini", "--adapter", "none"])
  assert.equal(rawAcp.adapter, "none")
  assert.equal(parsed.concurrency, 1)
  assert.deepEqual(parsed.passthrough, [])
})

test("buildDoubaoArgs defaults to local/multica/full with recreate resume and omits project in cloud mode", () => {
  const def = parseRuntimeArgs(["--driver", "doubao", "acp", "--model", "deepseek-v4-pro"])
  assert.deepEqual(buildDoubaoArgs(def), ["--mode", "local", "--project", "multica", "--permit", "full", "--on-resume-missing", "recreate", "--model", "deepseek-v4-pro"])

  const customProj = parseRuntimeArgs(["--driver", "doubao", "--project", "demo-app", "--permit", "auto"])
  assert.deepEqual(buildDoubaoArgs(customProj), ["--mode", "local", "--project", "demo-app", "--permit", "auto", "--on-resume-missing", "recreate"])

  const cloud = parseRuntimeArgs(["--driver", "doubao", "--mode", "cloud"])
  assert.deepEqual(buildDoubaoArgs(cloud), ["--mode", "cloud", "--permit", "full", "--on-resume-missing", "recreate"])
})

test("harness serializes tasks, streams chunks, and updates session config", async (t) => {
  const dir = makeTempDir(t)
  const sent = []
  const order = []
  let active = 0
  let maxSeen = 0
  const harness = createDesktopHarness({
    send: (msg) => sent.push(msg),
    requireExistingCwd: true,
    maxConcurrency: 1,
    driver: {
      name: "mock",
      agentInfo: { name: "mock-acp", version: "1.0.0" },
      async createSession() {
        return {
          model: "auto",
          effort: "auto",
          configOptions: [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "auto", options: [] }],
        }
      },
      async setConfigOption({ session, configId, value }) {
        if (configId === "model") session.model = value
        return { model: session.model, configOptions: [{ id: "model", currentValue: session.model }] }
      },
      async runTurn({ prompt, cwd, onChunk }) {
        active += 1
        maxSeen = Math.max(maxSeen, active)
        order.push(`start:${prompt}:${cwd}`)
        await new Promise((r) => setTimeout(r, 25))
        onChunk({ sessionUpdate: "agent_message_chunk", text: `echo:${prompt}` })
        order.push(`end:${prompt}`)
        active -= 1
        return { stopReason: "end_turn", finalText: `echo:${prompt}` }
      },
    },
  })

  await harness.handleMessage({ id: 1, method: "initialize", params: {} })
  await harness.handleMessage({ id: 2, method: "session/new", params: { cwd: dir } })
  const sessionId = sent.find((m) => m.id === 2).result.sessionId
  await harness.handleMessage({ id: 3, method: "session/set_config_option", params: { sessionId, configId: "model", value: "neon" } })

  const p1 = harness.handleMessage({ id: 4, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: "first" }] } })
  const p2 = harness.handleMessage({ id: 5, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: "second" }] } })
  await Promise.all([p1, p2])

  assert.equal(maxSeen, 1)
  assert.deepEqual(order, [`start:first:${dir}`, "end:first", `start:second:${dir}`, "end:second"])
  assert.equal(sent.find((m) => m.id === 4).result.finalText, "echo:first")
  assert.equal(sent.find((m) => m.id === 5).result.finalText, "echo:second")
  assert.ok(sent.some((m) => m.method === "session/update" && m.params.update.content?.text === "echo:first"))
})

test("harness rejects relative or missing cwd when requireExistingCwd is true", async () => {
  const sent = []
  const harness = createDesktopHarness({
    send: (msg) => sent.push(msg),
    requireExistingCwd: true,
    driver: { name: "mock", async runTurn() { return { finalText: "nope" } } },
  })
  await harness.handleMessage({ id: 1, method: "session/new", params: { cwd: "relative/dir" } })
  assert.equal(sent[0].error.code, -32602)
  await harness.handleMessage({ id: 2, method: "session/new", params: { cwd: path.join(os.tmpdir(), "nonexistent-harness-dir-xyz") } })
  assert.equal(sent[1].error.code, -32602)
})

test("harness timeout cancels active driver turn and records timed_out status", async () => {
  const sent = []
  let cancelCalled = false
  const harness = createDesktopHarness({
    send: (msg) => sent.push(msg),
    timeoutMs: 40,
    driver: {
      name: "slow",
      async createSession() { return { model: "auto", effort: "auto", configOptions: [] } },
      async cancel() { cancelCalled = true },
      async runTurn({ signal }) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 2000)
          signal.addEventListener("abort", () => { clearTimeout(timer); resolve() }, { once: true })
        })
        return { stopReason: "cancelled", finalText: "" }
      },
    },
  })
  await harness.handleMessage({ id: 1, method: "session/new", params: {} })
  const sessionId = sent[0].result.sessionId
  await harness.handleMessage({ id: 2, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: "wait" }] } })
  assert.equal(cancelCalled, true)
  assert.equal(sent.find((m) => m.id === 2).error.code, -32000)
  assert.equal(harness.tasks.list()[0].status, "timed_out")
})

test("harness cancels queued task cleanly before it runs", async () => {
  const sent = []
  const ran = []
  let releaseFirst
  const firstGate = new Promise((r) => { releaseFirst = r })
  const harness = createDesktopHarness({
    send: (msg) => sent.push(msg),
    driver: {
      name: "queue",
      async createSession() { return { model: "auto", effort: "auto", configOptions: [] } },
      async runTurn({ prompt, signal }) {
        ran.push(prompt)
        if (prompt === "one") {
          await new Promise((resolve) => {
            const onAbort = () => resolve()
            signal.addEventListener("abort", onAbort, { once: true })
            firstGate.then(() => { signal.removeEventListener("abort", onAbort); resolve() })
          })
        }
        return { stopReason: signal.aborted ? "cancelled" : "end_turn", finalText: prompt }
      },
    },
  })
  await harness.handleMessage({ id: 1, method: "session/new", params: {} })
  const sessionId = sent[0].result.sessionId
  const p1 = harness.handleMessage({ id: 2, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: "one" }] } })
  const p2 = harness.handleMessage({ id: 3, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: "two" }] } })
  await new Promise((r) => setTimeout(r, 15))
  await harness.handleMessage({ id: 4, method: "session/cancel", params: { sessionId } })
  releaseFirst()
  await Promise.all([p1, p2])
  assert.deepEqual(ran, ["one"])
  assert.equal(sent.find((m) => m.id === 2).result.stopReason, "cancelled")
  assert.equal(sent.find((m) => m.id === 3).result.stopReason, "cancelled")
})

test("gemini driver passes --folder, retries transient poll error, and delivers answer", async (t) => {
  const dir = makeTempDir(t)
  const calls = []
  let polls = 0
  const driver = createGeminiDriver({
    pollIntervalMs: 5,
    maxTransientErrors: 3,
    workDir: dir,
    runBridge: async (args) => {
      calls.push(args)
      if (args[0] === "task") {
        return { job_id: "gd-1234", status: "running" }
      }
      if (args[0] === "get") {
        polls += 1
        if (polls === 1) throw new Error("transient busy")
        return { job_id: "gd-1234", status: "completed", answer: "folder-ok" }
      }
      throw new Error(`unexpected call: ${args.join(" ")}`)
    },
  })
  const session = await driver.createSession()
  await driver.setConfigOption({ session, configId: "model", value: "neon" })
  const chunks = []
  const result = await driver.runTurn({
    sessionId: "s1",
    session,
    prompt: "read token",
    cwd: dir,
    signal: new AbortController().signal,
    onChunk: (c) => chunks.push(c),
  })
  assert.equal(result.finalText, "folder-ok")
  assert.deepEqual(chunks, [{ sessionUpdate: "agent_message_chunk", text: "folder-ok" }])
  assert.equal(calls[0][calls[0].indexOf("--folder") + 1], dir)
  assert.equal(calls[0][calls[0].indexOf("--model") + 1], "neon")
  assert.equal(polls, 2)
})

test("doubao driver injects Win32 isolation env and forwards ACP protocol", async () => {
  let capturedEnv
  const fakeSpawn = () => {
    const child = new EventEmitter()
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.exitCode = null
    child.kill = () => { child.exitCode = 0; child.emit("exit", 0) }
    child.stdin.on("end", () => { if (child.exitCode === null) { child.exitCode = 0; child.emit("exit", 0) } })
    child.stdin.on("data", (buf) => {
      for (const line of buf.toString().split(/\r?\n/).filter(Boolean)) {
        const msg = JSON.parse(line)
        if (msg.method === "initialize") {
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { agentInfo: { name: "doubao-acp", version: "0.2.0" } } }) + "\n")
        } else if (msg.method === "session/new") {
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "d-1", configOptions: [{ id: "model", currentValue: "glm-5.4" }] } }) + "\n")
        } else if (msg.method === "session/prompt") {
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "d-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } }) + "\n")
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", finalText: "ok" } }) + "\n")
        }
      }
    })
    return child
  }
  const driver = createDoubaoDriver({
    desktopName: "MulticaDoubao",
    desktopHelper: "C:\\helper\\win32.py",
    spawnImpl: (cmd, args, opts) => {
      capturedEnv = opts.env
      return fakeSpawn(cmd, args, opts)
    },
  })
  const session = await driver.createSession({ cwd: "" })
  assert.equal(capturedEnv.DOUBAO_ACP_DESKTOP, "MulticaDoubao")
  assert.equal(capturedEnv.DOUBAO_ACP_DESKTOP_HELPER, "C:\\helper\\win32.py")
  const chunks = []
  const res = await driver.runTurn({
    sessionId: session.sessionId,
    session,
    prompt: "ping",
    signal: new AbortController().signal,
    onChunk: (c) => chunks.push(c),
  })
  assert.equal(res.finalText, "ok")
  assert.equal(chunks[0].text, "ok")
  await driver.close()
})

test("parseGeminiQuotaNotice parses 5h, weekly, relative, and ignores non-quota messages", () => {
  const now = new Date("2026-12-26T17:10:00Z") // 2026-12-27 01:10 UTC+8
  const fiveH = parseGeminiQuotaNotice("当前用量已使用 6%重置时间：2:20", now)
  assert.equal(fiveH.window, "5h")
  assert.equal(fiveH.usedPercent, 6)
  assert.equal(fiveH.resetUtc8, "2026-12-27 02:20")
  assert.match(formatQuotaTag(fiveH), /\[GEMINI_QUOTA window=5h reset_utc8=2026-12-27 02:20/)

  const weekly = parseGeminiQuotaNotice("每周限额重置时间：12月29日15:20已使用 17%", now)
  assert.equal(weekly.window, "weekly")
  assert.equal(weekly.usedPercent, 17)
  assert.equal(weekly.resetUtc8, "2026-12-29 15:20")

  const rel = parseGeminiQuotaNotice("Usage limit reached. Try again in 2 hours 30 minutes.", now)
  assert.equal(rel.window, "unknown")
  assert.equal(rel.resetUtc8, "2026-12-27 03:40")

  assert.equal(parseGeminiQuotaNotice("Network connection failed temporarily.", now), null)
})

test("sanitizeDesktopPrompt strips ALL Multica chat wrappers, boilerplate, and CLI lines with zero footer", () => {
  const chatInput = [
    "You are running as a chat assistant for a Multica workspace.",
    "Audience: direct room.",
    "",
    "User message:",
    "你是谁，查一下我的下一次会议是什么时候",
    "",
    "To include a file or image you produced in your reply, run `multica attachment upload <local-path>`. The file binds to your reply automatically and appears as an attachment card below it even if you paste nothing. The command also returns a `markdown` snippet you may paste on its own line to place the item where you want it (files render as a card, images inline).",
    "",
    "For repository work, use the listed checkout command directly with --ref for a requested revision. Check the returned path and revision before reading it. Batch independent source searches in the first available turn.",
    "",
    "## On Behalf Of",
    "",
    "You are acting on behalf of **Alice Chen** (alice@example.com). Apply any person-specific privacy or access rules in your instructions to this person. Your Multica credentials and access remain scoped to the runtime owner; do not assume this person can access everything you can.",
    "",
    "",
    "This runtime could not load these MCP servers in this run: `multica_apps`. Their tools are unavailable, even where the instructions above name them. If the task needs one, say so in your reply instead of trying to reach it.",
  ].join("\n")
  const chatOut = sanitizeDesktopPrompt(chatInput)
  assert.equal(chatOut, "你是谁，查一下我的下一次会议是什么时候")
  assert.doesNotMatch(chatOut, /multica|On Behalf Of|multica_apps|Desktop Harness|attachment upload|repository work/i)

  const continuityInput = [
    "你是谁？",
    "",
    "",
    "## Session Continuity Notice",
    "",
    "",
    "This run was meant to continue an earlier conversation, but that provider session could not be restored, and this run does not continue it. The conversation itself is unaffected — Multica stored it, and you can read it back with `multica chat history` before acting; treat what you find there as the authoritative version.",
  ].join("\n")
  assert.equal(sanitizeDesktopPrompt(continuityInput), "你是谁？")

  const issueInput = [
    "Review C:\\Users\\alice\\Documents\\workspace\\worktrees\\demo\\README.md",
    "multica issue comment add TASK-1 --content-file reply.md",
    "multica issue status TASK-1 done",
    "set MULTICA_CLI_PATH=C:\\multica.exe",
    "Remove-Item reply.md",
    "请先打开飞书桌面客户端，再点击飞书文档，然后总结内容",
    "Keep this summary requirement.",
    "",
    "## On Behalf Of",
    "",
    "You are acting on behalf of **Alice Chen** (alice@example.com).",
  ].join("\n")
  const out = sanitizeDesktopPrompt(issueInput)
  assert.match(out, /C:\\Users\\alice\\Documents\\workspace\\worktrees\\demo\\README\.md/)
  assert.match(out, /Keep this summary requirement\./)
  assert.match(out, /总结内容/)
  assert.doesNotMatch(out, /issue comment add|issue status|MULTICA_CLI_PATH|Remove-Item|打开飞书桌面客户端|On Behalf Of|Desktop Harness/i)
  assert.throws(() => sanitizeDesktopPrompt("multica issue status TASK-1 done"), { code: "desktop_empty_prompt" })
})

test("createDesktopHarness with sanitizeMulticaCli strips CLI lines and boilerplate before driver.runTurn", async () => {
  const sent = []
  let seenPrompt = ""
  const harness = createDesktopHarness({
    send: (msg) => sent.push(msg),
    sanitizeMulticaCli: true,
    driver: {
      name: "mock",
      async createSession() { return { model: "auto", effort: "auto", configOptions: [] } },
      async runTurn({ prompt }) {
        seenPrompt = prompt
        return { stopReason: "end_turn", finalText: "ok" }
      },
    },
  })
  await harness.handleMessage({ id: 1, method: "session/new", params: {} })
  const sessionId = sent[0].result.sessionId
  await harness.handleMessage({
    id: 2,
    method: "session/prompt",
    params: { sessionId, prompt: [{ type: "text", text: "You are running as a chat assistant for a Multica workspace.\nAudience: direct room.\n\nUser message:\nCheck repo\nmultica issue comment add X-1 --content-stdin" }] },
  })
  assert.equal(seenPrompt, "Check repo")
  assert.doesNotMatch(seenPrompt, /multica|issue comment add|Desktop Harness/i)
})

test("resolveGeminiFolder defaults to multica root and keeps subfolder taskCwd without churn", () => {
  const root = "C:\\Users\\alice\\Documents\\multica"
  const sub = "C:\\Users\\alice\\Documents\\multica\\worktrees\\demo"
  const ext = "C:\\Temp\\external-repo"
  assert.deepEqual(resolveGeminiFolder("", root), { attachFolder: path.resolve(root), taskCwd: "" })
  assert.deepEqual(resolveGeminiFolder(sub, root), { attachFolder: path.resolve(root), taskCwd: path.resolve(sub) })
  assert.deepEqual(resolveGeminiFolder(ext, root), { attachFolder: path.resolve(ext), taskCwd: path.resolve(ext) })
})

test("gemini driver attaches defaultFolder without leaking subfolder or ephemeral task workdir headers", async (t) => {
  const root = makeTempDir(t)
  const sub = path.join(root, "worktrees", "demo")
  const ephemeral = path.join(root, "workspace-a1e9ff27412b", "task-123ed0ded354", "workdir")
  fs.mkdirSync(sub, { recursive: true })
  fs.mkdirSync(ephemeral, { recursive: true })
  let capturedArgs = null
  let capturedPrompt = ""
  const driver = createGeminiDriver({
    defaultFolder: root,
    pollIntervalMs: 5,
    workDir: root,
    runBridge: async (args) => {
      if (args[0] === "task") {
        capturedArgs = args
        capturedPrompt = fs.readFileSync(args[args.indexOf("--prompt-file") + 1], "utf8")
        return { job_id: "gd-sub", status: "completed", answer: "ok" }
      }
      throw new Error(`unexpected: ${args.join(" ")}`)
    },
  })
  const session = await driver.createSession()
  const res = await driver.runTurn({
    sessionId: "s-sub",
    session,
    prompt: "inspect",
    cwd: sub,
    scopeKey: "a1:issue:01a2",
    signal: new AbortController().signal,
  })
  assert.equal(res.finalText, "ok")
  assert.equal(capturedArgs[capturedArgs.indexOf("--folder") + 1], root)
  assert.equal(capturedArgs[capturedArgs.indexOf("--scope") + 1], "a1:issue:01a2")
  assert.equal(capturedPrompt, "inspect")

  const ephRes = await driver.runTurn({
    sessionId: "s-eph",
    session,
    prompt: "你是谁",
    cwd: ephemeral,
    signal: new AbortController().signal,
  })
  assert.equal(ephRes.finalText, "ok")
  assert.equal(capturedArgs[capturedArgs.indexOf("--folder") + 1], root)
  assert.equal(capturedPrompt, "你是谁")

  const scrubbed = scrubMulticaEnv({
    PATH: "C:\\Windows",
    MULTICA_CLI_PATH: "C:\\multica.exe",
    MULTICA_API_TOKEN: "secret",
    MULTICA_MODEL: "glm-5.4",
    multica_profile: "desktop",
  })
  assert.equal(scrubbed.PATH, "C:\\Windows")
  assert.equal(scrubbed.MULTICA_MODEL, "glm-5.4")
  assert.equal("MULTICA_CLI_PATH" in scrubbed, false)
  assert.equal("MULTICA_API_TOKEN" in scrubbed, false)
  assert.equal("multica_profile" in scrubbed, false)
})

test("doubao driver scrubs MULTICA_CLI_PATH and MULTICA_API_TOKEN from child env", async () => {
  let capturedEnv
  const fakeSpawn = () => {
    const child = new EventEmitter()
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.exitCode = null
    child.kill = () => { child.exitCode = 0; child.emit("exit", 0) }
    child.stdin.on("end", () => { if (child.exitCode === null) { child.exitCode = 0; child.emit("exit", 0) } })
    child.stdin.on("data", (buf) => {
      for (const line of buf.toString().split(/\r?\n/).filter(Boolean)) {
        const msg = JSON.parse(line)
        if (msg.method === "initialize") {
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { agentInfo: { name: "doubao-acp", version: "0.2.0" } } }) + "\n")
        }
      }
    })
    return child
  }
  const driver = createDoubaoDriver({
    env: {
      PATH: "C:\\Windows",
      MULTICA_CLI_PATH: "C:\\multica.exe",
      MULTICA_API_TOKEN: "secret",
      MULTICA_MODEL: "deepseek-v4-pro",
    },
    spawnImpl: (cmd, args, opts) => {
      capturedEnv = opts.env
      return fakeSpawn(cmd, args, opts)
    },
  })
  await driver.initialize()
  assert.equal(capturedEnv.MULTICA_MODEL, "deepseek-v4-pro")
  assert.equal("MULTICA_CLI_PATH" in capturedEnv, false)
  assert.equal("MULTICA_API_TOKEN" in capturedEnv, false)
  await driver.close()
})

test("issue bridge keeps chat mode clean and skips comment delivery", async (t) => {
  const dir = makeTempDir(t)
  fs.mkdirSync(path.join(dir, ".multica"), { recursive: true })
  fs.writeFileSync(
    path.join(dir, ".multica", "daemon_task_context.json"),
    JSON.stringify({ chat_session_id: "01a2b394-e7c6-72e7-b907-9830f1ea816c", agent_id: "a1" }),
  )
  assert.deepEqual(detectMulticaTaskContext(dir), {
    mode: "chat",
    chatSessionId: "01a2b394-e7c6-72e7-b907-9830f1ea816c",
    agentId: "a1",
  })

  const cliCalls = []
  const bridge = createMulticaIssueBridge({
    bridgeConfig: {},
    cliRunner: async (args) => {
      cliCalls.push(args)
      return "{}"
    },
  })
  const sent = []
  let seenPrompt = ""
  let seenScopeKey = ""
  const harness = createDesktopHarness({
    send: (msg) => sent.push(msg),
    sanitizeMulticaCli: true,
    issueBridge: bridge,
    driver: {
      name: "mock",
      async createSession() { return { model: "auto", effort: "auto", configOptions: [] } },
      async runTurn({ prompt, scopeKey }) {
        seenPrompt = prompt
        seenScopeKey = scopeKey
        return { stopReason: "end_turn", finalText: "你好" }
      },
    },
  })
  await harness.handleMessage({ id: 1, method: "session/new", params: { cwd: dir } })
  const sessionId = sent[0].result.sessionId
  await harness.handleMessage({
    id: 2,
    method: "session/prompt",
    params: {
      sessionId,
      prompt: [{ type: "text", text: "You are running as a chat assistant for a Multica workspace.\nAudience: direct room.\n\nUser message:\n你是谁" }],
    },
  })
  assert.equal(seenPrompt, "你是谁")
  assert.equal(seenScopeKey, "a1:chat:01a2b394-e7c6-72e7-b907-9830f1ea816c")
  assert.equal(cliCalls.length, 0)
})

test("issue bridge pre-fetches issue/thread/skills cleanly and delivers idempotent reply only on success", async (t) => {
  const dir = makeTempDir(t)
  const issueId = "01a2ab28-1423-7089-a2c9-7009e8584cfc"
  const parentIssueId = "01a2aa00-0000-7000-8000-000000000001"
  const parentCommentId = "01a2acca-c8a4-741e-bff3-f023594f4c0f"
  fs.mkdirSync(path.join(dir, ".multica"), { recursive: true })
  fs.writeFileSync(
    path.join(dir, ".multica", "daemon_task_context.json"),
    JSON.stringify({ issue_id: issueId, agent_id: "a1" }),
  )
  fs.writeFileSync(
    path.join(dir, "AGENTS.md"),
    [
      "<!-- BEGIN MULTICA-RUNTIME -->",
      "# Multica Agent Runtime",
      "## Agent Identity",
      "**You are: Agent-Fast** (ID: `abc`)",
      "你是独立交叉审席位，严禁修改源码。",
      "## Available Commands",
      "- `multica issue comment add <id>`",
      "## Output",
      "Use multica issue comment add.",
      "<!-- END MULTICA-RUNTIME -->",
    ].join("\n"),
  )
  fs.mkdirSync(path.join(dir, ".agents", "skills", "review-report"), { recursive: true })
  fs.writeFileSync(
    path.join(dir, ".agents", "skills", "review-report", "SKILL.md"),
    [
      "---",
      "name: review-report",
      "---",
      "# 评审报告规范",
      "输出单行 JSON: verdict/blockers/majors/minors",
      "multica doc get 123",
    ].join("\n"),
  )

  const parsedTrigger = parseIssueTriggerFromPrompt(
    `Triggering comment ${parentCommentId}\nReply with \`multica issue comment add ${issueId} --parent ${parentCommentId} --content-file reply.md\`\n请按 review-report 审查`,
  )
  assert.equal(parsedTrigger.parentCommentId, parentCommentId)
  assert.equal(parsedTrigger.threadId, parentCommentId)
  assert.deepEqual(extractReferencedSkills("请按 review-report 和 test-discipline 执行"), ["review-report", "test-discipline"])
  assert.equal(stripPlatformNoise("[@Router](mention://agent/123) done\nmultica issue status X done"), "@Router done")

  const cliCalls = []
  let postedBody = ""
  let postedFile = ""
  const bridge = createMulticaIssueBridge({
    bridgeConfig: {},
    cliRunner: async (args) => {
      cliCalls.push(args)
      if (args[0] === "issue" && args[1] === "get" && args[2] === issueId) {
        return JSON.stringify({
          identifier: "DEMO-99",
          title: "测试工单标题",
          status: "in_review",
          parent_issue_id: parentIssueId,
          description: "修复边界 bug",
          pinned_comments: [{ author_type: "member", content: "必须只读审查", created_at: "2026-12-26T00:00:00Z" }],
        })
      }
      if (args[0] === "issue" && args[1] === "get" && args[2] === parentIssueId) {
        return JSON.stringify({ identifier: "DEMO-90", title: "父单标题", status: "in_progress", description: "父单描述" })
      }
      if (args[0] === "issue" && args[1] === "comment" && args[2] === "list" && args.includes("--roots-only")) {
        return JSON.stringify([{ id: parentCommentId, author_type: "agent", content: "root", created_at: "2026-12-26T01:00:00Z" }])
      }
      if (args[0] === "issue" && args[1] === "comment" && args[2] === "list" && args.includes("--thread")) {
        return JSON.stringify([{ id: parentCommentId, author_type: "agent", content: "[@Agent-Fast](mention://agent/x) 请按 review-report 只读审 SHA 1234", created_at: "2026-12-26T01:00:00Z" }])
      }
      if (args[0] === "issue" && args[1] === "comment" && args[2] === "add") {
        postedFile = args[args.indexOf("--content-file") + 1]
        postedBody = fs.readFileSync(postedFile, "utf8")
        return JSON.stringify({ id: "new-comment-1" })
      }
      throw new Error(`unexpected cli call: ${args.join(" ")}`)
    },
  })

  const sent = []
  let seenPrompt = ""
  const harness = createDesktopHarness({
    send: (msg) => sent.push(msg),
    sanitizeMulticaCli: true,
    issueBridge: bridge,
    driver: {
      name: "mock",
      async createSession() { return { model: "auto", effort: "auto", configOptions: [] } },
      async runTurn({ prompt }) {
        seenPrompt = prompt
        return { stopReason: "end_turn", finalText: "REVIEW PASS\n{\"verdict\":\"pass\"}" }
      },
    },
  })
  await harness.handleMessage({ id: 1, method: "session/new", params: { cwd: dir } })
  const sessionId = sent[0].result.sessionId
  await harness.handleMessage({
    id: 2,
    method: "session/prompt",
    params: {
      sessionId,
      prompt: [{ type: "text", text: `multica issue comment add ${issueId} --parent ${parentCommentId} --content-file reply.md\n请按 review-report 审查` }],
    },
  })

  assert.match(seenPrompt, /DEMO-99 · 测试工单标题/)
  assert.match(seenPrompt, /修复边界 bug/)
  assert.match(seenPrompt, /必须只读审查/)
  assert.match(seenPrompt, /DEMO-90 · 父单标题/)
  assert.match(seenPrompt, /@Agent-Fast 请按 review-report 只读审 SHA 1234/)
  assert.match(seenPrompt, /评审报告规范/)
  assert.match(seenPrompt, /你是独立交叉审席位/)
  assert.doesNotMatch(seenPrompt, /multica issue comment add|MULTICA_CLI_PATH|multica doc get|Available Commands|You are:/i)

  const addCall = cliCalls.find((c) => c[0] === "issue" && c[1] === "comment" && c[2] === "add")
  assert.ok(addCall)
  assert.equal(addCall[3], issueId)
  assert.equal(addCall[addCall.indexOf("--parent") + 1], parentCommentId)
  assert.match(addCall[addCall.indexOf("--idempotency-key") + 1], /^[a-f0-9]{64}$/)
  assert.equal(postedBody, "REVIEW PASS\n{\"verdict\":\"pass\"}")
  assert.equal(fs.existsSync(postedFile), false)

  // Verify driver failure NEVER posts an issue comment
  const callsBeforeFail = cliCalls.filter((c) => c[2] === "add").length
  const failBridgeSent = []
  const fh = createDesktopHarness({
    send: (m) => failBridgeSent.push(m),
    sanitizeMulticaCli: true,
    issueBridge: bridge,
    driver: {
      name: "fail",
      async createSession() { return { model: "auto", effort: "auto", configOptions: [] } },
      async runTurn() { throw new Error("desktop crashed") },
    },
  })
  await fh.handleMessage({ id: 1, method: "session/new", params: { cwd: dir } })
  const fsid = failBridgeSent[0].result.sessionId
  await fh.handleMessage({ id: 2, method: "session/prompt", params: { sessionId: fsid, prompt: [{ type: "text", text: "go" }] } })
  assert.equal(failBridgeSent.find((m) => m.id === 2).error.code, -32000)
  assert.equal(cliCalls.filter((c) => c[2] === "add").length, callsBeforeFail)
})

test("external bridge config loads from JSON and issue mode injects project/repo context, default skills, dynamic skills, and KB docs while blocking configured ledger", async (t) => {
  const dir = makeTempDir(t)
  const issueId = "01a2bb00-0000-7000-8000-000000000010"
  const sshDocId = "11111111-1111-4111-8111-111111111111"
  const specDocId = "22222222-2222-4222-8222-222222222222"
  const storageDocId = "33333333-3333-4333-8333-333333333333"
  const quotaDocId = "99999999-9999-4999-8999-999999999999"

  const cfgPath = path.join(dir, "multica-bridge.json")
  fs.writeFileSync(cfgPath, JSON.stringify({
    blockedDocIds: [quotaDocId],
    blockedDocTitlePatterns: ["内部额度台账"],
    excludedSkills: ["multica-platform"],
    defaultIssueSkills: ["repo-and-delivery"],
    kbCuePattern: "(?:服务器|ssh|build-node|项目规范)",
    chatDocKeywordRules: [{ test: "(?:ssh|build-node|服务器)", titleMatch: "SSH\\s*使用手册" }],
    skillDomainRules: [{ lineMatch: "storage|nfs", corpusMatch: "storage|nfs|build-node|ssh" }],
    projectAliases: { "acme-cli": "AcmeApp" },
  }))
  const loadedCfg = loadBridgeConfig({ configPath: cfgPath })
  assert.equal(loadedCfg.blockedDocIds.has(quotaDocId), true)
  assert.deepEqual(loadedCfg.defaultIssueSkills, ["repo-and-delivery"])

  fs.mkdirSync(path.join(dir, ".multica", "project"), { recursive: true })
  fs.writeFileSync(
    path.join(dir, ".multica", "daemon_task_context.json"),
    JSON.stringify({ issue_id: issueId, agent_id: "a-agent" }),
  )
  fs.writeFileSync(
    path.join(dir, ".multica", "project", "resources.json"),
    JSON.stringify({
      project_title: "AcmeApp",
      project_description: `AcmeApp 项目。权威规范：multica doc get ${specDocId}\nSSH 手册：multica doc get ${sshDocId}\n额度表：multica doc get ${quotaDocId}`,
      resources: [{ title: "设计稿", url: "https://example.com/spec" }],
    }),
  )
  fs.writeFileSync(
    path.join(dir, "AGENTS.md"),
    [
      "## Agent Identity",
      "**You are: Agent-Pro** (ID: `x`)",
      "你是 Agent-Pro，local 模式支持本机 Shell 与服务器 SSH。",
      "## Repositories",
      "- https://git.example.com/team/acme-app",
      "## Project Context",
      "The active project for this task is **AcmeApp**.",
    ].join("\n"),
  )

  const skillsRoot = path.join(dir, ".agents", "skills")
  fs.mkdirSync(path.join(skillsRoot, "repo-and-delivery"), { recursive: true })
  fs.writeFileSync(path.join(skillsRoot, "repo-and-delivery", "SKILL.md"), `---\nname: repo-and-delivery\n---\n交付规范正文\nstorage doc: multica doc get ${storageDocId}`)
  fs.mkdirSync(path.join(skillsRoot, "custom-ssh-check"), { recursive: true })
  fs.writeFileSync(path.join(skillsRoot, "custom-ssh-check", "SKILL.md"), "---\nname: custom-ssh-check\n---\nSSH 巡检步骤：检查 GPU 状态")
  fs.mkdirSync(path.join(skillsRoot, "multica-platform"), { recursive: true })
  fs.writeFileSync(path.join(skillsRoot, "multica-platform", "SKILL.md"), "---\nname: multica-platform\n---\nDO NOT LEAK")

  const projectCtx = extractProjectAndRepoContext(dir, loadedCfg)
  assert.equal(projectCtx.projectTitle, "AcmeApp")
  assert.deepEqual(projectCtx.repoUrls, ["https://git.example.com/team/acme-app"])
  assert.deepEqual(projectCtx.docIds, [specDocId, sshDocId])
  assert.deepEqual(extractMulticaReferences(`mention://doc/${sshDocId} mention://doc/${quotaDocId}`, loadedCfg).docIds, [sshDocId])

  const fetchedDocIds = []
  const bridge = createMulticaIssueBridge({
    configPath: cfgPath,
    cliRunner: async (args) => {
      if (args[0] === "issue" && args[1] === "get") {
        return JSON.stringify({ identifier: "DEMO-200", title: "节点部署核查", status: "in_progress", description: "按 custom-ssh-check 检查 build-node-01" })
      }
      if (args[0] === "issue" && args[1] === "comment" && args[2] === "list") {
        return JSON.stringify([])
      }
      if (args[0] === "doc" && args[1] === "get") {
        fetchedDocIds.push(args[2])
        if (args[2] === sshDocId) return JSON.stringify({ id: sshDocId, title: "SSH 使用手册", content: "ssh build-node-01\nmultica doc get " + quotaDocId })
        if (args[2] === specDocId) return JSON.stringify({ id: specDocId, title: "AcmeApp · 项目规范", content: "禁止推送远端分支。" })
        return JSON.stringify({ id: args[2], title: "存储使用规范", content: "使用 /data/nfs/alice" })
      }
      throw new Error(`unexpected cli call: ${args.join(" ")}`)
    },
  })

  const prep = await bridge.prepare({ cwd: dir, rawPrompt: "开始执行" })
  assert.equal(prep.isIssue, true)
  assert.equal(fetchedDocIds.includes(sshDocId), true)
  assert.equal(fetchedDocIds.includes(specDocId), true)
  assert.equal(fetchedDocIds.includes(storageDocId), true)
  assert.equal(fetchedDocIds.includes(quotaDocId), false)
  assert.match(prep.prompt, /当前项目：AcmeApp/)
  assert.match(prep.prompt, /https:\/\/git\.example\.com\/team\/acme-app/)
  assert.match(prep.prompt, /ssh build-node-01/)
  assert.match(prep.prompt, /禁止推送远端分支/)
  assert.match(prep.prompt, /交付规范正文/)
  assert.match(prep.prompt, /SSH 巡检步骤：检查 GPU 状态/)
  assert.doesNotMatch(prep.prompt, /DO NOT LEAK|multica doc get|内部额度台账/i)
})

test("chat mode stays zero-CLI for casual chat and expands KB/mentions/skills on demand using external config", async (t) => {
  const dir = makeTempDir(t)
  const sshDocId = "11111111-1111-4111-8111-111111111111"
  const quotaDocId = "99999999-9999-4999-8999-999999999999"
  fs.mkdirSync(path.join(dir, ".multica"), { recursive: true })
  fs.writeFileSync(
    path.join(dir, ".multica", "daemon_task_context.json"),
    JSON.stringify({ chat_session_id: "chat-test-1", agent_id: "a1" }),
  )
  fs.mkdirSync(path.join(dir, ".agents", "skills", "qu-ai-wei"), { recursive: true })
  fs.writeFileSync(path.join(dir, ".agents", "skills", "qu-ai-wei", "SKILL.md"), "---\nname: qu-ai-wei\n---\n去 AI 味改写准则：说人话")

  const cliCalls = []
  const bridge = createMulticaIssueBridge({
    bridgeConfig: {
      blockedDocIds: [quotaDocId],
      blockedDocTitlePatterns: ["内部额度台账"],
      kbCuePattern: "(?:服务器|ssh|build-node)",
      chatDocKeywordRules: [{ test: "(?:ssh|build-node|服务器)", titleMatch: "SSH\\s*使用手册" }],
    },
    cliRunner: async (args) => {
      cliCalls.push(args)
      if (args[0] === "doc" && args[1] === "list") {
        return JSON.stringify({
          docs: [
            { id: sshDocId, title: "SSH 使用手册" },
            { id: quotaDocId, title: "内部额度台账" },
          ],
        })
      }
      if (args[0] === "project" && args[1] === "list") {
        return JSON.stringify([{ id: "p1", title: "AcmeApp", description: "AcmeApp 主项目" }])
      }
      if (args[0] === "doc" && args[1] === "get" && args[2] === sshDocId) {
        return JSON.stringify({ id: sshDocId, title: "SSH 使用手册", content: "主机别名：build-node-01" })
      }
      throw new Error(`unexpected cli call: ${args.join(" ")}`)
    },
  })

  // 1. Casual chat: strictly 0 CLI calls.
  const casual = await bridge.prepare({ cwd: dir, rawPrompt: "今天是什么日子？" })
  assert.equal(casual.isIssue, false)
  assert.equal(casual.prompt, undefined)
  assert.equal(cliCalls.length, 0)

  // 2. KB cue + skill mention in chat mode: expands on demand via harness, never calls comment add.
  const sent = []
  let seenPrompt = ""
  const harness = createDesktopHarness({
    send: (msg) => sent.push(msg),
    sanitizeMulticaCli: true,
    issueBridge: bridge,
    driver: {
      name: "mock",
      async createSession() { return { model: "auto", effort: "auto", configOptions: [] } },
      async runTurn({ prompt }) {
        seenPrompt = prompt
        return { stopReason: "end_turn", finalText: "build-node-01" }
      },
    },
  })
  await harness.handleMessage({ id: 1, method: "session/new", params: { cwd: dir } })
  const sid = sent[0].result.sessionId
  await harness.handleMessage({
    id: 2,
    method: "session/prompt",
    params: { sessionId: sid, prompt: [{ type: "text", text: "帮我查一下 build-node 服务器 SSH 怎么连，并按 qu-ai-wei 表达" }] },
  })

  assert.match(seenPrompt, /主机别名：build-node-01/)
  assert.match(seenPrompt, /去 AI 味改写准则：说人话/)
  assert.doesNotMatch(seenPrompt, /内部额度台账/)
  assert.equal(cliCalls.some((c) => c[0] === "issue" && c[1] === "comment" && c[2] === "add"), false)
})

test("buildQuotaSummary computes availability and quota tags for 5h and weekly cycles", () => {
  const now = new Date("2026-12-27T16:10:00Z") // 2026-12-28 00:10 UTC+8
  const healthy = buildQuotaSummary({
    status: "ready",
    plan: "PRO",
    five_hour: { used_percent: 0, reset_raw: "3:20", raw: "当前用量已使用 0%重置时间：3:20" },
    weekly: { used_percent: 18, reset_raw: "12月29日15:20", raw: "每周限额重置时间：12月29日15:20已使用 18%" },
  }, now)
  assert.equal(healthy.available, true)
  assert.deepEqual(healthy.quota_tags, [])
  assert.equal(healthy.five_hour.reset_utc8, "2026-12-28 03:20")
  assert.equal(healthy.weekly.reset_utc8, "2026-12-29 15:20")

  const exhausted = buildQuotaSummary({
    status: "ready",
    plan: "PRO",
    five_hour: { used_percent: 100, reset_raw: "3:20", raw: "当前用量已使用 100%重置时间：3:20" },
    weekly: { used_percent: 45, reset_raw: "12月29日15:20", raw: "每周限额重置时间：12月29日15:20已使用 45%" },
  }, now)
  assert.equal(exhausted.available, false)
  assert.equal(exhausted.five_hour.exhausted, true)
  assert.equal(exhausted.weekly.exhausted, false)
  assert.equal(exhausted.quota_tags.length, 1)
  assert.match(exhausted.quota_tags[0], /^\[GEMINI_QUOTA window=5h reset_utc8=2026-12-28 03:20 /)
})

test("gemini driver enriches quota errors missing reset time via best-effort quota lookup", async (t) => {
  const dir = makeTempDir(t)
  const calls = []
  const driver = createGeminiDriver({
    pollIntervalMs: 5,
    workDir: dir,
    runBridge: async (args) => {
      calls.push(args)
      if (args[0] === "task") return { job_id: "gd-q1", status: "running" }
      if (args[0] === "get") return { job_id: "gd-q1", status: "failed", message: "Usage limit reached" }
      if (args[0] === "quota") {
        return {
          status: "ready",
          plan: "PRO",
          five_hour: { used_percent: 100, reset_raw: "3:20", raw: "当前用量已使用 100%重置时间：3:20" },
          weekly: { used_percent: 20, reset_raw: "12月29日15:20", raw: "每周限额重置时间：12月29日15:20已使用 20%" },
        }
      }
      throw new Error(`unexpected call: ${args.join(" ")}`)
    },
  })
  const session = await driver.createSession()
  await assert.rejects(
    () => driver.runTurn({ sessionId: "sq1", session, prompt: "hi", cwd: dir, signal: new AbortController().signal }),
    (err) => {
      assert.match(err.message, /\[GEMINI_QUOTA window=5h reset_utc8=\d{4}-\d{2}-\d{2} 03:20/)
      return true
    },
  )
  assert.equal(calls.some((c) => c[0] === "quota"), true)
})

test("parseDoubaoErrorStatus classifies quota, rate_limit, auth, disconnect, and ignores generic errors", () => {
  const q = parseDoubaoErrorStatus("当前账号点数不足，请充值")
  assert.equal(q.kind, "quota")
  assert.equal(q.scope, "account")
  assert.equal(q.retryable, false)
  assert.match(formatDoubaoStatusTag(q), /^\[DOUBAO_STATUS kind=quota scope=account retryable=false /)

  const rl = parseDoubaoErrorStatus("HTTP 429 too many requests")
  assert.equal(rl.kind, "rate_limit")
  assert.equal(rl.scope, "model")
  assert.equal(rl.retryable, true)

  const auth = parseDoubaoErrorStatus("doubao_signed_out: 没有登录态")
  assert.equal(auth.kind, "auth")
  assert.equal(auth.scope, "session")
  assert.equal(auth.retryable, false)

  const disc = parseDoubaoErrorStatus("cdp_timeout: CDP 调用超时（> 60s）")
  assert.equal(disc.kind, "disconnect")
  assert.equal(disc.scope, "process")
  assert.equal(disc.retryable, true)

  const startTimeout = parseDoubaoErrorStatus("DoubaoWork.exe did not open its debugging port in 45s")
  assert.equal(startTimeout.kind, "disconnect")
  assert.equal(startTimeout.scope, "process")
  assert.equal(startTimeout.retryable, true)

  assert.equal(parseDoubaoErrorStatus("syntax error in user code"), null)
})

test("doubao driver tags errors and respawns subprocess after unexpected exit", async () => {
  let spawnCount = 0
  const makeChild = (shouldCrashFirst) => {
    spawnCount += 1
    const child = new EventEmitter()
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.exitCode = null
    child.kill = () => { child.exitCode = 0; child.emit("exit", 0) }
    child.stdin.on("end", () => { if (child.exitCode === null) { child.exitCode = 0; child.emit("exit", 0) } })
    child.stdin.on("data", (buf) => {
      for (const line of buf.toString().split(/\r?\n/).filter(Boolean)) {
        const msg = JSON.parse(line)
        if (msg.method === "initialize") {
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { agentInfo: { name: "doubao-acp", version: "0.2.0" } } }) + "\n")
        } else if (msg.method === "session/new") {
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: `d-${spawnCount}`, configOptions: [] } }) + "\n")
        } else if (msg.method === "session/prompt") {
          if (shouldCrashFirst) {
            child.exitCode = 1
            child.emit("exit", 1)
          } else {
            child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", finalText: "recovered" } }) + "\n")
          }
        }
      }
    })
    return child
  }
  const driver = createDoubaoDriver({
    spawnImpl: () => makeChild(spawnCount === 0),
  })
  const s1 = await driver.createSession({ cwd: "" })
  await assert.rejects(
    () => driver.runTurn({ sessionId: s1.sessionId, session: s1, prompt: "crash", signal: new AbortController().signal }),
    (err) => {
      assert.match(err.message, /\[DOUBAO_STATUS kind=disconnect scope=process retryable=true /)
      return true
    },
  )
  // Subsequent call should spawn a fresh child automatically.
  const s2 = await driver.createSession({ cwd: "" })
  assert.equal(spawnCount, 2)
  const res = await driver.runTurn({ sessionId: s2.sessionId, session: s2, prompt: "ping", signal: new AbortController().signal })
  assert.equal(res.finalText, "recovered")
  await driver.close()
})

test("checkGeminiHealth protects busy and main-desktop conflict and repairs unhealthy instances", async () => {
  const busyCalls = []
  const busy = await checkGeminiHealth({
    repair: true,
    restart: true,
    waitMs: 0,
    runBridge: async (args) => { busyCalls.push(args[0]); return { status: "busy", message: "running" } },
  })
  assert.equal(busy.ok, true)
  assert.equal(busy.repaired, false)
  assert.deepEqual(busyCalls, ["status"])

  const conflictCalls = []
  const conflict = await checkGeminiHealth({
    repair: true,
    restart: true,
    waitMs: 0,
    runBridge: async (args) => { conflictCalls.push(args[0]); return { status: "error", message: "Gemini is open on the main desktop." } },
  })
  assert.equal(conflict.status, "main_desktop_conflict")
  assert.equal(conflict.ok, false)
  assert.equal(conflict.repaired, false)
  assert.deepEqual(conflictCalls, ["status"])

  const missingWin = await checkGeminiHealth({
    repair: false,
    waitMs: 0,
    runBridge: async () => ({ status: "error", message: "No Gemini window is present on the isolated desktop. The main desktop will not be accessed." }),
  })
  assert.equal(missingWin.status, "unhealthy")
  assert.equal(missingWin.ok, false)

  const repairCalls = []
  let repairedOnce = false
  const repaired = await checkGeminiHealth({
    repair: true,
    waitMs: 0,
    runBridge: async (args) => {
      repairCalls.push(args.join(" "))
      if (args[0] === "shutdown") { repairedOnce = true; return { status: "stopped" } }
      return repairedOnce ? { status: "ready" } : { status: "error", message: "stuck UI" }
    },
  })
  assert.equal(repaired.ok, true)
  assert.equal(repaired.repaired, true)
  assert.equal(repaired.previous_status, "unhealthy")
  assert.deepEqual(repairCalls, ["status", "shutdown --force", "status"])
})

test("checkDoubaoHealth protects Default desktop conflicts and cleans stale isolated processes safely", async () => {
  const conflictCalls = []
  const conflict = await checkDoubaoHealth({
    dataDir: "C:\\fake-data",
    repair: true,
    restart: true,
    runHelper: async (args) => {
      conflictCalls.push(args)
      return {
        windows: [{ pid: 22, executable: "C:\\Apps\\DoubaoWork.exe" }],
        default_windows: [{ pid: 11, executable: "C:\\Apps\\DoubaoWork.exe" }],
      }
    },
  })
  assert.equal(conflict.status, "main_desktop_conflict")
  assert.equal(conflict.ok, false)
  assert.equal(conflict.repaired, false)
  assert.equal(conflictCalls.length, 1)

  const unlinked = []
  const helperCalls = []
  const repaired = await checkDoubaoHealth({
    desktopName: "MulticaDoubao",
    dataDir: "C:\\fake-data",
    repair: true,
    readFileImpl: async (p) => (p.endsWith("port") ? "9333" : "desktop=MulticaDoubao spawn 9333"),
    existsImpl: () => true,
    unlinkImpl: async (p) => { unlinked.push(path.win32.basename(p)) },
    fetchImpl: async () => { throw new Error("ECONNREFUSED") },
    runHelper: async (args) => {
      helperCalls.push(args)
      if (args.includes("--terminate-isolated")) return { status: "terminated", terminated_pids: [22], failed_pids: [] }
      return { windows: [{ pid: 22, executable: "C:\\Apps\\DoubaoWork.exe" }], default_windows: [] }
    },
  })
  assert.equal(repaired.ok, true)
  assert.equal(repaired.status, "restarted_idle")
  assert.equal(repaired.repaired, true)
  assert.equal(repaired.previous_status, "stale_process")
  assert.deepEqual(repaired.terminated_pids, [22])
  assert.deepEqual(unlinked.sort(), ["launched", "port"])
  assert.equal(helperCalls.some((a) => a.includes("--terminate-isolated")), true)
})

test("health checks never kill or restart when Win32 desktop is locked or inaccessible", async () => {
  const gCalls = []
  const g = await checkGeminiHealth({
    repair: true,
    restart: true,
    waitMs: 0,
    runBridge: async (args) => { gCalls.push(args[0]); return { status: "error", message: "[WinError 5] 拒绝访问。" } },
  })
  assert.equal(g.status, "desktop_inaccessible")
  assert.equal(g.ok, false)
  assert.equal(g.repaired, false)
  assert.equal(g.action_needed, "unlock_desktop")
  assert.deepEqual(gCalls, ["status"])

  const dCalls = []
  const d = await checkDoubaoHealth({
    dataDir: "C:\\fake-data",
    repair: true,
    restart: true,
    runHelper: async (args) => {
      dCalls.push(args)
      throw new Error("PermissionError: [WinError 5] Access is denied")
    },
  })
  assert.equal(d.status, "desktop_inaccessible")
  assert.equal(d.ok, false)
  assert.equal(d.repaired, false)
  assert.equal(d.action_needed, "unlock_desktop")
  assert.equal(dCalls.length, 1)
})
