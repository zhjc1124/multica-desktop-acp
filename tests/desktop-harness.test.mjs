import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { fileURLToPath } from "node:url"
import { createDesktopHarness, createTaskManager, sanitizeDesktopPrompt, scrubMulticaEnv } from "../harness/desktop-harness.mjs"
import { createGeminiDriver, parseGeminiQuotaNotice, formatQuotaTag, buildQuotaSummary, resolveGeminiFolder, isFolderSearchCardAnswer } from "../harness/drivers/gemini-driver.mjs"
import {
  createDoubaoDriver,
  parseDoubaoErrorStatus,
  formatDoubaoStatusTag,
} from "../harness/drivers/doubao-driver.mjs"
import { checkGeminiHealth, checkDoubaoHealth } from "../harness/desktop-health.mjs"
import { parseRuntimeArgs, buildDoubaoArgs, buildDoubaoEnv, buildGeminiBridgeEnv, parseGeminiBridgeCapacity, GEMINI_BRIDGE_CAPACITY_LIMIT } from "../harness/acp-runtime.mjs"
import { MAX_CONCURRENCY } from "../components/doubao-desktop-bridge/src/concurrency.mjs"
import {
  computeDynamicWeeklyCap,
  createGeminiQuotaGuard,
  createGeminiQuotaGuardLoader,
  evaluateQuotaGuard,
  getActiveReserveWindows,
  parseUtc8Timestamp,
} from "../harness/gemini-quota-guard.mjs"
import {
  loadBridgeConfig,
  detectMulticaTaskContext,
  parseIssueTriggerFromPrompt,
  extractMulticaReferences,
  extractProjectAddressPaths,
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
  assert.equal(rawAcp.timeoutMs, 0, "no fixed total deadline by default")
  assert.equal(parseRuntimeArgs(["--driver", "doubao", "--timeout-ms", "0"]).timeoutMs, 0)
  assert.equal(parsed.concurrency, 1)
  assert.deepEqual(parsed.passthrough, [])
})

test("buildDoubaoArgs defaults to local/multica/full with recreate resume, passes the default concurrency and omits project in cloud mode", () => {
  const def = parseRuntimeArgs(["--driver", "doubao", "acp", "--model", "deepseek-v4-pro"])
  assert.deepEqual(buildDoubaoArgs(def), ["--mode", "local", "--project", "multica", "--permit", "full", "--on-resume-missing", "recreate", "--model", "deepseek-v4-pro", "--concurrency", "4"])

  const customProj = parseRuntimeArgs(["--driver", "doubao", "--project", "demo-app", "--permit", "auto"])
  assert.deepEqual(buildDoubaoArgs(customProj), ["--mode", "local", "--project", "demo-app", "--permit", "auto", "--on-resume-missing", "recreate", "--concurrency", "4"])

  const cloud = parseRuntimeArgs(["--driver", "doubao", "--mode", "cloud"])
  assert.deepEqual(buildDoubaoArgs(cloud), ["--mode", "cloud", "--permit", "full", "--on-resume-missing", "recreate", "--concurrency", "4"])
})

test("runtime concurrency contract: default 4, explicit marker, forwarding for the default and an explicit 2..4, never for an explicit 1", () => {
  const def = parseRuntimeArgs(["--driver", "doubao"])
  assert.equal(def.concurrency, 4)
  assert.equal(def.concurrencyExplicit, false)

  const one = parseRuntimeArgs(["--driver", "doubao", "--concurrency", "1"])
  assert.equal(one.concurrency, 1)
  assert.equal(one.concurrencyExplicit, true)

  const three = parseRuntimeArgs(["--driver", "doubao", "acp", "--concurrency", "3"])
  assert.equal(three.concurrency, 3)
  assert.equal(three.concurrencyExplicit, true)

  const base = { mode: "local", project: "p" }
  assert.ok(!buildDoubaoArgs(base).includes("--concurrency"), "a number without the marker is not passed on")
  assert.ok(!buildDoubaoArgs({ ...base, concurrency: 1, concurrencyExplicit: true }).includes("--concurrency"))
  assert.ok(!buildDoubaoArgs({ ...base, concurrency: 3 }).includes("--concurrency"), "a number without the explicit flag is never passed on")
  const byDefault = buildDoubaoArgs({ ...base, concurrency: def.concurrency, concurrencyExplicit: false })
  assert.equal(byDefault[byDefault.indexOf("--concurrency") + 1], String(def.concurrency), "without the flag the default is passed on")
  const forwarded = buildDoubaoArgs({ ...base, concurrency: 3, concurrencyExplicit: true })
  const flagAt = forwarded.indexOf("--concurrency")
  assert.ok(flagAt >= 0)
  assert.equal(forwarded[flagAt + 1], "3")
  for (const n of [2, MAX_CONCURRENCY]) {
    const args = buildDoubaoArgs({ ...base, concurrency: n, concurrencyExplicit: true })
    assert.equal(args[args.indexOf("--concurrency") + 1], String(n))
  }

  // An explicit 1 reaches the adapter as no flag, like a caller that passes
  // neither a number nor the marker: the lease-less serial path stays out of
  // reach from the runtime command line.
  assert.deepEqual(buildDoubaoArgs(one), ["--mode", "local", "--project", "multica", "--permit", "full", "--on-resume-missing", "recreate"])
  assert.deepEqual(buildDoubaoArgs(def).includes("--concurrency"), true)

  // Every accepted command line yields a queue size createTaskManager accepts.
  for (const argv of [[], ["--concurrency", "1"], ["--concurrency", "2"], ["--concurrency", String(MAX_CONCURRENCY)], ["acp", "--concurrency", "3"]]) {
    const parsed = parseRuntimeArgs(["--driver", "doubao", ...argv])
    assert.ok(Number.isInteger(parsed.concurrency) && parsed.concurrency >= 1 && parsed.concurrency <= MAX_CONCURRENCY)
    assert.doesNotThrow(() => createTaskManager({ maxConcurrency: parsed.concurrency }))
  }
})

test("invalid --concurrency values are rejected with the adapter's wording", () => {
  for (const raw of ["0", "5", "2.5", "abc"]) {
    assert.throws(
      () => parseRuntimeArgs(["--driver", "doubao", "--concurrency", raw]),
      { message: `Invalid argument: --concurrency must be an integer 1..${MAX_CONCURRENCY}, received ${raw}` },
    )
  }
  assert.throws(
    () => parseRuntimeArgs(["--driver", "doubao", "--concurrency"]),
    { message: `Invalid argument: --concurrency must be an integer 1..${MAX_CONCURRENCY}, received undefined` },
  )
  assert.throws(
    () => parseRuntimeArgs(["--driver", "doubao", "--concurrency", String(MAX_CONCURRENCY + 1)]),
    { message: `Invalid argument: --concurrency must be an integer 1..${MAX_CONCURRENCY}, received ${MAX_CONCURRENCY + 1}` },
  )
})

test("runtime process exits with code 2 on an invalid --concurrency and starts no driver", () => {
  const entry = fileURLToPath(new URL("../harness/acp-runtime.mjs", import.meta.url))
  const res = spawnSync(process.execPath, [entry, "--driver", "doubao", "--concurrency", "5", "acp"], { encoding: "utf8", timeout: 30000 })
  assert.equal(res.status, 2)
  assert.match(res.stderr, /Invalid argument: --concurrency must be an integer 1\.\.4, received 5/)
  assert.ok(!res.stderr.includes("ready driver="), "no driver may start on an invalid command line")
  assert.equal(res.stdout, "")
})

test("buildDoubaoEnv enables local parallel pages by default and keeps an explicit opt-out", () => {
  assert.equal(buildDoubaoEnv({}).DOUBAO_LOCAL_PARALLEL, "1")
  assert.equal(buildDoubaoEnv({ DOUBAO_LOCAL_PARALLEL: "1" }).DOUBAO_LOCAL_PARALLEL, "1")
  assert.equal(buildDoubaoEnv({ DOUBAO_LOCAL_PARALLEL: "0" }).DOUBAO_LOCAL_PARALLEL, "0")
  assert.equal(buildDoubaoEnv({ DOUBAO_LOCAL_PARALLEL: "unexpected" }).DOUBAO_LOCAL_PARALLEL, "1")
  const source = { PATH: "C:\\Windows", DOUBAO_LOCAL_PARALLEL: "0" }
  const built = buildDoubaoEnv(source)
  assert.equal(built.PATH, "C:\\Windows")
  assert.equal(source.DOUBAO_LOCAL_PARALLEL, "0", "the input environment is not mutated")
})

function fakeDoubaoChild() {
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

test("doubao driver child env carries the local-parallel default and the opt-out", async () => {
  let capturedEnv
  const spawnImpl = (cmd, args, opts) => {
    capturedEnv = opts.env
    return fakeDoubaoChild()
  }
  const on = createDoubaoDriver({ env: buildDoubaoEnv({ PATH: "C:\\Windows" }), spawnImpl })
  await on.initialize()
  assert.equal(capturedEnv.DOUBAO_LOCAL_PARALLEL, "1")
  await on.close()

  const off = createDoubaoDriver({ env: buildDoubaoEnv({ PATH: "C:\\Windows", DOUBAO_LOCAL_PARALLEL: "0" }), spawnImpl })
  await off.initialize()
  assert.equal(capturedEnv.DOUBAO_LOCAL_PARALLEL, "0")
  await off.close()
})

test("buildGeminiBridgeEnv gives the bridge min(--concurrency, 4), overrides a usable inherited value and refuses an unusable one", () => {
  const byDefault = parseRuntimeArgs(["--driver", "gemini"]).concurrency
  const explicitOne = parseRuntimeArgs(["--driver", "gemini", "--concurrency", "1"]).concurrency
  assert.equal(byDefault, GEMINI_BRIDGE_CAPACITY_LIMIT)
  assert.equal(explicitOne, 1)

  assert.equal(buildGeminiBridgeEnv({}, byDefault).GEMINI_BRIDGE_MAX_RUNNING, String(GEMINI_BRIDGE_CAPACITY_LIMIT))
  assert.equal(buildGeminiBridgeEnv({}, explicitOne).GEMINI_BRIDGE_MAX_RUNNING, "1")
  assert.equal(buildGeminiBridgeEnv({}, 3).GEMINI_BRIDGE_MAX_RUNNING, "3")
  assert.equal(
    buildGeminiBridgeEnv({}, GEMINI_BRIDGE_CAPACITY_LIMIT + 2).GEMINI_BRIDGE_MAX_RUNNING,
    String(GEMINI_BRIDGE_CAPACITY_LIMIT),
    "the bridge never receives more than its own ceiling",
  )

  // The queue and the bridge must admit the same number of turns, so a usable
  // value already in the environment never wins over the flag.
  assert.equal(buildGeminiBridgeEnv({ GEMINI_BRIDGE_MAX_RUNNING: "2" }, byDefault).GEMINI_BRIDGE_MAX_RUNNING, String(GEMINI_BRIDGE_CAPACITY_LIMIT))
  assert.equal(buildGeminiBridgeEnv({ GEMINI_BRIDGE_MAX_RUNNING: String(GEMINI_BRIDGE_CAPACITY_LIMIT) }, explicitOne).GEMINI_BRIDGE_MAX_RUNNING, "1")

  assert.equal(parseGeminiBridgeCapacity(undefined), null, "an absent variable is not an error")
  assert.equal(parseGeminiBridgeCapacity(""), null, "an empty variable is not an error")
  for (const raw of ["0", "5", "2.5", "abc"]) {
    assert.throws(
      () => buildGeminiBridgeEnv({ GEMINI_BRIDGE_MAX_RUNNING: raw }, byDefault),
      { message: `Invalid argument: GEMINI_BRIDGE_MAX_RUNNING must be an integer 1..${GEMINI_BRIDGE_CAPACITY_LIMIT}, received ${raw}` },
    )
  }

  const source = { PATH: "C:\\Windows", GEMINI_BRIDGE_MAX_RUNNING: "2" }
  const built = buildGeminiBridgeEnv(source, 3)
  assert.equal(built.PATH, "C:\\Windows")
  assert.equal(source.GEMINI_BRIDGE_MAX_RUNNING, "2", "the input environment is not mutated")
})

test("runtime process exits with code 2 on an unusable bridge capacity in the environment and starts no bridge", () => {
  const entry = fileURLToPath(new URL("../harness/acp-runtime.mjs", import.meta.url))
  for (const raw of ["0", "5", "2.5", "abc"]) {
    const res = spawnSync(process.execPath, [entry, "--driver", "gemini", "acp"], {
      encoding: "utf8",
      timeout: 30000,
      env: { ...process.env, GEMINI_BRIDGE_MAX_RUNNING: raw },
    })
    assert.equal(res.status, 2, `exit code for ${raw}`)
    assert.ok(
      res.stderr.includes(`Invalid argument: GEMINI_BRIDGE_MAX_RUNNING must be an integer 1..${GEMINI_BRIDGE_CAPACITY_LIMIT}, received ${raw}`),
      `stderr for ${raw}: ${res.stderr}`,
    )
    assert.ok(!res.stderr.includes("ready driver="), "no driver may start on an unusable capacity")
    assert.equal(res.stdout, "")
  }
})

test("gemini bridge child env carries the runtime capacity on the persistent and the one-shot bridge path", async (t) => {
  const dir = makeTempDir(t)
  const explicitOne = parseRuntimeArgs(["--driver", "gemini", "--concurrency", "1"]).concurrency
  const byDefault = parseRuntimeArgs(["--driver", "gemini"]).concurrency

  // Persistent bridge: the child is spawned once and keeps the injected value.
  let persistentEnv
  const makeChild = () => {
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
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25" } }) + "\n")
        } else if (msg.method === "tools/call") {
          const payload = { job_id: "gd-env-persistent", status: "completed", answer: "ok" }
          child.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { content: [{ type: "text", text: JSON.stringify(payload) }], isError: false },
          }) + "\n")
        }
      }
    })
    return child
  }
  const persistent = createGeminiDriver({
    bridgeDir: dir,
    workDir: dir,
    pollIntervalMs: 5,
    submitTimeoutMs: 5000,
    persistentBridge: true,
    bridgeEnv: buildGeminiBridgeEnv({ PATH: "C:\\Windows", MULTICA_API_TOKEN: "secret" }, explicitOne),
    spawnImpl: (cmd, args, opts) => { persistentEnv = opts.env; return makeChild() },
  })
  const persistentSession = await persistent.createSession()
  await persistent.runTurn({ sessionId: "s-env-persistent", session: persistentSession, prompt: "hi", cwd: dir, signal: new AbortController().signal })
  assert.equal(persistentEnv.GEMINI_BRIDGE_MAX_RUNNING, "1", "--concurrency 1 reaches the persistent bridge child")
  assert.equal(persistentEnv.MULTICA_API_TOKEN, undefined, "platform variables stay scrubbed")
  await persistent.close()

  // One-shot bridge: the environment is built per call and still carries the
  // capacity, which replaces a usable value inherited from the caller.
  let oneShotEnv
  const oneShot = createGeminiDriver({
    bridgeDir: dir,
    workDir: dir,
    pollIntervalMs: 5,
    submitTimeoutMs: 5000,
    persistentBridge: false,
    bridgeEnv: buildGeminiBridgeEnv({ PATH: "C:\\Windows", MULTICA_API_TOKEN: "secret", GEMINI_BRIDGE_MAX_RUNNING: "2" }, byDefault),
    spawnImpl: (cmd, args, opts) => {
      oneShotEnv = opts.env
      const child = new EventEmitter()
      child.stdout = new PassThrough()
      child.stderr = new PassThrough()
      child.exitCode = null
      child.kill = () => { child.exitCode = 0; child.emit("exit", 0) }
      setImmediate(() => {
        child.stdout.write(JSON.stringify({ job_id: "gd-env-oneshot", status: "completed", answer: "ok" }) + "\n")
        child.exitCode = 0
        child.emit("exit", 0)
      })
      return child
    },
  })
  const oneShotSession = await oneShot.createSession()
  await oneShot.runTurn({ sessionId: "s-env-oneshot", session: oneShotSession, prompt: "hi", cwd: dir, signal: new AbortController().signal })
  assert.equal(oneShotEnv.GEMINI_BRIDGE_MAX_RUNNING, String(GEMINI_BRIDGE_CAPACITY_LIMIT), "the default capacity reaches the one-shot bridge child")
  assert.equal(oneShotEnv.MULTICA_API_TOKEN, undefined, "platform variables stay scrubbed")
  await oneShot.close()
})

