import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createHash } from "node:crypto"
import {
  LEDGER_DIR_ENV,
  LEDGER_VERSION,
  createContextLedger,
  ledgerFileName,
  resolveLedgerDir,
} from "../adapters/multica/context-ledger.mjs"

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "context-ledger-test-"))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

const baseRecord = (over = {}) => ({
  driver: "doubao",
  conversationId: "C1",
  sections: { role: "h-role", project: "h-project" },
  comments: { "c-1": "h-c1" },
  skills: { "repo-and-delivery": "h-skill" },
  docs: { "doc-1": "h-doc" },
  gitSnapshot: { repoDir: "C:\\repo", fingerprint: "fp-1" },
  deltaTurns: 3,
  ...over,
})

// recordingFs passes every call through to the real filesystem and remembers
// it; overrides replace single methods to make a write fail.
function recordingFs(overrides = {}) {
  const calls = []
  const impl = {
    mkdirSync: (...args) => { calls.push(["mkdirSync", ...args]); return fs.mkdirSync(...args) },
    readFileSync: (...args) => { calls.push(["readFileSync", ...args]); return fs.readFileSync(...args) },
    writeFileSync: (...args) => { calls.push(["writeFileSync", ...args]); return fs.writeFileSync(...args) },
    renameSync: (...args) => { calls.push(["renameSync", ...args]); return fs.renameSync(...args) },
    unlinkSync: (...args) => { calls.push(["unlinkSync", ...args]); return fs.unlinkSync(...args) },
    ...overrides,
  }
  return { impl, calls }
}

const failWith = (code) => () => {
  const error = new Error(`injected ${code}`)
  error.code = code
  throw error
}

const ledgerFiles = (dir) => fs.readdirSync(dir).sort()

test("a ledger file is named by the scope's SHA-256, never by the scope itself", () => {
  assert.equal(
    ledgerFileName("agent:issue:1"),
    `${createHash("sha256").update("agent:issue:1").digest("hex")}.json`,
  )
  assert.match(ledgerFileName("a/b\\c:d"), /^[0-9a-f]{64}\.json$/)
  assert.notEqual(ledgerFileName("scope-a"), ledgerFileName("scope-b"))
})

test("resolveLedgerDir prefers the given dir, then the env override, then LOCALAPPDATA, then the home directory", (t) => {
  assert.equal(resolveLedgerDir({ dir: "C:\\ledgers" }), path.resolve("C:\\ledgers"))
  assert.equal(resolveLedgerDir({ dir: "C:\\ledgers", env: { [LEDGER_DIR_ENV]: "D:\\other" } }), path.resolve("C:\\ledgers"))
  assert.equal(resolveLedgerDir({ env: { [LEDGER_DIR_ENV]: "D:\\other", LOCALAPPDATA: "C:\\Local" } }), path.resolve("D:\\other"))
  assert.equal(
    resolveLedgerDir({ env: { LOCALAPPDATA: "C:\\Local" } }),
    path.join("C:\\Local", "multica-desktop-acp", "context-ledger"),
  )
  assert.equal(
    resolveLedgerDir({ env: {}, homeDir: "C:\\Home" }),
    path.join("C:\\Home", "multica-desktop-acp", "context-ledger"),
  )
  assert.equal(
    resolveLedgerDir({ env: { LOCALAPPDATA: "" }, homeDir: "C:\\Home" }),
    path.join("C:\\Home", "multica-desktop-acp", "context-ledger"),
  )
  const dir = makeTempDir(t)
  assert.equal(createContextLedger({ dir }).dir, path.resolve(dir))
})

test("commit stores a full record and load returns it", (t) => {
  const dir = makeTempDir(t)
  const ledger = createContextLedger({ dir, nowImpl: () => 1735689600000 })
  const stored = ledger.commit("agent:issue:1", baseRecord({
    conversationMapFile: path.join(dir, "map"),
    lastContextUsage: 12345,
  }))
  assert.deepEqual(stored, {
    v: LEDGER_VERSION,
    driver: "doubao",
    conversationId: "C1",
    conversationMapFile: path.join(dir, "map"),
    sections: { role: "h-role", project: "h-project" },
    comments: { "c-1": "h-c1" },
    skills: { "repo-and-delivery": "h-skill" },
    docs: { "doc-1": "h-doc" },
    gitSnapshot: { repoDir: "C:\\repo", fingerprint: "fp-1" },
    deltaTurns: 3,
    lastContextUsage: 12345,
    updatedAt: 1735689600000,
  })
  assert.deepEqual(ledger.load("agent:issue:1"), stored)
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(dir, ledgerFileName("agent:issue:1")), "utf8")),
    stored,
  )
})

