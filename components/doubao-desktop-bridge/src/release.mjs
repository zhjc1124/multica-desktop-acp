// Immutable release snapshots and fixed launch shims. Production entrypoints
// live under <installHome>/bin and load one release chosen by current.json;
// the development tree can change freely without affecting a running install.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"

export const RELEASE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
export const SHIM_ENTRIES = ["doubao-acp.mjs", "doubao-harness.mjs", "doubaowork.mjs"]
const COMMIT_RE = /^[0-9a-f]{40}$/
const ALLOWED_PATHS = new Set(["package.json", "LICENSE", "NOTICE.md"])
const ALLOWED_DIRS = ["bin/", "src/", "skills/"]
const REQUIRED_PATHS = ["package.json", "bin/doubao-acp.mjs", "bin/doubao-harness.mjs", "bin/doubaowork.mjs"]

const releaseError = (code, message, exitCode = 1) => Object.assign(new Error(message), { code, exitCode })
const validId = (id) => typeof id === "string" && RELEASE_ID_RE.test(id) && !id.includes("..")
const nowISO = () => new Date().toISOString()

export function resolveInstallHome({ home, env = process.env, platform = process.platform, homedir = os.homedir() } = {}) {
  if (home) return path.resolve(home)
  if (env.DOUBAO_ACP_HOME) return path.resolve(env.DOUBAO_ACP_HOME)
  if (platform === "win32") return path.join(env.LOCALAPPDATA || path.win32.join(homedir, "AppData", "Local"), "doubao-acp")
  if (platform === "darwin") return path.join(homedir, "Library", "Application Support", "doubao-acp")
  return path.join(env.XDG_DATA_HOME || path.join(homedir, ".local", "share"), "doubao-acp")
}

export function readReleaseMeta(repoRoot) {
  let raw
  try { raw = fs.readFileSync(path.join(repoRoot, ".release.json"), "utf8") } catch { return null }
  let data
  try { data = JSON.parse(raw) } catch { return null }
  if (!data || typeof data !== "object" || data.v !== 1 || !validId(data.releaseId) || !COMMIT_RE.test(data.commit) || typeof data.version !== "string") return null
  return { v: 1, releaseId: data.releaseId, commit: data.commit, version: data.version, ref: data.ref, deployedAt: data.deployedAt }
}

function currentPath(installHome) { return path.join(installHome, "current.json") }
function releasesDir(installHome) { return path.join(installHome, "releases") }
function entryPathsOf(installHome) {
  return {
    acp: path.join(installHome, "bin", "doubao-acp.mjs"),
    harness: path.join(installHome, "bin", "doubao-harness.mjs"),
    cli: path.join(installHome, "bin", "doubaowork.mjs"),
  }
}

export function readCurrentRelease(installHome) {
  let raw
  try { raw = fs.readFileSync(currentPath(installHome), "utf8") } catch { return null }
  let current
  try { current = JSON.parse(raw) } catch { return null }
  if (!current || typeof current !== "object" || current.v !== 1 || !validId(current.releaseId)) return null
  const entryDir = path.join(releasesDir(installHome), current.releaseId, "bin")
  if (!SHIM_ENTRIES.every((name) => fs.existsSync(path.join(entryDir, name)))) return null
  return { current, entryDir }
}

