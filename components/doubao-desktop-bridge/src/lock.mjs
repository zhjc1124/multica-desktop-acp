// 跨进程锁：豆包只有一个桌面窗口/输入区，两个 run 同时驱动会互相踩
// （实测：抢同一个「项目」下拉，双双失败）。Multica 的并发上限是按智能体的，
// 不跨智能体——所以这里用数据目录里的锁文件做全局互斥：
//   - 第二个进程会排队等待（可超时）
//   - 崩溃残留的锁会被自动清理：进程死→立即可抢；持有者挂死（心跳停了）
//     超过 STALE_MS 或锁文件超过 MAX_AGE_MS → 可抢
//   - 锁内容是 {pid, at}：release 前校验仍是自己的锁，避免删掉别人的锁（ABA）
//   - acquire 期间每 HEARTBEAT_MS 刷新一次 mtime 作为心跳
import fs from "node:fs"
import { createHash, randomUUID } from "node:crypto"
import path from "node:path"
import { sleep } from "./cdp.mjs"

const MAX_AGE_MS = 30 * 60 * 1000 // 锁文件超过 30 分钟视为残留（无心跳时代的兜底）
const STALE_MS = 5 * 60 * 1000 // 心跳停了 5 分钟 = 持有者挂死
const HEARTBEAT_MS = 60 * 1000
const RENAME_BACKOFF_MS = [25, 50, 100, 150, 200]

// writeFileAtomicSync writes content to a unique temp file in the same
// directory and renames it into place with Windows EPERM/EBUSY/EACCES retry.
export function writeFileAtomicSync(filePath, content, { mode } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  const writeOpts = mode !== undefined ? { mode } : undefined
  fs.writeFileSync(tmp, content, writeOpts)
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, filePath)
      return
    } catch (err) {
      const retryable = err?.code === "EPERM" || err?.code === "EBUSY" || err?.code === "EACCES"
      if (!retryable || attempt >= RENAME_BACKOFF_MS.length) {
        try { fs.unlinkSync(tmp) } catch {}
        throw err
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_BACKOFF_MS[attempt])
    }
  }
}

function readLock(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, "utf8"))
    if (j && typeof j === "object") return j
    // 可解析但不是对象（如旧格式的裸 PID 数字）：落到下面的旧格式分支
  } catch {}
  // 旧格式：裸 PID 文本
  try {
    const pid = Number(fs.readFileSync(file, "utf8").trim())
    if (pid) return { pid }
  } catch {}
  return null
}

function stale(file, kill = (pid, sig) => process.kill(pid, sig)) {
  const lock = readLock(file)
  if (lock?.pid) {
    if (lock.pid !== process.pid) {
      try {
        kill(lock.pid, 0)
      } catch (err) {
        // EPERM means the process exists but belongs to another user/context.
        if (err?.code !== "EPERM") return true
      }
      // 进程活着：心跳（mtime）停了太久 = 持有者挂死
      try { if (Date.now() - fs.statSync(file).mtimeMs > STALE_MS) return true } catch {}
      return false
    }
    // 自己的旧锁（同 PID 重复对象）：只看心跳/mtime
    try { if (Date.now() - fs.statSync(file).mtimeMs > STALE_MS) return true } catch {}
    return false
  }
  // 内容读不出来：按 mtime 兜底
  try { if (Date.now() - fs.statSync(file).mtimeMs > MAX_AGE_MS) return true } catch {}
  return false
}

// dir：锁目录（放豆包 dataDir，与 profile/port 同处，天然跨进程共享）。
// deps.kill 可注入（测试用）：默认 process.kill，用于探测锁持有进程是否存活。
export function makeLock(dir, name = "run.lock", { kill = (pid, sig) => process.kill(pid, sig) } = {}) {
  const file = path.join(dir, name)
  let held = false
  let heldToken = ""
  let heart = null
  return {
    // timeoutMs <= 0 waits until the holder releases or signal aborts.
    async acquire({ timeoutMs = 0, pollMs = 1500, signal } = {}) {
      if (held) return // 本进程内已持有（queue 已串行，不需要重入）
      fs.mkdirSync(dir, { recursive: true })
      const until = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Date.now() + timeoutMs : Infinity
      for (;;) {
        try {
          const token = randomUUID()
          const fd = fs.openSync(file, "wx") // 独占创建 = 抢锁
          fs.writeSync(fd, JSON.stringify({ pid: process.pid, token, at: Date.now() }))
          fs.closeSync(fd)
          held = true
          heldToken = token
          heart = setInterval(() => {
            try { const n = new Date(); fs.utimesSync(file, n, n) } catch {}
          }, HEARTBEAT_MS)
          heart.unref?.()
          return
        } catch (e) {
          if (e.code !== "EEXIST") throw e
          if (stale(file, kill)) {
            try { fs.unlinkSync(file) } catch {}
            continue
          }
        }
        signal?.throwIfAborted()
        if (Date.now() > until) {
          throw new Error(`另一个豆包任务正在运行（等待锁超过 ${Math.round(timeoutMs / 1000)}s）。请稍后再试或停止对方任务。`)
        }
        await sleep(pollMs, signal)
      }
    },
    release() {
      if (!held) return
      if (heart) { clearInterval(heart); heart = null }
      // 只删仍然是自己的锁：别的进程可能已在挂死判定后抢走；token 防同 PID ABA
      const lock = readLock(file)
      if (lock?.pid === process.pid && (!lock.token || lock.token === heldToken)) {
        try { fs.unlinkSync(file) } catch {}
      }
      held = false
      heldToken = ""
    },
    get held() { return held },
  }
}

// makePoolLock is the short lock that guards the page pool's bookkeeping
// (<dataDir>/pool.lock): one reconcile and one pick at a time, held for
// milliseconds. Its wait is bounded to 30 s by default — the pool lock is
// never held while a task runs, so a longer wait means a holder hung.
export function makePoolLock(dataDir, { kill = (pid, sig) => process.kill(pid, sig), timeoutMs = 30000 } = {}) {
  const lock = makeLock(dataDir, "pool.lock", { kill })
  const acquire = lock.acquire.bind(lock)
  lock.acquire = (options = {}) => acquire({ timeoutMs, pollMs: 100, ...options })
  return lock
}

// makeWorkLock is the per-work lock: <dataDir>/locks/work-<key>.lock, where key
// is the hash of scopeKey (a work scope or its key). Two processes on different
// works hold different files and run at once; two on the same work queue, so a
// dialog is never driven twice. Waiting has no fixed deadline: it ends when the
// holder releases or the caller's signal is aborted.
export function makeWorkLock(dataDir, scopeKey, { kill = (pid, sig) => process.kill(pid, sig), mkdir = (dir) => fs.mkdirSync(dir, { recursive: true, mode: 0o700 }) } = {}) {
  const directory = path.join(dataDir, "locks")
  try { mkdir(directory) } catch {}
  const key = createHash("sha256").update(String(scopeKey ?? "")).digest("hex")
  const lock = makeLock(directory, `work-${key}.lock`, { kill })
  const acquire = lock.acquire.bind(lock)
  lock.acquire = (options = {}) => acquire({ pollMs: 250, ...options })
  return lock
}
