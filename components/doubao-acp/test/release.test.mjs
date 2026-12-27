import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { dataDir } from "../src/doubao.mjs"

const root = fileURLToPath(new URL("../", import.meta.url))
const node = process.execPath
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^DOUBAO_|^GIT_/i.test(key)))

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { env, encoding: "utf8", timeout: 20000, ...options })
  assert.ifError(result.error)
  return result
}

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "doubao-release-"))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const repo = path.join(tmp, "source tree")
  const home = path.join(tmp, "install home")
  fs.mkdirSync(repo)
  const git = (...args) => {
    const result = run("git", ["-C", repo, ...args])
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  function write(name, content) {
    const file = path.join(repo, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
  }
  git("init", "-q")
  git("config", "user.name", "Release Test")
  git("config", "user.email", "release@example.invalid")
  git("config", "commit.gpgSign", "false")
  for (const name of ["src/doubao-harness.mjs", "src/prompt-hygiene.mjs", "src/verified-file.mjs", "src/channel.mjs"]) {
    write(name, fs.readFileSync(path.join(root, name)))
  }
  write("bin/doubao-harness.mjs", fs.readFileSync(path.join(root, "bin/doubao-harness.mjs"), "utf8").replace(
    "const repo =",
    'if (process.env.TEST_RELEASE_READY) {\n  const { existsSync, writeFileSync } = await import("node:fs")\n  const { setTimeout: delay } = await import("node:timers/promises")\n  writeFileSync(process.env.TEST_RELEASE_READY, "ready")\n  for (let i = 0; !existsSync(process.env.TEST_RELEASE_GO); i++) {\n    if (i === 500) throw new Error("release switch timed out")\n    await delay(20)\n  }\n}\nconst repo =',
  ))
  write("test/smoke.test.mjs", 'import "node:test"\n')
  write("bin/doubaowork.mjs", "console.log('fixture')\n")

  function commit(version, { broken = false } = {}) {
    write("package.json", JSON.stringify({ version, type: "module" }))
    write("bin/doubao-acp.mjs", broken ? "export !" : [
      'import readline from "node:readline"',
      'if (process.argv.includes("invalid")) process.exit(2)',
      'const rl = readline.createInterface({ input: process.stdin })',
      'for await (const line of rl) {',
      '  const { id, method } = JSON.parse(line)',
      '  const send = (msg) => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }))',
      '  if (method === "session/new") send({ id, result: { sessionId: "fixture" } })',
      '  else if (method === "session/prompt") {',
      '    send({ method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: ' + JSON.stringify(version) + ' } } } })',
      '    send({ id, result: { stopReason: "end_turn", finalText: ' + JSON.stringify(version) + ' } })',
      '  } else send({ id, result: {} })',
      '}',
    ].join("\n"))
    git("add", "--all")
    git("commit", "-qm", version)
    return git("rev-parse", "HEAD")
  }

  function release(command, args = [], status = 0) {
    const repoArgs = command === "publish" ? ["--repo", repo] : []
    const result = run(node, [path.join(root, "bin/doubao-release.mjs"), command, "--json", "--home", home, ...repoArgs, ...args])
    assert.equal(result.status, status, result.stderr || result.stdout)
    return JSON.parse(result.stdout)
  }

  const harness = [path.join(home, "bin/doubao-harness.mjs"), "--mode", "cloud", "--work-id", "release-test", "--prompt", "fixture", "--output", "json"]
  function reply(status = 0) {
    const result = run(node, harness)
    assert.equal(result.status, status, result.stderr || result.stdout)
    return JSON.parse(result.stdout)
  }
  return { tmp, repo, home, commit, write, release, harness, reply }
}

test("AC-1: installs only committed runtime files and survives development tree breakage", (t) => {
  const f = fixture(t)
  f.write("docs/private.md", "excluded")
  const commit = f.commit("1.0.0")
  const installed = f.release("publish")
  assert.equal(installed.commit, commit)
  const snapshot = path.join(f.home, "releases", installed.releaseId)
  for (const name of [".git", "docs", "test"]) assert.equal(fs.existsSync(path.join(snapshot, name)), false, name)
  f.write("src/doubao-harness.mjs", "export !")
  f.write("bin/doubao-acp.mjs", "export !")
  assert.equal(f.reply().text, "1.0.0")
})

test("AC-2: a running harness keeps the adapter from its original release", async (t) => {
  const f = fixture(t)
  f.commit("1.0.0")
  f.release("publish", ["--skip-tests"])
  const ready = path.join(f.tmp, "ready")
  const go = path.join(f.tmp, "go")
  const child = spawn(node, f.harness, { env: { ...env, TEST_RELEASE_READY: ready, TEST_RELEASE_GO: go }, stdio: ["ignore", "pipe", "pipe"] })
  const closed = once(child, "close")
  t.after(async () => { child.kill(); await closed })
  let stdout = "", stderr = ""
  child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk })
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk })
  for (let i = 0; !fs.existsSync(ready) && i < 100; i++) await delay(20)
  assert.ok(fs.existsSync(ready), stderr)
  f.commit("2.0.0")
  f.release("publish", ["--skip-tests"])
  assert.equal(f.reply().text, "2.0.0")
  fs.writeFileSync(go, "go")
  assert.equal((await closed)[0], 0, stderr)
  assert.equal(JSON.parse(stdout).text, "1.0.0")
})

