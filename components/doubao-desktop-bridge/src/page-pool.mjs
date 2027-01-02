// The cross-process CDP page pool.
//
// Every Doubao Work turn drives one chat page of the one running desktop app.
// Two different works may run at once, each on a page of its own; one work
// always runs on one dialog, one turn at a time. The pages are shared by
// every adapter process on this data directory, so the bookkeeping lives on
// disk:
//
//   <dataDir>/page-pool.json        { v, port, primaryTargetId }
//   <dataDir>/page-leases/<id>.json one lease per chat page
//   <dataDir>/pool.lock             guards reconcile and pick (milliseconds)
//
// acquire() reconciles the leases with the pages the app really has (a page
// that vanished loses its lease; a holder that died or stopped heart-beating
// gives its page back), picks an idle page — the one already on this work's
// dialog first — and marks it busy before the pool lock is let go. When every
// page is busy it opens one more, up to maxConcurrency; when that fails it
// says multi_page_unavailable and waits for an existing page instead.
//
// The primary window (the one the app opened first) is never closed and is
// never navigated by the fallbacks. release() hands the page back, records
// the conversation it shows, and closes secondary pages that have been idle
// past idleTtlMs or are more than maxWarmPages.
import fs from "node:fs"
import path from "node:path"
import { createHash, randomUUID } from "node:crypto"
import { targets, Page, browserCall, sleep } from "./cdp.mjs"
import { makePoolLock, writeFileAtomicSync } from "./lock.mjs"
import { isChat, conversationIdOf } from "./chat-url.mjs"

export const POOL_FILE = "page-pool.json"
export const LEASE_DIR = "page-leases"
export const NEW_PAGE_URL = "chrome://doubaowork-chat/chat"

// workKeyOf is the stable key of a work scope, as stored in a lease.
export const workKeyOf = (scope) => createHash("sha256").update(Array.isArray(scope) ? JSON.stringify(scope) : String(scope ?? "")).digest("hex")

const readJson = (file) => {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"))
    return data && typeof data === "object" ? data : null
  } catch {
    return null
  }
}

function atomicWrite(file, data, mode = 0o600) {
  writeFileAtomicSync(file, data, { mode })
}