function writeIssueContext(dir, issueId) {
  fs.mkdirSync(path.join(dir, ".multica"), { recursive: true })
  fs.writeFileSync(path.join(dir, ".multica", "daemon_task_context.json"), JSON.stringify({ issue_id: issueId }))
}

test("two works run at once with distinct scopes when maxConcurrency is 2", async (t) => {
  const dirA = makeTempDir(t)
  const dirB = makeTempDir(t)
  const idA = "01a2c000-0000-7000-8000-00000000000a"
  const idB = "01a2c000-0000-7000-8000-00000000000b"
  writeIssueContext(dirA, idA)
  writeIssueContext(dirB, idB)
  const sent = []
  const logs = []
  const scopes = []
  let active = 0
  let maxSeen = 0
  let releaseBoth
  const bothInFlight = new Promise((resolve) => { releaseBoth = resolve })
  const harness = createDesktopHarness({
    send: (msg) => sent.push(msg),
    log: (...parts) => logs.push(parts.join(" ")),
    maxConcurrency: 2,
    driver: {
      name: "doubao",
      async createSession() { return { model: "auto", effort: "auto", configOptions: [] } },
      async runTurn({ scopeKey }) {
        scopes.push(scopeKey)
        active += 1
        maxSeen = Math.max(maxSeen, active)
        if (active >= 2) releaseBoth()
        await Promise.race([
          bothInFlight,
          new Promise((_, reject) => {
            const timer = setTimeout(() => reject(new Error("turns did not overlap")), 3000)
            timer.unref?.()
          }),
        ])
        active -= 1
        return { stopReason: "end_turn", finalText: `ok:${scopeKey}` }
      },
    },
  })
  await harness.handleMessage({ id: 1, method: "session/new", params: { cwd: dirA } })
  await harness.handleMessage({ id: 2, method: "session/new", params: { cwd: dirB } })
  const sessionA = sent.find((m) => m.id === 1).result.sessionId
  const sessionB = sent.find((m) => m.id === 2).result.sessionId
  const pA = harness.handleMessage({ id: 3, method: "session/prompt", params: { sessionId: sessionA, prompt: [{ type: "text", text: "work A" }] } })
  const pB = harness.handleMessage({ id: 4, method: "session/prompt", params: { sessionId: sessionB, prompt: [{ type: "text", text: "work B" }] } })
  await Promise.all([pA, pB])
  assert.equal(maxSeen, 2, "both turns must be in flight at one moment")
  assert.deepEqual([...scopes].sort(), [`doubao:issue:${idA}`, `doubao:issue:${idB}`].sort())
  assert.equal(sent.find((m) => m.id === 3).result.stopReason, "end_turn")
  assert.equal(sent.find((m) => m.id === 4).result.stopReason, "end_turn")
  assert.ok(logs.some((line) => line.includes("task start") && line.includes(`scope=doubao:issue:${idA}`)))
  assert.ok(logs.some((line) => line.includes("task start") && line.includes(`scope=doubao:issue:${idB}`)))
})

test("two sessions on the same work share one scope key", async (t) => {
  const dirA = makeTempDir(t)
  const dirB = makeTempDir(t)
  const issueId = "01a2c000-0000-7000-8000-0000000000c1"
  writeIssueContext(dirA, issueId)
  writeIssueContext(dirB, issueId)
  const sent = []
  const scopes = []
  const harness = createDesktopHarness({
    send: (msg) => sent.push(msg),
    maxConcurrency: 2,
    driver: {
      name: "doubao",
      async createSession() { return { model: "auto", effort: "auto", configOptions: [] } },
      async runTurn({ scopeKey }) {
        scopes.push(scopeKey)
        return { stopReason: "end_turn", finalText: "ok" }
      },
    },
  })
  await harness.handleMessage({ id: 1, method: "session/new", params: { cwd: dirA } })
  await harness.handleMessage({ id: 2, method: "session/new", params: { cwd: dirB } })
  const sessionA = sent.find((m) => m.id === 1).result.sessionId
  const sessionB = sent.find((m) => m.id === 2).result.sessionId
  await Promise.all([
    harness.handleMessage({ id: 3, method: "session/prompt", params: { sessionId: sessionA, prompt: [{ type: "text", text: "first" }] } }),
    harness.handleMessage({ id: 4, method: "session/prompt", params: { sessionId: sessionB, prompt: [{ type: "text", text: "second" }] } }),
  ])
  assert.equal(scopes.length, 2)
  assert.ok(scopes.every((scope) => scope === `doubao:issue:${issueId}`), "the adapter's work lock serializes turns of one work")
})

test("cancelling one session answers cancelled and leaves the other turn running", async (t) => {
  const dirA = makeTempDir(t)
  const dirB = makeTempDir(t)
  const idA = "01a2c000-0000-7000-8000-0000000000d1"
  const idB = "01a2c000-0000-7000-8000-0000000000d2"
  writeIssueContext(dirA, idA)
  writeIssueContext(dirB, idB)
  const sent = []
  let started = 0
  let notifyStarted
  const bothStarted = new Promise((resolve) => { notifyStarted = resolve })
  const harness = createDesktopHarness({
    send: (msg) => sent.push(msg),
    maxConcurrency: 2,
    driver: {
      name: "doubao",
      async createSession() { return { model: "auto", effort: "auto", configOptions: [] } },
      async runTurn({ scopeKey, signal }) {
        started += 1
        if (started >= 2) notifyStarted()
        if (scopeKey === `doubao:issue:${idA}`) {
          await new Promise((resolve) => {
            if (signal?.aborted) return resolve()
            signal?.addEventListener("abort", resolve, { once: true })
          })
          return { stopReason: "cancelled", finalText: "" }
        }
        await new Promise((resolve) => setTimeout(resolve, 40))
        return { stopReason: "end_turn", finalText: "B-done" }
      },
    },
  })
  await harness.handleMessage({ id: 1, method: "session/new", params: { cwd: dirA } })
  await harness.handleMessage({ id: 2, method: "session/new", params: { cwd: dirB } })
  const sessionA = sent.find((m) => m.id === 1).result.sessionId
  const sessionB = sent.find((m) => m.id === 2).result.sessionId
  const pA = harness.handleMessage({ id: 3, method: "session/prompt", params: { sessionId: sessionA, prompt: [{ type: "text", text: "work A" }] } })
  const pB = harness.handleMessage({ id: 4, method: "session/prompt", params: { sessionId: sessionB, prompt: [{ type: "text", text: "work B" }] } })
  await Promise.race([
    bothStarted,
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error("turns did not start")), 3000)
      timer.unref?.()
    }),
  ])
  await harness.handleMessage({ id: 5, method: "session/cancel", params: { sessionId: sessionA } })
  await Promise.all([pA, pB])
  assert.equal(sent.find((m) => m.id === 3).result.stopReason, "cancelled")
  assert.equal(sent.find((m) => m.id === 4).result.stopReason, "end_turn")
  assert.equal(sent.find((m) => m.id === 4).result.finalText, "B-done")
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
  assert.equal(calls[0][0], "task")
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
  assert.match(capturedPrompt, /Never run PowerShell/)
  assert.match(capturedPrompt, /inspect/)
  assert.match(capturedPrompt, /Never run PowerShell, shell commands, tests, builds, or any other local execution\./)
  assert.match(capturedPrompt, /You may read and write files inside the attached folder only/)
  assert.match(capturedPrompt, /Do not search for files or folders on this device, do not connect additional folders, and do not request permission to do either\./)

  const ephRes = await driver.runTurn({
    sessionId: "s-eph",
    session,
    prompt: "你是谁",
    cwd: ephemeral,
    signal: new AbortController().signal,
  })
  assert.equal(ephRes.finalText, "ok")
  assert.equal(capturedArgs[capturedArgs.indexOf("--folder") + 1], root)
  assert.match(capturedPrompt, /Never run PowerShell/)
  assert.match(capturedPrompt, /你是谁/)

  const assistRepo = path.join(root, "assist-repo")
  fs.mkdirSync(assistRepo, { recursive: true })
  fs.writeFileSync(path.join(assistRepo, "README.md"), "# demo\n", "utf8")
  const assistGit = (args) => execFileSync("git", ["-c", `safe.directory=${assistRepo.replace(/\\/g, "/")}`, ...args], { cwd: assistRepo, stdio: "ignore" })
  execFileSync("git", ["init"], { cwd: assistRepo, stdio: "ignore" })
  assistGit(["config", "user.name", "Test User"])
  assistGit(["config", "user.email", "test@example.com"])
  assistGit(["add", "."])
  assistGit(["commit", "-m", "initial commit"])
  let assistPrompt = ""
  const assistDriver = createGeminiDriver({
    defaultFolder: root,
    pollIntervalMs: 5,
    workDir: root,
    assistConfig: { enabled: true, preSnapshot: false, commandProxy: false, postVerify: false },
    runBridge: async (args) => {
      if (args[0] === "task") {
        assistPrompt = fs.readFileSync(args[args.indexOf("--prompt-file") + 1], "utf8")
        return { job_id: "gd-assist-guard", status: "completed", answer: "ok" }
      }
      throw new Error(`unexpected: ${args.join(" ")}`)
    },
  })
  const assistSession = await assistDriver.createSession()
  const assistRes = await assistDriver.runTurn({
    sessionId: "s-assist-guard",
    session: assistSession,
    prompt: "审查 README",
    cwd: assistRepo,
    signal: new AbortController().signal,
  })
  assert.equal(assistRes.finalText, "ok")
  assert.match(assistPrompt, /Do not search for files or folders on this device, do not connect additional folders, and do not request permission to do either\./)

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

test("extractProjectAddressPaths recognizes drive and UNC project address labels only", () => {
  // A1–A19: 25 inputs. Synthetic paths only.
  assert.deepEqual(extractProjectAddressPaths("项目地址：C:\\Users\\u\\Documents\\repo\\（说明）"), ["C:\\Users\\u\\Documents\\repo"]) // A1
  assert.deepEqual(extractProjectAddressPaths("项目地址: C:/work/repo/ ，说明"), ["C:\\work\\repo"]) // A2
  assert.deepEqual(extractProjectAddressPaths("项目地址：C:\\a\\b\n项目地址：d:/x/y"), ["C:\\a\\b", "D:\\x\\y"]) // A3
  assert.deepEqual(extractProjectAddressPaths("项目地址：C:\\Work\\Repo\n项目地址：c:\\work\\repo\\"), ["C:\\Work\\Repo"]) // A4
  assert.deepEqual(extractProjectAddressPaths("没有字段"), []) // A5-1
  assert.deepEqual(extractProjectAddressPaths("项目地址："), []) // A5-2
  assert.deepEqual(extractProjectAddressPaths("项目地址：https://example.com/repo"), []) // A5-3
  assert.deepEqual(extractProjectAddressPaths("项目地址：repo\\sub"), []) // A5-4
  assert.deepEqual(extractProjectAddressPaths("项目地址：\\\\server\\share\\repo（内网）"), ["\\\\server\\share\\repo"]) // A6
  assert.deepEqual(extractProjectAddressPaths('项目地址："C:\\My Repo"'), ["C:\\My Repo"]) // A7
  const tenLabels = Array.from({ length: 10 }, (_, i) => `项目地址：C:\\p${i}`).join("\n")
  assert.deepEqual(extractProjectAddressPaths(tenLabels), Array.from({ length: 8 }, (_, i) => `C:\\p${i}`)) // A8
  assert.deepEqual(extractProjectAddressPaths("项目地址 C:\\a\\b"), ["C:\\a\\b"]) // A9
  assert.deepEqual(extractProjectAddressPaths("子项目地址：C:\\x"), ["C:\\x"]) // A10
  assert.deepEqual(extractProjectAddressPaths("项目地址：c:\\work\\..\\repo\\."), ["C:\\repo"]) // A11
  assert.deepEqual(extractProjectAddressPaths("项目地址：D:\\"), ["D:\\"]) // A12
  assert.deepEqual(extractProjectAddressPaths("项目地址：C:\\bad<path?x"), []) // A13
  assert.deepEqual(extractProjectAddressPaths(null), []) // A14
  assert.deepEqual(extractProjectAddressPaths("项目地址：C:\\Program Files\\App"), ["C:\\Program"]) // A15 known limitation
  assert.deepEqual(extractProjectAddressPaths("项目地址（本机）：C:\\x"), []) // A16
  assert.deepEqual(extractProjectAddressPaths("项目地址：「D:\\My Repo」"), ["D:\\My Repo"]) // A17-1
  assert.deepEqual(extractProjectAddressPaths("项目地址：'E:\\x y'"), ["E:\\x y"]) // A17-2
  assert.deepEqual(extractProjectAddressPaths('项目地址："C:\\a b'), []) // A18
  assert.deepEqual(extractProjectAddressPaths("项目地址：/home/u/repo"), []) // A19-1
  assert.deepEqual(extractProjectAddressPaths("项目地址：host:/path"), []) // A19-2
  assert.deepEqual(extractProjectAddressPaths("项目地址：git@h:g/r.git"), []) // A19-3
})

test("extractProjectAndRepoContext parses project addresses from the cleaned prompt text only", (t) => {
  const writeResources = (dir, obj) => {
    fs.mkdirSync(path.join(dir, ".multica", "project"), { recursive: true })
    fs.writeFileSync(path.join(dir, ".multica", "project", "resources.json"), typeof obj === "string" ? obj : JSON.stringify(obj), "utf8")
  }
  const addr = "C:\\Users\\u\\Documents\\repo"

  // W1: address only inside a stripped boilerplate block, no AGENTS.md.
  const w1 = makeTempDir(t)
  writeResources(w1, { project_description: `## On Behalf Of\n项目地址：${addr}\\（说明）` })
  const w1Ctx = extractProjectAndRepoContext(w1)
  assert.deepEqual(w1Ctx.projectPaths, [])
  assert.equal(w1Ctx.projectText.includes("项目地址"), false)

  // W2: address in the cleaned description.
  const w2 = makeTempDir(t)
  writeResources(w2, { project_description: `项目地址：${addr}\\（说明）` })
  assert.deepEqual(extractProjectAndRepoContext(w2).projectPaths, [addr])

  // W3: description missing, AGENTS.md Project Context carries the address.
  const w3 = makeTempDir(t)
  fs.writeFileSync(path.join(w3, "AGENTS.md"), `## Project Context\n项目地址：${addr}（说明）\n`, "utf8")
  assert.deepEqual(extractProjectAndRepoContext(w3).projectPaths, [addr])

  // W4: cleaned description wins over the AGENTS.md fallback.
  const w4 = makeTempDir(t)
  writeResources(w4, { project_description: "普通说明，不含地址字段" })
  fs.writeFileSync(path.join(w4, "AGENTS.md"), `## Project Context\n项目地址：${addr}\n`, "utf8")
  assert.deepEqual(extractProjectAndRepoContext(w4).projectPaths, [])

  // W5: invalid resources.json is tolerated.
  const w5 = makeTempDir(t)
  writeResources(w5, "{invalid json")
  assert.deepEqual(extractProjectAndRepoContext(w5).projectPaths, [])

  // Empty return shape carries projectPaths too.
  assert.deepEqual(extractProjectAndRepoContext("").projectPaths, [])
})

