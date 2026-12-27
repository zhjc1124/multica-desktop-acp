// Probe: set Doubao's composer permission to a label and read it back (live).
import { Doubao, PERMIT } from "../src/doubao.mjs"
const db = new Doubao()
const page = await db.connect(AbortSignal.timeout(15000), { launch: false })
const target = process.argv[2] || "全部允许"
const read = () =>
  page.eval(`(() => {
    const box = document.querySelector('[data-testid=chat_input]');
    if (!box) return '(no chat_input)';
    const b = [...box.querySelectorAll('button,[role=button]')].find((e) => {
      const s = (e.getAttribute('title') || '') + '|' + ((e.innerText || '').trim());
      return /始终询问|按需确认|全部允许/.test(s);
    });
    return b ? ((b.getAttribute('title') || '') + ' | ' + ((b.innerText || '').trim())) : '(no perm button)';
  })()`)
try {
  console.log("before:", await read())
  const why = await page.eval(PERMIT(target))
  console.log("set:", JSON.stringify(why))
  console.log("after:", await read())
} finally {
  await new Promise((r) => setTimeout(r, 150))
  page.close()
}