test("optional fields are written only when they are given", (t) => {
  const dir = makeTempDir(t)
  const ledger = createContextLedger({ dir, nowImpl: () => 1 })
  const stored = ledger.commit("s", baseRecord({ gitSnapshot: null, deltaTurns: 0 }))
  assert.equal("conversationMapFile" in stored, false)
  assert.equal("lastContextUsage" in stored, false)
  assert.equal(stored.gitSnapshot, null)
  assert.equal(stored.deltaTurns, 0)
  const loaded = ledger.load("s")
  assert.equal("conversationMapFile" in loaded, false)
  assert.equal("lastContextUsage" in loaded, false)
})

test("commit creates the ledger directory and keeps scopes apart", (t) => {
  const dir = path.join(makeTempDir(t), "nested", "context-ledger")
  const ledger = createContextLedger({ dir, nowImpl: () => 1 })
  ledger.commit("scope-a", baseRecord({ conversationId: "CA" }))
  ledger.commit("scope-b", baseRecord({ conversationId: "CB" }))
  assert.equal(ledger.load("scope-a").conversationId, "CA")
  assert.equal(ledger.load("scope-b").conversationId, "CB")
  assert.equal(ledgerFiles(dir).length, 2)
})

test("a missing ledger is no ledger", (t) => {
  const dir = makeTempDir(t)
  const ledger = createContextLedger({ dir })
  assert.equal(ledger.load("never-written"), null)
  assert.equal(ledger.load(""), null)
  assert.equal(ledger.load(undefined), null)
  assert.equal(ledger.load(null), null)
  assert.equal(ledger.load(42), null)
})

test("a broken ledger is no ledger and never throws", (t) => {
  const dir = makeTempDir(t)
  const file = path.join(dir, ledgerFileName("s"))
  const ledger = createContextLedger({ dir })
  const broken = [
    "{not json",
    "",
    "[]",
    '"a string"',
    "null",
    "42",
    "{}",
    JSON.stringify({ v: 2, driver: "doubao", conversationId: "C1" }),
    JSON.stringify({ v: LEDGER_VERSION, conversationId: "C1" }),
    JSON.stringify({ v: LEDGER_VERSION, driver: "doubao" }),
    JSON.stringify({ v: LEDGER_VERSION, driver: "doubao", conversationId: "" }),
  ]
  for (const raw of broken) {
    fs.writeFileSync(file, raw)
    assert.equal(ledger.load("s"), null, raw)
  }
})

test("an unreadable ledger is no ledger", (t) => {
  const dir = makeTempDir(t)
  const { impl } = recordingFs({ readFileSync: failWith("EACCES") })
  assert.equal(createContextLedger({ dir, fsImpl: impl }).load("s"), null)

  // A directory where the ledger file should be cannot be read either.
  const realDir = makeTempDir(t)
  fs.mkdirSync(path.join(realDir, ledgerFileName("s")))
  assert.equal(createContextLedger({ dir: realDir }).load("s"), null)
})