test("gemini driver annotates out-of-scope project paths in the first prompt only", async (t) => {
  const root = makeTempDir(t)
  const sub = path.join(root, "worktrees", "demo")
  fs.mkdirSync(sub, { recursive: true })
  const outside = "C:\\Elsewhere\\repo"
  const noticeHead = "The task below names local paths outside the attached folder."

  const capture = () => {
    const state = { prompts: [], logs: [] }
    state.driver = createGeminiDriver({
      pollIntervalMs: 5,
      workDir: root,
      log: (m) => state.logs.push(m),
      runBridge: async (args) => {
        if (args[0] === "task") {
          state.prompts.push(fs.readFileSync(args[args.indexOf("--prompt-file") + 1], "utf8"))
          return { job_id: `gd-scope-${state.prompts.length}`, status: "completed", answer: "ok" }
        }
        throw new Error(`unexpected: ${args.join(" ")}`)
      },
    })
    return state
  }
  const turn = (driver, extra = {}) => driver.runTurn({
    sessionId: `s-scope-${Math.random()}`,
    session: { model: "auto", effort: "auto" },
    prompt: "任务正文标记",
    cwd: sub,
    signal: new AbortController().signal,
    ...extra,
  })

  // Normal path: notice sits after the folder declaration and before the task body.
  const normal = capture()
  await turn(normal.driver, { projectPaths: [outside] })
  const p = normal.prompts[0]
  assert.match(p, /The task below names local paths outside the attached folder\. They cannot be accessed in this session: do not read, search for, or request access to them, and do not guess their contents\. If they are needed, say so in your reply and list them\./)
  assert.match(p, /- C:\\Elsewhere\\repo/)
  assert.ok(p.indexOf("Use this local workspace folder") < p.indexOf(noticeHead))
  assert.ok(p.indexOf(noticeHead) < p.indexOf("任务正文标记"))
  assert.ok(normal.logs.some((m) => m.includes(`folder-scope-mismatch attachFolder=${sub} paths=${outside}`)))

  // Boundary 1: path inside the attached folder (case-insensitive) is not annotated.
  const inside = capture()
  await turn(inside.driver, { projectPaths: [sub.toLowerCase()] })
  assert.equal(inside.prompts[0].includes(noticeHead), false)
  assert.equal(inside.logs.some((m) => m.includes("folder-scope-mismatch")), false)

  // Boundary 2: empty projectPaths (and non-string entries) are ignored.
  const emptyPaths = capture()
  await turn(emptyPaths.driver, { projectPaths: [] })
  await turn(emptyPaths.driver, { projectPaths: [null, 42, ""] })
  assert.equal(emptyPaths.prompts.every((x) => !x.includes(noticeHead)), true)
  assert.equal(emptyPaths.logs.some((m) => m.includes("folder-scope-mismatch")), false)

  // Boundary 3: no attached folder means no annotation and no log.
  const noFolderLogs = []
  const noFolder = createGeminiDriver({
    pollIntervalMs: 5,
    workDir: root,
    log: (m) => noFolderLogs.push(m),
    runBridge: async (args) => {
      if (args[0] === "task") {
        noFolderLogs.push(fs.readFileSync(args[args.indexOf("--prompt-file") + 1], "utf8"))
        return { job_id: "gd-scope-nf", status: "completed", answer: "ok" }
      }
      throw new Error(`unexpected: ${args.join(" ")}`)
    },
  })
  await noFolder.runTurn({ sessionId: "s-scope-nf", session: { model: "auto", effort: "auto" }, prompt: "任务正文标记", cwd: "", projectPaths: [outside], signal: new AbortController().signal })
  assert.equal(noFolderLogs.some((m) => m.includes(noticeHead) || m.includes("folder-scope-mismatch")), false)

  // Sub-turns never repeat the annotation (assist proxy loop).
  const repo = path.join(root, "scope-repo")
  fs.mkdirSync(path.join(repo, "src"), { recursive: true })
  fs.writeFileSync(path.join(repo, "src", "a.js"), "export const token = 'ALPHA_42'\n", "utf8")
  const git = (args) => execFileSync("git", ["-c", `safe.directory=${repo.replace(/\\/g, "/")}`, ...args], { cwd: repo, stdio: "ignore" })
  execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" })
  git(["config", "user.name", "Test User"])
  git(["config", "user.email", "test@example.com"])
  git(["add", "."])
  git(["commit", "-m", "initial commit"])
  const assistPrompts = []
  const assist = createGeminiDriver({
    defaultFolder: root,
    pollIntervalMs: 5,
    workDir: root,
    assistConfig: { enabled: true, preSnapshot: false, maxProxyRounds: 1, postVerify: false },
    runBridge: async (args) => {
      if (args[0] === "task") {
        assistPrompts.push(fs.readFileSync(args[args.indexOf("--prompt-file") + 1], "utf8"))
        if (assistPrompts.length === 1) {
          return { job_id: "gd-scope-a1", status: "completed", answer: '我先搜索。\n[[HARNESS_EXEC]]\n{"requests":[{"action":"rg_search","query":"ALPHA_42","path":"src"}]}\n[[/HARNESS_EXEC]]' }
        }
        return { job_id: "gd-scope-a2", status: "completed", answer: "找到了。" }
      }
      throw new Error(`unexpected: ${args.join(" ")}`)
    },
  })
  const assistSession = await assist.createSession()
  await assist.runTurn({ sessionId: "s-scope-assist", session: assistSession, prompt: "查找 ALPHA_42", cwd: repo, projectPaths: [outside], signal: new AbortController().signal })
  assert.equal(assistPrompts.length, 2)
  assert.match(assistPrompts[0], /The task below names local paths outside the attached folder\./)
  assert.equal(assistPrompts[1].includes(noticeHead), false)
  assert.match(assistPrompts[1], /Do not search for files or folders on this device/)
})

test("harness passes projectPaths from issue bridge prepare to driver runTurn", async (t) => {
  const dir = makeTempDir(t)
  const runHarness = async (prepareResult) => {
    const seen = []
    const sent = []
    const harness = createDesktopHarness({
      send: (m) => sent.push(m),
      issueBridge: { prepare: async () => prepareResult, deliver: async () => {} },
      driver: {
        name: "mock",
        async createSession() { return { model: "auto", effort: "auto", configOptions: [] } },
        async runTurn(args) {
          seen.push(args.projectPaths)
          return { stopReason: "end_turn", finalText: "ok" }
        },
      },
    })
    await harness.handleMessage({ id: 1, method: "session/new", params: { cwd: dir } })
    const sessionId = sent[0].result.sessionId
    await harness.handleMessage({ id: 2, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: "task" }] } })
    return seen
  }
  assert.deepEqual(await runHarness({ isIssue: true, issueId: "i1", prompt: "task", projectPaths: ["C:\\Outside\\repo"] }), [["C:\\Outside\\repo"]])
  assert.deepEqual(await runHarness({ isIssue: true, issueId: "i1", prompt: "task" }), [[]])
})

test("folder-search card normalization matches only the exact card body", () => {
  const body = "Allow Gemini to search file and folder names on your device to find relevant folders?"
  const card = `Search Folders\n${body}`
  // V1–V5 hit.
  assert.equal(isFolderSearchCardAnswer(`### Search Folders\n\n${body}`), true) // V1 incident sample
  assert.equal(isFolderSearchCardAnswer(`#### Search Folders  \r\nAllow Gemini to search file and folder\u00A0names on your device to find relevant folders?\r\n`), true) // V2
  assert.equal(isFolderSearchCardAnswer(card), true) // V3
  assert.equal(isFolderSearchCardAnswer(`### Sea\u200Brch Folders\n${body}\uFEFF`), true) // V4
  assert.equal(isFolderSearchCardAnswer(`Search\tFolders\n \t\n${body}`), true) // V5
  // N1–N9 miss.
  assert.equal(isFolderSearchCardAnswer(`前言\n${card}`), false) // N1
  assert.equal(isFolderSearchCardAnswer(`${card}\nAllow once`), false) // N2
  assert.equal(isFolderSearchCardAnswer("Search Folders\nAllow Gemini to scan your device for folders?"), false) // N3
  assert.equal(isFolderSearchCardAnswer("I cannot use Search Folders on this device; the attached folder is the only scope."), false) // N4
  assert.equal(isFolderSearchCardAnswer(`\`\`\`\n${card}\n\`\`\``), false) // N5
  assert.equal(isFolderSearchCardAnswer(`> Search Folders\n> ${body}`), false) // N6
  assert.equal(isFolderSearchCardAnswer(null), false) // N7-1
  assert.equal(isFolderSearchCardAnswer({ text: card }), false) // N7-2
  assert.equal(isFolderSearchCardAnswer(`####### Search Folders\n${body}`), false) // N8
  assert.equal(isFolderSearchCardAnswer("   \n\t"), false) // N9
  // Chinese card table entry; same vector ids on the Python side.
  const zhBody = "要允许 Gemini 在你的设备上搜索文件和文件夹名称以查找相关文件夹吗？"
  const zhCard = `搜索文件夹\n${zhBody}`
  const zhRaw = `### 搜索文件夹\n\n${zhBody}`
  // C1–C4, H1–H2 hit.
  assert.equal(isFolderSearchCardAnswer(zhRaw), true) // C1 captured card sample
  assert.equal(isFolderSearchCardAnswer(`#### 搜索文件夹  \r\n要允许 Gemini\u00A0在你的设备上搜索文件和文件夹名称以查找相关文件夹吗？\r\n`), true) // C2
  assert.equal(isFolderSearchCardAnswer(zhCard), true) // C3
  assert.equal(isFolderSearchCardAnswer(`搜索文件夹\t\n \t\n${zhBody}\n   `), true) // C4
  assert.equal(isFolderSearchCardAnswer(`###Search Folders\n${body}`), true) // H1 heading without a space
  assert.equal(isFolderSearchCardAnswer(`###搜索文件夹\n${zhBody}`), true) // H2 heading without a space
  // K1–K5 and the Chinese N1/N2/N5/N6 variants miss.
  assert.equal(isFolderSearchCardAnswer("### 搜索文件夹\n\n要允许 Gemini 在你的设备上搜索文件和文件夹名称以查找相关文件夹？"), false) // K1 missing final particle
  assert.equal(isFolderSearchCardAnswer("搜索文件夹\n是否允许 Gemini 在这台设备上搜索文件和文件夹名称？"), false) // K2 different wording
  assert.equal(isFolderSearchCardAnswer("搜索文件夹"), false) // K3 title only
  assert.equal(isFolderSearchCardAnswer(`${zhRaw}\n允许`), false) // K4 extra button line
  assert.equal(isFolderSearchCardAnswer(`任务已停止。我没有搜索设备文件夹，也没有批准「${zhBody}」这个请求。`), false) // K5 long answer quoting the sentence
  assert.equal(isFolderSearchCardAnswer(`前言\n${zhRaw}`), false) // N1-zh
  assert.equal(isFolderSearchCardAnswer(`${zhRaw}\n允许一次`), false) // N2-zh
  assert.equal(isFolderSearchCardAnswer(`\`\`\`\n${zhRaw}\n\`\`\``), false) // N5-zh
  assert.equal(isFolderSearchCardAnswer(`> 搜索文件夹\n> ${zhBody}`), false) // N6-zh
})

test("gemini driver rejects folder-search permission at all four entries and releases live jobs", async (t) => {
  const dir = makeTempDir(t)
  const cardAnswer = "### Search Folders\n\nAllow Gemini to search file and folder names on your device to find relevant folders?"
  const fixed = (jobId) => `Gemini Task ${jobId} requested folder-search permission; the harness does not approve it. Review the attached folder against the target path in the task.`

  const scenario = async (responders, { signal } = {}) => {
    const calls = []
    const logs = []
    const driver = createGeminiDriver({
      pollIntervalMs: 5,
      workDir: dir,
      log: (m) => logs.push(m),
      runBridge: async (args, opts) => {
        calls.push({ args, opts })
        const r = responders[args[0]]
        if (typeof r === "function") return r(args, opts)
        if (r) return r
        throw new Error(`unexpected bridge call: ${args.join(" ")}`)
      },
    })
    const session = await driver.createSession()
    let error = null
    let result = null
    try {
      result = await driver.runTurn({ sessionId: `s-fs-${calls.length}-${Math.random()}`, session, prompt: "task", cwd: dir, signal: signal ?? new AbortController().signal })
    } catch (err) {
      error = err
    }
    return { error, result, calls, logs }
  }
  const detached = { status: "detached" }

  // Entry 1: submit returns needs_confirmation with the reason; detach before throw.
  const e1 = await scenario({
    task: { job_id: "gd-fs1", status: "needs_confirmation", reason: "folder_search_permission" },
    detach: detached,
  })
  assert.equal(e1.error?.message, fixed("gd-fs1"))
  assert.deepEqual(e1.calls.map((c) => c.args[0]), ["task", "detach"])
  assert.equal(e1.calls[1].args[1], "gd-fs1")
  assert.equal(e1.calls[1].opts.timeoutMs, 45000)
  assert.ok(e1.logs.some((m) => m.includes("folder-search-permission job=gd-fs1 source=submit detach=ok")))

  // Entry 2: get returns the same state.
  const e2 = await scenario({
    task: { job_id: "gd-fs2", status: "running" },
    get: { job_id: "gd-fs2", status: "needs_confirmation", reason: "folder_search_permission" },
    detach: detached,
  })
  assert.equal(e2.error?.message, fixed("gd-fs2"))
  assert.ok(e2.logs.some((m) => m.includes("folder-search-permission job=gd-fs2 source=poll detach=ok")))

  // Entry 2 via stop on cancellation.
  const controller = new AbortController()
  let getCalls = 0
  const e2stop = await scenario({
    task: { job_id: "gd-fs3", status: "running" },
    get: () => {
      getCalls += 1
      if (getCalls === 1) {
        controller.abort()
        return { job_id: "gd-fs3", status: "running" }
      }
      return { job_id: "gd-fs3", status: "needs_confirmation", reason: "folder_search_permission" }
    },
    stop: { job_id: "gd-fs3", status: "needs_confirmation", reason: "folder_search_permission" },
    detach: detached,
  }, { signal: controller.signal })
  assert.equal(e2stop.error?.message, fixed("gd-fs3"))
  assert.ok(e2stop.logs.some((m) => m.includes("folder-search-permission job=gd-fs3 source=poll detach=ok")))

  // Entry 3: terminal completed whose answer is the card (old bridge process). No detach.
  const e3 = await scenario({ task: { job_id: "gd-fs4", status: "completed", answer: cardAnswer } })
  assert.equal(e3.error?.message, fixed("gd-fs4"))
  assert.deepEqual(e3.calls.map((c) => c.args[0]), ["task"])
  assert.ok(e3.logs.some((m) => m.includes("folder-search-permission job=gd-fs4 source=completed_fallback detach=skipped")))

  // Entry 4: terminal detached with the reason (released by bridge or someone else). No detach.
  const e4 = await scenario({
    task: { job_id: "gd-fs5", status: "running" },
    get: { job_id: "gd-fs5", status: "detached", reason: "folder_search_permission" },
  })
  assert.equal(e4.error?.message, fixed("gd-fs5"))
  assert.deepEqual(e4.calls.map((c) => c.args[0]), ["task", "get"])
  assert.ok(e4.logs.some((m) => m.includes("folder-search-permission job=gd-fs5 source=released detach=skipped")))

  // Boundary 1: needs_confirmation without the reason keeps the onboarding guidance, no detach.
  const b1 = await scenario({ task: { job_id: "gd-fs6", status: "needs_confirmation" } })
  assert.match(b1.error?.message ?? "", /requires confirmation/)
  assert.match(b1.error?.message ?? "", /confirm-task-onboarding gd-fs6/)
  assert.deepEqual(b1.calls.map((c) => c.args[0]), ["task"])

  // Boundary 2: detach failure still rejects with the fixed message.
  const b2 = await scenario({
    task: { job_id: "gd-fs7", status: "needs_confirmation", reason: "folder_search_permission" },
    detach: () => { throw new Error("detach exploded") },
  })
  assert.equal(b2.error?.message, fixed("gd-fs7"))
  assert.ok(b2.logs.some((m) => m.includes("folder-search-permission job=gd-fs7 source=submit detach=failed")))

  // A normal completed answer mentioning the phrase passes through untouched.
  const ok = await scenario({ task: { job_id: "gd-fs8", status: "completed", answer: "The Search Folders card did not appear; I only used the attached folder." } })
  assert.equal(ok.error, null)
  assert.equal(ok.result.finalText, "The Search Folders card did not appear; I only used the attached folder.")
  assert.equal(ok.logs.some((m) => m.includes("folder-search-permission")), false)
})

