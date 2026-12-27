import { Doubao } from "../src/doubao.mjs"
import { cwdToProject, listProjectPaths } from "../src/cwd-project.mjs"
const db = new Doubao()
const rows = await listProjectPaths(db)
console.log("rows:", JSON.stringify(rows, null, 1))
for (const c of ["C:\\Users\\alice\\Documents\\workspace\\demo-app", "C:\\Users\\alice\\Documents\\workspace\\sample-repo", "C:\\nope\\xyz"]) {
  const hit = await cwdToProject(db, c)
  console.log("match", c, "=>", JSON.stringify(hit))
}
process.exit(0)