function writeCurrent(installHome, current) {
  fs.mkdirSync(installHome, { recursive: true })
  const target = currentPath(installHome)
  const tmp = `${target}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(current, null, 2) + "\n", "utf8")
  fs.renameSync(tmp, target)
}

export function renderShim(entryName) {
  const harnessFailure = entryName === "doubao-harness.mjs"
    ? `process.stdout.write(JSON.stringify({ ok: false, code: "doubao_release_unavailable", message }) + "\\n")\n  `
    : ""
  return `#!/usr/bin/env node
// Fixed launcher: read the active release once, then load its immutable entry.
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const entryName = ${JSON.stringify(entryName)}
const installHome = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const fail = (message) => {
  ${harnessFailure}process.stderr.write("[doubao-acp] " + message + "\\n")
  process.exit(1)
}
let raw
try { raw = fs.readFileSync(path.join(installHome, "current.json"), "utf8") } catch (cause) {
  fail("发布版本不可用：无法读取 current.json（" + cause.message + "）")
}
let current
try { current = JSON.parse(raw) } catch { fail("发布版本不可用：current.json 格式损坏") }
const releaseId = current && current.releaseId
if (!current || current.v !== 1 || typeof releaseId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(releaseId) || releaseId.includes("..")) {
  fail("发布版本不可用：current.json 内容无效")
}
const binDir = path.join(installHome, "releases", releaseId, "bin")
const target = path.resolve(binDir, entryName)
if (path.dirname(target) !== path.resolve(binDir) || !fs.existsSync(target)) {
  fail("发布版本不可用：找不到发布入口 " + releaseId + "/" + entryName)
}
await import(pathToFileURL(target).href)
`
}

export function writeShims(installHome) {
  const binDir = path.join(installHome, "bin")
  fs.mkdirSync(binDir, { recursive: true })
  const paths = []
  for (const entry of SHIM_ENTRIES) {
    const target = path.join(binDir, entry)
    const tmp = `${target}.${process.pid}.tmp`
    fs.writeFileSync(tmp, renderShim(entry), "utf8")
    fs.renameSync(tmp, target)
    paths.push(target)
  }
  return paths
}

function gitBuffer(repoDir, args, input) {
  return spawnSync("git", ["-C", repoDir, ...args], {
    input,
    maxBuffer: 256 * 1024 * 1024,
    windowsHide: true,
  })
}

function gitText(repoDir, args) {
  const r = gitBuffer(repoDir, args)
  if (r.status !== 0) throw releaseError("doubao_release_failed", `git ${args.join(" ")} 失败：${String(r.stderr || "").trim()}`)
  return r.stdout.toString("utf8")
}

function resolveCommit(repoDir, ref = "HEAD") {
  const out = gitText(repoDir, ["rev-parse", "--verify", `${ref}^{commit}`]).trim()
  if (!COMMIT_RE.test(out)) throw releaseError("doubao_release_failed", `无法解析提交：${ref}`)
  return out
}

function safeVersion(raw) {
  const v = String(raw ?? "")
    .replace(/[^A-Za-z0-9._-]/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "")
  return /^[A-Za-z0-9]/.test(v) ? v : "0.0.0"
}

function versionFromTree(repoDir, commit) {
  const out = gitText(repoDir, ["cat-file", "-p", `${commit}:package.json`])
  let version
  try { version = JSON.parse(out)?.version } catch {}
  if (typeof version !== "string" || !version) throw releaseError("doubao_release_failed", "目标提交的 package.json 缺少 version")
  return version
}

const allowedFile = (filePath) => {
  if (!filePath || filePath.startsWith("/") || filePath.includes("\\") || /^[A-Za-z]:/.test(filePath)) return false
  if (filePath.split("/").includes("..")) return false
  return ALLOWED_PATHS.has(filePath) || ALLOWED_DIRS.some((dir) => filePath.startsWith(dir))
}

// Read the whitelisted files from a committed Git tree via ls-tree + cat-file,
// with no archive tools, symbolic links or working-tree reads.
function exportTree(repoDir, commit, dest) {
  const listing = gitBuffer(repoDir, ["ls-tree", "-r", "-z", commit])
  if (listing.status !== 0) throw releaseError("doubao_release_failed", `git ls-tree 失败：${String(listing.stderr || "").trim()}`)
  const entries = []
  for (const record of listing.stdout.toString("utf8").split("\0")) {
    if (!record) continue
    const tab = record.indexOf("\t")
    if (tab < 0) continue
    const [mode, type, sha] = record.slice(0, tab).split(" ")
    const filePath = record.slice(tab + 1)
    if (mode !== "100644" && mode !== "100755") {
      if (mode === "120000" && allowedFile(filePath)) throw releaseError("doubao_release_failed", `拒绝导出符号链接：${filePath}`)
      continue
    }
    if (type !== "blob" || !allowedFile(filePath)) continue
    entries.push({ mode, sha, filePath })
  }
  const names = new Set(entries.map((e) => e.filePath))
  for (const required of REQUIRED_PATHS) {
    if (!names.has(required)) throw releaseError("doubao_release_failed", `目标提交缺少必备文件：${required}`)
  }

  const input = Buffer.from(entries.map((e) => e.sha).join("\n") + "\n", "utf8")
  const batch = gitBuffer(repoDir, ["cat-file", "--batch"], input)
  if (batch.status !== 0) throw releaseError("doubao_release_failed", `git cat-file 失败：${String(batch.stderr || "").trim()}`)
  const buf = batch.stdout
  const blobs = new Map()
  let at = 0
  for (const entry of entries) {
    const nl = buf.indexOf(0x0a, at)
    if (nl < 0) throw releaseError("doubao_release_failed", "git cat-file 输出不完整")
    const header = buf.slice(at, nl).toString("utf8").split(" ")
    const size = Number(header[2])
    if (header[1] !== "blob" || !Number.isInteger(size) || size < 0) throw releaseError("doubao_release_failed", `git cat-file 响应异常：${header.join(" ")}`)
    const start = nl + 1
    blobs.set(entry.sha, buf.slice(start, start + size))
    at = start + size + 1 // trailing newline
  }
  const root = path.resolve(dest)
  for (const entry of entries) {
    const target = path.resolve(root, entry.filePath)
    if (path.dirname(target) !== path.resolve(root, path.dirname(entry.filePath)) || !target.startsWith(root + path.sep)) {
      throw releaseError("doubao_release_failed", `拒绝越界导出路径：${entry.filePath}`)
    }
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, blobs.get(entry.sha), { mode: entry.mode === "100755" ? 0o755 : 0o644 })
  }
}

function smokeCheck(staging, nodeExec) {
  for (const entry of SHIM_ENTRIES) {
    const file = path.join(staging, "bin", entry)
    const check = spawnSync(nodeExec, ["--check", file], { encoding: "utf8", windowsHide: true })
    if (check.status !== 0) throw releaseError("doubao_release_failed", `语法检查失败：${entry}：${(check.stderr || "").trim()}`)
  }
  const probe = spawnSync(nodeExec, [path.join(staging, "bin", "doubao-acp.mjs"), "--mode", "invalid"], { encoding: "utf8", windowsHide: true, timeout: 15000 })
  if (probe.status !== 2) throw releaseError("doubao_release_failed", `启动冒烟失败：期望退出码 2，实际 ${probe.status}：${(probe.stderr || "").trim()}`)
}

function releaseComplete(installHome, releaseId) {
  if (!validId(releaseId)) return null
  const dir = path.join(releasesDir(installHome), releaseId)
  const meta = readReleaseMeta(dir)
  if (!meta || meta.releaseId !== releaseId) return null
  if (!SHIM_ENTRIES.every((name) => fs.existsSync(path.join(dir, "bin", name)))) return null
  return meta
}

function readAllReleases(installHome) {
  const dir = releasesDir(installHome)
  let names
  try { names = fs.readdirSync(dir, { withFileTypes: true }) } catch { return [] }
  const out = []
  for (const item of names) {
    if (!item.isDirectory() || !validId(item.name)) continue
    const meta = readReleaseMeta(path.join(dir, item.name))
    if (meta) out.push(meta)
  }
  return out.sort((a, b) => String(b.deployedAt || "").localeCompare(String(a.deployedAt || "")) || b.releaseId.localeCompare(a.releaseId))
}

export function publishRelease({ repoDir, ref = "HEAD", home, allowDirty = false, skipTests = false, keep = 5, nodeExec = process.execPath } = {}) {
  const installHome = resolveInstallHome({ home })
  const targetRef = ref || "HEAD"
  if ((targetRef === "HEAD") && !allowDirty) {
    const status = gitText(repoDir, ["status", "--porcelain"])
    if (status.trim()) throw releaseError("doubao_release_dirty_worktree", "工作树存在未提交修改，请先提交或显式传入 --allow-dirty / 非 HEAD --ref", 2)
  }
  const commit = resolveCommit(repoDir, targetRef)
  if (!skipTests) {
    const head = resolveCommit(repoDir, "HEAD")
    if (commit === head) {
      const tests = spawnSync(nodeExec, ["--test", "test/*.test.mjs"], { cwd: repoDir, encoding: "utf8", windowsHide: true })
      if (tests.status !== 0) throw releaseError("doubao_release_failed", `发布前测试失败：${(tests.stdout || "") + (tests.stderr || "")}`)
    }
  }
  const version = versionFromTree(repoDir, commit)
  const releaseId = `${safeVersion(version)}-${commit.slice(0, 7)}`
  if (!validId(releaseId)) throw releaseError("doubao_release_failed", `无效版本标识：${releaseId}`)

  const releaseDir = path.join(releasesDir(installHome), releaseId)
  const existing = releaseComplete(installHome, releaseId)
  if (fs.existsSync(releaseDir) && !existing) throw releaseError("doubao_release_conflict", `版本目录 ${releaseId} 已损坏或元数据不匹配`)
  if (existing && existing.commit !== commit) throw releaseError("doubao_release_conflict", `版本目录 ${releaseId} 归属不同提交，拒绝覆盖`)

  if (!existing) {
    fs.mkdirSync(releasesDir(installHome), { recursive: true })
    const staging = path.join(installHome, `.staging-${process.pid}-${Date.now()}`)
    try {
      fs.mkdirSync(staging, { recursive: true })
      exportTree(repoDir, commit, staging)
      fs.writeFileSync(path.join(staging, ".release.json"), JSON.stringify({
        v: 1, releaseId, commit, version, ref: targetRef, deployedAt: nowISO(),
      }, null, 2) + "\n", "utf8")
      smokeCheck(staging, nodeExec)
      fs.renameSync(staging, releaseDir)
    } finally {
      if (fs.existsSync(staging)) fs.rmSync(staging, { recursive: true, force: true })
    }
  }

  const shims = writeShims(installHome)
  const old = readCurrentRelease(installHome)?.current ?? null
  const idempotent = old?.releaseId === releaseId
  const next = idempotent
    ? { ...old }
    : { v: 1, releaseId, commit, version, ref: targetRef, previous: old?.releaseId ?? null, deployedAt: nowISO() }
  if (!idempotent) writeCurrent(installHome, next)
  const pruned = pruneReleases({ installHome, keep }).removed
  return { ok: true, installHome, releaseId, commit, version, ref: targetRef, idempotent, current: next, previous: next.previous ?? null, shims, pruned }
}

export function getReleaseStatus({ home } = {}) {
  const installHome = resolveInstallHome({ home })
  const entryPaths = entryPathsOf(installHome)
  const releases = readAllReleases(installHome)
  const found = readCurrentRelease(installHome)
  if (!found) {
    return { ok: false, code: "doubao_release_unavailable", message: "发布版本不可用：current.json 缺失、损坏或目标版本不完整", installHome, current: null, previous: null, entryPaths, releases }
  }
  return { ok: true, installHome, current: found.current, previous: found.current.previous ?? null, entryPaths, releases }
}

export function rollbackRelease({ home, to } = {}) {
  const installHome = resolveInstallHome({ home })
  if (to !== undefined && !validId(to)) throw releaseError("doubao_release_invalid_argument", "Invalid argument: --to must be a valid releaseId", 2)
  const old = readCurrentRelease(installHome)?.current ?? null
  const explicit = to !== undefined
  if (explicit && to === old?.releaseId) {
    return { ok: true, installHome, changed: false, from: old.releaseId, to, current: old, previous: old.previous ?? null }
  }
  const targetId = explicit ? to : old?.previous
  const meta = releaseComplete(installHome, targetId)
  if (!targetId || !meta) throw releaseError("doubao_release_rollback_unavailable", "没有可用的回滚版本")
  if (!SHIM_ENTRIES.every((name) => fs.existsSync(path.join(installHome, "bin", name)))) writeShims(installHome)
  const next = {
    v: 1,
    releaseId: targetId,
    commit: meta.commit,
    version: meta.version,
    ref: meta.ref,
    previous: explicit ? (old?.releaseId ?? null) : old.releaseId,
    deployedAt: nowISO(),
  }
  writeCurrent(installHome, next)
  return { ok: true, installHome, changed: true, from: old?.releaseId ?? null, to: targetId, current: next, previous: next.previous ?? null }
}

export function listReleases({ home } = {}) {
  const installHome = resolveInstallHome({ home })
  const found = readCurrentRelease(installHome)
  const currentReleaseId = found?.current.releaseId ?? null
  const previousReleaseId = found?.current.previous ?? null
  const releases = readAllReleases(installHome).map((meta) => ({
    releaseId: meta.releaseId,
    commit: meta.commit,
    version: meta.version,
    ref: meta.ref,
    deployedAt: meta.deployedAt,
    isCurrent: meta.releaseId === currentReleaseId,
    isPrevious: meta.releaseId === previousReleaseId,
  }))
  return { ok: true, installHome, currentReleaseId, previousReleaseId, releases }
}

export function pruneReleases({ home, installHome: explicitHome, keep = 5 } = {}) {
  if (!Number.isInteger(keep) || keep < 1) throw releaseError("doubao_release_invalid_argument", "Invalid argument: --keep must be a positive integer", 2)
  const installHome = explicitHome || resolveInstallHome({ home })
  const dir = releasesDir(installHome)
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return { ok: true, installHome, keep, kept: [], removed: [] } }
  const installed = entries.filter((e) => e.isDirectory() && validId(e.name)).map((e) => e.name)
  const current = readCurrentRelease(installHome)?.current
  const protectedIds = new Set([current?.releaseId, current?.previous].filter(Boolean))
  const ordered = readAllReleases(installHome).map((m) => m.releaseId)
  for (const id of installed) if (!ordered.includes(id)) ordered.push(id)
  const kept = ordered.filter((id, i) => i < keep || protectedIds.has(id))
  const removed = ordered.filter((id) => !kept.includes(id))
  for (const id of removed) fs.rmSync(path.join(dir, id), { recursive: true, force: true })
  return { ok: true, installHome, keep, kept, removed }
}

export function installCmdWrapper({ home, cmdDir, nodeExec = process.execPath, extraArgs = ["--permit", "full"], dryRun = false } = {}) {
  const installHome = resolveInstallHome({ home })
  const dir = cmdDir || path.join(os.homedir(), ".local", "bin")
  const targetEntry = path.join(installHome, "bin", "doubao-acp.mjs")
  const cmdPath = path.join(dir, "doubao-acp.cmd")
  const shimExists = fs.existsSync(targetEntry)
  const args = extraArgs.length ? " " + extraArgs.join(" ") : ""
  const content = `@echo off\r\n"${nodeExec}" "${targetEntry}"${args} %*\r\n`
  if (!dryRun) {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(cmdPath, content, "utf8")
  }
  return { ok: true, cmdPath, targetEntry, shimExists, dryRun, written: !dryRun, content }
}
