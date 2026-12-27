// READ-ONLY probe: what "项目 / 文件夹 / 本地电脑" entry points exist in the UI.
// No clicks, no messages.
import { Doubao } from "../src/doubao.mjs"
const db = new Doubao()
const page = await db.connect(AbortSignal.timeout(15000), { launch: false })
try {
  const out = await page.eval(`(() => {
    const res = { url: location.href, testids: [], texts: [], composer: '' };
    const want = /project|folder|workspace|attach|file|local|add|plus|upload|drive|select|mention|slash|command/i;
    for (const el of document.querySelectorAll('[data-testid]')) {
      const t = el.getAttribute('data-testid') || '';
      if (want.test(t)) res.testids.push({ t, text: (el.innerText || '').trim().slice(0, 24) });
    }
    const seen = new Set();
    for (const el of document.querySelectorAll('button,[role=button],[role=menuitem],[role=option]')) {
      const tx = (el.innerText || '').trim();
      if (tx && tx.length <= 16 && /项目|文件夹|工作区|本地电脑|云电脑|添加|上传|选择文件|打开文件夹|关联/.test(tx) && !seen.has(tx)) {
        seen.add(tx);
        res.texts.push({ tx, testid: el.getAttribute('data-testid') || '', role: el.getAttribute('role') || '' });
      }
    }
    // dump the composer action bar's testids so we see what tools sit next to the input
    const bar = document.querySelector('[data-testid=chat_input_action_bar]') || document.querySelector('[class*=chat-input]') || document.querySelector('.ProseMirror')?.closest('div');
    if (bar) {
      res.composer = [...bar.querySelectorAll('[data-testid]')].map(e => e.getAttribute('data-testid')).slice(0, 40).join(' | ');
    }
    return res;
  })()`)
  console.log(JSON.stringify(out, null, 2))
} finally {
  await new Promise((r) => setTimeout(r, 120))
  page.close()
}