test("harness surfaces folder-search rejection as JSON-RPC -32000 without delivering a comment", async (t) => {
  const dir = makeTempDir(t)
  const sent = []
  const logs = []
  const delivered = []
  const driver = createGeminiDriver({
    pollIntervalMs: 5,
    workDir: dir,
    runBridge: async (args) => {
      if (args[0] === "task") {
        return { job_id: "gd-fs-h", status: "completed", answer: "### Search Folders\n\nAllow Gemini to search file and folder names on your device to find relevant folders?" }
      }
      throw new Error(`unexpected bridge call: ${args.join(" ")}`)
    },
  })
  const harness = createDesktopHarness({
    send: (m) => sent.push(m),
    log: (m) => logs.push(m),
    issueBridge: {
      prepare: async () => ({ isIssue: true, issueId: "i-fs", prompt: "task" }),
      deliver: async (args) => delivered.push(args),
    },
    driver,
  })
  await harness.handleMessage({ id: 1, method: "session/new", params: { cwd: dir } })
  const sessionId = sent[0].result.sessionId
  await harness.handleMessage({ id: 2, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: "task" }] } })
  const err = sent.find((m) => m.id === 2)?.error
  assert.equal(err?.code, -32000)
  assert.equal(err?.message, "Gemini Task gd-fs-h requested folder-search permission; the harness does not approve it. Review the attached folder against the target path in the task.")
  assert.equal(delivered.length, 0)
  assert.ok(logs.some((m) => m.includes("task error") && m.includes("requested folder-search permission")))
})

test("gemini driver persistent bridge translates detach and rejects the folder-search card", async (t) => {
  const dir = makeTempDir(t)
  const calls = []
  const makeChild = () => {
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
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25" } }) + "\n")
        } else if (msg.method === "tools/call") {
          const { name, arguments: args } = msg.params
          calls.push({ name, args })
          let payload
          if (name === "start_task") {
            payload = { job_id: "gd-fs-p", status: "needs_confirmation", reason: "folder_search_permission" }
          } else if (name === "detach_job") {
            payload = { job_id: args.job_id, status: "detached" }
          }
          child.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { content: [{ type: "text", text: JSON.stringify(payload) }], isError: false },
          }) + "\n")
        }
      }
    })
    return child
  }
  const driver = createGeminiDriver({
    bridgeDir: dir,
    workDir: dir,
    pollIntervalMs: 5,
    persistentBridge: true,
    spawnImpl: () => makeChild(),
  })
  const session = await driver.createSession()
  await assert.rejects(
    driver.runTurn({ sessionId: "s-fs-p", session, prompt: "task", cwd: dir, signal: new AbortController().signal }),
    (err) => err.message === "Gemini Task gd-fs-p requested folder-search permission; the harness does not approve it. Review the attached folder against the target path in the task.",
  )
  const detachCall = calls.find((c) => c.name === "detach_job")
  assert.equal(detachCall?.args?.job_id, "gd-fs-p")
  await driver.close()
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
  assert.deepEqual(prep.projectPaths, [])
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

test("gemini driver persistent MCP bridge reuses one server.py process, respawns after crash, and closes cleanly", async (t) => {
  const dir = makeTempDir(t)
  let spawnCount = 0
  const calls = []
  let crashNextGet = false

  const makeChild = () => {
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
          calls.push({ method: "initialize", spawnCount })
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25" } }) + "\n")
        } else if (msg.method === "tools/call") {
          const { name, arguments: args } = msg.params
          calls.push({ method: name, args, spawnCount })
          let payload
          if (name === "start_task") {
            payload = { job_id: "gd-persist", status: "running" }
          } else if (name === "get_job") {
            if (crashNextGet) {
              crashNextGet = false
              child.exitCode = 1
              child.emit("exit", 1)
              return
            }
            payload = { job_id: args.job_id, status: "completed", answer: "fast-reply" }
          } else if (name === "get_quota") {
            payload = {
              status: "ready",
              plan: "PRO",
              five_hour: { used_percent: 10, reset_raw: "3:20", raw: "当前用量已使用 10%重置时间：3:20" },
              weekly: { used_percent: 25, reset_raw: "12月29日15:20", raw: "每周限额重置时间：12月29日15:20已使用 25%" },
            }
          } else if (name === "stop_job") {
            payload = { job_id: args.job_id, status: "cancelled" }
          }
          child.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { content: [{ type: "text", text: JSON.stringify(payload) }], isError: false },
          }) + "\n")
        }
      }
    })
    return child
  }

  const driver = createGeminiDriver({
    bridgeDir: dir,
    workDir: dir,
    pollIntervalMs: 5,
    maxTransientErrors: 2,
    persistentBridge: true,
    spawnImpl: () => makeChild(),
  })
  const session = await driver.createSession()
  const res = await driver.runTurn({
    sessionId: "sp1",
    session,
    prompt: "hello persistent",
    cwd: dir,
    scopeKey: "agent-a:chat:c1",
    signal: new AbortController().signal,
  })
  assert.equal(res.finalText, "fast-reply")
  assert.equal(spawnCount, 1)
  const startCall = calls.find((c) => c.method === "start_task")
  assert.equal(startCall.args.folder, dir)
  assert.equal(startCall.args.scope, "agent-a:chat:c1")
  assert.equal(startCall.args.prompt.includes("hello persistent"), true)

  const quota = await driver.getQuota()
  assert.equal(quota.available, true)
  assert.equal(spawnCount, 1)

  // Crash during get_job -> driver retries poll and respawns a second server.py cleanly.
  crashNextGet = true
  const res2 = await driver.runTurn({
    sessionId: "sp2",
    session,
    prompt: "recover after crash",
    cwd: dir,
    signal: new AbortController().signal,
  })
  assert.equal(res2.finalText, "fast-reply")
  assert.equal(spawnCount, 2)

  await driver.close()
})

test("gemini driver quota guard is disabled by default with zero quota polling", async (t) => {
  const dir = makeTempDir(t)
  const calls = []
  const driver = createGeminiDriver({
    bridgeDir: dir,
    workDir: dir,
    pollIntervalMs: 5,
    runBridge: async (args) => {
      calls.push(args[0])
      if (args[0] === "task") return { job_id: "gd-open", status: "completed", answer: "ok" }
      throw new Error(`unexpected bridge call: ${args.join(" ")}`)
    },
  })
  const session = await driver.createSession()
  const res = await driver.runTurn({ sessionId: "s-open", session, prompt: "hi", cwd: dir, signal: new AbortController().signal })
  assert.equal(res.finalText, "ok")
  assert.deepEqual(calls, ["task"])
  assert.equal(driver.inspectQuotaGuard().configured, false)
  assert.equal(driver.inspectQuotaGuard().allowed, true)
})

test("gemini quota guard blocks at 5h cap, short-circuits until reset, and recovers after reset", async (t) => {
  const dir = makeTempDir(t)
  let now = new Date("2026-12-28T01:00:00Z") // 2026-12-28 09:00 UTC+8
  let quotaCalls = 0
  let taskCalls = 0
  let currentUsed = 76
  const driver = createGeminiDriver({
    bridgeDir: dir,
    workDir: dir,
    pollIntervalMs: 5,
    nowImpl: () => now,
    quotaGuard: { maxFiveHourPercent: 75, warnCacheTtlMs: 60_000, safeCacheTtlMs: 900_000 },
    runBridge: async (args) => {
      if (args[0] === "quota") {
        quotaCalls += 1
        return {
          status: "ready",
          plan: "PRO",
          five_hour: { used_percent: currentUsed, reset_raw: "11:00", raw: `当前用量已使用 ${currentUsed}%重置时间：11:00` },
          weekly: { used_percent: 20, reset_raw: "12月31日15:00", raw: "每周限额重置时间：12月31日15:00已使用 20%" },
        }
      }
      if (args[0] === "task") {
        taskCalls += 1
        return { job_id: `gd-${taskCalls}`, status: "completed", answer: "after-reset" }
      }
      throw new Error(`unexpected call: ${args.join(" ")}`)
    },
  })
  const session = await driver.createSession()

  // 1. Live fetch hits 76% >= 75% cap -> throws gemini_quota_guard
  await assert.rejects(
    () => driver.runTurn({ sessionId: "sq-1", session, prompt: "hi", cwd: dir, signal: new AbortController().signal }),
    (err) => {
      assert.equal(err.code, "gemini_quota_guard")
      assert.match(err.message, /\[GEMINI_QUOTA window=5h reset_utc8=2026-12-28 11:00 reason=quota_guard_5h used=76% cap=75%\]/)
      return true
    },
  )
  assert.equal(quotaCalls, 1)
  assert.equal(taskCalls, 0)

  // 2. Before reset (10:30 UTC+8, past warnCacheTtlMs) -> short-circuits with 0 extra quota calls
  now = new Date("2026-12-28T02:30:00Z")
  await assert.rejects(
    () => driver.runTurn({ sessionId: "sq-2", session, prompt: "hi", cwd: dir, signal: new AbortController().signal }),
    (err) => err.code === "gemini_quota_guard",
  )
  assert.equal(quotaCalls, 1)
  assert.equal(taskCalls, 0)

  // 3. After reset (11:01 UTC+8) -> refreshes quota, sees 5%, allows task
  now = new Date("2026-12-28T03:01:00Z")
  currentUsed = 5
  const res = await driver.runTurn({ sessionId: "sq-3", session, prompt: "hi", cwd: dir, signal: new AbortController().signal })
  assert.equal(res.finalText, "after-reset")
  assert.equal(quotaCalls, 2)
  assert.equal(taskCalls, 1)
})

test("gemini quota guard applies adaptive safe vs warn cache TTL", async (t) => {
  const dir = makeTempDir(t)
  let now = new Date("2026-12-28T01:00:00Z") // 09:00 UTC+8
  let quotaCalls = 0
  let used5h = 20
  const driver = createGeminiDriver({
    bridgeDir: dir,
    workDir: dir,
    pollIntervalMs: 5,
    nowImpl: () => now,
    quotaGuard: {
      maxFiveHourPercent: 75,
      safeCacheTtlMs: 15 * 60 * 1000,
      warnCacheTtlMs: 3 * 60 * 1000,
      warnMarginPercent: 15,
    },
    runBridge: async (args) => {
      if (args[0] === "quota") {
        quotaCalls += 1
        return {
          status: "ready",
          five_hour: { used_percent: used5h, reset_raw: "13:00", raw: `当前用量已使用 ${used5h}%重置时间：13:00` },
          weekly: { used_percent: 10, reset_raw: "12月31日15:00", raw: "每周限额重置时间：12月31日15:00已使用 10%" },
        }
      }
      if (args[0] === "task") return { job_id: "gd-ttl", status: "completed", answer: "ok" }
      throw new Error(`unexpected call: ${args.join(" ")}`)
    },
  })
  const session = await driver.createSession()

  // Initial fetch (20% used, margin 55% > 15% -> safe TTL 15m)
  await driver.runTurn({ sessionId: "t1", session, prompt: "p", cwd: dir, signal: new AbortController().signal })
  assert.equal(quotaCalls, 1)

  // +5 min: still within safe TTL -> cached
  now = new Date("2026-12-28T01:05:00Z")
  await driver.runTurn({ sessionId: "t2", session, prompt: "p", cwd: dir, signal: new AbortController().signal })
  assert.equal(quotaCalls, 1)

  // +16 min: safe TTL expired -> refreshes, now 65% used (margin 10% <= 15% -> warn TTL 3m)
  now = new Date("2026-12-28T01:16:00Z")
  used5h = 65
  await driver.runTurn({ sessionId: "t3", session, prompt: "p", cwd: dir, signal: new AbortController().signal })
  assert.equal(quotaCalls, 2)

  // +4 min (from 01:16 -> 01:20): warn TTL (3m) expired -> refreshes again
  now = new Date("2026-12-28T01:20:00Z")
  await driver.runTurn({ sessionId: "t4", session, prompt: "p", cwd: dir, signal: new AbortController().signal })
  assert.equal(quotaCalls, 3)
})

test("computeDynamicWeeklyCap tightens with more remaining runs and relaxes near reset", () => {
  const dyn = {
    enabled: true,
    dailyScanWeeklyPercent: 3,
    safetyMultiplier: 1.3,
    userBufferPercent: 8,
    daysOfWeek: [1, 2, 3, 4, 5, 6, 7],
    runTimeUtc8: "09:00",
  }
  const weeklyReset = "2026-12-31 15:00" // Thursday 15:00 UTC+8
  // Mon 2026-12-28 08:00 UTC+8 -> Mon/Tue/Wed/Thu 09:00 = 4 runs left
  const early = computeDynamicWeeklyCap(dyn, weeklyReset, new Date(parseUtc8Timestamp("2026-12-28 08:00")))
  assert.equal(early.remainingRuns, 4)
  assert.equal(early.cap, Math.floor(100 - (4 * 3 * 1.3 + 8)))

  // Thu 2026-12-31 08:00 UTC+8 -> 1 run left (Thu 09:00)
  const late = computeDynamicWeeklyCap(dyn, weeklyReset, new Date(parseUtc8Timestamp("2026-12-31 08:00")))
  assert.equal(late.remainingRuns, 1)
  assert.equal(late.cap, Math.floor(100 - (1 * 3 * 1.3 + 8)))
  assert.ok(late.cap > early.cap)
})

test("reserveWindows enforce stricter caps, overnight spans, and blockAll without quota calls", async (t) => {
  const dir = makeTempDir(t)
  const cfg = {
    maxFiveHourPercent: 80,
    reserveWindows: [
      { name: "overnight-guard", startUtc8: "22:00", endUtc8: "02:00", daysOfWeek: [1, 2, 3, 4, 5, 6, 7], maxFiveHourPercent: 60 },
      { name: "scan-blackout", startUtc8: "08:30", endUtc8: "09:00", daysOfWeek: [1, 2, 3, 4, 5], blockAll: true },
    ],
  }
  // 2026-12-29 01:00 UTC+8 (Tuesday early morning inside overnight window started Mon 22:00)
  const inOvernight = new Date(parseUtc8Timestamp("2026-12-29 01:00"))
  assert.equal(getActiveReserveWindows(cfg, inOvernight).length, 1)
  const evalBlocked = evaluateQuotaGuard({
    config: cfg,
    summary: { status: "ready", five_hour: { used_percent: 62, reset_utc8: "2026-12-29 03:00" }, weekly: { used_percent: 10, reset_utc8: "2026-12-31 15:00" } },
    now: inOvernight,
  })
  assert.equal(evalBlocked.blocked, true)
  assert.equal(evalBlocked.capPercent, 60)

  // Outside overnight window (2026-12-29 12:00 UTC+8) -> global 80% applies, 62% allowed
  const outside = new Date(parseUtc8Timestamp("2026-12-29 12:00"))
  const evalAllowed = evaluateQuotaGuard({
    config: cfg,
    summary: { status: "ready", five_hour: { used_percent: 62, reset_utc8: "2026-12-29 15:00" }, weekly: { used_percent: 10, reset_utc8: "2026-12-31 15:00" } },
    now: outside,
  })
  assert.equal(evalAllowed.allowed, true)
  assert.equal(evalAllowed.effectiveCaps.five_hour, 80)

  // Inside blockAll window (Tue 2026-12-29 08:40 UTC+8) -> 0 quota calls
  let calls = 0
  const driver = createGeminiDriver({
    bridgeDir: dir,
    workDir: dir,
    nowImpl: () => new Date(parseUtc8Timestamp("2026-12-29 08:40")),
    quotaGuard: cfg,
    runBridge: async () => { calls += 1; return {} },
  })
  const session = await driver.createSession()
  await assert.rejects(
    () => driver.runTurn({ sessionId: "sw1", session, prompt: "hi", cwd: dir, signal: new AbortController().signal }),
    (err) => {
      assert.equal(err.code, "gemini_quota_guard")
      assert.match(err.message, /reason=reserve_window/)
      assert.match(err.message, /reset_utc8=2026-12-29 09:00/)
      return true
    },
  )
  assert.equal(calls, 0)
})

