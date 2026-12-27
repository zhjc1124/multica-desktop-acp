import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { stripMulticaCliInstructions, composeTextPrompt } from "../src/prompt-hygiene.mjs"

test("prompt hygiene removes CLI instructions without inferring a target", () => {
  const clean = stripMulticaCliInstructions('Write a report\nmultica issue comment add FAKE --parent XX\n--content-file ./reply.md')
  assert.match(clean, /^Write a report\n/)
  assert.match(clean, /文件路径/)
  assert.doesNotMatch(clean, /FAKE|--content-file|multica issue/)
})

test("composeTextPrompt cleans CLI instructions but keeps ordinary multica paths", () => {
  const composed = composeTextPrompt({
    prompt: "把 C:\\Users\\alice\\Documents\\multica 下的报告整理一下\nmultica issue comment add FAKE --parent XX\n--content-file ./reply.md",
  })
  assert.match(composed, /^\[任务内容\]\n/)
  assert.ok(composed.includes("C:\\Users\\alice\\Documents\\multica"))
  assert.doesNotMatch(composed, /FAKE|--content-file|multica issue comment add/)
  assert.match(composed, /OUTPUT_FILE: <文件路径>/)
  assert.match(composed, /\[输出要求\]/)
})

test("composeTextPrompt discloses only the resolved directory, not free-form metadata", () => {
  const withInfo = composeTextPrompt({ prompt: "分析", outputDir: "/work/DEMO-12", workspaceInfo: "当前仓库: doubao-acp\nmultica issue status 01a2 done" })
  assert.match(withInfo, /^\[工作区信息\]\n交付目录：\/work\/DEMO-12\n\n\[任务内容\]\n分析/)
  assert.doesNotMatch(withInfo, /multica issue status|doubao-acp|当前仓库/)
  const emptyInfo = composeTextPrompt({ prompt: "分析", workspaceInfo: "multica issue status 01a2 done" })
  assert.doesNotMatch(emptyInfo, /\[工作区信息\]/)
  assert.match(emptyInfo, /^\[任务内容\]\n分析/)
})

test("composeTextPrompt rejects an empty task even when workspace info is present", () => {
  assert.throws(
    () => composeTextPrompt({ prompt: "multica issue comment add FAKE --content-file ./reply.md", workspaceInfo: "当前仓库: doubao-acp" }),
    { code: "doubao_empty_prompt" },
  )
  assert.throws(() => composeTextPrompt({ prompt: "   \n\t\n " }), { code: "doubao_empty_prompt" })
})

test("composeTextPrompt drops CLI environment and reply-cleanup lines", () => {
  const composed = composeTextPrompt({ prompt: "写报告\n$env:MULTICA_CLI_PATH = 'x'\nRemove-Item ./reply.md\n正文" })
  assert.match(composed, /^\[任务内容\]\n写报告\n/)
  assert.doesNotMatch(composed, /MULTICA_CLI_PATH|Remove-Item|reply\.md/)
  assert.match(composed, /正文/)
})

test("composeTextPrompt drops the whole line when business text shares it with a command", () => {
  const composed = composeTextPrompt({ prompt: "保留这一行\n请回贴 multica issue comment add FAKE 并写总结" })
  assert.match(composed, /保留这一行/)
  assert.doesNotMatch(composed, /请回贴/)
})

test("composeTextPrompt keeps only Doubao-side conventions between the task and the output contract", () => {
  const composed = composeTextPrompt({ prompt: "查下一次会议并汇总", outputDir: "/work/DEMO-12" })
  assert.match(composed, /\[工作约定\]\n1\. 文件落盘：如需输出文档，默认保存到 \/work\/DEMO-12；其他文件的读写不受此限制。/)
  assert.doesNotMatch(composed, /默认执行转发|复用窗口|飞书访问走内部能力|信息隔离/)
  const task = composed.indexOf("[任务内容]")
  const conventions = composed.indexOf("[工作约定]")
  const output = composed.indexOf("[输出要求]")
  assert.ok(task >= 0 && conventions > task && output > conventions, "conventions sit between the task and the output contract")
})

test("stripMulticaCliInstructions appends the same Doubao-side conventions", () => {
  const clean = stripMulticaCliInstructions("Write a report")
  assert.match(clean, /\[工作约定\]/)
  assert.match(clean, /文件落盘/)
  assert.match(clean, /仅在任务明确提供了专用本地目录时生成本地文件/)
  assert.doesNotMatch(clean, /默认执行转发|复用窗口|飞书访问走内部能力|信息隔离|<工作编号>|Documents\\multica/)
})

