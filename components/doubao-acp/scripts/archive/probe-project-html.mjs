import { Doubao } from "../src/doubao.mjs"
const db = new Doubao()
const p = await db.connect(AbortSignal.timeout(15000), { launch: false })
// 路径线索大概率在「项目」下拉的子元素 title/aria 或行 hover tooltip 里；先打开项目菜单，
// dump 整个 menu/listbox 的 HTML 片段（截断），看路径藏在哪。
const r = await p.eval(`(async () => {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const press = (el) => { for (const t of ['pointerdown','mousedown','pointerup','mouseup','click']) el.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window })); };
  const esc = () => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  const box = $('[data-testid=chat_input]');
  if (!box) return { err: 'no chat_input' };
  const triggers = [...box.querySelectorAll('[data-slot=dropdown-menu-trigger],button[aria-haspopup=menu]')].filter((e) => e.getAttribute('data-testid') !== 'upload_file_button');
  const res = [];
  for (let i = 0; i < triggers.length; i++) {
    press(triggers[i]); await wait(700);
    const menus = $$('[role=menu],[role=listbox]');
    for (const m of menus) {
      const html = (m.outerHTML || '');
      if (/demo-app|创建新项目|通过本地文件夹/.test(html)) {
        const attrs = $$('*', m).map((e) => {
          const t = e.getAttribute && e.getAttribute('title');
          return t && t.includes('\\\\') ? { tag: e.tagName, title: t } : null;
        }).filter(Boolean).slice(0, 8);
        res.push({ trigger: i, attrs, htmlHead: html.replace(/\\s+/g, ' ').slice(0, 1200) });
        break;
      }
    }
    esc(); await wait(250);
    if (res.length) break;
  }
  return res;
})()`)
console.log(JSON.stringify(r, null, 2))
try { p.close() } catch {}
