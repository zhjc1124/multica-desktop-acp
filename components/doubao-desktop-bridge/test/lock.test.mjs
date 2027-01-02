import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { makeLock, makeWorkLock, makePoolLock } from "../src/lock.mjs"

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "lock-test-"))

test("acquire/release 创建并删除锁文件", async () => {
  const dir = tmpDir()
  const lock = makeLock(dir)
  await lock.acquire()
  assert.ok(fs.existsSync(path.join(dir, "run.lock")))
  assert.equal(lock.held, true)
  lock.release()
  assert.ok(!fs.existsSync(path.join(dir, "run.lock")))
  assert.equal(lock.held, false)
})

test("锁内容带 PID，release 前校验归属（不删别人的锁）", async () => {
  const dir = tmpDir()
  const file = path.join(dir, "run.lock")
  const lock = makeLock(dir)
  await lock.acquire()
  const own = JSON.parse(fs.readFileSync(file, "utf8"))
  assert.equal(own.pid, process.pid)
  // 模拟锁被别的进程接管：release 必须不动它的锁
  fs.writeFileSync(file, JSON.stringify({ pid: 4194304, at: Date.now() }))
  lock.release()
  const other = JSON.parse(fs.readFileSync(file, "utf8"))
  assert.equal(other.pid, 4194304)
  fs.unlinkSync(file)
})

test("同进程第二个锁对象会排队等待，不误抢活锁", async () => {
  const dir = tmpDir()
  const a = makeLock(dir)
  const b = makeLock(dir)
  await a.acquire()
  let got = false
  const p = b.acquire({ pollMs: 10 }).then(() => {
    got = true
  })
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(got, false, "b 不应在 a 持有期间拿到锁")
  a.release()
  await p
  assert.equal(got, true)
  b.release()
})

test("持有者挂死（心跳/mtime 停滞超过阈值）→ 锁可被抢占", async () => {
  const dir = tmpDir()
  const file = path.join(dir, "run.lock")
  // 用本进程 PID + 停滞 6 分钟的 mtime 模拟"活着但挂死"的持有者
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, at: 0 }))
  const old = new Date(Date.now() - 6 * 60 * 1000)
  fs.utimesSync(file, old, old)
  const lock = makeLock(dir)
  await lock.acquire({ pollMs: 10 })
  lock.release()
  assert.ok(!fs.existsSync(file))
})

test("无心跳的旧格式锁（裸 PID，进程已死）→ 立即可抢", async () => {
  // 注入 kill 探测：PID 4000000 判死（真实机器上 PID 会被复用，不能靠探测真 PID）
  const dir = tmpDir()
  fs.writeFileSync(path.join(dir, "run.lock"), "4000000") // 死 PID 的旧格式
  const lock = makeLock(dir, "run.lock", {
    kill: (pid) => {
      if (pid === 4000000) throw Object.assign(new Error("no such process"), { code: "ESRCH" })
      process.kill(pid, 0)
    },
  })
  await lock.acquire({ pollMs: 10 })
  lock.release()
})

// --- 作用域锁：不同工作互不阻塞，同一工作互斥 ---

test("makeWorkLock: two works hold different files and run at once; one work is held by one process at a time", async (t) => {
  const dir = tmpDir()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const a = makeWorkLock(dir, "cloud|A"), b = makeWorkLock(dir, "cloud|B"), a2 = makeWorkLock(dir, "cloud|A")
  await a.acquire({ timeoutMs: 1000, pollMs: 5 })
  await b.acquire({ timeoutMs: 1000, pollMs: 5 })
  const files = fs.readdirSync(path.join(dir, "locks"))
  assert.equal(files.length, 2)
  assert.ok(files.every((name) => /^work-[0-9a-f]{64}\.lock$/.test(name)))
  let acquired = false
  const second = a2.acquire({ timeoutMs: 1000, pollMs: 5 }).then(() => { acquired = true })
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(acquired, false, "the same work waits for the first holder")
  a.release(); b.release()
  await second
  assert.equal(fs.readdirSync(path.join(dir, "locks")).length, 1)
  a2.release()
  assert.equal(fs.readdirSync(path.join(dir, "locks")).length, 0)
})

test("makePoolLock guards <dataDir>/pool.lock", async (t) => {
  const dir = tmpDir()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const lock = makePoolLock(dir)
  await lock.acquire()
  assert.ok(fs.existsSync(path.join(dir, "pool.lock")))
  lock.release()
  assert.equal(fs.existsSync(path.join(dir, "pool.lock")), false)
})

test("makeLock creates missing directory, uses token against same-PID ABA, and treats EPERM as alive", async (t) => {
  const base = tmpDir()
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const nested = path.join(base, "missing", "dir")
  const lockA = makeLock(nested)
  const lockB = makeLock(nested)
  await lockA.acquire({ pollMs: 5 })
  const file = path.join(nested, "run.lock")
  const rawA = JSON.parse(fs.readFileSync(file, "utf8"))
  assert.ok(typeof rawA.token === "string" && rawA.token.length > 0)
  // Simulate stale takeover by another lock instance in the same PID.
  const old = new Date(Date.now() - 6 * 60 * 1000)
  fs.utimesSync(file, old, old)
  await lockB.acquire({ pollMs: 5 })
  const rawB = JSON.parse(fs.readFileSync(file, "utf8"))
  assert.notEqual(rawB.token, rawA.token)
  // Releasing stale lockA must NOT delete lockB's active file.
  lockA.release()
  assert.equal(fs.existsSync(file), true)
  lockB.release()
  assert.equal(fs.existsSync(file), false)

  // EPERM from kill(pid, 0) means the process is alive, not dead.
  fs.writeFileSync(file, JSON.stringify({ pid: 4000001, at: Date.now() }))
  const lockC = makeLock(nested, "run.lock", {
    kill: () => { throw Object.assign(new Error("permission denied"), { code: "EPERM" }) },
  })
  await assert.rejects(() => lockC.acquire({ timeoutMs: 80, pollMs: 10 }), /等待锁超过/)
  fs.unlinkSync(file)
})