test("pauseFile blocks immediately with zero quota calls and resumes when removed", async (t) => {
  const dir = makeTempDir(t)
  const pauseFile = path.join(dir, "quota-pause.flag")
  fs.writeFileSync(pauseFile, "manual Q&A session", "utf8")
  let calls = 0
  const driver = createGeminiDriver({
    bridgeDir: dir,
    workDir: dir,
    pollIntervalMs: 5,
    quotaGuard: { pauseFile },
    runBridge: async (args) => {
      calls += 1
      if (args[0] === "task") return { job_id: "gd-resumed", status: "completed", answer: "resumed" }
      throw new Error(`unexpected call: ${args.join(" ")}`)
    },
  })
  const session = await driver.createSession()
  await assert.rejects(
    () => driver.runTurn({ sessionId: "sp-1", session, prompt: "hi", cwd: dir, signal: new AbortController().signal }),
    (err) => {
      assert.equal(err.code, "gemini_quota_guard")
      assert.match(err.message, /reason=manual_pause/)
      assert.match(err.message, /manual Q&A session/)
      return true
    },
  )
  assert.equal(calls, 0)

  fs.unlinkSync(pauseFile)
  const res = await driver.runTurn({ sessionId: "sp-2", session, prompt: "hi", cwd: dir, signal: new AbortController().signal })
  assert.equal(res.finalText, "resumed")
  assert.equal(calls, 1)
})

test("gemini quota guard respects failClosed=false (default) vs failClosed=true on busy/error quota fetch", async (t) => {
  const dir = makeTempDir(t)
  const failOpenDriver = createGeminiDriver({
    bridgeDir: dir,
    workDir: dir,
    pollIntervalMs: 5,
    quotaGuard: { maxFiveHourPercent: 70, failClosed: false },
    runBridge: async (args) => {
      if (args[0] === "quota") return { status: "busy" }
      if (args[0] === "task") return { job_id: "gd-fo", status: "completed", answer: "open-ok" }
      throw new Error(`unexpected: ${args.join(" ")}`)
    },
  })
  const s1 = await failOpenDriver.createSession()
  const r1 = await failOpenDriver.runTurn({ sessionId: "fo", session: s1, prompt: "hi", cwd: dir, signal: new AbortController().signal })
  assert.equal(r1.finalText, "open-ok")

  const failClosedDriver = createGeminiDriver({
    bridgeDir: dir,
    workDir: dir,
    pollIntervalMs: 5,
    quotaGuard: { maxFiveHourPercent: 70, failClosed: true },
    runBridge: async (args) => {
      if (args[0] === "quota") throw new Error("bridge timeout")
      throw new Error(`should not reach ${args.join(" ")}`)
    },
  })
  const s2 = await failClosedDriver.createSession()
  await assert.rejects(
    () => failClosedDriver.runTurn({ sessionId: "fc", session: s2, prompt: "hi", cwd: dir, signal: new AbortController().signal }),
    (err) => err.code === "gemini_quota_guard",
  )
})

test("createGeminiQuotaGuardLoader hot-reloads config and parseRuntimeArgs parses quota flags", (t) => {
  const dir = makeTempDir(t)
  const cfgPath = path.join(dir, "bridge.json")
  fs.writeFileSync(cfgPath, JSON.stringify({ geminiQuotaGuard: { maxFiveHourPercent: null } }), "utf8")
  const loader = createGeminiQuotaGuardLoader({ configPath: cfgPath, env: {} })
  assert.equal(loader().maxFiveHourPercent, null)

  fs.writeFileSync(cfgPath, JSON.stringify({ geminiQuotaGuard: { maxFiveHourPercent: 68, maxWeeklyPercent: 82 } }), "utf8")
  const future = new Date(Date.now() + 2000)
  fs.utimesSync(cfgPath, future, future)
  assert.equal(loader().maxFiveHourPercent, 68)
  assert.equal(loader().maxWeeklyPercent, 82)

  const defaults = parseRuntimeArgs(["--driver", "gemini"])
  assert.equal(defaults.maxFiveHourPercent, null)
  assert.equal(defaults.maxWeeklyPercent, null)
  assert.equal(defaults.quotaPauseFile, "")

  const parsed = parseRuntimeArgs([
    "--driver", "gemini",
    "--max-5h-percent", "70",
    "--max-weekly-percent", "85",
    "--quota-pause-file", "C:\\temp\\pause.flag",
  ])
  assert.equal(parsed.maxFiveHourPercent, 70)
  assert.equal(parsed.maxWeeklyPercent, 85)
  assert.equal(parsed.quotaPauseFile, "C:\\temp\\pause.flag")
})

test("sanitizeDesktopPrompt and stripPlatformNoise remove issue wrappers and reply shell templates", () => {
  const raw = [
    "You are running as a local coding agent for a Multica workspace.",
    "",
    "Your assigned issue ID is: 01a20000-0000-7000-8000-000000000001",
    "",
    "Please review the module layout and summarize risks.",
    "",
    "Post your reply as a comment — always use the trigger comment ID below, do NOT reuse --parent values from previous turns in this session.",
    "",
    "PowerShell:",
    "",
    "    multica issue comment add 01a20000-0000-7000-8000-000000000001 --parent 01a20000-0000-7000-8000-000000000002 --content-file reply.md",
    "    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
    "",
    "Git Bash:",
    "",
    "    multica issue comment add 01a20000-0000-7000-8000-000000000001 --content-file reply.md && rm reply.md",
    "",
    "Do NOT drop the exit-code check or the `&&`: a bare cleanup after a failed post reports success and deletes the body.",
    "",
    "Do NOT write literal `\\n` escapes to simulate line breaks; the file preserves real newlines.",
  ].join("\n")

  for (const fn of [sanitizeDesktopPrompt, stripPlatformNoise]) {
    const cleaned = fn(raw)
    assert.equal(cleaned, "Please review the module layout and summarize risks.")
    assert.doesNotMatch(
      cleaned,
      /local coding agent|Your assigned issue ID|Post your reply|PowerShell:|Git Bash:|LASTEXITCODE|exit-code check|literal|reply\.md/i,
    )
  }
})

test("issue bridge deduplicates [NEW COMMENT] triggers and adds concise direct-reply guidance", async (t) => {
  const dir = makeTempDir(t)
  const issueId = "01a2cc00-0000-7000-8000-000000000001"
  const threadId = "01a2cc00-0000-7000-8000-000000000002"
  const triggerBody = "补充派单：请按 acceptance-and-spec 输出修订版方案，不做 UI 接线。"
  fs.mkdirSync(path.join(dir, ".multica"), { recursive: true })
  fs.writeFileSync(
    path.join(dir, ".multica", "daemon_task_context.json"),
    JSON.stringify({ issue_id: issueId, agent_id: "a1" }),
  )

  const bridge = createMulticaIssueBridge({
    bridgeConfig: {},
    cliRunner: async (args) => {
      if (args[0] === "issue" && args[1] === "get") {
        return JSON.stringify({ identifier: "DEMO-52", title: "方案修订", status: "started", description: "初始描述" })
      }
      if (args[0] === "issue" && args[1] === "comment" && args.includes("--roots-only")) {
        return JSON.stringify([{ id: threadId, author_type: "agent", author_name: "Coordinator", content: triggerBody, created_at: "2026-12-27T19:00:00Z" }])
      }
      if (args[0] === "issue" && args[1] === "comment" && args.includes("--thread")) {
        return JSON.stringify([{ id: threadId, author_type: "agent", author_name: "Coordinator", content: triggerBody, created_at: "2026-12-27T19:11:59Z" }])
      }
      throw new Error(`unexpected cli call: ${args.join(" ")}`)
    },
  })

  const prep = await bridge.prepare({
    cwd: dir,
    rawPrompt: [
      "You are running as a local coding agent for a Multica workspace.",
      `Your assigned issue ID is: ${issueId}`,
      "",
      "[NEW COMMENT] Another agent (Coordinator) just left a new comment. Focus on the comment below; earlier comments are context:",
      "",
      `> ${triggerBody}`,
      "",
      "Post your reply as a comment — always use the trigger comment ID below.",
      "PowerShell:",
      `    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`,
      "Git Bash:",
      "Do NOT drop the exit-code check or the `&&`: a bare cleanup after a failed post reports success and deletes the body.",
      `multica issue comment add ${issueId} --parent ${threadId} --content-file reply.md`,
    ].join("\n"),
  })

  const occurrences = prep.prompt.split(triggerBody).length - 1
  assert.equal(occurrences, 1)
  assert.match(prep.prompt, /直接输出最终回复正文即可，无需执行任何发评论命令/)
  assert.match(prep.prompt, /以最新触发指令和人类最新拍板结论为准/)
  assert.doesNotMatch(prep.prompt, /Post your reply|LASTEXITCODE|PowerShell:|Git Bash:|\[NEW COMMENT\]/i)
})

test("issue bridge isolates confidential/SSH docs for gemini, scrubs blocked UUIDs, and preserves docs for doubao", async (t) => {
  const dir = makeTempDir(t)
  const issueId = "01a2dd00-0000-7000-8000-000000000001"
  const quotaDocId = "88888888-8888-4888-8888-888888888888"
  const sshDocId = "11111111-1111-4111-8111-111111111112"
  const redlineDocId = "22222222-2222-4222-8222-222222222223"
  const safeDocId = "33333333-3333-4333-8333-333333333334"

  fs.mkdirSync(path.join(dir, ".multica"), { recursive: true })
  fs.writeFileSync(
    path.join(dir, ".multica", "daemon_task_context.json"),
    JSON.stringify({ issue_id: issueId, agent_id: "a1" }),
  )
  fs.writeFileSync(
    path.join(dir, "AGENTS.md"),
    [
      "## Agent Identity",
      `更新额度台账（${quotaDocId}）。`,
      "仅做只读方案分析。",
    ].join("\n"),
  )

  const bridge = createMulticaIssueBridge({
    bridgeConfig: {
      blockedDocIds: [quotaDocId],
      blockedDocTitlePatterns: ["内部额度台账"],
      driverBlockedDocTitlePatterns: { gemini: ["保密", "SSH\\s*使用手册"] },
    },
    cliRunner: async (args) => {
      if (args[0] === "issue" && args[1] === "get") {
        return JSON.stringify({
          identifier: "DEMO-60",
          title: "文档隔离验证",
          status: "started",
          description: `参考 multica doc get ${sshDocId} multica doc get ${redlineDocId} multica doc get ${safeDocId} multica doc get ${quotaDocId}`,
        })
      }
      if (args[0] === "issue" && args[1] === "comment" && args[2] === "list") return JSON.stringify([])
      if (args[0] === "doc" && args[1] === "get") {
        if (args[2] === sshDocId) return JSON.stringify({ id: sshDocId, title: "SSH 使用手册（保密）", content: "内网主机 10.0.0.1" })
        if (args[2] === redlineDocId) return JSON.stringify({ id: redlineDocId, title: "通用运行说明", content: "严禁转发到工作区外或外部模型 Prompt。\n内部地址 10.0.0.2" })
        if (args[2] === safeDocId) return JSON.stringify({ id: safeDocId, title: "公开项目规范", content: "对外交付文档保持自解释。" })
      }
      throw new Error(`unexpected cli call: ${args.join(" ")}`)
    },
  })

  const geminiPrep = await bridge.prepare({ cwd: dir, rawPrompt: "开始分析", driverName: "gemini" })
  assert.match(geminiPrep.prompt, /对外交付文档保持自解释/)
  assert.doesNotMatch(geminiPrep.prompt, /10\.0\.0\.1|10\.0\.0\.2|SSH 使用手册|严禁转发到工作区外/)
  assert.equal(geminiPrep.prompt.includes(quotaDocId), false)

  const doubaoPrep = await bridge.prepare({ cwd: dir, rawPrompt: "开始分析", driverName: "doubao" })
  assert.match(doubaoPrep.prompt, /10\.0\.0\.1/)
  assert.match(doubaoPrep.prompt, /对外交付文档保持自解释/)
  assert.equal(doubaoPrep.prompt.includes(quotaDocId), false)
})

test("assembleBoundedPrompt keeps role and skills when docs exceed maxPromptChars", async (t) => {
  const dir = makeTempDir(t)
  const issueId = "01a2ee00-0000-7000-8000-000000000001"
  const bigDocId = "44444444-4444-4444-8444-444444444444"
  fs.mkdirSync(path.join(dir, ".multica"), { recursive: true })
  fs.writeFileSync(
    path.join(dir, ".multica", "daemon_task_context.json"),
    JSON.stringify({ issue_id: issueId, agent_id: "a1" }),
  )
  fs.writeFileSync(
    path.join(dir, "AGENTS.md"),
    "## Agent Identity\n你是只读方案席位，严禁修改源码。\n",
  )
  fs.mkdirSync(path.join(dir, ".agents", "skills", "acceptance-and-spec"), { recursive: true })
  fs.writeFileSync(
    path.join(dir, ".agents", "skills", "acceptance-and-spec", "SKILL.md"),
    "---\nname: acceptance-and-spec\n---\nSPEC 必备字段：背景与目标、验收标准。",
  )

  const bridge = createMulticaIssueBridge({
    maxPromptChars: 1100,
    bridgeConfig: {},
    cliRunner: async (args) => {
      if (args[0] === "issue" && args[1] === "get") {
        return JSON.stringify({ identifier: "DEMO-70", title: "优先级验证", status: "started", description: `doc: multica doc get ${bigDocId}` })
      }
      if (args[0] === "issue" && args[1] === "comment" && args[2] === "list") return JSON.stringify([])
      if (args[0] === "doc" && args[1] === "get") {
        return JSON.stringify({ id: bigDocId, title: "超大参考文档", content: "X".repeat(4000) })
      }
      throw new Error(`unexpected cli call: ${args.join(" ")}`)
    },
  })

  const prep = await bridge.prepare({ cwd: dir, rawPrompt: "请按 acceptance-and-spec 产出方案" })
  assert.match(prep.prompt, /你是只读方案席位/)
  assert.match(prep.prompt, /SPEC 必备字段：背景与目标/)
  assert.ok(prep.prompt.length <= 1150)
})

test("issue bridge scopes skills to current trigger with fallback to issue description", async (t) => {
  const dir = makeTempDir(t)
  const issueId = "01a2ff00-0000-7000-8000-000000000001"
  const parentId = "01a2ff00-0000-7000-8000-000000000002"
  const threadId = "01a2ff00-0000-7000-8000-000000000003"
  fs.mkdirSync(path.join(dir, ".multica"), { recursive: true })
  fs.writeFileSync(
    path.join(dir, ".multica", "daemon_task_context.json"),
    JSON.stringify({ issue_id: issueId, agent_id: "a1" }),
  )
  for (const [name, body] of [
    ["acceptance-and-spec", "SKILL_SPEC_BODY"],
    ["review-report", "SKILL_REVIEW_BODY"],
    ["test-discipline", "SKILL_TEST_BODY"],
    ["systematic-debugging", "SKILL_DEBUG_BODY"],
  ]) {
    fs.mkdirSync(path.join(dir, ".agents", "skills", name), { recursive: true })
    fs.writeFileSync(path.join(dir, ".agents", "skills", name, "SKILL.md"), `---\nname: ${name}\n---\n${body}`)
  }

  let latestComment = "请按 acceptance-and-spec 出修订版方案"
  const bridge = createMulticaIssueBridge({
    bridgeConfig: { defaultIssueSkills: [] },
    cliRunner: async (args) => {
      if (args[0] === "issue" && args[1] === "get" && args[2] === issueId) {
        return JSON.stringify({
          identifier: "DEMO-80",
          title: "Skill 作用域",
          status: "started",
          parent_issue_id: parentId,
          description: "历史描述曾提到 review-report 和 systematic-debugging",
        })
      }
      if (args[0] === "issue" && args[1] === "get" && args[2] === parentId) {
        return JSON.stringify({ identifier: "DEMO-79", title: "父单", status: "blocked", description: "父单提到 test-discipline" })
      }
      if (args[0] === "issue" && args[1] === "comment" && args.includes("--roots-only")) {
        return JSON.stringify([{ id: threadId, author_type: "agent", content: "root", created_at: "2026-12-27T01:00:00Z" }])
      }
      if (args[0] === "issue" && args[1] === "comment" && args.includes("--thread")) {
        return JSON.stringify([
          { id: "c1", author_type: "agent", content: "之前提到 review-report 与 test-discipline", created_at: "2026-12-27T01:00:00Z" },
          { id: "c2", author_type: "agent", content: latestComment, created_at: "2026-12-27T02:00:00Z" },
        ])
      }
      throw new Error(`unexpected cli call: ${args.join(" ")}`)
    },
  })

  const scoped = await bridge.prepare({ cwd: dir, rawPrompt: latestComment })
  assert.match(scoped.prompt, /SKILL_SPEC_BODY/)
  assert.doesNotMatch(scoped.prompt, /SKILL_REVIEW_BODY|SKILL_TEST_BODY|SKILL_DEBUG_BODY/)

  // When trigger specifies no skill, fall back to issue description (never parent description).
  latestComment = "继续推进"
  const fallback = await bridge.prepare({ cwd: dir, rawPrompt: latestComment })
  assert.match(fallback.prompt, /SKILL_REVIEW_BODY/)
  assert.match(fallback.prompt, /SKILL_DEBUG_BODY/)
  assert.doesNotMatch(fallback.prompt, /SKILL_TEST_BODY/)
})