test("AC-3: failed staging preserves the active pointer; rollback and prune preserve both selected releases", (t) => {
  const f = fixture(t)
  const publish = () => f.release("publish", ["--skip-tests"])
  f.commit("1.0.0")
  const first = publish().releaseId
  f.commit("2.0.0")
  const second = publish().releaseId
  const pointer = path.join(f.home, "current.json")
  const original = fs.readFileSync(pointer, "utf8")
  f.commit("3.0.0", { broken: true })
  assert.equal(f.release("publish", ["--skip-tests"], 1).code, "doubao_release_failed")
  assert.equal(fs.readFileSync(pointer, "utf8"), original)
  assert.equal(f.reply().text, "2.0.0")
  f.commit("3.0.1")
  const third = publish().releaseId
  assert.equal(f.release("status").current.releaseId, third)
  assert.equal(f.release("rollback").to, second)
  const list = f.release("list")
  assert.equal(list.currentReleaseId, second)
  assert.equal(list.previousReleaseId, third)
  assert.equal(f.reply().text, "2.0.0")
  const prune = f.release("prune", ["--keep", "1"])
  assert.deepEqual(prune.removed, [first])
  assert.deepEqual(new Set(prune.kept), new Set([second, third]))
  assert.equal(f.release("rollback", ["--to", third]).to, third)
})

test("AC-4: channels keep the legacy production path and honor the data directory override", () => {
  const base = path.join(os.tmpdir(), "channel-test")
  const prod = dataDir("linux", base, { env: {} })
  const dev = dataDir("linux", base, { env: { DOUBAO_ACP_CHANNEL: "dev" } })
  assert.equal(prod, path.join(base, ".local", "share", "magpie-doubao-work"))
  assert.equal(dev, path.join(base, ".local", "share", "magpie-doubao-work-dev"))
  assert.equal(dataDir("linux", base, { env: { DOUBAO_ACP_CHANNEL: "dev" }, channel: "prod" }), prod)
  const windows = dataDir("win32", base, { env: { DOUBAO_ACP_CHANNEL: "dev" } })
  assert.equal(path.win32.basename(windows), "magpie-doubao-work-dev")
  const override = path.join(base, "override")
  assert.equal(dataDir("linux", base, { env: { DOUBAO_WORK_HOME: override }, channel: "dev" }), override)
})