export function createPagePool(dataDir, {
  maxConcurrency = 2,
  maxWarmPages = maxConcurrency,
  idleTtlMs = 10 * 60 * 1000,
  staleMs = 5 * 60 * 1000,
  heartbeatMs = 60 * 1000,
  createTimeoutMs = 30000,
  pollMs = 1000,
  poolLockMs = 30000,
  waitMs = 0,
  targetsImpl = targets,
  openByIdImpl = Page.openById,
  browserCallImpl = browserCall,
  kill = (pid, sig) => process.kill(pid, sig),
  log = console.error,
  now = Date.now,
} = {}) {
  if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) throw RangeError("maxConcurrency must be an integer >= 1")
  const leaseDir = path.join(dataDir, LEASE_DIR)
  fs.mkdirSync(leaseDir, { recursive: true, mode: 0o700 })
  const poolFile = path.join(dataDir, POOL_FILE)
  const lock = makePoolLock(dataDir, { kill, timeoutMs: poolLockMs })
  const held = new Set() // targetIds leased by handles of this pool object
  const pending = new Set() // creations this pool object is waiting on

  const leaseFile = (targetId) => path.join(leaseDir, `${targetId}.json`)
  const writeLease = (lease) => atomicWrite(leaseFile(lease.targetId), JSON.stringify(lease))
  const removeLease = (targetId) => { try { fs.unlinkSync(leaseFile(targetId)) } catch {} }
  const listLeases = () => fs.readdirSync(leaseDir).filter((name) => name.endsWith(".json")).map((name) => readJson(path.join(leaseDir, name))).filter((lease) => lease?.targetId)
  const alive = (pid) => {
    if (!pid || pid === process.pid) return true
    try { kill(pid, 0); return true } catch { return false }
  }
  let inProcessMutex = Promise.resolve()
  const underLock = async (run, lockOpts = {}) => {
    let releaseLocal
    const waitLocal = inProcessMutex
    inProcessMutex = new Promise((r) => { releaseLocal = r })
    await waitLocal
    try {
      await lock.acquire({ timeoutMs: poolLockMs, ...lockOpts })
      try { return await run() } finally { lock.release() }
    } finally {
      releaseLocal()
    }
  }
  // livePages lists the app's chat pages, or null while none answer.
  const livePages = async (port) => (await targetsImpl(port))?.filter((t) => t.type === "page" && isChat(t.url)) ?? null

  // reconcile brings the leases in line with the pages that exist and gives
  // the view a pick is made from. Only under the pool lock.
  function reconcile(port, live) {
    const at = now()
    const byId = new Map(live.map((t) => [t.id, t]))
    let meta = readJson(poolFile)
    // Keep the recorded primary while it is still among the live pages: the
    // browser lists targets by activation order, so a secondary page can be
    // first. Only re-identify on a port change or when the primary is gone.
    const recorded = meta?.v === 1 && meta.port === port ? meta.primaryTargetId : ""
    const primaryTargetId = (recorded && byId.has(recorded) ? recorded : "") || live[0]?.id || ""
    if (!meta || meta.v !== 1 || meta.port !== port || meta.primaryTargetId !== primaryTargetId) {
      meta = { v: 1, port, primaryTargetId }
      atomicWrite(poolFile, JSON.stringify(meta), 0o644)
    }
    const leases = new Map()
    for (const lease of listLeases()) {
      const id = lease.targetId
      if (lease.state === "creating") {
        const forgotten = lease.pid === process.pid && !pending.has(id)
        if (forgotten || !alive(lease.pid) || at - (lease.leasedAt || 0) > createTimeoutMs + 60000) removeLease(id)
        else leases.set(id, lease)
        continue
      }
      if (!byId.has(id)) { removeLease(id); continue } // the page is gone
      let current = lease
      if (current.isPrimary !== (id === primaryTargetId)) current = { ...current, isPrimary: id === primaryTargetId }
      if (current.state === "busy" && !held.has(id) && (!alive(current.pid) || at - (current.heartbeatAt || 0) > staleMs)) {
        // its holder died or stopped heart-beating: the page may be used again
        current = { ...current, state: "idle", pid: 0, releasedAt: at, heartbeatAt: at }
      }
      if (current !== lease) writeLease(current)
      leases.set(id, current)
    }
    for (const target of live) {
      if (leases.has(target.id)) continue
      // a page without a lease: the primary on first use, or one an older run left
      const lease = { v: 1, targetId: target.id, workKey: "", conversationId: conversationIdOf(target.url), isPrimary: target.id === primaryTargetId, pid: 0, state: "idle", leasedAt: 0, heartbeatAt: at, releasedAt: at }
      writeLease(lease)
      leases.set(target.id, lease)
    }
    // an idle page keeps the conversation it shows now, so a resume can find it;
    // when the tab navigated to a different conversation outside this pool,
    // clear its stale workKey so warm routing does not mis-assign it.
    for (const [id, lease] of leases) {
      if (lease.state !== "idle" || lease.pid) continue
      const shown = conversationIdOf(byId.get(id)?.url)
      if (shown && shown !== lease.conversationId) {
        leases.set(id, { ...lease, conversationId: shown, workKey: "" })
      }
    }
    for (const lease of leases.values()) {
      const disk = readJson(leaseFile(lease.targetId))
      if (lease.conversationId !== disk?.conversationId || lease.workKey !== disk?.workKey) writeLease(lease)
    }
    return { live, liveIds: byId, primaryTargetId, leases: [...leases.values()] }
  }

  // choose picks the page for a request: the idle page already on this work
  // (same work key, or sitting on the conversation) first, then any other
  // idle page — avoiding cooldown tabs when alternatives exist, and preferring
  // secondary pages before the primary when !primaryOnly so primaryOnly turns
  // are not starved.
  function choose(view, { workKey, conversationId, primaryOnly, excludeTargetIds }) {
    const at = now()
    const excluded = excludeTargetIds && excludeTargetIds.size ? excludeTargetIds : null
    const allIdle = view.leases.filter((l) => l.state === "idle" && view.liveIds.has(l.targetId) && (!primaryOnly || l.isPrimary) && (!excluded || !excluded.has(l.targetId)))
    if (!allIdle.length) return null
    const ready = allIdle.filter((l) => !(l.cooldownUntil > at))
    const pool = ready.length ? ready : allIdle
    const warm = pool.find((l) => (workKey && l.workKey === workKey) || (conversationId && l.conversationId === conversationId))
    if (warm) return warm
    if (primaryOnly) {
      return pool.sort((a, b) => (b.releasedAt || 0) - (a.releasedAt || 0))[0] ?? null
    }
    return pool.sort((a, b) => Number(a.isPrimary) - Number(b.isPrimary) || (b.releasedAt || 0) - (a.releasedAt || 0))[0] ?? null
  }

  const ownsLease = (current, frozen) =>
    current?.pid === process.pid && (!frozen.leaseId || !current.leaseId || current.leaseId === frozen.leaseId)

  const handleFor = (port, lease, page, degraded) => {
    const frozen = Object.freeze({ ...lease })
    let released = false
    let heartBusy = false
    const heart = setInterval(() => {
      if (released || heartBusy) return
      heartBusy = true
      underLock(() => {
        if (released) return
        const current = readJson(leaseFile(frozen.targetId))
        if (ownsLease(current, frozen) && current.state === "busy") {
          writeLease({ ...current, heartbeatAt: now() })
        }
      }, { timeoutMs: 2000, pollMs: 50 }).catch(() => {}).finally(() => {
        heartBusy = false
      })
    }, heartbeatMs)
    heart.unref?.()
    return {
      page,
      lease: frozen,
      degraded,
      release: async ({ conversationId = "", busyCooldownMs = 0 } = {}) => {
        if (released) return
        released = true
        clearInterval(heart)
        try { page?.close?.() } catch {} // this process's session only; the page stays
        let doomed = []
        await underLock(async () => {
          const current = readJson(leaseFile(frozen.targetId))
          if (ownsLease(current, frozen)) {
            const at = now()
            const nextLease = {
              ...current,
              state: "idle",
              pid: 0,
              leaseId: "",
              conversationId: conversationId || current.conversationId,
              releasedAt: at,
              heartbeatAt: at,
              cooldownUntil: busyCooldownMs > 0 ? at + busyCooldownMs : 0,
            }
            writeLease(nextLease)
          }
          held.delete(frozen.targetId)
          doomed = await pickDoomed(port)
        })
        await closeDoomedTargets(port, doomed)
      },
    }
  }

  // pickDoomed selects idle secondary pages past idleTtlMs or maxWarmPages
  // and removes their lease files under the pool lock so no other turn picks
  // them while Target.closeTarget runs outside the lock.
  async function pickDoomed(port) {
    const live = await livePages(port)
    if (!live) return []
    const view = reconcile(port, live)
    const idle = view.leases.filter((l) => !l.isPrimary && l.state === "idle" && view.liveIds.has(l.targetId)).sort((a, b) => (b.releasedAt || 0) - (a.releasedAt || 0))
    const at = now()
    const doomed = new Set(idle.filter((l) => at - (l.releasedAt || 0) > idleTtlMs).map((l) => l.targetId))
    for (const lease of idle.slice(maxWarmPages)) doomed.add(lease.targetId)
    const targetsToClose = [...doomed]
    for (const targetId of targetsToClose) removeLease(targetId)
    return targetsToClose
  }

  async function closeDoomedTargets(port, doomed) {
    const closed = []
    for (const targetId of doomed) {
      try {
        await browserCallImpl(port, "Target.closeTarget", { targetId })
        closed.push(targetId)
      } catch (error) {
        log(`[doubao-acp] page ${targetId} was not closed: ${error?.message ?? error}`)
      }
    }
    return closed
  }

  // sweep closes secondary pages that are idle past idleTtlMs or beyond
  // maxWarmPages, the least recently used first. The primary is never among
  // them. Runs selection under the pool lock and Target.closeTarget outside it.
  async function sweep(port) {
    const doomed = await pickDoomed(port)
    return closeDoomedTargets(port, doomed)
  }

  return {
    leaseDir,
    poolFile,

    // acquire gives a page for one turn: { page, lease, release, degraded }.
    // primaryOnly waits for the primary window and never opens a page (the
    // strictly serial path). The pool lock is held only while the leases are
    // reconciled and the page is marked busy — never while the turn runs.
    async acquire({ port, workKey = "", conversationId = "", primaryOnly = false, excludeTargetIds = null, timeoutMs = waitMs, signal, lockTimeoutMs = poolLockMs } = {}) {
      // timeoutMs <= 0 waits until a page is free or signal aborts.
      const until = Number.isFinite(timeoutMs) && timeoutMs > 0 ? now() + timeoutMs : Infinity
      let degraded = false
      let createFailed = false
      for (;;) {
        signal?.throwIfAborted()
        let pick = null
        let creating = null
        await underLock(async () => {
          const live = await livePages(port)
          if (live) {
            const view = reconcile(port, live)
            pick = choose(view, { workKey, conversationId, primaryOnly, excludeTargetIds })
            if (pick) {
              pick = { ...pick, state: "busy", pid: process.pid, leaseId: randomUUID(), workKey: workKey || pick.workKey, cooldownUntil: 0, leasedAt: now(), heartbeatAt: now() }
              writeLease(pick)
              held.add(pick.targetId)
            } else if (!primaryOnly && !createFailed) {
              const creatingCount = view.leases.filter((l) => l.state === "creating").length
              if (live.length + creatingCount < maxConcurrency) {
                // a slot is free: reserve it, then open the page outside the lock
                creating = `pending-${randomUUID()}`
                pending.add(creating)
                writeLease({ v: 1, targetId: creating, workKey, conversationId: "", isPrimary: false, pid: process.pid, state: "creating", leasedAt: now(), heartbeatAt: now() })
              }
            }
          }
        }, { signal, timeoutMs: lockTimeoutMs, pollMs: Math.min(pollMs, 100) })
        if (pick) {
          let page = null
          try {
            page = await openByIdImpl(port, pick.targetId)
          } catch {
            page = null
          }
          if (page) return handleFor(port, pick, page, degraded)
          // the page went away or failed to connect between the pick and the open: give it back
          await underLock(async () => {
            const current = readJson(leaseFile(pick.targetId))
            if (ownsLease(current, pick)) writeLease({ ...current, state: "idle", pid: 0, leaseId: "", releasedAt: now(), heartbeatAt: now() })
            held.delete(pick.targetId)
          })
          continue
        }
        if (creating) {
          let targetId = ""
          let why = ""
          let aborted = false
          try {
            const created = await browserCallImpl(port, "Target.createTarget", { url: NEW_PAGE_URL }, { timeoutMs: createTimeoutMs })
            targetId = created?.targetId || ""
            // a new target answers /json/list a moment later
            for (const limit = now() + createTimeoutMs; targetId && !signal?.aborted && now() < limit; ) {
              const ready = (await targetsImpl(port))?.some((t) => t.id === targetId && t.webSocketDebuggerUrl)
              if (ready) break
              await sleep(200, signal)
            }
            if (signal?.aborted) aborted = true
            else if (targetId && !(await targetsImpl(port))?.some((t) => t.id === targetId && t.webSocketDebuggerUrl)) {
              why = "the new page did not answer"
              targetId = ""
            }
          } catch (error) {
            if (signal?.aborted) aborted = true
            why = error?.message ?? String(error)
          }
          if (aborted) {
            // the page was opened but nobody will use it: close it here
            if (targetId) { try { await browserCallImpl(port, "Target.closeTarget", { targetId }) } catch {} }
            targetId = ""
          }
          const reserved = await underLock(async () => {
            pending.delete(creating)
            removeLease(creating)
            if (!targetId) return null
            const lease = { v: 1, targetId, workKey, conversationId: "", isPrimary: false, pid: process.pid, leaseId: randomUUID(), state: "busy", leasedAt: now(), heartbeatAt: now() }
            writeLease(lease)
            held.add(targetId)
            return lease
          })
          if (aborted) signal.throwIfAborted()
          let page = null
          if (reserved) {
            try {
              page = await openByIdImpl(port, reserved.targetId)
            } catch {
              page = null
            }
          }
          if (reserved && page) return handleFor(port, reserved, page, degraded)
          if (reserved) {
            await underLock(async () => {
              const current = readJson(leaseFile(reserved.targetId))
              if (ownsLease(current, reserved)) removeLease(reserved.targetId)
              held.delete(reserved.targetId)
            })
            why = "the new page could not be attached"
          }
          // no new page: say so once and wait for one of the pages that exist
          createFailed = true
          degraded = true
          log(`[doubao-acp] multi_page_unavailable: cannot open another chat page (${why || "createTarget failed"}); waiting for a page that exists instead`)
          continue
        }
        signal?.throwIfAborted()
        if (now() > until) throw Object.assign(Error(`等待空闲的豆包页面超过 ${Math.round(timeoutMs / 1000)} 秒（并发上限 ${maxConcurrency}）。`), { code: "doubao_pool_timeout" })
        await sleep(pollMs, signal)
      }
    },

    // release is bound on each handle; nothing else closes a page.
    release() {},

    // inspect reconciles and gives the current view, for status output.
    inspect: async (port) => {
      return underLock(async () => {
        const live = await livePages(port)
        return live ? reconcile(port, live) : null
      }, { timeoutMs: Math.min(poolLockMs, 5000), pollMs: 50 })
    },

    // cleanup closes idle secondary pages past their limits now.
    cleanup: (port) => underLock(() => sweep(port)),

    // stats is a small summary of the leases on disk.
    stats() {
      const leases = listLeases()
      return { busy: leases.filter((l) => l.state === "busy").length, idle: leases.filter((l) => l.state === "idle").length, creating: leases.filter((l) => l.state === "creating").length, leases }
    },
  }
}
