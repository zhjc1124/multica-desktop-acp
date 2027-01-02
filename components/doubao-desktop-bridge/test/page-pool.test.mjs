import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createPagePool, workKeyOf, NEW_PAGE_URL } from "../src/page-pool.mjs"

// A fake desktop app: chat pages listed like /json/list, opened by target id,
// created and closed through browser-level CDP calls.
function fakeBrowser({ createFails = false } = {}) {
  const pages = new Map()
  const calls = []
  let seq = 0
  const add = (url = NEW_PAGE_URL) => { const id = `t${++seq}`; pages.set(id, { id, url }); return id }
  // reorder mimics the browser listing a recently activated secondary page
  // first; /json/list order is not a stable identity for the primary window.
  const reorder = (...ids) => { const rows = ids.map((id) => [id, pages.get(id)]); pages.clear(); for (const [id, page] of rows) pages.set(id, page) }
  return {
    pages, calls, add, reorder,
    targetsImpl: async () => [...pages.values()].map((p) => ({ id: p.id, type: "page", url: p.url, webSocketDebuggerUrl: `ws://${p.id}` })),
    openByIdImpl: async (port, id) => (pages.has(id) ? { id, close() {} } : null),
    browserCallImpl: async (port, method, params) => {
      calls.push([method, params])
      if (method === "Target.createTarget") {
        if (createFails) throw new Error("Target.createTarget failed")
        return { targetId: add() }
      }
      if (method === "Target.closeTarget") { pages.delete(params.targetId); return {} }
      throw new Error("unexpected browser call " + method)
    },
    closed: () => calls.filter(([m]) => m === "Target.closeTarget").map(([, p]) => p.targetId),
  }
}

function fixture(t, options = {}, browser = fakeBrowser()) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "page-pool-"))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const logs = []
  const pool = createPagePool(dataDir, { pollMs: 5, heartbeatMs: 60000, targetsImpl: browser.targetsImpl, openByIdImpl: browser.openByIdImpl, browserCallImpl: browser.browserCallImpl, log: (m) => logs.push(m), ...options })
  return { dataDir, pool, logs, browser }
}

const abortable = () => new AbortController()

test("AC-2: two works get two different pages at once and hold them busy together", async (t) => {
  const browser = fakeBrowser()
  const primary = browser.add()
  const { pool } = fixture(t, { maxConcurrency: 2 }, browser)
  const a = await pool.acquire({ port: 1, workKey: workKeyOf("work-A") })
  const b = await pool.acquire({ port: 1, workKey: workKeyOf("work-B") })
  assert.notEqual(a.lease.targetId, b.lease.targetId)
  assert.equal(a.lease.isPrimary, true)
  assert.equal(b.lease.isPrimary, false)
  assert.equal(pool.stats().busy, 2)
  assert.deepEqual(browser.calls.map(([m]) => m), ["Target.createTarget"])
  await a.release({ conversationId: "111" })
  await b.release({ conversationId: "222" })
  assert.equal(pool.stats().busy, 0)
  const idle = new Map(pool.stats().leases.map((l) => [l.targetId, l.conversationId]))
  assert.equal(idle.get(a.lease.targetId), "111")
  assert.equal(idle.get(b.lease.targetId), "222")
  // release is idempotent
  await a.release()
  assert.equal(pool.stats().busy, 0)
})

test("AC-5: a work resumes on the warm page it left (no cold navigation)", async (t) => {
  const browser = fakeBrowser()
  browser.add()
  const { pool } = fixture(t, { maxConcurrency: 2 }, browser)
  const key = workKeyOf("work-A")
  const a = await pool.acquire({ port: 1, workKey: key })
  await a.release({ conversationId: "555" })
  const b = await pool.acquire({ port: 1, workKey: key, conversationId: "555" })
  assert.equal(b.lease.targetId, a.lease.targetId)
  assert.equal(b.lease.conversationId, "555")
  await b.release()
})

test("AC-4: a third work waits for a slot and can be cancelled while it waits", async (t) => {
  const browser = fakeBrowser()
  browser.add()
  const { pool } = fixture(t, { maxConcurrency: 2 }, browser)
  const a = await pool.acquire({ port: 1, workKey: "a" })
  const b = await pool.acquire({ port: 1, workKey: "b" })
  const ac = abortable()
  const waiting = pool.acquire({ port: 1, workKey: "c", signal: ac.signal, timeoutMs: 5000 })
  await new Promise((r) => setTimeout(r, 30))
  ac.abort(new Error("cancelled"))
  await assert.rejects(waiting, /cancelled/)
  assert.equal(pool.stats().busy, 2)
  assert.equal(browser.calls.filter(([m]) => m === "Target.createTarget").length, 1, "never more pages than maxConcurrency")
  // once a page is given back the waiting work gets it
  const late = pool.acquire({ port: 1, workKey: "c", timeoutMs: 2000 })
  await a.release()
  const c = await late
  assert.equal(c.lease.targetId, a.lease.targetId)
  await b.release(); await c.release()
})

