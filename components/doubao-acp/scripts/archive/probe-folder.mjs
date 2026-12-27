// READ-ONLY probe #2: are there HTML file/folder inputs CDP can target?
import { Doubao } from "../src/doubao.mjs"
const db = new Doubao()
const page = await db.connect(AbortSignal.timeout(15000), { launch: false })
try {
  const out = await page.eval(`(() => {
    const res = { url: location.href, inputs: [], projectTestids: [], localTexts: [] };
    for (const el of document.querySelectorAll('input')) {
      res.inputs.push({
        type: el.type,
        accept: el.accept || '',
        webkitdirectory: el.hasAttribute('webkitdirectory'),
        multiple: !!el.multiple,
        hidden: el.offsetParent === null && el.type === 'file',
        testid: el.getAttribute('data-testid') || '',
        cls: (el.className || '').toString().slice(0, 40),
      });
    }
    for (const el of document.querySelectorAll('[data-testid]')) {
      const t = el.getAttribute('data-testid') || '';
      if (/project|path|recent|folder|dir|local|drive/i.test(t)) res.projectTestids.push(t);
    }
    const seen = new Set();
    for (const el of document.querySelectorAll('[role=menu] [role=menuitem], [role=menuitem]')) {
      const tx = (el.innerText || '').trim();
      if (tx && tx.length <= 20 && !seen.has(tx)) { seen.add(tx); if (/项目|文件夹|本地|打开|新建|添加|上传/.test(tx)) res.localTexts.push(tx); }
    }
    return res;
  })()`)
  console.log(JSON.stringify(out, null, 2))
} finally {
  await new Promise((r) => setTimeout(r, 120))
  page.close()
}
