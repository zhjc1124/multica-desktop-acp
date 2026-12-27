// Probe: click an existing project row and observe mode / project attachment.
import { Doubao, STATE } from "../src/doubao.mjs"
const name = process.argv[2] || "demo-app"
const db = new Doubao()
const page = await db.connect(AbortSignal.timeout(15000), { launch: false })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
try {
  const before = await page.eval(`(() => {
    const m = document.querySelector('[data-testid=chat_input_action_mode]');
    const cands = [...document.querySelectorAll('[data-testid=project-grouped-section] [role=button]')].map(e => (e.innerText || '').trim()).filter(Boolean).slice(0, 20);
    return { url: location.href, mode: m ? m.innerText.trim() : '(none)', candidates: cands };
  })()`)
  console.log("BEFORE:", JSON.stringify(before, null, 2))

  const clicked = await page.eval(`(() => {
    const name = ${JSON.stringify(name)};
    const rows = [...document.querySelectorAll('[data-testid=project-grouped-section] [role=button]')];
    const row = rows.find(e => (e.innerText || '').trim() === name);
    if (!row) return { error: 'no project row: ' + name, candidates: rows.map(e => (e.innerText || '').trim()).slice(0, 20) };
    const fire = (t) => row.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window }));
    fire('pointerdown'); fire('mousedown'); fire('pointerup'); fire('mouseup'); row.click();
    return { clicked: name };
  })()`)
  console.log("CLICK:", JSON.stringify(clicked))
  await sleep(1800)

  const after = await page.eval(`(() => {
    const m = document.querySelector('[data-testid=chat_input_action_mode]');
    const st = (() => { const sb = document.querySelector('[data-testid=sidebar_bottom]'); return !!sb; })();
    const projectEls = [];
    for (const el of document.querySelectorAll('[data-testid]')) {
      const t = el.getAttribute('data-testid') || '';
      if (/project|workspace|folder/i.test(t) && !el.closest('[data-testid=conversation-list-v2-project]') && !el.closest('[data-testid=project-grouped-section]'))
        projectEls.push({ t, text: (el.innerText || '').trim().slice(0, 50) });
    }
    const bodyText = (document.body.innerText || '');
    return { url: location.href, mode: m ? m.innerText.trim() : '(none)', input: !!document.querySelector('.ProseMirror'), hasNewTaskBtn: !!document.querySelector('[data-testid=create_office_task_button]'), projectNameShown: bodyText.includes(${JSON.stringify(name)}), projectEls: projectEls.slice(0, 20) };
  })()`)
  console.log("AFTER:", JSON.stringify(after, null, 2))
} finally {
  await sleep(120)
  page.close()
}
