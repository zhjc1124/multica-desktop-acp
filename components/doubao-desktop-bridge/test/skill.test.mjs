import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"

test("reusable skill has frontmatter and an existing harness entry", () => {
  const skill = fs.readFileSync(new URL("../skills/doubao-work/SKILL.md", import.meta.url), "utf8")
  assert.match(skill, /^---\r?\nname: doubao-work\r?\ndescription: [^\r\n]+\r?\n---/)
  assert.match(skill, /bin\/doubao-harness\.mjs/)
  assert.equal(fs.existsSync(new URL("../bin/doubao-harness.mjs", import.meta.url)), true)
})

test("skill documents Text Mode defaults, output files and the zero-CLI boundary", () => {
  const skill = fs.readFileSync(new URL("../skills/doubao-work/SKILL.md", import.meta.url), "utf8")
  for (const term of ["Text Mode", "zero Multica CLI calls", "--mode", "--project", "--cwd", "--permit", "--confirm", "--model", "--effort", "--workspace-info", "--output", "--allowed-root", "glm-5.4", "kimi-k3.1-pro", "OUTPUT_FILE:", "[OUTPUT_FILES]", "reportedPath", "first verification root", "whole line", "readVerifiedFile", "512 KiB", "doubao_empty_prompt", "doubao_empty_reply", "doubao_handoff_too_many", "doubao_handoff_path_denied", "--work-id", "--on-resume-missing", "DOUBAO_WORK_ID", "MULTICA_CHAT_ID", "MULTICA_ISSUE_ID", "CREATE_BREAKAWAY_FROM_JOB", "scripts/verify-parallel.mjs", "PARTIAL"]) {
    assert.ok(skill.includes(term), term)
  }
  assert.match(skill, /^## Default: Text Mode/m)
  assert.match(skill, /line by line/)
  assert.match(skill, /verify the file again/)
})

test("skill and adapter docs record the concurrency flag, the pool's degradation and the local-mode decision", () => {
  const skill = fs.readFileSync(new URL("../skills/doubao-work/SKILL.md", import.meta.url), "utf8")
  const doc = fs.readFileSync(new URL("../docs/ACP-ADAPTER.md", import.meta.url), "utf8")
  for (const text of [skill, doc]) {
    for (const term of ["--concurrency", "DOUBAO_MAX_CONCURRENCY", "DOUBAO_LOCAL_PARALLEL", "DEFAULT_LOCAL_PARALLEL", "multi_page_unavailable", "max_concurrent_tasks", "page-leases", "verify-parallel.mjs"]) assert.ok(text.includes(term), term)
    assert.match(text, /1\.\.4/)
  }
  assert.match(skill, /## Parallel turns: `--concurrency` and the page pool/)
})
