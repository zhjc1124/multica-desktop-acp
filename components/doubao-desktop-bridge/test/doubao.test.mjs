// Pure functions of the Doubao adapter: model-id derivation, 推理强度 mapping,
// model table building, menu/list parsing, quota folding, spent-allowance detection.
import test from "node:test"
import assert from "node:assert/strict"
import {
  effortFor,
  idFor,
  rateOf,
  tableFrom,
  lookup,
  listOf,
  quotaOf,
  spentNotice,
  maySpend,
  backAt,
  ratioOf,
  drawPrompt,
  installedAt,
  places,
  dataDir,
} from "../src/doubao.mjs"

test("idFor makes Doubao's menu names into model ids", () => {
  assert.equal(idFor("自动"), "auto")
  assert.equal(idFor("豆包 2.1 Lite"), "doubao-2.1-lite")
  assert.equal(idFor("豆包 2.1 Pro"), "doubao-2.1-pro")
  assert.equal(idFor("DeepSeek V4.1 Flash"), "deepseek-v4.1-flash")
  assert.equal(idFor("Kimi K3.1 Pro 高速"), "kimi-k3.1-pro-fast")
  assert.equal(idFor("GLM 5.3"), "glm-5.3")
  assert.match(idFor("完全中文"), /^model-[a-z0-9]+$/)
})

test("idFor gives the 147 档位 presets readable ids", () => {
  assert.equal(idFor("轻快"), "quick")
  assert.equal(idFor("均衡"), "balanced")
  assert.equal(idFor("深入"), "deep")
  assert.equal(idFor("自动"), "auto")
})

test("tableFrom offers 自动 only when the list has it", () => {
  const rows = [
    { label: "轻快", lines: ["0.01x"] },
    { label: "均衡", lines: ["0.25x"] },
    { label: "GLM 5.4", key: "12263429378", efforts: ["低", "高", "最高"], effort: "高" },
  ]
  const t = tableFrom(rows)
  assert.deepEqual(Object.keys(t).sort(), ["balanced", "glm-5.4", "quick"])
  assert.equal(t.auto, undefined)
  assert.equal(lookup(t, "quick").label, "轻快")
  assert.equal(lookup(t, "轻快").rate, 0.01)
  assert.equal(lookup(t, "12263429378").label, "GLM 5.4")
  // the same list with 自动 in it still offers auto
  const withAuto = tableFrom([...rows, { label: "自动", key: "9" }])
  assert.equal(withAuto.auto.label, "自动")
  assert.equal(withAuto.auto.key, "9")
})

test("effortFor maps OpenAI reasoning_effort onto Doubao 推理强度, nearest/higher on ties", () => {
  const full = ["低", "中", "高", "极高", "最高"]
  assert.equal(effortFor("low", full), "低")
  assert.equal(effortFor("medium", full), "中")
  assert.equal(effortFor("high", full), "高")
  assert.equal(effortFor("xhigh", full), "极高")
  assert.equal(effortFor("max", full), "最高")
  assert.equal(effortFor("none", full), "低")
  assert.equal(effortFor("", full), "")
  // nearest when the model lacks the exact level; a tie goes higher
  assert.equal(effortFor("max", ["低", "中", "高"]), "高")
  assert.equal(effortFor("xhigh", ["低", "高"]), "高")
  assert.equal(effortFor("medium", ["低", "高"]), "高")
})

test("rateOf reads a 倍率 but ignores versions and context sizes", () => {
  assert.equal(rateOf(["2x 额度"]), 2)
  assert.equal(rateOf(["×0.5"]), 0.5)
  assert.equal(rateOf(["消耗 1.5 倍"]), 1.5)
  assert.equal(rateOf(["V4.1"]), 0)
  assert.equal(rateOf(["256K"]), 0)
})

test("tableFrom builds the model table and merges 自动", () => {
  const t = tableFrom([
    { label: "自动", key: "9", efforts: ["低", "中", "高"], effort: "中" },
    { label: "豆包 2.1 Pro", key: "5", efforts: ["低", "中", "高"], effort: "高", lines: ["0.65x"] },
  ])
  assert.deepEqual(Object.keys(t).sort(), ["auto", "doubao-2.1-pro"])
  assert.equal(t.auto.label, "自动")
  assert.equal(t["doubao-2.1-pro"].key, "5")
  assert.equal(t["doubao-2.1-pro"].rate, 0.65)
  assert.equal(lookup(t, "5").label, "豆包 2.1 Pro")
  assert.equal(lookup(t, "豆包 2.1 Pro").key, "5")
  assert.equal(lookup(t, "nope"), null)
})

