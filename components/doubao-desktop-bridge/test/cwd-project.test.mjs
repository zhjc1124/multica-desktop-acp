import test from "node:test"
import assert from "node:assert/strict"
import { norm, matchProject, cwdToProject } from "../src/cwd-project.mjs"

const isWin = process.platform === "win32"

test("norm：Windows 路径分隔符与大小写归一", { skip: !isWin }, () => {
  assert.equal(norm("C:\\Ws\\Sub\\"), "c:\\ws\\sub")
  assert.equal(norm("c:/ws/sub"), "c:\\ws\\sub")
  assert.equal(norm("~\\Ws"), (process.env.USERPROFILE || "").toLowerCase() + "\\ws")
})

test("matchProject：精确 > 最长前缀 > 文件夹名 > 后缀", { skip: !isWin }, () => {
  const rows = [
    { name: "Root", path: "C:\\ws", folderName: "ws" },
    { name: "Sub", path: "C:\\ws\\sub", folderName: "sub" },
    { name: "Other", path: "D:\\other", folderName: "other" },
  ]
  // 嵌套项目时取最长前缀（内层），不再取第一个命中
  assert.equal(matchProject(rows, "C:\\ws\\sub\\deeper")?.name, "Sub")
  assert.equal(matchProject(rows, "C:\\ws\\sub")?.name, "Sub")
  assert.equal(matchProject(rows, "C:\\ws\\task")?.name, "Root")
  assert.equal(matchProject(rows, "D:\\other\\x")?.name, "Other")
  assert.equal(matchProject(rows, "E:\\nowhere"), null)
  // 匹配方式标记（用于日志/调试）
  assert.equal(matchProject(rows, "C:\\ws\\sub")?.how, "exact")
  assert.equal(matchProject(rows, "C:\\ws\\task")?.how, "prefix")
})

test("matchProject：文件夹名与后缀兜底", { skip: !isWin }, () => {
  const rows = [{ name: "sample-repo", path: "C:\\deep\\nested\\sample-repo", folderName: "" }]
  assert.equal(matchProject(rows, "C:\\somewhere\\else\\sample-repo")?.name, "sample-repo")
})

const root = isWin ? "C:\\ws" : "/ws"
const inner = root + (isWin ? "\\sub" : "/sub")
const cwd = inner + (isWin ? "\\deeper" : "/deeper")
const row = (name, path) => ({ name, atp: JSON.stringify({ folder_path: path }) })
const outer = row("Root", root)

for (const [label, rows, expected] of [
  ["嵌套项目选择最长目录前缀", [outer, row("Sub", inner)], { name: "Sub", path: inner }],
  ["快照无记录", [], null],
  ["畸形记录无法提取路径", [{ name: "Invalid", atp: "{broken" }], null],
  ["合法记录与目录不匹配", [row("Other", isWin ? "D:\\other" : "/other")], null],
]) {
  test(`cwdToProject：${label}`, async () => {
    const db = { connect: async () => ({
      async eval(source) {
        assert.match(source, /conversation-list-data-project-v4/)
        return rows
      },
      close() {},
    }) }
    assert.deepEqual(await cwdToProject(db, cwd), expected)
  })
}

test("listProjectPaths does not close shared db.page", async () => {
  let closed = false
  const sharedPage = {
    async eval() { return [] },
    close() { closed = true },
  }
  const db = {
    page: sharedPage,
    connect: async () => sharedPage,
  }
  assert.equal(await cwdToProject(db, cwd), null)
  assert.equal(closed, false)
})
