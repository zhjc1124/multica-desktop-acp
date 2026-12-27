import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { readVerifiedFile, readBoundedFd } from "../src/verified-file.mjs"

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verified-file-"))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

test("path escape, symlink escape and directory sources are denied", (t) => {
  const dir = tempDir(t)
  const other = tempDir(t)
  const external = path.join(other, "body.md")
  fs.writeFileSync(external, "secret")
  for (const file of [path.relative(dir, external), external, dir]) {
    assert.throws(() => readVerifiedFile(file, { cwd: dir, maxBytes: 100 }), { code: "doubao_handoff_path_denied" })
  }
  const alias = path.join(dir, "alias")
  fs.symlinkSync(external, alias)
  assert.throws(() => readVerifiedFile(alias, { cwd: dir, maxBytes: 100 }), { code: "doubao_handoff_path_denied" })
})

test("bounded read stops at max+1 even if a file grows after stat", (t) => {
  const dir = tempDir(t)
  const file = path.join(dir, "body.md")
  fs.writeFileSync(file, "1234")
  const fsImpl = Object.create(fs)
  fsImpl.readSync = (...args) => fs.readSync(...args)
  let grew = false
  fsImpl.readSync = (...args) => {
    if (!grew) { fs.appendFileSync(file, "56789"); grew = true }
    return fs.readSync(...args)
  }
  assert.throws(() => readVerifiedFile(file, { allowedRoots: [dir], maxBytes: 5, fsImpl }), { code: "doubao_handoff_too_large" })
  const fd = fs.openSync(file, "r")
  try { assert.throws(() => readBoundedFd(fd, 5), { code: "doubao_handoff_too_large" }) } finally { fs.closeSync(fd) }
})

test("source path replacement between precheck and open fails closed", (t) => {
  const dir = tempDir(t)
  const file = path.join(dir, "body.md")
  const replaced = path.join(dir, "old.md")
  fs.writeFileSync(file, "original")
  const fsImpl = Object.create(fs)
  fsImpl.openSync = (...args) => {
    fs.renameSync(file, replaced)
    fs.writeFileSync(file, "attacker")
    return fs.openSync(...args)
  }
  assert.throws(() => readVerifiedFile(file, { allowedRoots: [dir], maxBytes: 100, fsImpl }), { code: "doubao_handoff_file_changed" })
})
