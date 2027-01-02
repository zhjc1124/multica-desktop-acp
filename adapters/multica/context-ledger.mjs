// context-ledger records, per scope, what a reused desktop conversation has
// already been sent: the conversation it belongs to and the content hashes of
// every section, comment, skill and document delivered into it. A later turn
// reads the ledger to send only what is new.
//
// The ledger is a cache, never a source of truth: a missing, unreadable,
// broken or foreign file is an empty ledger, and a write that fails leaves the
// previous file exactly as it was. Nothing here starts or drives anything; it
// only reads and writes files under one directory.

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createHash, randomUUID } from "node:crypto"

// LEDGER_VERSION is the schema version written and accepted. A file of any
// other version is treated as no ledger at all.
export const LEDGER_VERSION = 1

// LEDGER_DIR_ENV overrides where ledgers are kept.
export const LEDGER_DIR_ENV = "DESKTOP_ACP_CONTEXT_LEDGER_DIR"

const isPlainObject = (value) => !!value && typeof value === "object" && !Array.isArray(value)

const validScopeKey = (scopeKey) => typeof scopeKey === "string" && scopeKey.length > 0

// ledgerFileName is the file one scope's ledger lives in: the scope's SHA-256,
// so no scope key ever reaches the filesystem as a path. scopeKey must be a
// non-empty string; load, commit and reset check that before calling it.
export function ledgerFileName(scopeKey) {
  return `${createHash("sha256").update(scopeKey).digest("hex")}.json`
}

// resolveLedgerDir picks the directory ledgers live in: the given dir, else
// the environment override, else %LOCALAPPDATA%/multica-desktop-acp/context-ledger,
// else the same folder under the home directory.
export function resolveLedgerDir({ dir, env = process.env, homeDir = os.homedir() } = {}) {
  if (typeof dir === "string" && dir) return path.resolve(dir)
  const override = env?.[LEDGER_DIR_ENV]
  if (typeof override === "string" && override) return path.resolve(override)
  const base = typeof env?.LOCALAPPDATA === "string" && env.LOCALAPPDATA ? env.LOCALAPPDATA : homeDir
  return path.join(base, "multica-desktop-acp", "context-ledger")
}

// hashMap keeps only the entries that name a piece of content by a non-empty
// string key and a non-empty string hash; anything else is dropped, so an
// unusable entry reads as "not sent yet" instead of as a match.
function hashMap(value) {
  const out = {}
  if (!isPlainObject(value)) return out
  for (const [key, hash] of Object.entries(value)) {
    if (key && typeof hash === "string" && hash) out[key] = hash
  }
  return out
}

// gitSnapshot is { repoDir, fingerprint } or null; a half-formed snapshot is
// null, which makes the next turn send the snapshot again.
function gitSnapshot(value) {
  if (!isPlainObject(value)) return null
  const { repoDir, fingerprint } = value
  if (typeof repoDir !== "string" || !repoDir) return null
  if (typeof fingerprint !== "string" || !fingerprint) return null
  return { repoDir, fingerprint }
}

const deltaTurns = (value) => (Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0)

const contextUsage = (value) => (Number.isFinite(value) && value >= 0 ? value : undefined)

const updatedAt = (value) => (Number.isFinite(value) ? value : 0)

const optionalString = (value) => (typeof value === "string" && value ? value : "")

