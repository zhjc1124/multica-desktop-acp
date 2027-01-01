import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { MAX_CONCURRENCY } from "../components/doubao-desktop-bridge/src/concurrency.mjs"
import { parseRuntimeArgs, buildDoubaoArgs, buildGeminiBridgeEnv, GEMINI_BRIDGE_CAPACITY_LIMIT } from "../harness/acp-runtime.mjs"

// The README files must describe the concurrency the code implements.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const readme = (name) => fs.readFileSync(path.join(root, name), "utf8").replace(/\r\n/g, "\n")

// Without --concurrency the runtime queue takes its default and the same
// default is passed to the adapter, so both run the same number of turns at
// once. The README states the number, so it is read from the code here. The
// default equals the ceiling, so stating it also states the maximum.
const runtimeDefault = parseRuntimeArgs(["--driver", "doubao"]).concurrency
const adapterArgsByDefault = buildDoubaoArgs({ mode: "local", project: "p", concurrency: runtimeDefault, concurrencyExplicit: false })
const adapterDefault = Number(adapterArgsByDefault[adapterArgsByDefault.indexOf("--concurrency") + 1])
assert.equal(adapterDefault, runtimeDefault, "without the flag the adapter receives the default of the runtime")
assert.equal(runtimeDefault, MAX_CONCURRENCY, "the default is the ceiling, so the README states the maximum when it states the default")

// The Gemini bridge is told how many turns it may run at once through its
// environment, so the registration example states that same number. It is read
// from the code here instead of being written down.
const geminiBridgeCapacity = Number(
  buildGeminiBridgeEnv({}, parseRuntimeArgs(["--driver", "gemini"]).concurrency).GEMINI_BRIDGE_MAX_RUNNING,
)

function section(text, heading) {
  const lines = text.split("\n")
  const start = lines.findIndex((line) => line.startsWith(heading))
  assert.notEqual(start, -1, `heading not found: ${heading}`)
  const end = lines.findIndex((line, i) => i > start && line.startsWith("#"))
  return lines.slice(start, end === -1 ? undefined : end).join("\n")
}

function bullet(sectionText, label) {
  const found = sectionText.split("\n").find((line) => line.startsWith(`- **${label}**`))
  assert.ok(found, `bullet not found: ${label}`)
  return found
}

const cases = [
  {
    file: "README.md",
    doubaoHeading: "### 1. Doubao Work",
    geminiHeading: "### 2. Gemini Desktop",
    parallelLabel: "Parallel turns",
    range: new RegExp(`(?:1\\.\\.${MAX_CONCURRENCY}|an integer from 1 to ${MAX_CONCURRENCY})`),
    runsAtOnce: /turns of different works[^]*?run at the same time/,
    localByDefault: /`local` mode[^]*?on by default/,
    queue: new RegExp(`up to ${runtimeDefault} turns`),
    pages: new RegExp(`up to ${adapterDefault} chat pages`),
    invalid: /exit code 2/,
    geminiRange: new RegExp(`(?:1\\.\\.${GEMINI_BRIDGE_CAPACITY_LIMIT}|an integer from 1 to ${GEMINI_BRIDGE_CAPACITY_LIMIT})`),
    geminiRunsAtOnce: /turns of different works[^]*?run at the same time/,
    geminiOwnConversation: /own conversation/,
    geminiCapacity: new RegExp(`at most ${GEMINI_BRIDGE_CAPACITY_LIMIT} turns at once`),
    geminiOneTurn: /`--concurrency 1`[^]*?one turn at a time/,
  },
  {
    file: "README.zh-CN.md",
    doubaoHeading: "### 1. 豆包工作 Doubao Work",
    geminiHeading: "### 2. Gemini Desktop",
    parallelLabel: "并行回合",
    range: new RegExp(`(?:1\\.\\.${MAX_CONCURRENCY}|1 到 ${MAX_CONCURRENCY})`),
    runsAtOnce: /不同工作的回合[^]*?同时运行/,
    localByDefault: /`local` 模式默认开启并行/,
    queue: new RegExp(`最多同时放行 ${runtimeDefault} 个回合`),
    pages: new RegExp(`最多在 ${adapterDefault} 个对话页上`),
    invalid: /退出码 2/,
    geminiRange: new RegExp(`(?:1\\.\\.${GEMINI_BRIDGE_CAPACITY_LIMIT}|1 到 ${GEMINI_BRIDGE_CAPACITY_LIMIT})`),
    geminiRunsAtOnce: /不同工作的回合[^]*?同时运行/,
    geminiOwnConversation: /独立会话/,
    geminiCapacity: new RegExp(`最多同时运行 ${GEMINI_BRIDGE_CAPACITY_LIMIT} 个回合`),
    geminiOneTurn: /`--concurrency 1`[^]*?一次一个回合/,
  },
]

for (const c of cases) {
  test(`${c.file}: the concurrency flag is documented and the fixed limits are gone`, () => {
    const text = readme(c.file)
    assert.match(text, /--concurrency/, "--concurrency is named")

    for (const stale of ["maxConcurrency=1", "shared concurrency 1", "共享并发 1"]) {
      assert.equal(text.includes(stale), false, `${c.file} still says: ${stale}`)
    }

    assert.doesNotMatch(text, /runtime concurrency <doubao-runtime-id> 1\b/, "the Doubao example still fixes the client setting at 1")
    assert.match(
      text,
      new RegExp(`runtime concurrency <gemini-runtime-id> ${geminiBridgeCapacity}\\b`),
      "the Gemini example states the capacity the bridge receives",
    )
  })

  test(`${c.file}: the Doubao Work bullet states the implemented behaviour`, () => {
    const line = bullet(section(readme(c.file), c.doubaoHeading), c.parallelLabel)

    assert.match(line, new RegExp(`--concurrency N[^]*?[（(]${c.range.source}`), `the bullet names --concurrency and the range 1..${MAX_CONCURRENCY}`)
    assert.match(line, c.runsAtOnce, "the bullet says that turns of different works run at the same time")
    assert.match(line, c.localByDefault, "the bullet says that local mode is on by default")
    assert.match(line, /DOUBAO_LOCAL_PARALLEL=0/, "the bullet names the switch that keeps local turns on the primary window")
    assert.match(line, /primary window|主窗口/, "the bullet names the primary window")

    assert.match(line, c.queue, `the bullet states the ${runtimeDefault} turns of the runtime queue without the flag`)
    assert.match(line, c.pages, `the bullet states the ${adapterDefault} chat pages of the adapter without the flag`)
    assert.match(line, c.invalid, "the bullet states the exit code of an invalid value")
  })

  test(`${c.file}: the Gemini Desktop bullet describes the implemented behaviour`, () => {
    const line = bullet(section(readme(c.file), c.geminiHeading), c.parallelLabel)

    assert.match(line, new RegExp(`--concurrency N[^]*?[（(]${c.geminiRange.source}`), `the bullet names --concurrency and the range 1..${GEMINI_BRIDGE_CAPACITY_LIMIT}`)
    assert.match(line, c.geminiRunsAtOnce, "the bullet says that turns of different works run at the same time")
    assert.match(line, c.geminiOwnConversation, "the bullet says that each turn uses its own conversation")
    assert.match(line, c.geminiCapacity, `the bullet states the ceiling of ${GEMINI_BRIDGE_CAPACITY_LIMIT} turns at once`)
    assert.match(line, c.geminiOneTurn, "the bullet says that --concurrency 1 returns to one turn at a time")
  })
}