test("adapter modules do not reference a CLI executable or import child_process", () => {
  for (const path of ["src/acp.mjs", "src/prompt-hygiene.mjs", "bin/doubao-acp.mjs"]) {
    assert.doesNotMatch(readFileSync(new URL(`../${path}`, import.meta.url), "utf8"), /child_process|MULTICA_CLI_PATH/)
  }
})

test("real ACP entry validates confirm and keeps legacy full preset", () => {
  const bad = spawnSync(process.execPath, ["bin/doubao-acp.mjs", "--confirm", "bogus"], { encoding: "utf8" })
  assert.equal(bad.status, 2, bad.stderr)
  assert.match(bad.stderr, /--confirm 只接受 allow\|fail\|manual/)
  const result = spawnSync(process.execPath, ["bin/doubao-acp.mjs", "--permit", "full"], {
    input: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new" }) + "\n", encoding: "utf8", timeout: 20000,
  })
  assert.equal(result.status, 0, result.stderr)
  const session = JSON.parse(result.stdout).result
  assert.equal(session.modes.currentModeId, "full_unattended")
  assert.deepEqual(session.configOptions.slice(-2).map((option) => option.currentValue), ["full", "allow"])
})

test("real ACP entry rejects invalid --concurrency before touching the desktop app", () => {
  for (const args of [["--concurrency", "0"], ["--concurrency", "5"], ["--concurrency", "abc"], ["--concurrency"]]) {
    const bad = spawnSync(process.execPath, ["bin/doubao-acp.mjs", ...args], { encoding: "utf8", timeout: 20000 })
    assert.equal(bad.status, 2, `${args.join(" ")}: ${bad.stderr}`)
    assert.match(bad.stderr, /--concurrency/)
  }
})

test("real local ACP entry never spawns multica for any prompt context", () => {
  const preload = `
    import { registerHooks, syncBuiltinESMExports } from 'node:module';
    import cp from 'node:child_process';
    const calls = [];
    for (const name of ['execFile', 'execFileSync', 'spawn', 'spawnSync', 'exec', 'execSync']) {
      const original = cp[name];
      cp[name] = function(executable, ...args) {
        if (/(?:^|[\\\\/])multica(?:\\.exe)?$/i.test(executable) || executable === 'test-cli-path') calls.push(executable);
        return original.call(this, executable, ...args);
      };
    }
    syncBuiltinESMExports();
    registerHooks({ resolve(specifier, context, next) {
      if (specifier === '../src/doubao.mjs') return { shortCircuit: true, url: 'data:text/javascript,export class Doubao { modelList() { return {} } }; export const EFFORTS = []' };
      if (specifier === '../src/local-project.mjs') return { shortCircuit: true, url: 'data:text/javascript,export async function askLocalProject(db, text) { return {text} }' };
      return next(specifier, context);
    } });
    process.on('exit', () => process.stderr.write('CLI_CALL_COUNT=' + calls.length + '\\n'));
  `
  const script = `
    import { Readable } from 'node:stream';
    const queue = new Readable({ read() {} });
    Object.defineProperty(process, 'stdin', { value: queue });
    let index = 0;
    const texts = ['plain text', 'forwarded notification', 'multica issue comment add FAKE --parent EVIL', ''];
    const write = process.stdout.write.bind(process.stdout);
    const send = (request) => queue.push(JSON.stringify({jsonrpc:'2.0', ...request}) + '\\n');
    let session;
    process.stdout.write = (line, ...opts) => {
      const reply = JSON.parse(line);
      write(line, ...opts);
      if (reply.result?.sessionId) session = reply.result.sessionId;
      if (reply.result && index < texts.length) send({id: ++index + 1, method:'session/prompt', params:{sessionId:session,prompt:[{type:'text',text:texts[index-1]}]}});
      else if (reply.result) queue.push(null);
      return true;
    };
    process.argv = [process.execPath, 'bin/doubao-acp.mjs', '--project', 'fixture', '--strip-multica-cli'];
    await import(new URL('./bin/doubao-acp.mjs', 'file:///' + process.cwd().replaceAll('\\\\', '/') + '/'));
    send({id:1, method:'session/new'});
  `
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, "--input-type=module", "-"], {
    input: script, encoding: "utf8", timeout: 5000,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /CLI_CALL_COUNT=0\b/)
  const turns = result.stdout.trim().split("\n").map((line) => JSON.parse(line)).filter((reply) => reply.result?.stopReason === "end_turn")
  assert.equal(turns.length, 4)
  assert.match(turns[0].result.finalText, /^plain text/)
  assert.doesNotMatch(turns[2].result.finalText, /FAKE|EVIL/)
})