test("issue bridge shows author names, filters transient failure noise, expands 1 referenced thread, and discovers local repo/worktree paths", async (t) => {
  const root = makeTempDir(t)
  const taskWorkdir = path.join(root, "workspace-demo", "task-1234", "workdir")
  const wtPath = path.join(root, "worktrees", "alpha", "DEMO-99")
  const repoAlpha = path.join(root, "repos", "alpha")
  const repoBeta = path.join(root, "repos", "beta")
  fs.mkdirSync(taskWorkdir, { recursive: true })
  fs.mkdirSync(wtPath, { recursive: true })
  fs.mkdirSync(repoAlpha, { recursive: true })
  fs.mkdirSync(repoBeta, { recursive: true })

  const issueId = "01a2ab99-0000-7000-8000-000000000099"
  const activeThreadId = "01a2ab99-1111-7000-8000-000000000001"
  const siblingThreadId = "01a2b8b2-2222-7000-8000-000000000002"

  fs.mkdirSync(path.join(taskWorkdir, ".multica"), { recursive: true })
  fs.writeFileSync(
    path.join(taskWorkdir, ".multica", "daemon_task_context.json"),
    JSON.stringify({ issue_id: issueId, agent_id: "a1" }),
  )
  fs.writeFileSync(
    path.join(taskWorkdir, "AGENTS.md"),
    "## Repositories\n- https://git.example.com/team/alpha.git\n",
  )

  const cliCalls = []
  const bridge = createMulticaIssueBridge({
    bridgeConfig: {},
    cliRunner: async (args) => {
      cliCalls.push(args)
      if (args[0] === "issue" && args[1] === "get") {
        return JSON.stringify({ identifier: "DEMO-99", title: "讨论与路径测试", status: "started", description: "desc" })
      }
      if (args[0] === "issue" && args[1] === "comment" && args.includes("--roots-only")) {
        return JSON.stringify([
          { id: siblingThreadId, author_type: "agent", author_name: "Coordinator", content: "关联主题摘要", created_at: "2026-12-27T10:00:00Z" },
          { id: activeThreadId, author_type: "member", author_name: "Alice", content: "当前主题", created_at: "2026-12-27T18:00:00Z" },
        ])
      }
      if (args[0] === "issue" && args[1] === "comment" && args.includes("--thread")) {
        const tid = args[args.indexOf("--thread") + 1]
        if (tid === siblingThreadId) {
          return JSON.stringify([
            { id: "s1", author_type: "agent", author_name: "Reviewer", content: "BLOCKER_DETAIL_FROM_SIBLING_THREAD", created_at: "2026-12-27T10:05:00Z" },
          ])
        }
        return JSON.stringify([
          { id: "c1", author_type: "member", author_name: "Alice", content: "最终目标是什么？", created_at: "2026-12-27T18:14:00Z" },
          { id: "c2", author_type: "agent", author_name: "Worker-A", content: "AGY_ERROR: {\"status\":\"RESOURCE_EXHAUSTED\",\"error_code\":429}", created_at: "2026-12-27T18:17:00Z" },
          { id: "c3", author_type: "system", content: "Worker-A's delegated run failed; Router was notified to resume.", created_at: "2026-12-27T18:18:00Z" },
          { id: "c4", author_type: "system", content: "These mentions did not start when the parent comment was submitted", created_at: "2026-12-27T18:19:00Z" },
          { id: "c5", author_type: "agent", author_name: "Coordinator", content: "与线程 01a2b8b2 同一问题，请开始输出方案。", created_at: "2026-12-27T19:00:00Z" },
        ])
      }
      throw new Error(`unexpected cli call: ${args.join(" ")}`)
    },
  })

  const prep = await bridge.prepare({ cwd: taskWorkdir, rawPrompt: "与线程 01a2b8b2 同一问题，请开始输出方案。" })
  assert.match(prep.prompt, /\[负责人\(Alice\)\]/)
  assert.match(prep.prompt, /\[Coordinator\]/)
  assert.doesNotMatch(prep.prompt, /AGY_ERROR|delegated run failed|These mentions did not start/)
  assert.match(prep.prompt, /关联引用讨论串（01a2b8b2）/)
  assert.match(prep.prompt, /\[Reviewer\].*BLOCKER_DETAIL_FROM_SIBLING_THREAD/)
  assert.match(prep.prompt, /本地仓库与工作树路径：/)
  assert.ok(prep.prompt.includes(wtPath))
  assert.ok(prep.prompt.includes(repoAlpha))
  assert.ok(prep.prompt.includes(repoBeta))
  const siblingFetches = cliCalls.filter((c) => c.includes(siblingThreadId))
  assert.equal(siblingFetches.length, 1)
})

test("gemini driver uses 150000ms default submitTimeoutMs and respects custom override", async (t) => {
  const dir = makeTempDir(t)
  const seenTimeouts = []
  const runBridge = async (args, opts) => {
    if (args[0] === "task") {
      seenTimeouts.push(opts?.timeoutMs)
      return { job_id: "gd-timeout-check", status: "completed", answer: "ok" }
    }
    throw new Error(`unexpected call: ${args.join(" ")}`)
  }

  const defaultDriver = createGeminiDriver({ pollIntervalMs: 5, workDir: dir, runBridge })
  const s1 = await defaultDriver.createSession()
  await defaultDriver.runTurn({ sessionId: "s1", session: s1, prompt: "hi", cwd: dir, signal: new AbortController().signal })

  const customDriver = createGeminiDriver({ pollIntervalMs: 5, submitTimeoutMs: 185000, workDir: dir, runBridge })
  const s2 = await customDriver.createSession()
  await customDriver.runTurn({ sessionId: "s2", session: s2, prompt: "hi", cwd: dir, signal: new AbortController().signal })

  assert.deepEqual(seenTimeouts, [150000, 185000])
})

test("issue bridge discovers hashed task workdirs, scopes skills from cleaned trigger body, filters opencode errors, and expands up to 2 sibling threads", async (t) => {
  const root = makeTempDir(t)
  const taskWorkdir = path.join(root, "team-a1e9ff27412b", "demo-52-f8369cafa1d6", "workdir")
  const wtPath = path.join(root, "worktrees", "alpha", "DEMO-52")
  const repoAlpha = path.join(root, "repos", "alpha")
  fs.mkdirSync(taskWorkdir, { recursive: true })
  fs.mkdirSync(wtPath, { recursive: true })
  fs.mkdirSync(repoAlpha, { recursive: true })

  const issueId = "01a2dc00-0000-7000-8000-000000000052"
  const activeThreadId = "01a2dc00-1111-7000-8000-000000000001"
  const cardThreadId = "01a2b94d-2222-7000-8000-000000000002"
  const latestSpecThreadId = "01a2c111-3333-7000-8000-000000000003"
  const errorRootId = "01a2e222-4444-7000-8000-000000000004"

  fs.mkdirSync(path.join(taskWorkdir, ".multica"), { recursive: true })
  fs.writeFileSync(
    path.join(taskWorkdir, ".multica", "daemon_task_context.json"),
    JSON.stringify({ issue_id: issueId, agent_id: "a1" }),
  )
  fs.writeFileSync(
    path.join(taskWorkdir, "AGENTS.md"),
    "## Repositories\n- https://git.example.com/team/alpha.git\n",
  )
  for (const [name, body] of [
    ["review-report", "SKILL_REVIEW_ONLY"],
    ["systematic-debugging", "SKILL_DEBUG_NOISE"],
    ["test-discipline", "SKILL_TEST_NOISE"],
  ]) {
    fs.mkdirSync(path.join(taskWorkdir, ".agents", "skills", name), { recursive: true })
    fs.writeFileSync(path.join(taskWorkdir, ".agents", "skills", name, "SKILL.md"), `---\nname: ${name}\n---\n${body}`)
  }

  const triggerText = "请按 review-report 对 v2 SPEC（2026-12-27T20:55:42Z）做交叉审，并关注决策卡（01a2b94d：模型锚点）。"
  const cliCalls = []
  const bridge = createMulticaIssueBridge({
    bridgeConfig: { defaultIssueSkills: [] },
    cliRunner: async (args) => {
      cliCalls.push(args)
      if (args[0] === "issue" && args[1] === "get") {
        return JSON.stringify({ identifier: "DEMO-52", title: "交叉审优化验证", status: "started", description: "desc" })
      }
      if (args[0] === "issue" && args[1] === "comment" && args.includes("--roots-only")) {
        return JSON.stringify([
          { id: cardThreadId, author: { username: "RouterBot" }, author_type: "agent", content: "决策卡主题", created_at: "2026-12-27T19:30:00Z" },
          { id: errorRootId, author_type: "agent", content: "opencode session/prompt failed: session/prompt: Internal error: Encrypted reasoning cannot be replayed", created_at: "2026-12-27T20:10:00Z" },
          { id: latestSpecThreadId, author_name: "Planner", author_type: "agent", content: "v2 SPEC 正文线程", created_at: "2026-12-27T20:55:42Z" },
          { id: activeThreadId, author_name: "Coordinator", author_type: "agent", content: triggerText, created_at: "2026-12-28T02:12:38Z" },
        ])
      }
      if (args[0] === "issue" && args[1] === "comment" && args.includes("--thread")) {
        const tid = args[args.indexOf("--thread") + 1]
        if (tid === cardThreadId) {
          return JSON.stringify([
            { id: "k1", author_type: "agent", author_name: "Coordinator", content: "DECISION_CARD_BODY_01A2B94D", created_at: "2026-12-27T19:31:00Z" },
          ])
        }
        if (tid === latestSpecThreadId) {
          return JSON.stringify([
            { id: "p1", author_type: "agent", author_name: "Planner", content: "V2_SPEC_PAYLOAD_CONTENT", created_at: "2026-12-27T20:55:42Z" },
            { id: "p2", author_type: "agent", content: "hermes session/prompt failed: transient reset", created_at: "2026-12-27T20:56:00Z" },
          ])
        }
        return JSON.stringify([
          { id: "a1", author_type: "agent", author_name: "Coordinator", content: triggerText, created_at: "2026-12-28T02:12:38Z" },
        ])
      }
      throw new Error(`unexpected cli call: ${args.join(" ")}`)
    },
  })

  const rawPrompt = [
    "You are running as a local coding agent for a Multica workspace.",
    "Preamble mentions systematic-debugging and test-discipline for reference.",
    "",
    "[NEW COMMENT] Another agent (Coordinator) just left a new comment. Focus on the comment below; earlier comments are context:",
    "",
    `> ${triggerText}`,
  ].join("\n")

  const prep = await bridge.prepare({ cwd: taskWorkdir, rawPrompt, driverName: "doubao" })
  // Hashed workspace/issue path discovery works without GEMINI_DEFAULT_FOLDER.
  assert.match(prep.prompt, /本地仓库与工作树路径：/)
  assert.ok(prep.prompt.includes(wtPath))
  assert.ok(prep.prompt.includes(repoAlpha))
  // Skill extraction scans only cleaned trigger body, ignoring raw preamble mentions.
  assert.match(prep.prompt, /SKILL_REVIEW_ONLY/)
  assert.doesNotMatch(prep.prompt, /SKILL_DEBUG_NOISE|SKILL_TEST_NOISE/)
  // Transient opencode/hermes errors filtered from otherRoots and expanded sibling threads.
  assert.doesNotMatch(prep.prompt, /opencode session\/prompt failed|hermes session\/prompt failed/)
  // Parenthesized ID reference + latest substantive prior root both expanded (capped at 2).
  assert.match(prep.prompt, /关联引用讨论串（01a2b94d）/)
  assert.match(prep.prompt, /DECISION_CARD_BODY_01A2B94D/)
  assert.match(prep.prompt, /关联引用讨论串（01a2c111）/)
  assert.match(prep.prompt, /V2_SPEC_PAYLOAD_CONTENT/)
  // Broader author fallback picks up author.username.
  assert.equal(cliCalls.some((c) => c.includes(errorRootId)), false)
})

test("issue bridge preserves discussion tail when truncating, keeps project paths, ranks prefix/recent worktrees, and filters trailing errors and nudge roots", async (t) => {
  const root = makeTempDir(t)
  const taskWorkdir = path.join(root, "team-a1e9ff27412b", "demo-39-12345678abcd", "workdir")
  const repoAlpha = path.join(root, "repos", "alpha")
  fs.mkdirSync(taskWorkdir, { recursive: true })
  fs.mkdirSync(repoAlpha, { recursive: true })

  // Create 8 worktrees: matching prefix + newer recent worktrees must beat older alphabetical ones.
  const baseTime = Date.now() / 1000
  const oldNames = ["DEMO-01", "DEMO-02", "DEMO-03", "DEMO-04", "DEMO-05", "DEMO-06"]
  for (let i = 0; i < oldNames.length; i++) {
    const p = path.join(root, "worktrees", "alpha", oldNames[i])
    fs.mkdirSync(p, { recursive: true })
    fs.utimesSync(p, baseTime - 3600 * (10 - i), baseTime - 3600 * (10 - i))
  }
  const matchWt = path.join(root, "worktrees", "alpha", "DEMO-39-fix")
  const recentWt = path.join(root, "worktrees", "alpha", "DEMO-99-recent")
  fs.mkdirSync(matchWt, { recursive: true })
  fs.mkdirSync(recentWt, { recursive: true })
  fs.utimesSync(matchWt, baseTime - 600, baseTime - 600)
  fs.utimesSync(recentWt, baseTime - 60, baseTime - 60)

  const issueId = "01a2f100-0000-7000-8000-000000000039"
  const activeThreadId = "01a2f100-1111-7000-8000-000000000001"
  fs.mkdirSync(path.join(taskWorkdir, ".multica"), { recursive: true })
  fs.writeFileSync(
    path.join(taskWorkdir, ".multica", "daemon_task_context.json"),
    JSON.stringify({ issue_id: issueId, agent_id: "a1" }),
  )
  fs.writeFileSync(
    path.join(taskWorkdir, "AGENTS.md"),
    "## Role\n只读审查。\n## Repositories\n- https://git.example.com/team/alpha.git\n",
  )

  const bridge = createMulticaIssueBridge({
    maxPromptChars: 1500,
    bridgeConfig: { defaultIssueSkills: [] },
    cliRunner: async (args) => {
      if (args[0] === "issue" && args[1] === "get") {
        return JSON.stringify({ identifier: "DEMO-39", title: "尾部保留与降噪", status: "started", description: "SHORT_TASK_DESC" })
      }
      if (args[0] === "issue" && args[1] === "comment" && args.includes("--roots-only")) {
        return JSON.stringify([
          { id: "r1", author_type: "agent", content: "SUBSTANTIVE_ROOT_SUMMARY_KEEP", created_at: "2026-12-27T10:00:00Z" },
          { id: "r2", author_type: "member", content: "@Bot 继续推进", created_at: "2026-12-27T11:00:00Z" },
          { id: "r3", author_type: "member", content: "继续推进", created_at: "2026-12-27T12:00:00Z" },
          { id: activeThreadId, author_type: "member", content: "LATEST_DISPATCH_TAIL_KEEP", created_at: "2026-12-28T02:00:00Z" },
        ])
      }
      if (args[0] === "issue" && args[1] === "comment" && args.includes("--thread")) {
        return JSON.stringify([
          { id: "c1", author_type: "agent", content: `OLD_TOP_HISTORY ${"A".repeat(2200)}`, created_at: "2026-12-28T01:00:00Z" },
          { id: "c2", author_type: "agent", content: "API Error: Request rejected (429) rate limit", created_at: "2026-12-28T01:30:00Z" },
          { id: "c3", author_type: "agent", content: "claude stderr: unrecognized_model", created_at: "2026-12-28T01:31:00Z" },
          { id: "c4", author_type: "agent", content: "LATEST_DISPATCH_TAIL_KEEP", created_at: "2026-12-28T02:00:00Z" },
          { id: "c5", author_type: "agent", content: "hermes session/prompt failed: trailing failure noise", created_at: "2026-12-28T02:05:00Z" },
        ])
      }
      throw new Error(`unexpected cli call: ${args.join(" ")}`)
    },
  })

  const prep = await bridge.prepare({ cwd: taskWorkdir, rawPrompt: "LATEST_DISPATCH_TAIL_KEEP", driverName: "doubao" })
  // Project info and matching/recent worktrees survive even when discussion is huge.
  assert.ok(prep.prompt.includes(matchWt))
  assert.ok(prep.prompt.includes(recentWt))
  assert.equal(prep.prompt.includes(path.join(root, "worktrees", "alpha", "DEMO-01")), false)
  // Discussion truncates from the start, keeping latest trigger tail and substantive summary.
  assert.match(prep.prompt, /\.\.\.\(earlier truncated\)/)
  assert.match(prep.prompt, /LATEST_DISPATCH_TAIL_KEEP/)
  assert.match(prep.prompt, /SUBSTANTIVE_ROOT_SUMMARY_KEEP/)
  assert.doesNotMatch(prep.prompt, /OLD_TOP_HISTORY|@Bot 继续推进|API Error: Request rejected|claude stderr:|hermes session\/prompt failed/)
  assert.match(prep.prompt, /SHORT_TASK_DESC/)
})