test("unusable entries are dropped instead of matching", (t) => {
  const dir = makeTempDir(t)
  const ledger = createContextLedger({ dir, nowImpl: () => 1 })
  const stored = ledger.commit("s", {
    driver: "gemini",
    conversationId: "C2",
    sections: { ok: "h1", bad: 5, "": "h2", nul: null },
    comments: null,
    skills: undefined,
    docs: { ok: "h3", empty: "" },
    gitSnapshot: { repoDir: "C:\\repo" },
    deltaTurns: -3,
    lastContextUsage: "many",
  })
  assert.deepEqual(stored.sections, { ok: "h1" })
  assert.deepEqual(stored.comments, {})
  assert.deepEqual(stored.skills, {})
  assert.deepEqual(stored.docs, { ok: "h3" })
  assert.equal(stored.gitSnapshot, null)
  assert.equal(stored.deltaTurns, 0)
  assert.equal("lastContextUsage" in stored, false)

  // The same junk in a file already on disk is dropped on the way in.
  const file = path.join(dir, ledgerFileName("s"))
  fs.writeFileSync(file, JSON.stringify({
    v: LEDGER_VERSION,
    driver: "gemini",
    conversationId: "C2",
    sections: { ok: "h1", bad: 5 },
    comments: [],
    skills: "nope",
    docs: { ok: "h3" },
    gitSnapshot: { repoDir: "C:\\repo", fingerprint: 7 },
    deltaTurns: "many",
    lastContextUsage: -1,
    updatedAt: "yesterday",
  }))
  assert.deepEqual(ledger.load("s"), {
    v: LEDGER_VERSION,
    driver: "gemini",
    conversationId: "C2",
    sections: { ok: "h1" },
    comments: {},
    skills: {},
    docs: { ok: "h3" },
    gitSnapshot: null,
    deltaTurns: 0,
    updatedAt: 0,
  })
})

test("commit writes a temporary file beside the ledger and renames it into place", (t) => {
  const dir = makeTempDir(t)
  const { impl, calls } = recordingFs()
  const ledger = createContextLedger({ dir, fsImpl: impl, nowImpl: () => 7 })
  const stored = ledger.commit("s", baseRecord())
  const finalFile = path.join(dir, ledgerFileName("s"))

  const writes = calls.filter(([method]) => method === "writeFileSync")
  assert.equal(writes.length, 1)
  const tmp = writes[0][1]
  assert.notEqual(tmp, finalFile)
  assert.equal(path.dirname(tmp), dir)
  assert.match(path.basename(tmp), /\.tmp$/)

  const renames = calls.filter(([method]) => method === "renameSync")
  assert.deepEqual(renames.map(([, from, to]) => [from, to]), [[tmp, finalFile]])

  assert.deepEqual(JSON.parse(fs.readFileSync(finalFile, "utf8")), stored)
  assert.deepEqual(ledgerFiles(dir), [path.basename(finalFile)])
})

test("a reader sees the previous ledger until the new one is renamed into place", (t) => {
  const dir = makeTempDir(t)
  const finalFile = path.join(dir, ledgerFileName("s"))
  const seenWhileWriting = []
  const { impl } = recordingFs({
    writeFileSync: (file, data, options) => {
      seenWhileWriting.push(fs.existsSync(finalFile) ? fs.readFileSync(finalFile, "utf8") : null)
      return fs.writeFileSync(file, data, options)
    },
  })
  const ledger = createContextLedger({ dir, fsImpl: impl, nowImpl: () => 1 })
  ledger.commit("s", baseRecord({ conversationId: "C1" }))
  const firstBytes = fs.readFileSync(finalFile, "utf8")
  ledger.commit("s", baseRecord({ conversationId: "C2" }))
  assert.deepEqual(seenWhileWriting, [null, firstBytes])
  assert.equal(JSON.parse(fs.readFileSync(finalFile, "utf8")).conversationId, "C2")
})

test("a failed write leaves the previous ledger byte-identical and no temporary file behind", (t) => {
  const dir = makeTempDir(t)
  const finalFile = path.join(dir, ledgerFileName("s"))
  const good = createContextLedger({ dir, nowImpl: () => 1 })
  good.commit("s", baseRecord({ conversationId: "C1", deltaTurns: 2 }))
  const before = fs.readFileSync(finalFile)

  for (const method of ["mkdirSync", "writeFileSync", "renameSync"]) {
    const { impl } = recordingFs({ [method]: failWith("EACCES") })
    const ledger = createContextLedger({ dir, fsImpl: impl, nowImpl: () => 2 })
    assert.throws(() => ledger.commit("s", baseRecord({ conversationId: "C2", deltaTurns: 9 })), /injected EACCES/)
    assert.deepEqual(fs.readFileSync(finalFile), before, method)
    assert.deepEqual(ledgerFiles(dir), [path.basename(finalFile)], method)
    assert.equal(good.load("s").conversationId, "C1", method)
    assert.equal(good.load("s").deltaTurns, 2, method)
  }
})