test("AC-5: install-cmd targets the fixed shim and dry-run leaves the command directory absent", (t) => {
  const f = fixture(t)
  f.commit("1.0.0")
  f.release("publish", ["--skip-tests"])
  const cmdDir = path.join(f.tmp, "local bin")
  const dry = f.release("install-cmd", ["--cmd-dir", cmdDir, "--dry-run"])
  assert.equal(dry.cmdPath, path.join(cmdDir, "doubao-acp.cmd"))
  assert.equal(dry.written, false)
  assert.equal(fs.existsSync(cmdDir), false)
  assert.equal(dry.shimExists, true)
  assert.equal(dry.content, '@echo off\r\n"' + node + '" "' + path.join(f.home, "bin/doubao-acp.mjs").replaceAll("/", path.sep) + '" --permit full %*\r\n')
  const installed = f.release("install-cmd", ["--cmd-dir", cmdDir])
  assert.equal(installed.cmdPath, dry.cmdPath)
  assert.equal(installed.written, true)
  assert.equal(fs.readFileSync(installed.cmdPath, "utf8"), dry.content)
})

test("AC-6: a dirty HEAD requires opt-in and publishes the commit bytes", (t) => {
  const f = fixture(t)
  const commit = f.commit("1.0.0")
  f.write("bin/doubao-acp.mjs", "export !")
  assert.equal(f.release("publish", ["--skip-tests"], 2).code, "doubao_release_dirty_worktree")
  assert.equal(fs.existsSync(f.home), false)
  assert.equal(f.release("publish", ["--allow-dirty", "--skip-tests"]).commit, commit)
  assert.equal(f.reply().text, "1.0.0")
})

test("AC-7: explicit and environmental invalid channels exit 2 at every entry", () => {
  const entries = [
    ["doubao-acp.mjs", "--mode", "cloud"],
    ["doubao-harness.mjs", "--mode", "cloud", "--work-id", "release-test", "--prompt", "fixture"],
    ["doubaowork.mjs", "help"],
  ]
  for (const [entry, ...args] of entries) {
    const invocation = [path.join(root, "bin", entry), ...args]
    for (const flags of [["--channel", "other"], ["--channel", " "], ["--channel"]]) {
      const result = run(node, [...invocation, ...flags])
      assert.equal(result.status, 2, entry + ": " + result.stderr)
      assert.match(result.stdout + result.stderr, /--channel/)
    }
    for (const channel of ["other", " "]) {
      const invalid = run(node, invocation, { env: { ...env, DOUBAO_ACP_CHANNEL: channel } })
      assert.equal(invalid.status, 2, entry)
      assert.match(invalid.stdout + invalid.stderr, /--channel/)
    }
  }
})

test("AC-8: missing, malformed and traversing pointers fail closed", (t) => {
  const f = fixture(t)
  f.commit("1.0.0")
  f.release("publish", ["--skip-tests"])
  const pointer = path.join(f.home, "current.json")
  fs.rmSync(pointer)
  const unavailable = () => {
    assert.equal(f.release("status", [], 1).code, "doubao_release_unavailable")
    assert.equal(f.reply(1).code, "doubao_release_unavailable")
  }
  unavailable()
  for (const raw of ["{", JSON.stringify({ v: 1, releaseId: "../outside" }), JSON.stringify({ v: 1, releaseId: "missing" })]) {
    fs.writeFileSync(pointer, raw)
    unavailable()
  }
  assert.equal(f.release("rollback", ["--to", "../outside"], 2).code, "doubao_release_invalid_argument")
})

test("AC-9: identical publication keeps the pointer; rollback without a target fails", (t) => {
  const f = fixture(t)
  f.commit("1.0.0")
  const first = f.release("publish", ["--skip-tests"])
  const second = f.release("publish", ["--skip-tests"])
  assert.equal(second.idempotent, true)
  assert.deepEqual(second.current, first.current)
  assert.equal(f.release("list").releases.length, 1)
  assert.equal(f.release("rollback", [], 1).code, "doubao_release_rollback_unavailable")
})