test("AC-4: primaryOnly never opens a page and waits for the primary window", async (t) => {
  const browser = fakeBrowser()
  const primary = browser.add()
  browser.add()
  const { pool } = fixture(t, { maxConcurrency: 2 }, browser)
  const held = await pool.acquire({ port: 1, workKey: "x" })
  const late = pool.acquire({ port: 1, workKey: "y", primaryOnly: true, timeoutMs: 2000 })
  await new Promise((r) => setTimeout(r, 20))
  await held.release()
  const h = await late
  assert.equal(h.lease.targetId, primary)
  assert.equal(h.lease.isPrimary, true)
  assert.equal(browser.calls.length, 0)
  await h.release()
})

test("AC-4: a lease whose holder died is recovered; a lease whose page is gone is deleted", async (t) => {
  const browser = fakeBrowser()
  const primary = browser.add()
  const { dataDir, pool } = fixture(t, { maxConcurrency: 1 }, browser)
  const leaseDir = path.join(dataDir, "page-leases")
  const dead = 4000000
  fs.writeFileSync(path.join(leaseDir, `${primary}.json`), JSON.stringify({ v: 1, targetId: primary, workKey: "z", conversationId: "9", isPrimary: true, pid: dead, state: "busy", leasedAt: 1, heartbeatAt: 1 }), { mode: 0o600 })
  fs.writeFileSync(path.join(leaseDir, "t-gone.json"), JSON.stringify({ v: 1, targetId: "t-gone", workKey: "", conversationId: "", isPrimary: false, pid: dead, state: "busy", leasedAt: Date.now(), heartbeatAt: Date.now() }))
  const h = await pool.acquire({ port: 1, workKey: "w", primaryOnly: true, timeoutMs: 1000 })
  assert.equal(h.lease.targetId, primary)
  assert.equal(h.lease.pid, process.pid)
  assert.equal(fs.existsSync(path.join(leaseDir, "t-gone.json")), false)
  await h.release()
  assert.equal(pool.stats().busy, 0)
})

test("AC-4: a lease whose heartbeat stopped is recovered even though its holder lives", async (t) => {
  const browser = fakeBrowser()
  const primary = browser.add()
  let clock = 1_000_000
  const { dataDir, pool } = fixture(t, { maxConcurrency: 1, now: () => clock }, browser)
  const leaseDir = path.join(dataDir, "page-leases")
  const h1 = await pool.acquire({ port: 1, workKey: "w", primaryOnly: true })
  await h1.release()
  // another live process (this one) holds it but stopped heart-beating 6 minutes ago
  const stale = { ...JSON.parse(fs.readFileSync(path.join(leaseDir, `${primary}.json`))), state: "busy", pid: process.pid, heartbeatAt: clock - 6 * 60 * 1000 }
  // a pool object of another process: this pool's `held` set does not know it
  const other = createPagePool(dataDir, { maxConcurrency: 1, now: () => clock, targetsImpl: browser.targetsImpl, openByIdImpl: browser.openByIdImpl, browserCallImpl: browser.browserCallImpl, log: () => {} })
  fs.writeFileSync(path.join(leaseDir, `${primary}.json`), JSON.stringify(stale))
  const h2 = await other.acquire({ port: 1, workKey: "w", primaryOnly: true, timeoutMs: 1000 })
  assert.equal(h2.lease.targetId, primary)
  await h2.release()
})

test("AC-4: when a page cannot be created the pool says multi_page_unavailable and waits for a page that exists", async (t) => {
  const browser = fakeBrowser({ createFails: true })
  browser.add()
  const { pool, logs } = fixture(t, { maxConcurrency: 2 }, browser)
  const held = await pool.acquire({ port: 1, workKey: "a" })
  const late = pool.acquire({ port: 1, workKey: "b", timeoutMs: 3000 })
  await new Promise((r) => setTimeout(r, 50))
  assert.ok(logs.some((m) => m.includes("multi_page_unavailable")), logs.join("\n"))
  assert.equal(pool.stats().creating, 0)
  await held.release()
  const h = await late
  assert.equal(h.degraded, true)
  assert.equal(h.lease.targetId, held.lease.targetId)
  await h.release()
})

test("AC-4: the primary window stays primary when the browser reorders its targets", async (t) => {
  const browser = fakeBrowser()
  const primary = browser.add()
  const { dataDir, pool } = fixture(t, { maxConcurrency: 2 }, browser)
  await pool.inspect(1) // establish the recorded primary
  const secondary = browser.add()
  browser.reorder(secondary, primary) // a secondary page is now first in /json/list
  const view = await pool.inspect(1)
  assert.equal(view.primaryTargetId, primary)
  assert.equal(view.leases.find((l) => l.targetId === primary).isPrimary, true)
  assert.equal(view.leases.find((l) => l.targetId === secondary).isPrimary, false)
  const meta = JSON.parse(fs.readFileSync(path.join(dataDir, "page-pool.json"), "utf8"))
  assert.equal(meta.primaryTargetId, primary)
  const primaryOnly = await pool.acquire({ port: 1, workKey: "w", primaryOnly: true, timeoutMs: 1000 })
  assert.equal(primaryOnly.lease.targetId, primary)
  await primaryOnly.release()
})