test("a failed first write leaves no ledger at all", (t) => {
  const dir = makeTempDir(t)
  const { impl } = recordingFs({ writeFileSync: failWith("ENOSPC") })
  const ledger = createContextLedger({ dir, fsImpl: impl })
  assert.throws(() => ledger.commit("s", baseRecord()), /injected ENOSPC/)
  assert.deepEqual(ledgerFiles(dir), [])
  assert.equal(ledger.load("s"), null)
})

test("commit refuses a record that names no driver or conversation", (t) => {
  const dir = makeTempDir(t)
  const ledger = createContextLedger({ dir })
  assert.throws(() => ledger.commit("s", baseRecord({ driver: "" })), TypeError)
  assert.throws(() => ledger.commit("s", baseRecord({ driver: "   " })), TypeError)
  assert.throws(() => ledger.commit("s", baseRecord({ conversationId: undefined })), TypeError)
  assert.throws(() => ledger.commit("s", baseRecord({ conversationId: "  " })), TypeError)
  assert.throws(() => ledger.commit("s", null), TypeError)
  assert.throws(() => ledger.commit("s", "record"), TypeError)
  assert.throws(() => ledger.commit("", baseRecord()), TypeError)
  assert.throws(() => ledger.commit(undefined, baseRecord()), TypeError)
  assert.deepEqual(ledgerFiles(dir), [])
  assert.equal(ledger.load("s"), null)
})

test("commit trims the driver and conversation it stores", (t) => {
  const dir = makeTempDir(t)
  const ledger = createContextLedger({ dir, nowImpl: () => 1 })
  const stored = ledger.commit("s", baseRecord({ driver: " doubao ", conversationId: " C9 " }))
  assert.equal(stored.driver, "doubao")
  assert.equal(stored.conversationId, "C9")
  assert.equal(ledger.load("s").conversationId, "C9")
})

test("reset removes a ledger once and reports whether there was one", (t) => {
  const dir = makeTempDir(t)
  const ledger = createContextLedger({ dir, nowImpl: () => 1 })
  ledger.commit("s", baseRecord())
  assert.equal(ledger.reset("s"), true)
  assert.equal(ledger.load("s"), null)
  assert.deepEqual(ledgerFiles(dir), [])
  assert.equal(ledger.reset("s"), false)
  assert.equal(ledger.reset(""), false)
  assert.equal(ledger.reset(undefined), false)
})

test("reset reports a ledger it could not remove instead of pretending it is gone", (t) => {
  const dir = makeTempDir(t)
  const { impl } = recordingFs({ unlinkSync: failWith("EACCES") })
  const ledger = createContextLedger({ dir, fsImpl: impl })
  assert.throws(() => ledger.reset("s"), /injected EACCES/)
})

