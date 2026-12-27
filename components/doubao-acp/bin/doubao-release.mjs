#!/usr/bin/env node
// Manage immutable production releases: publish | status | rollback | list |
// prune | install-cmd.
import path from "node:path"
import { fileURLToPath } from "node:url"
import { publishRelease, getReleaseStatus, rollbackRelease, listReleases, pruneReleases, installCmdWrapper } from "../src/release.mjs"

const repoDefault = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const usage = `用法: node bin/doubao-release.mjs <命令> [选项]

  publish [--repo <dir>] [--ref <git-ref>] [--home <dir>] [--allow-dirty]
          [--skip-tests] [--keep <N>] [--json]
  status [--home <dir>] [--json]
  rollback [--to <releaseId>] [--home <dir>] [--json]
  list [--home <dir>] [--json]
  prune [--keep <N>] [--home <dir>] [--json]
  install-cmd [--home <dir>] [--cmd-dir <dir>] [--dry-run] [--json]
`
const jsonMode = process.argv.includes("--json")
const fail = (code, message, exitCode = 2) => {
  if (jsonMode) process.stdout.write(JSON.stringify({ ok: false, code, message }) + "\n")
  else process.stderr.write(`${code}: ${message}\n`)
  process.exit(exitCode)
}

const VALUE_FLAGS = new Set(["--repo", "--ref", "--home", "--keep", "--to", "--cmd-dir"])
const opts = {}
const positional = []
const argv = process.argv.slice(2)
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (VALUE_FLAGS.has(a)) {
    const key = a.slice(2)
    const value = argv[++i]
    if (value === undefined || value.startsWith("--")) fail("doubao_release_invalid_argument", `Invalid argument: ${a} requires a value`)
    opts[key] = value
  } else if (a === "--allow-dirty") opts.allowDirty = true
  else if (a === "--skip-tests") opts.skipTests = true
  else if (a === "--dry-run") opts.dryRun = true
  else if (a === "--json") opts.json = true
  else if (a.startsWith("--")) fail("doubao_release_invalid_argument", `Invalid argument: ${a}`)
  else positional.push(a)
}
const cmd = positional[0] || "help"
let keep = 5
if (opts.keep !== undefined) {
  if (!/^\d+$/.test(opts.keep) || Number(opts.keep) < 1) fail("doubao_release_invalid_argument", "Invalid argument: --keep must be a positive integer")
  keep = Number(opts.keep)
}

let result
switch (cmd) {
  case "publish":
    try {
      result = publishRelease({
        repoDir: path.resolve(opts.repo || repoDefault),
        ref: opts.ref,
        home: opts.home,
        allowDirty: !!opts.allowDirty,
        skipTests: !!opts.skipTests,
        keep,
      })
    } catch (e) { fail(e.code || "doubao_release_failed", e.message, e.exitCode ?? 1) }
    break
  case "status":
    result = getReleaseStatus({ home: opts.home })
    break
  case "rollback":
    try { result = rollbackRelease({ home: opts.home, to: opts.to }) }
    catch (e) { fail(e.code || "doubao_release_failed", e.message, e.exitCode ?? 1) }
    break
  case "list":
    result = listReleases({ home: opts.home })
    break
  case "prune":
    try { result = pruneReleases({ home: opts.home, keep }) }
    catch (e) { fail(e.code || "doubao_release_failed", e.message, e.exitCode ?? 1) }
    break
  case "install-cmd":
    result = installCmdWrapper({ home: opts.home, cmdDir: opts["cmd-dir"], dryRun: !!opts.dryRun })
    break
  case "help":
    process.stdout.write(usage)
    process.exit(0)
  default:
    fail("doubao_release_invalid_argument", `未知命令：${cmd}`)
}
process.stdout.write(JSON.stringify(result, null, 2) + "\n")
if (result.ok === false) process.exitCode = 1