test("AC-4: aborting while a new page is being created leaves no busy lease or live creation slot", async (t) => {
  const browser = fakeBrowser()
  browser.add()
  const calls = []
  const browserCallImpl = async (port, method, params) => {
    calls.push([method, params])
    if (method === "Target.createTarget") return { targetId: "never-ready" }
    if (method === "Target.closeTarget") return {}
    throw new Error("unexpected browser call " + method)
  }
  const { dataDir, pool } = fixture(t, { maxConcurrency: 2, browserCallImpl }, browser)
  const held = await pool.acquire({ port: 1, workKey: "a" }) // keep the primary busy so a second page is needed
  const ac = abortable()
  const waiting = pool.acquire({ port: 1, workKey: "b", signal: ac.signal, timeoutMs: 5000 })
  await new Promise((r) => setTimeout(r, 30))
  ac.abort(new Error("caller cancelled"))
  await assert.rejects(waiting, /caller cancelled/)
  await held.release()
  assert.equal(pool.stats().creating, 0, "the pending creation slot is returned")
  assert.equal(pool.stats().busy, 0, "no busy lease is left behind")
  assert.equal(fs.existsSync(path.join(dataDir, "page-leases", "never-ready.json")), false)
  assert.ok(calls.some(([method, params]) => method === "Target.closeTarget" && params.targetId === "never-ready"), "the unattached page is closed")
})

test("AC-4: idle secondary pages are closed past the limits; the primary never is", async (t) => {
  const browser = fakeBrowser()
  const primary = browser.add()
  const { pool } = fixture(t, { maxConcurrency: 3, maxWarmPages: 1, idleTtlMs: 60 * 60 * 1000 }, browser)
  const handles = []
  for (const w of ["a", "b", "c"]) handles.push(await pool.acquire({ port: 1, workKey: w }))
  assert.equal(browser.pages.size, 3)
  for (const h of handles) await h.release()
  await pool.cleanup(1)
  assert.ok(!browser.closed().includes(primary))
  assert.equal(browser.pages.size, 2, "the primary and maxWarmPages secondary pages stay")
  assert.ok(browser.closed().length === 1)
  const view = await pool.inspect(1)
  assert.equal(view.primaryTargetId, primary)
  assert.equal(pool.stats().busy, 0)
})

test("excludeTargetIds skips an excluded idle tab and opens a fresh page", async (t) => {
  const browser = fakeBrowser()
  const primary = browser.add()
  const { pool } = fixture(t, { maxConcurrency: 2 }, browser)
  const h = await pool.acquire({ port: 1, workKey: "w2", excludeTargetIds: new Set([primary]) })
  assert.notEqual(h.lease.targetId, primary)
  assert.equal(browser.pages.size, 2)
  await h.release()
})

test("openByIdImpl rejection releases lease and held slot instead of bricking the page", async (t) => {
  const browser = fakeBrowser()
  const primary = browser.add()
  let failOnce = true
  const flakyOpen = async (port, id) => {
    if (failOnce) {
      failOnce = false
      throw new Error("WebSocket upgrade rejected")
    }
    return { id, close() {} }
  }
  const { pool } = fixture(t, { maxConcurrency: 1, openByIdImpl: flakyOpen }, browser)
  const h = await pool.acquire({ port: 1, workKey: "w-retry", primaryOnly: true, timeoutMs: 1000 })
  assert.equal(h.lease.targetId, primary)
  await h.release()
  assert.equal(pool.stats().busy, 0)
})

test("reconcile clears stale workKey when an idle page navigated to another conversation", async (t) => {
  const browser = fakeBrowser()
  const primary = browser.add("chrome://doubaowork-chat/chat/111")
  const { pool } = fixture(t, { maxConcurrency: 1 }, browser)
  const h = await pool.acquire({ port: 1, workKey: "work-111", primaryOnly: true })
  await h.release({ conversationId: "111" })
  browser.pages.set(primary, { id: primary, url: "chrome://doubaowork-chat/chat/999" })
  const view = await pool.inspect(1)
  const lease = view.leases.find((l) => l.targetId === primary)
  assert.equal(lease.conversationId, "999")
  assert.equal(lease.workKey, "")
})

test("busyCooldownMs steers subsequent picks away from the cooled-down tab when another exists", async (t) => {
  const browser = fakeBrowser()
  const p1 = browser.add()
  const p2 = browser.add()
  const { pool } = fixture(t, { maxConcurrency: 2 }, browser)
  const h1 = await pool.acquire({ port: 1, workKey: "a" })
  await h1.release({ busyCooldownMs: 60000 })
  const h2 = await pool.acquire({ port: 1, workKey: "b" })
  assert.notEqual(h2.lease.targetId, h1.lease.targetId)
  assert.ok([p1, p2].includes(h2.lease.targetId))
  await h2.release()
})