test("a force-full mark is a file of its own, read by any ledger on the directory, and leaves the ledger byte-identical", (t) => {
  const dir = makeTempDir(t)
  const ledger = createContextLedger({ dir, nowImpl: () => 7 })
  const hash = createHash("sha256").update("s").digest("hex")
  ledger.commit("s", baseRecord())
  const before = fs.readFileSync(path.join(dir, `${hash}.json`), "utf8")
  assert.equal(ledger.forceFull("s"), "")
  assert.equal(ledger.clearForceFull("s"), false)

  ledger.markForceFull("s", " usage-drop ")
  assert.equal(fs.readFileSync(path.join(dir, `${hash}.force-full.json`), "utf8"), JSON.stringify({ v: 1, reason: "usage-drop", markedAt: 7 }))
  assert.equal(fs.readFileSync(path.join(dir, `${hash}.json`), "utf8"), before)
  assert.deepEqual(ledgerFiles(dir), [`${hash}.force-full.json`, `${hash}.json`].sort())
  // Another ledger on the same directory — a restarted harness — sees it.
  assert.equal(createContextLedger({ dir }).forceFull("s"), "usage-drop")
  assert.equal(ledger.forceFull("other"), "")
  assert.throws(() => ledger.markForceFull("s", ""), TypeError)
  assert.throws(() => ledger.markForceFull("", "usage-drop"), TypeError)

  assert.equal(ledger.clearForceFull("s"), true)
  assert.equal(ledger.forceFull("s"), "")
  assert.equal(ledger.clearForceFull("s"), false)
  assert.equal(fs.readFileSync(path.join(dir, `${hash}.json`), "utf8"), before)

  // A mark that is unreadable, broken or of another version is no mark.
  const mark = path.join(dir, `${hash}.force-full.json`)
  fs.writeFileSync(mark, "{not json", "utf8")
  assert.equal(ledger.forceFull("s"), "")
  fs.writeFileSync(mark, JSON.stringify({ v: 2, reason: "usage-drop" }), "utf8")
  assert.equal(ledger.forceFull("s"), "")
  fs.writeFileSync(mark, JSON.stringify({ v: 1 }), "utf8")
  assert.equal(ledger.forceFull("s"), "")
  fs.writeFileSync(mark, JSON.stringify({ v: 1, reason: "no-conversation-id" }), "utf8")
  assert.equal(ledger.forceFull("s"), "no-conversation-id")

  // reset removes the mark with the ledger; a mark without a ledger is
  // still a mark.
  ledger.reset("s")
  assert.deepEqual(ledgerFiles(dir), [])
  ledger.markForceFull("s", "usage-drop")
  assert.equal(ledger.reset("s"), false)
  assert.deepEqual(ledgerFiles(dir), [])

  // A failed write leaves no mark and no temporary file behind.
  const failing = makeTempDir(t)
  const failed = recordingFs({ renameSync: failWith("EACCES") })
  const broken = createContextLedger({ dir: failing, fsImpl: failed.impl })
  assert.throws(() => broken.markForceFull("s", "usage-drop"), /injected EACCES/)
  assert.deepEqual(ledgerFiles(failing), [])
})

test("load hands out a copy: changing it does not change the ledger", (t) => {
  const dir = makeTempDir(t)
  const ledger = createContextLedger({ dir, nowImpl: () => 1 })
  ledger.commit("s", baseRecord())
  const first = ledger.load("s")
  first.conversationId = "tampered"
  first.sections.role = "tampered"
  first.gitSnapshot.fingerprint = "tampered"
  const second = ledger.load("s")
  assert.equal(second.conversationId, "C1")
  assert.equal(second.sections.role, "h-role")
  assert.equal(second.gitSnapshot.fingerprint, "fp-1")
})

test("two scopes never share a file, and a later commit replaces the whole record", (t) => {
  const dir = makeTempDir(t)
  const ledger = createContextLedger({ dir, nowImpl: () => 1 })
  ledger.commit("scope-a", baseRecord({ conversationId: "CA", comments: { "c-1": "h1", "c-2": "h2" } }))
  ledger.commit("scope-b", baseRecord({ conversationId: "CB" }))
  ledger.commit("scope-a", baseRecord({ conversationId: "CA2", comments: { "c-3": "h3" } }))
  assert.deepEqual(ledger.load("scope-a").comments, { "c-3": "h3" })
  assert.equal(ledger.load("scope-a").conversationId, "CA2")
  assert.equal(ledger.load("scope-b").conversationId, "CB")
  assert.equal(ledgerFiles(dir).length, 2)
})

test("the ledger directory and every file it writes are created with owner-only permissions", (t) => {
  const dir = makeTempDir(t)
  const { impl, calls } = recordingFs()
  const ledger = createContextLedger({ dir, fsImpl: impl, nowImpl: () => 1 })
  ledger.commit("s", baseRecord())
  ledger.markForceFull("s", "usage-drop")

  const mkdirs = calls.filter(([method]) => method === "mkdirSync")
  assert.ok(mkdirs.length >= 2)
  for (const [, target, options] of mkdirs) {
    assert.equal(target, path.resolve(dir))
    assert.equal(options?.recursive, true)
    assert.equal(options?.mode, 0o700)
  }
  const writes = calls.filter(([method]) => method === "writeFileSync")
  assert.ok(writes.length >= 2)
  for (const [, , , options] of writes) {
    assert.equal(options?.mode, 0o600)
  }
})