// createContextLedger returns { dir, load(scopeKey), commit(scopeKey, record),
// reset(scopeKey), forceFull(scopeKey), markForceFull(scopeKey, reason),
// clearForceFull(scopeKey) } for one directory.
//
//   load(scopeKey)   -> the stored record, or null when there is none, it
//                       cannot be read, it is not valid JSON, or it is not a
//                       record of this version. Never throws.
//   commit(scopeKey, record) -> the record as stored (with v and updatedAt
//                       filled in). Writes a temporary file next to the ledger
//                       and renames it over the ledger, so a reader sees either
//                       the previous ledger or the new one, never a part of
//                       either. Throws without touching the previous ledger
//                       when the write fails, when scopeKey is not a non-empty
//                       string, or when record names no driver or conversation:
//                       a ledger is only ever written for a turn that ran in a
//                       known conversation.
//   reset(scopeKey)  -> true when a ledger was removed, false when there was
//                       none. Throws when the file exists but cannot be removed.
//                       Also removes the scope's force-full mark.
//
// A force-full mark says the scope's ledger must not be trusted for a delta
// turn until a commit succeeds again, and why. It lives in its own file next
// to the ledger, so the ledger itself stays byte for byte as it was, and is
// written the same atomic way. It survives a harness restart.
//
//   forceFull(scopeKey)        -> the mark's reason, or "" when there is none
//                                 or it cannot be read. Never throws.
//   markForceFull(scopeKey, reason) -> writes the mark. Throws when the write
//                                 fails or the reason is empty.
//   clearForceFull(scopeKey)   -> true when a mark was removed, false when
//                                 there was none. Throws when it exists but
//                                 cannot be removed.
//
// fsImpl defaults to node:fs and must provide mkdirSync, readFileSync,
// writeFileSync, renameSync and unlinkSync. nowImpl supplies updatedAt.
export function createContextLedger({ dir, env = process.env, fsImpl = fs, nowImpl = () => Date.now() } = {}) {
  const ledgerDir = resolveLedgerDir({ dir, env })
  const fileOf = (scopeKey) => path.join(ledgerDir, ledgerFileName(scopeKey))
  const forceFullFileOf = (scopeKey) => path.join(ledgerDir, `${createHash("sha256").update(scopeKey).digest("hex")}.force-full.json`)

  const retryWin32 = (fn) => {
    const canRetry = fsImpl === fs && process.platform === "win32"
    for (let attempt = 0; ; attempt++) {
      try {
        return fn()
      } catch (error) {
        const transient = error?.code === "EPERM" || error?.code === "EBUSY" || error?.code === "EACCES"
        if (!canRetry || !transient || attempt >= 3) throw error
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 * (attempt + 1))
      }
    }
  }

  // writeAtomic writes JSON to a temporary file next to the target and renames
  // it over the target; a failure leaves the target as it was.
  const writeAtomic = (file, value) => {
    const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
    try {
      fsImpl.mkdirSync(ledgerDir, { recursive: true, mode: 0o700 })
      fsImpl.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 })
      retryWin32(() => fsImpl.renameSync(tmp, file))
    } catch (error) {
      try { fsImpl.unlinkSync(tmp) } catch {}
      throw error
    }
  }
  const removeIfExists = (file) => {
    try {
      retryWin32(() => fsImpl.unlinkSync(file))
      return true
    } catch (error) {
      if (error?.code === "ENOENT") return false
      throw error
    }
  }

  return {
    dir: ledgerDir,

    forceFull(scopeKey) {
      if (!validScopeKey(scopeKey)) return ""
      let raw
      try { raw = fsImpl.readFileSync(forceFullFileOf(scopeKey), "utf8") } catch { return "" }
      let data
      try { data = JSON.parse(raw) } catch { return "" }
      if (!isPlainObject(data) || data.v !== LEDGER_VERSION) return ""
      return optionalString(data.reason).trim()
    },

    markForceFull(scopeKey, reason) {
      if (!validScopeKey(scopeKey)) throw new TypeError("context ledger: scopeKey must be a non-empty string")
      const why = optionalString(reason).trim()
      if (!why) throw new TypeError("context ledger: force-full reason is required")
      writeAtomic(forceFullFileOf(scopeKey), { v: LEDGER_VERSION, reason: why, markedAt: nowImpl() })
    },

    clearForceFull(scopeKey) {
      if (!validScopeKey(scopeKey)) return false
      return removeIfExists(forceFullFileOf(scopeKey))
    },

    load(scopeKey) {
      if (!validScopeKey(scopeKey)) return null
      let raw
      try { raw = fsImpl.readFileSync(fileOf(scopeKey), "utf8") } catch { return null }
      let data
      try { data = JSON.parse(raw) } catch { return null }
      if (!isPlainObject(data) || data.v !== LEDGER_VERSION) return null
      const driver = optionalString(data.driver)
      const conversationId = optionalString(data.conversationId)
      if (!driver || !conversationId) return null
      const usage = contextUsage(data.lastContextUsage)
      return {
        v: LEDGER_VERSION,
        driver,
        conversationId,
        ...(optionalString(data.conversationMapFile) ? { conversationMapFile: data.conversationMapFile } : {}),
        sections: hashMap(data.sections),
        comments: hashMap(data.comments),
        skills: hashMap(data.skills),
        docs: hashMap(data.docs),
        gitSnapshot: gitSnapshot(data.gitSnapshot),
        deltaTurns: deltaTurns(data.deltaTurns),
        ...(usage !== undefined ? { lastContextUsage: usage } : {}),
        updatedAt: updatedAt(data.updatedAt),
      }
    },

    commit(scopeKey, record) {
      if (!validScopeKey(scopeKey)) throw new TypeError("context ledger: scopeKey must be a non-empty string")
      if (!isPlainObject(record)) throw new TypeError("context ledger: record must be an object")
      const driver = optionalString(record.driver).trim()
      const conversationId = optionalString(record.conversationId).trim()
      if (!driver) throw new TypeError("context ledger: record.driver is required")
      if (!conversationId) throw new TypeError("context ledger: record.conversationId is required")
      const usage = contextUsage(record.lastContextUsage)
      const stored = {
        v: LEDGER_VERSION,
        driver,
        conversationId,
        ...(optionalString(record.conversationMapFile) ? { conversationMapFile: record.conversationMapFile } : {}),
        sections: hashMap(record.sections),
        comments: hashMap(record.comments),
        skills: hashMap(record.skills),
        docs: hashMap(record.docs),
        gitSnapshot: gitSnapshot(record.gitSnapshot),
        deltaTurns: deltaTurns(record.deltaTurns),
        ...(usage !== undefined ? { lastContextUsage: usage } : {}),
        updatedAt: nowImpl(),
      }
      const file = fileOf(scopeKey)
      writeAtomic(file, stored)
      return stored
    },

    reset(scopeKey) {
      if (!validScopeKey(scopeKey)) return false
      const removed = removeIfExists(fileOf(scopeKey))
      removeIfExists(forceFullFileOf(scopeKey))
      return removed
    },
  }
}
