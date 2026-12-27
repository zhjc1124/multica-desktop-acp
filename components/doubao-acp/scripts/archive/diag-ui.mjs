import { Doubao, STATE } from "../src/doubao.mjs"
const db = new Doubao()
try {
  const p = await db.connect(AbortSignal.timeout(15000), { launch: false })
  const st = await p.eval(STATE)
  const ui = await p.eval(`(() => {
    const q = (s) => [...document.querySelectorAll(s)];
    const dialogs = q('[role=dialog],[role=alertdialog]').map((e) => (e.innerText||'').trim().replace(/\\n+/g,' | ').slice(0,100)).filter(Boolean);
    const box = document.querySelector('[data-testid=chat_input]');
    const composer = box ? (box.innerText||'').trim().replace(/\\n+/g,' | ') : '(none)';
    const recv = document.querySelectorAll('[data-testid=receive_message]').length;
    const breakShown = q('[data-testid=chat_input_local_break_button]').some((e) => !String(e.className||'').split(/\\s+/).includes('!hidden'));
    const overlays = q('[data-state=open]').length;
    return { dialogs, composer, recv, breakShown, stopBtn: q('[data-testid=stop_generate]').length, sendBtns: q('[data-testid=send_message]').length, openMenus: overlays };
  })()`)
  console.log(JSON.stringify({ st, ui }, null, 2))
  try { p.close() } catch {}
} catch (e) {
  console.error("FAIL:", String(e?.message || e), e?.code || "")
  process.exitCode = 1
}