test("parseIssueTriggerFromPrompt prefers reply section and last comment add --parent over earlier context", () => {
  const issueId = "01a2bb80-7c16-71dd-90a2-4be1f42dd9c8"
  const oldParentId = "01a2bb9b-8aff-717f-98a2-7da9b4da2600"
  const expectedParentId = "01a2bba3-93ff-7760-89af-be8c59932cd6"

  const withReplySection = [
    `Earlier instruction quoted: multica issue comment add ${issueId} --parent ${oldParentId} --content-file old.md`,
    "",
    "Post your reply as a comment — always use the trigger comment ID below.",
    "PowerShell:",
    `  multica issue comment add ${issueId} --parent ${expectedParentId} --content-file reply.md`,
    "Git Bash:",
    `  multica issue comment add ${issueId} --parent ${expectedParentId} --content-file reply.md`,
  ].join("\n")

  const parsedWithSection = parseIssueTriggerFromPrompt(withReplySection)
  assert.equal(parsedWithSection.parentCommentId, expectedParentId)
  assert.equal(parsedWithSection.threadId, expectedParentId)
  assert.equal(parsedWithSection.issueIdFromPrompt, issueId)

  const withoutReplySection = [
    `Previous context had --parent ${oldParentId}`,
    `multica issue comment add ${issueId} --parent ${oldParentId} --content-file prev.md`,
    `multica issue comment add ${issueId} --parent ${expectedParentId} --content-file reply.md`,
  ].join("\n")

  const parsedLast = parseIssueTriggerFromPrompt(withoutReplySection)
  assert.equal(parsedLast.parentCommentId, expectedParentId)
  assert.equal(parsedLast.threadId, expectedParentId)
})

test("issue bridge deliver retries once on parent_id Request conflict and avoids infinite retries", async (t) => {
  const dir = makeTempDir(t)
  const issueId = "01a2bb80-7c16-71dd-90a2-4be1f42dd9c8"
  const oldParentId = "01a2bb9b-8aff-717f-98a2-7da9b4da2600"
  const expectedParentId = "01a2bba3-93ff-7760-89af-be8c59932cd6"
  const body = "Review completed cleanly."

  // Case 1: first call fails with parent_id conflict, retry succeeds with expected parent & new idempotency key.
  const calls = []
  let replyFileDuringRetry = ""
  let fileExistsDuringRetry = false
  const warnings = []
  const bridgeRetry = createMulticaIssueBridge({
    log: (msg) => warnings.push(msg),
    cliRunner: async (args) => {
      calls.push(args)
      const file = args[args.indexOf("--content-file") + 1]
      if (calls.length === 1) {
        throw new Error(
          `multica CLI failed (1): Request conflict: parent_id ${oldParentId} is not a comment this task may reply under; set parent_id (--parent) to ${expectedParentId} or a coalesced comment id`,
        )
      }
      replyFileDuringRetry = file
      fileExistsDuringRetry = fs.existsSync(file)
      return JSON.stringify({ id: "comment-ok" })
    },
  })

  const res = await bridgeRetry.deliver({ issueId, parentCommentId: oldParentId, answer: body, cwd: dir, taskId: "t-conflict-1" })
  assert.deepEqual(res, { id: "comment-ok" })
  assert.equal(calls.length, 2)
  assert.equal(calls[0][calls[0].indexOf("--parent") + 1], oldParentId)
  assert.equal(calls[1][calls[1].indexOf("--parent") + 1], expectedParentId)
  assert.notEqual(
    calls[0][calls[0].indexOf("--idempotency-key") + 1],
    calls[1][calls[1].indexOf("--idempotency-key") + 1],
  )
  assert.equal(fileExistsDuringRetry, true)
  assert.equal(fs.existsSync(replyFileDuringRetry), false)
  assert.equal(fs.existsSync(path.join(dir, ".multica-failed-reply-t-conflict-1.md")), false)
  assert.equal(warnings.some((w) => w.includes(expectedParentId)), true)

  // Case 2: expected parent matches original -> do NOT retry, preserve draft.
  let sameParentCalls = 0
  const bridgeSame = createMulticaIssueBridge({
    cliRunner: async () => {
      sameParentCalls += 1
      throw new Error(
        `multica CLI failed (1): Request conflict: parent_id ${expectedParentId} is not a comment this task may reply under; set parent_id (--parent) to ${expectedParentId} or a coalesced comment id`,
      )
    },
  })
  let sameErr = null
  await assert.rejects(
    () => bridgeSame.deliver({ issueId, parentCommentId: expectedParentId, answer: body, cwd: dir, taskId: "t-conflict-2" }),
    (err) => {
      sameErr = err
      return /Request conflict/.test(err.message) && /\[saved_draft=/.test(err.message)
    },
  )
  assert.equal(sameParentCalls, 1)
  assert.ok(sameErr.savedDraftPath.endsWith(".multica-failed-reply-t-conflict-2.md"))
  assert.equal(path.dirname(sameErr.savedDraftPath) === path.resolve(dir), false)
  assert.equal(fs.readFileSync(sameErr.savedDraftPath, "utf8"), body)
  assert.equal(fs.existsSync(path.join(dir, ".multica-reply-t-conflict-2.md")), false)

  // Case 3: retry also fails with conflict -> only retry once (2 calls total), preserve draft.
  let failingRetryCalls = 0
  const bridgeFailTwice = createMulticaIssueBridge({
    cliRunner: async () => {
      failingRetryCalls += 1
      throw new Error(
        `multica CLI failed (1): Request conflict: parent_id ${oldParentId} is not a comment this task may reply under; set parent_id (--parent) to ${expectedParentId} or a coalesced comment id`,
      )
    },
  })
  let failTwiceErr = null
  await assert.rejects(
    () => bridgeFailTwice.deliver({ issueId, parentCommentId: oldParentId, answer: body, cwd: dir, taskId: "t-conflict-3" }),
    (err) => {
      failTwiceErr = err
      return /Request conflict/.test(err.message) && /\[saved_draft=/.test(err.message)
    },
  )
  assert.equal(failingRetryCalls, 2)
  assert.ok(failTwiceErr.savedDraftPath.endsWith(".multica-failed-reply-t-conflict-3.md"))
  assert.equal(path.dirname(failTwiceErr.savedDraftPath) === path.resolve(dir), false)
  assert.equal(fs.readFileSync(failTwiceErr.savedDraftPath, "utf8"), body)
  assert.equal(fs.existsSync(path.join(dir, ".multica-reply-t-conflict-3.md")), false)
})

test("issue bridge handles delegated-run-failed resume, $env:MULTICA_CLI_PATH templates, coalesced comments, and trigger_comment_id precedence", async (t) => {
  const dir = makeTempDir(t)
  const issueId = "01a2bb80-7c16-71dd-90a2-4be1f42dd9c8"
  const oldParentId = "01a2bb9b-8aff-717f-98a2-7da9b4da2600"
  const promptParentId = "01a2bba3-93ff-7760-89af-be8c59932cd6"
  const envTriggerId = "01a2bbb1-1111-7000-8000-000000000001"
  const ctxTriggerId = "01a2bbb2-2222-7000-8000-000000000002"

  // 1. Golden prompt: delegated run failed + Session Continuity Notice + quoted old --parent + $env:MULTICA_CLI_PATH reply block.
  const goldenPrompt = [
    "You are running as a local coding agent for a Multica workspace.",
    "## Session Continuity Notice",
    `Earlier attempt ran: multica issue comment add ${issueId} --parent ${oldParentId} --content-file old.md`,
    "",
    "Router's delegated run failed; Doubao-Qwen4Max was notified to resume.",
    "",
    "[NEW COMMENT] Another agent (Coordinator) just left a new comment:",
    "> COALESCED_COMMENT_ONE: verify fallback guard",
    "",
    "[NEW COMMENT] Another agent (Coordinator) just left a new comment:",
    "> COALESCED_COMMENT_TWO: keep evidence attached",
    "",
    "Post your reply as a comment — always use the trigger comment ID below.",
    "PowerShell:",
    `  & "$env:MULTICA_CLI_PATH" issue comment add ${issueId} --parent ${promptParentId} --content-file reply.md`,
  ].join("\n")

  const parsed = parseIssueTriggerFromPrompt(goldenPrompt)
  assert.equal(parsed.parentCommentId, promptParentId)
  assert.equal(parsed.threadId, promptParentId)
  assert.equal(parsed.issueIdFromPrompt, issueId)

  // 2. Precedence: ctx.triggerCommentId > env.MULTICA_TRIGGER_COMMENT_ID > prompt --parent
  const makeCli = (threadId) => async (args) => {
    if (args[0] === "issue" && args[1] === "get") {
      return JSON.stringify({ identifier: "DEMO-82", title: "Resume hardening", status: "started", description: "desc" })
    }
    if (args[0] === "issue" && args[1] === "comment" && args.includes("--roots-only")) {
      return JSON.stringify([
        { id: threadId, author_type: "agent", content: "root", created_at: "2026-12-28T07:00:00Z" },
      ])
    }
    if (args[0] === "issue" && args[1] === "comment" && args.includes("--thread")) {
      return JSON.stringify([
        { id: "c1", author_type: "system", content: "Router's delegated run failed; Doubao-Qwen4Max was notified to resume.", created_at: "2026-12-28T07:53:09Z" },
        { id: "c2", author_type: "agent", author_name: "Coordinator", content: "SUBSTANTIVE_THREAD_NOTE", created_at: "2026-12-28T07:54:00Z" },
      ])
    }
    throw new Error(`unexpected cli call: ${args.join(" ")}`)
  }

  fs.mkdirSync(path.join(dir, ".multica"), { recursive: true })
  fs.writeFileSync(
    path.join(dir, ".multica", "daemon_task_context.json"),
    JSON.stringify({ issue_id: issueId, agent_id: "a1", trigger_comment_id: ctxTriggerId }),
  )
  const bridgeCtxWins = createMulticaIssueBridge({
    env: { MULTICA_TRIGGER_COMMENT_ID: envTriggerId },
    bridgeConfig: { defaultIssueSkills: [] },
    cliRunner: makeCli(ctxTriggerId),
  })
  const prepCtx = await bridgeCtxWins.prepare({ cwd: dir, rawPrompt: goldenPrompt, driverName: "doubao" })
  assert.equal(prepCtx.parentCommentId, ctxTriggerId)
  // Noise comment filtered; substantive thread note & both coalesced comments kept.
  assert.doesNotMatch(prepCtx.prompt, /delegated run failed; Doubao-Qwen4Max was notified/)
  assert.match(prepCtx.prompt, /SUBSTANTIVE_THREAD_NOTE/)
  assert.match(prepCtx.prompt, /COALESCED_COMMENT_ONE/)
  assert.match(prepCtx.prompt, /COALESCED_COMMENT_TWO/)

  fs.writeFileSync(
    path.join(dir, ".multica", "daemon_task_context.json"),
    JSON.stringify({ issue_id: issueId, agent_id: "a1" }),
  )
  const bridgeEnvWins = createMulticaIssueBridge({
    env: { MULTICA_TRIGGER_COMMENT_ID: envTriggerId },
    bridgeConfig: { defaultIssueSkills: [] },
    cliRunner: makeCli(envTriggerId),
  })
  const prepEnv = await bridgeEnvWins.prepare({ cwd: dir, rawPrompt: goldenPrompt, driverName: "doubao" })
  assert.equal(prepEnv.parentCommentId, envTriggerId)

  const bridgePromptFallback = createMulticaIssueBridge({
    env: {},
    bridgeConfig: { defaultIssueSkills: [] },
    cliRunner: makeCli(promptParentId),
  })
  const prepPrompt = await bridgePromptFallback.prepare({ cwd: dir, rawPrompt: goldenPrompt, driverName: "doubao" })
  assert.equal(prepPrompt.parentCommentId, promptParentId)
})

test("issue bridge adds anti-ping-pong guidance and defangs failed agent mentions on delegated-failure resume", async (t) => {
  const dir = makeTempDir(t)
  const issueId = "01a2bc64-b0fb-7915-b77e-094a9d8e20b2"
  const threadId = "01a2bf95-5795-74d6-b5ce-4191fd5ebe19"
  fs.mkdirSync(path.join(dir, ".multica"), { recursive: true })
  fs.writeFileSync(
    path.join(dir, ".multica", "daemon_task_context.json"),
    JSON.stringify({ issue_id: issueId, agent_id: "a1", trigger_comment_id: threadId }),
  )

  const postedBodies = []
  const logs = []
  const bridge = createMulticaIssueBridge({
    bridgeConfig: { defaultIssueSkills: [] },
    log: (m) => logs.push(m),
    cliRunner: async (args) => {
      if (args[0] === "issue" && args[1] === "get") {
        return JSON.stringify({ identifier: "ZHAN-87", title: "Anti ping-pong", status: "started", description: "desc" })
      }
      if (args[0] === "issue" && args[1] === "comment" && args[2] === "list" && args.includes("--roots-only")) {
        return JSON.stringify([{ id: threadId, author_type: "agent", content: "root", created_at: "2026-12-29T02:00:00Z" }])
      }
      if (args[0] === "issue" && args[1] === "comment" && args[2] === "list" && args.includes("--thread")) {
        return JSON.stringify([
          { id: "c1", author_type: "system", content: "Router's delegated run failed; Doubao-KimiFast was notified to resume.", created_at: "2026-12-29T02:16:05Z" },
        ])
      }
      if (args[0] === "issue" && args[1] === "comment" && args[2] === "add") {
        const file = args[args.indexOf("--content-file") + 1]
        postedBodies.push(fs.readFileSync(file, "utf8"))
        return JSON.stringify({ id: "comment-posted" })
      }
      throw new Error(`unexpected cli call: ${args.join(" ")}`)
    },
  })

  const prep = await bridge.prepare({
    cwd: dir,
    rawPrompt: "Router's delegated run failed; Doubao-KimiFast was notified to resume.",
    driverName: "doubao",
  })
  assert.equal(prep.failedDelegatedAgent, "Router")
  assert.match(prep.prompt, /请勿再次 @Router/)

  await bridge.deliver({
    issueId,
    parentCommentId: threadId,
    answer: "已交付 [@Router](mention://agent/abc) 请查看 @Router",
    cwd: dir,
    taskId: "t-pingpong-1",
    failedDelegatedAgent: prep.failedDelegatedAgent,
  })
  assert.equal(postedBodies[0], "已交付 `Router` 请查看 `Router`")
  assert.equal(logs.some((l) => l.includes("defanged @Router mention")), true)

  await bridge.deliver({
    issueId,
    parentCommentId: threadId,
    answer: "正常派单 @Router 请跟进",
    cwd: dir,
    taskId: "t-pingpong-2",
  })
  assert.equal(postedBodies[1], "正常派单 @Router 请跟进")
})

test("parseDoubaoErrorStatus classifies DevTools connection closed as retryable disconnect", () => {
  const status = parseDoubaoErrorStatus("豆包任务失败: DevTools connection closed")
  assert.equal(status?.kind, "disconnect")
  assert.equal(status?.scope, "process")
  assert.equal(status?.retryable, true)
})

test("parseDoubaoErrorStatus classifies busy session and unverified desktop errors as retryable", () => {
  for (const msg of [
    "豆包任务失败: 原工作对话仍在运行（conversationId=123），未重复写入",
    "豆包任务失败: 当前对话仍在运行（conversationId=456），未打断并切换",
  ]) {
    const s = parseDoubaoErrorStatus(msg)
    assert.equal(s?.kind, "busy")
    assert.equal(s?.scope, "session")
    assert.equal(s?.retryable, true)
  }
  const unv = parseDoubaoErrorStatus("Doubao is running on an unverified desktop for profile X")
  assert.equal(unv?.kind, "disconnect")
  assert.equal(unv?.scope, "process")
  assert.equal(unv?.retryable, true)
})

test("quota guard deduplicates concurrent fetches and falls back to recent cache when desktop is busy", async () => {
  let fetches = 0
  let releaseFirst
  const firstGate = new Promise((r) => { releaseFirst = r })
  const readySummary = {
    status: "ready",
    five_hour: { used_percent: 20, exhausted: false, reset_utc8: "2027-01-03 08:00 UTC+8" },
    weekly: { used_percent: 10, exhausted: false, reset_utc8: "2027-01-10 08:00 UTC+8" },
  }
  let returnBusy = false
  let nowMs = new Date("2027-01-03T01:00:00+08:00").getTime()
  const guard = createGeminiQuotaGuard({
    config: { enabled: true, failClosed: true, safeCacheTtlMs: 60000, maxFiveHourPercent: 95, maxWeeklyPercent: 95 },
    cacheFile: null,
    nowImpl: () => new Date(nowMs),
    fetchQuota: async () => {
      fetches += 1
      if (returnBusy) return { status: "busy" }
      await firstGate
      return readySummary
    },
  })
  const p1 = guard.checkBeforeTurn()
  const p2 = guard.checkBeforeTurn()
  const p3 = guard.checkBeforeTurn()
  releaseFirst()
  const [r1, r2, r3] = await Promise.all([p1, p2, p3])
  assert.equal(fetches, 1)
  assert.equal(r1.allowed, true)
  assert.equal(r2.allowed, true)
  assert.equal(r3.allowed, true)

  // Advance past safeCacheTtlMs so guard re-fetches; desktop reports busy -> reuse recent cache.
  nowMs += 120000
  returnBusy = true
  const busyRes = await guard.checkBeforeTurn()
  assert.equal(fetches, 2)
  assert.equal(busyRes.allowed, true)
  assert.equal(busyRes.staleBusyFallback, true)
})

test("checkDoubaoHealth refuses to restart a ready instance with a live busy page lease", async (t) => {
  const dir = makeTempDir(t)
  const port = 0
  const leaseDir = path.join(dir, "page-leases")
  fs.mkdirSync(leaseDir, { recursive: true })
  fs.writeFileSync(path.join(dir, "port"), "45123", "utf8")
  fs.writeFileSync(path.join(dir, "launched"), "desktop=MulticaDoubao spawn 45123", "utf8")
  fs.writeFileSync(
    path.join(leaseDir, "tab-1.json"),
    JSON.stringify({ targetId: "tab-1", state: "busy", pid: process.pid, heartbeatAt: Date.now() }),
    "utf8",
  )
  let terminateCalled = false
  const result = await checkDoubaoHealth({
    desktopName: "MulticaDoubao",
    dataDir: dir,
    restart: true,
    fetchImpl: async () => ({ ok: true, json: async () => ({ webSocketDebuggerUrl: "ws://127.0.0.1:45123/devtools/browser/test" }) }),
    runHelper: async (args) => {
      if (args.includes("--terminate-isolated")) {
        terminateCalled = true
        return { status: "ok" }
      }
      return { default_windows: [], windows: [{ pid: 9999, executable: "DoubaoWork.exe" }] }
    },
    isPidAlive: () => true,
  })
  assert.equal(port, 0)
  assert.equal(terminateCalled, false)
  assert.equal(result.status, "busy")
  assert.equal(result.ok, true)
  assert.equal(result.repaired, false)
  assert.deepEqual(result.busy_targets, ["tab-1"])
})

test("desktop harness cancels queued same-scope task immediately without waiting for prior turn", async (t) => {
  const dir = makeTempDir(t)
  fs.mkdirSync(path.join(dir, ".multica"), { recursive: true })
  fs.writeFileSync(path.join(dir, ".multica", "daemon_task_context.json"), JSON.stringify({
    mode: "issue",
    issue_id: "01a2bb80-7c16-71dd-90a2-4be1f42dd9c8",
    agent_id: "agent-1",
  }), "utf8")
  let releaseFirst
  const firstGate = new Promise((r) => { releaseFirst = r })
  let startedCount = 0
  const sent = []
  const harness = createDesktopHarness({
    send: (m) => sent.push(m),
    driver: {
      name: "mock",
      maxConcurrency: 2,
      async createSession() { return { model: "auto", effort: "auto", configOptions: [] } },
      async runTurn({ signal }) {
        startedCount += 1
        if (startedCount === 1) {
          await firstGate
          return { stopReason: "end_turn", finalText: "first done" }
        }
        return { stopReason: signal.aborted ? "cancelled" : "end_turn", finalText: "second done" }
      },
    },
  })
  await harness.handleMessage({ id: 1, method: "session/new", params: { cwd: dir } })
  await harness.handleMessage({ id: 2, method: "session/new", params: { cwd: dir } })
  const s1 = sent[0].result.sessionId
  const s2 = sent[1].result.sessionId
  const p1 = harness.handleMessage({ id: 3, method: "session/prompt", params: { sessionId: s1, prompt: [{ type: "text", text: "first" }] } })
  const p2 = harness.handleMessage({ id: 4, method: "session/prompt", params: { sessionId: s2, prompt: [{ type: "text", text: "second" }] } })
  await new Promise((r) => setTimeout(r, 30))
  await harness.handleMessage({ id: 5, method: "session/cancel", params: { sessionId: s2 } })
  await p2
  const r2 = sent.find((m) => m.id === 4)
  assert.equal(r2?.result?.stopReason, "cancelled")
  assert.equal(startedCount, 1)
  releaseFirst()
  await p1
  const r1 = sent.find((m) => m.id === 3)
  assert.equal(r1?.result?.stopReason, "end_turn")
})

test("issue bridge caches doc get across prepare calls and hot-reloads config on mtime change", async (t) => {
  const dir = makeTempDir(t)
  const docId = "01a2bbbb-7c16-71dd-90a2-4be1f42dd9c8"
  const issueId = "01a2cccc-7c16-71dd-90a2-4be1f42dd9c8"
  const cfgPath = path.join(dir, "bridge.json")
  fs.writeFileSync(cfgPath, JSON.stringify({ blockedDocIds: [] }), "utf8")
  fs.mkdirSync(path.join(dir, ".multica"), { recursive: true })
  fs.writeFileSync(path.join(dir, ".multica", "daemon_task_context.json"), JSON.stringify({ mode: "issue", issue_id: issueId }), "utf8")
  let docGetCount = 0
  const bridge = createMulticaIssueBridge({
    configPath: cfgPath,
    docCacheTtlMs: 60000,
    cliRunner: async (args) => {
      if (args[0] === "issue" && args[1] === "get") {
        return JSON.stringify({ id: issueId, identifier: "CACHE-1", title: "缓存测试", description: `参见 https://app.multica.local/docs/${docId}` })
      }
      if (args[0] === "issue" && args[1] === "comment") return JSON.stringify([])
      if (args[0] === "doc" && args[1] === "get") {
        docGetCount += 1
        return JSON.stringify({ id: docId, title: "公共文档", content: "重要内容" })
      }
      throw new Error(`unexpected cli: ${args.join(" ")}`)
    },
  })
  const first = await bridge.prepare({ cwd: dir, rawPrompt: `查看文档 multica doc get ${docId}` })
  const second = await bridge.prepare({ cwd: dir, rawPrompt: `再次查看文档 multica doc get ${docId}` })
  assert.match(first.prompt, /重要内容/)
  assert.match(second.prompt, /重要内容/)
  assert.equal(docGetCount, 1)

  // Modify config to block the doc and bump mtime so hot-reload picks it up.
  fs.writeFileSync(cfgPath, JSON.stringify({ blockedDocIds: [docId] }), "utf8")
  const future = new Date(Date.now() + 5000)
  fs.utimesSync(cfgPath, future, future)
  const third = await bridge.prepare({ cwd: dir, rawPrompt: `第三次查看 multica doc get ${docId}` })
  assert.doesNotMatch(third.prompt, /重要内容/)
})

test("createTaskManager evicts oldest terminal tasks beyond 200 entries", () => {
  const manager = createTaskManager({ maxConcurrency: 1 })
  const ids = []
  for (let i = 0; i < 205; i++) {
    const task = manager.create({ sessionId: "s", cwd: "", model: "auto", effort: "auto" })
    task.status = "completed"
    ids.push(task.id)
  }
  assert.equal(manager.list().length, 201)
  assert.equal(manager.get(ids[0]), null)
  assert.ok(manager.get(ids.at(-1)))
})

test("desktop harness skips issue delivery when cancelled after runTurn returns", async (t) => {
  const dir = makeTempDir(t)
  const issueId = "01a2dddd-7c16-71dd-90a2-4be1f42dd9c8"
  let delivered = 0
  const sent = []
  const harness = createDesktopHarness({
    send: (m) => sent.push(m),
    issueBridge: {
      async prepare() { return { isIssue: true, issueId, parentCommentId: "", prompt: "do work" } },
      async deliver() { delivered += 1 },
    },
    driver: {
      name: "mock",
      async createSession() { return { model: "auto", effort: "auto", configOptions: [] } },
      async runTurn({ sessionId }) {
        harness.cancelSession(sessionId)
        return { stopReason: "end_turn", finalText: "late answer" }
      },
    },
  })
  await harness.handleMessage({ id: 1, method: "session/new", params: { cwd: dir } })
  const sessionId = sent[0].result.sessionId
  await harness.handleMessage({ id: 2, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: "go" }] } })
  assert.equal(delivered, 0)
  assert.equal(sent.find((m) => m.id === 2)?.result?.stopReason, "cancelled")
})

