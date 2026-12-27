import { Doubao } from "../src/doubao.mjs"
const db = new Doubao()
const page = await db.connect(AbortSignal.timeout(15000), { launch: false })
try {
  const out = await page.eval(`(() => {
    const sec = document.querySelector('[data-testid=conversation-list-v2-project]');
    if (!sec) return { error: 'no project section' };
    const rows = [];
    const all = sec.querySelectorAll('*');
    for (const el of all) {
      const tid = el.getAttribute('data-testid') || '';
      const role = el.getAttribute('role') || '';
      const txt = (el.innerText || '').trim();
      const ownText = [...el.childNodes].filter(n => n.nodeType === 3).map(n => n.nodeValue.trim()).filter(Boolean).join(' ');
      if ((tid || role) && (tid.match(/project|section|entry|item|trigger|group/i) || role === 'treeitem' || role === 'button')) {
        rows.push({
          tag: el.tagName.toLowerCase(),
          testid: tid,
          role,
          ownText: ownText.slice(0, 40),
          text: txt.slice(0, 50).replace(/\\n+/g, ' / '),
          cls: (el.className || '').toString().slice(0, 50),
        });
      }
    }
    return { url: location.href, rows: rows.slice(0, 40) };
  })()`)
  console.log(JSON.stringify(out, null, 2))
} finally {
  await new Promise((r) => setTimeout(r, 120))
  page.close()
}