test("listOf reads the 工作任务 (mode 3) model list with efforts", () => {
  const read = {
    conf: {
      mode_list: {
        item_list: [
          {
            mode_id: "3",
            model_list: {
              item_list: [
                {
                  name: "自动",
                  model_item_key: "9",
                  reasoning_effort_config: { option_list: [{ name: "低", level: 1 }, { name: "中", level: 2 }], default_level: 2 },
                  tag_list: [{ text: "0.65x" }],
                },
              ],
            },
          },
        ],
      },
    },
  }
  const rows = listOf(read)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].label, "自动")
  assert.equal(rows[0].key, "9")
  assert.deepEqual(rows[0].efforts, ["低", "中"])
  assert.equal(rows[0].effort, "中")
  assert.deepEqual(rows[0].lines, ["0.65x"])
  assert.equal(listOf({ conf: {} }), null)
})

test("quotaOf folds window_limit_section into percent windows and amounts", () => {
  const start = Date.UTC(2026, 11, 1)
  const end = Date.UTC(2026, 11, 8)
  const read = {
    body: {
      data: {
        current_subscription: { display: { short_name: "标准套餐" } },
        window_limit_section: {
          window_limit_groups: [
            {
              feature_group_name: "豆包",
              window_limits: [{ used_percent: 53.8, start_time: start, end_time: end, used_amount: "1,400", total_amount: "2,600" }],
            },
          ],
        },
        incentive_quota_section: {
          window_limit_groups: [{ feature_group_name: "活动赠送额度", window_limits: [{ used_percent: 10, start_time: 0, end_time: 0 }] }],
        },
      },
    },
  }
  const u = quotaOf(read)
  assert.equal(u.plan, "标准套餐")
  assert.equal(u.windows.length, 2)
  assert.equal(u.windows[0].name, "每周")
  assert.equal(u.windows[0].display, "1,400 / 2,600 额度")
  assert.equal(u.windows[0].amount, 1400)
  assert.equal(u.windows[1].name, "活动赠送额度")
  assert.equal(u.windows[1].used, 10)
})

test("spentNotice recognises Doubao's spent-allowance reply; maySpend holds partials", () => {
  const whole = "本月额度已用完，下个月恢复为你服务。升级到标准套餐畅享更多额度。"
  assert.deepEqual(spentNotice(whole), { words: whole.replace(/\s*\n\s*/g, " "), when: "下个月" })
  assert.equal(spentNotice("这是一个正常回答，额度还够。"), null)
  assert.equal(maySpend(""), true)
  assert.equal(maySpend("本月"), true)
  assert.equal(maySpend("本月额度已用完"), true)
  assert.equal(maySpend("本月额度还很充足"), false)
  // backAt is the instant that is Beijing-local next month after 2026-12-15
  const at = backAt("下个月", Date.UTC(2026, 11, 15))
  assert.equal(new Date(at + 8 * 3600000).toISOString().slice(0, 7), "2027-01")
})

test("ratioOf and drawPrompt", () => {
  assert.equal(ratioOf("1536x1024"), "3:2")
  assert.equal(ratioOf("16:9"), "16:9")
  assert.equal(ratioOf("2K"), "")
  const p = drawPrompt({ prompt: "一只猫", n: 2, size: "1536x1024" })
  assert.match(p, /生成 2 张图片/)
  assert.match(p, /画面比例 3:2/)
  assert.match(p, /一只猫/)
})

test("Windows app discovery: places, installedAt, dataDir", () => {
  const APPS = [{ name: "豆包工作", win: ["DoubaoWork", "Application", "app", "DoubaoWork.exe"], sub: "doubaowork" }]
  const ps = places(APPS[0], "win32", "C:\\Users\\x")
  assert.ok(ps[0].endsWith("DoubaoWork\\Application\\app\\DoubaoWork.exe"))
  const found = installedAt(APPS[0], ['"D:\\Apps\\DoubaoWork\\DoubaoWork.exe" /S'], "win32")
  assert.ok(found.some((p) => p.toLowerCase().endsWith("doubaowork.exe")))
  assert.ok(dataDir("win32", "C:\\Users\\x").endsWith("magpie-doubao-work"))
})