test("buildDoubaoArgs omits --project when --project auto is specified for cwd auto-matching", () => {
  const autoArgs = buildDoubaoArgs(parseRuntimeArgs(["--driver", "doubao", "--mode", "local", "--project", "auto"]))
  assert.equal(autoArgs.includes("--project"), false)
  assert.equal(autoArgs.includes("--mode"), true)

  const defArgs = buildDoubaoArgs(parseRuntimeArgs(["--driver", "doubao", "--mode", "local"]))
  assert.equal(defArgs[defArgs.indexOf("--project") + 1], "multica")
})

test("gemini verify-parallel parses --cancel-mid-turn and evaluates cancel verdict", async () => {
  const mod = await import("../components/gemini-desktop-bridge/scripts/verify-parallel.mjs")
  assert.throws(() => mod.parseGeminiVerifyArgs([]), /--runtime-parallel/)
  const parsed = mod.parseGeminiVerifyArgs(["--cancel-mid-turn", "--concurrency", "3"])
  assert.equal(parsed.cancelMidTurn, true)
  assert.equal(parsed.runtimeParallel, false)
  assert.equal(parsed.concurrency, 3)

  assert.equal(
    mod.evaluateGeminiCancelVerdict({
      errors: [],
      checks: { cancelledA: true, completedB: true, isolatedB: true, cleanAfter: true },
    }),
    "PASS",
  )
  assert.equal(
    mod.evaluateGeminiCancelVerdict({
      errors: [],
      checks: { cancelledA: true, completedB: false, isolatedB: true, cleanAfter: true },
    }),
    "FAIL",
  )
  assert.equal(
    mod.evaluateGeminiCancelVerdict({
      errors: ["timeout"],
      checks: { cancelledA: true, completedB: true, isolatedB: true, cleanAfter: true },
    }),
    "FAIL",
  )
})

test("issue bridge deliver passes --allow-external-file for external replyDir with legacy CLI fallback", async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "multica-deliver-cwd-"))
  const externalReplyDir = fs.mkdtempSync(path.join(os.tmpdir(), "multica-deliver-ext-"))
  const insideReplyDir = path.join(workDir, "replies")
  const issueId = "01a20000-0000-7000-8000-000000000099"
  const parentId = "01a20000-0000-7000-8000-0000000000aa"
  const body = "QA report content"

  try {
    // 1. External replyDir -> includes --allow-external-file alongside --content-file.
    const extCalls = []
    const extBridge = createMulticaIssueBridge({
      replyDir: externalReplyDir,
      cliRunner: async (args) => {
        extCalls.push(args)
        const file = args[args.indexOf("--content-file") + 1]
        assert.equal(fs.readFileSync(file, "utf8"), body)
        return JSON.stringify({ id: "c-ext-1" })
      },
    })
    const extRes = await extBridge.deliver({ issueId, parentCommentId: parentId, answer: body, cwd: workDir, taskId: "t-ext-1" })
    assert.equal(extRes.id, "c-ext-1")
    assert.equal(extCalls.length, 1)
    assert.ok(extCalls[0].includes("--allow-external-file"))
    assert.ok(extCalls[0].includes("--content-file"))

    // 2. Legacy CLI rejecting --allow-external-file -> retries once without flag and succeeds.
    const legacyCalls = []
    const legacyBridge = createMulticaIssueBridge({
      replyDir: externalReplyDir,
      cliRunner: async (args) => {
        legacyCalls.push(args)
        if (args.includes("--allow-external-file")) {
          throw new Error("multica CLI failed (1): Error: unknown flag: --allow-external-file")
        }
        return JSON.stringify({ id: "c-legacy-1" })
      },
    })
    const legacyRes = await legacyBridge.deliver({ issueId, parentCommentId: parentId, answer: body, cwd: workDir, taskId: "t-legacy-1" })
    assert.equal(legacyRes.id, "c-legacy-1")
    assert.equal(legacyCalls.length, 2)
    assert.ok(legacyCalls[0].includes("--allow-external-file"))
    assert.ok(!legacyCalls[1].includes("--allow-external-file"))

    // 3. replyDir inside cwd -> omits --allow-external-file.
    const insideCalls = []
    const insideBridge = createMulticaIssueBridge({
      replyDir: insideReplyDir,
      cliRunner: async (args) => {
        insideCalls.push(args)
        return JSON.stringify({ id: "c-in-1" })
      },
    })
    const insideRes = await insideBridge.deliver({ issueId, parentCommentId: parentId, answer: body, cwd: workDir, taskId: "t-in-1" })
    assert.equal(insideRes.id, "c-in-1")
    assert.equal(insideCalls.length, 1)
    assert.ok(!insideCalls[0].includes("--allow-external-file"))
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true })
    fs.rmSync(externalReplyDir, { recursive: true, force: true })
  }
})
