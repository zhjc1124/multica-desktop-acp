// Probe: select project -> create (empty) work task -> inspect whether the task
// is on 本地电脑 and carries a project/folder. Sends nothing.
import { Doubao, NEW_TASK } from "../src/doubao.mjs"
const name = process.argv[2] || "demo-app"
const db = new Doubao()
const page = await db.connect(AbortSignal.timeout(15000), { launch: false })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
try {
  const sel = await page.eval(`(() => {
    const name = ${JSON.stringify(name)};
    const rows = [...document.querySelectorAll('[data-testid=project-grouped-section] [role=button]')];
    const row = rows.find(e => (e.innerText || '').trim() === name);
    if (!row) return { error: 'no project row' };
    for (const t of ['pointerdown','mousedown','pointerup','mouseup']) row.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window }));
    row.click();
    return { selected: name };
  })()`)
  console.log("SELECT:", JSON.stringify(sel))
  await sleep(1200)
  console.log("NEW_TASK:", JSON.stringify(await page.eval(NEW_TASK)))
  await sleep(1200)
  const obs = await page.eval(`(() => {
    const m = document.querySelector('[data-testid=chat_input_action_mode]');
    const bar = document.querySelector('[data-testid=chat_input_action_bar]');
    const composerRoot = document.querySelector('.ProseMirror') ? (document.querySelector('.ProseMirror').closest('[class*=composer], [class*=chat-input], form') || document.querySelector('.ProseMirror').parentElement?.parentElement) : null;
    const pathTexts = [];
    for (const el of document.querySelectorAll('*')) {
      if (el.childElementCount) continue;
      const tx = (el.innerText || el.textContent || '').trim();
      if (/[A-Za-z]:\\\\/.test(tx) && tx.length < 160) pathTexts.push(tx);
      if (pathTexts.length >= 8) break;
    }
    const projectChips = [];
    for (const el of document.querySelectorAll('[data-testid*=project], [data-testid*=folder], [data-testid*=workspace], [data-testid*=attach]')) {
      if (el.closest('[data-testid=conversation-list-v2-project]') || el.closest('[data-testid=project-grouped-section]')) continue;
      projectChips.push({ t: el.getAttribute('data-testid'), text: (el.innerText || '').trim().slice(0, 60) });
    }
    return {
      url: location.href,
      mode: m ? m.innerText.trim() : '(none)',
      actionBar: bar ? [...bar.querySelectorAll('[data-testid]')].map(e => e.getAttribute('data-testid')).slice(0, 30) : [],
      composerText: composerRoot ? (composerRoot.innerText || '').trim().slice(0, 200) : '',
      pathTexts,
      projectChips: projectChips.slice(0, 15),
    };
  })()`)
  console.log("OBS:", JSON.stringify(obs, null, 2))
} finally {
  await sleep(120)
  page.close()
}
