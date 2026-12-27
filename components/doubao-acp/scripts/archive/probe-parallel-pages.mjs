// 多并发探测 v2：保留 page0 不关；正确判定完成（收到自己标签才算）。
import { Doubao } from "../src/doubao.mjs"
import { Page, targets } from "../src/cdp.mjs"
import { NEW_TASK, fill, SEND } from "../src/doubao.mjs"

const N = Number(process.argv[2] || 3)
const db = new Doubao()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitReply(page, tag, maxMs = 420000) {
  const start = Date.now()
  let last = ""
  const tagLit = tag
  while (Date.now() - start < maxMs) {
    await sleep(1500)
    try {
      const d = await page.eval(`(() => {
        const els = [...document.querySelectorAll('[data-testid=receive_message]')];
        const last = els[els.length-1];
        const stop = document.querySelector('[data-testid=stop_generate]');
        const brk = [...document.querySelectorAll('[data-testid=chat_input_local_break_button]')].find(e => !String(e.className||'').split(/\\s+/).includes('!hidden'));
        const txt = last ? (last.innerText||'').trim() : '';
        return { txt: txt.replace(/\\n+/g,' | ').slice(0,120), busy: !!(stop||brk), n: els.length };
      })()`)
      if (d.txt && d.txt !== last) last = d.txt
      if (d.txt.includes(tagLit)) return { ms: Date.now() - start, txt: d.txt, ok: true }
      if (d.n > 0 && !d.busy && !/正在工作中|思考中|生成中|加载中|正在思考/.test(d.txt)) {
        return { ms: Date.now() - start, txt: d.txt || "(空)", ok: false }
      }
    } catch {}
  }
  return { ms: Date.now() - start, txt: last || "(timeout)", ok: false }
}

try {
  const page0 = await db.connect(AbortSignal.timeout(20000), { launch: false })
  const port = await db.app.running()
  const keepId = page0.target?.id

  // 清理旧页面（保留 page0 与 1 个备用）
  let list = (await targets(port)) || []
  let chat = list.filter((t) => t.type === "page" && /doubaowork-chat\/chat/.test(t.url || ""))
  const withInput = []
  for (const t of chat) {
    if (t.id === keepId) { withInput.push(t); continue }
    const p = await Page.open(port, (x) => x.id === t.id)
    if (!p) continue
    try {
      const st = await p.eval(`(() => !!document.querySelector('[data-testid=chat_input]'))()`)
      if (st) withInput.push(t); else { try { p.close() } catch {} }
    } catch { try { p.close() } catch {} }
  }
  console.log("existing chat pages with input:", withInput.length)
  for (const t of withInput.slice(0, Math.max(0, withInput.length - 1))) {
    if (t.id === keepId) continue
    try { await page0.call("Target.closeTarget", { targetId: t.id }) } catch (e) { console.log("close err", String(e?.message||e).slice(0,40)) }
  }
  await sleep(1500)

  // 新建 N 个页面
  for (let i = 0; i < N; i++) {
    try { await page0.call("Target.createTarget", { url: "chrome://doubaowork-chat/chat" }) } catch (e) { console.log("create err", String(e?.message || e).slice(0, 60)) }
    await sleep(1500)
  }
  await sleep(3000)

  list = (await targets(port)) || []
  chat = list.filter((t) => t.type === "page" && /doubaowork-chat\/chat/.test(t.url || ""))
  const pages = []
  for (const t of chat) {
    const p = await Page.open(port, (x) => x.id === t.id)
    if (!p) continue
    try {
      const st = await p.eval(`(() => { const b=document.querySelector('[data-testid=chat_input]'); const s=document.querySelector('[data-testid=chat_input_action_mode]'); return { hasInput: !!b, mode: s? s.innerText.trim():'' } })()`)
      if (st.hasInput && t.id !== keepId) pages.push({ p, tag: String.fromCharCode(65 + pages.length), mode: st.mode })
      else { try { p.close() } catch {} }
    } catch { try { p.close() } catch {} }
  }
  console.log("usable pages:", pages.map((x) => x.tag + "(" + x.mode + ")").join(","))

  const tSend = Date.now()
  for (const { p, tag } of pages) {
    try {
      await p.eval(NEW_TASK)
      await p.eval(fill(`只回复三个字母：${tag}`))
      await p.eval(SEND)
    } catch (e) { console.log(tag, "send err", String(e?.message || e).slice(0, 80)) }
  }
  console.log("all sent at", Date.now() - tSend, "ms")

  const results = await Promise.all(pages.map(({ p, tag }) => waitReply(p, tag)))
  console.log("\n=== 结果 ===")
  let good = 0
  for (let i = 0; i < pages.length; i++) {
    const r = results[i]
    if (r.ok) good++
    console.log(`${pages[i].tag}: ${r.ok ? "✅ 拿到自己的回复" : "❌ 未拿到"} | ${(r.ms / 1000).toFixed(1)}s | ${JSON.stringify(r.txt)}`)
  }
  console.log(`\n结论: ${good}/${pages.length} 正确隔离`)
  for (const { p } of pages) { try { p.close() } catch {} }
} catch (e) {
  console.log("ERR", String(e?.message || e))
}
process.exit(0)
