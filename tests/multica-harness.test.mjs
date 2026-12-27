import test from "node:test"
import assert from "node:assert/strict"
import { applyMulticaActions, runWorkflow } from "../harness/multica-harness.mjs"

test("workflow keeps Multica actions in the harness and out of provider prompt", async () => {
  const events = []
  const result = await runWorkflow({
    provider: { command: "gemini-acp", args: ["--model", "neon"] },
    prompt: "Summarize the change.",
    cwd: "C:\\work\\repo",
    model: "neon",
    issue: { id: "TASK-7", parent: "COMMENT-2", commentFromAnswer: true, status: "done" },
  }, {
    providerRunner: async (input) => {
      events.push(["provider", input])
      return "Completed summary"
    },
    cliRunner: async (command, args, options) => events.push(["cli", command, args, options]),
  })

  assert.equal(result.answer, "Completed summary")
  assert.equal(result.issueActionsApplied, true)
  assert.equal(events.length, 3)
  assert.deepEqual(events[0][1], {
    command: "gemini-acp", args: ["--model", "neon"], prompt: "Summarize the change.",
    cwd: "C:\\work\\repo", model: "neon", effort: undefined,
  })
  assert.deepEqual(events[1][2].slice(0, 8), ["issue", "comment", "add", "TASK-7", "--parent", "COMMENT-2", "--content-stdin", "--idempotency-key"])
  assert.match(events[1][2][8], /^[a-f0-9]{64}$/)
  assert.equal(events[1][3].input, "Completed summary")
  assert.deepEqual(events[2][2], ["issue", "status", "TASK-7", "done"])
})

test("comment retries use a stable idempotency key", async () => {
  const calls = []
  const issue = { id: "TASK-7", commentFromAnswer: true }
  await applyMulticaActions(issue, { answer: "same text", run: async (...args) => calls.push(args) })
  await applyMulticaActions(issue, { answer: "same text", run: async (...args) => calls.push(args) })
  assert.equal(calls[0][1].at(-1), calls[1][1].at(-1))
  assert.equal(calls[0][2].input, "same text")
})

test("provider failure prevents every Multica CLI action", async () => {
  let cliCalled = false
  await assert.rejects(runWorkflow({
    provider: { command: "gemini-acp" }, prompt: "Do work", issue: { id: "TASK-7", status: "done" },
  }, {
    providerRunner: async () => { throw new Error("provider failed") },
    cliRunner: async () => { cliCalled = true },
  }), /provider failed/)
  assert.equal(cliCalled, false)
})

test("invalid issue action is rejected before CLI execution", async () => {
  let cliCalled = false
  await assert.rejects(applyMulticaActions({ id: "bad id", status: "done" }, {
    run: async () => { cliCalled = true },
  }), { code: "issue_id_invalid" })
  assert.equal(cliCalled, false)
})

test("invalid reply parent is rejected before CLI execution", async () => {
  let cliCalled = false
  await assert.rejects(applyMulticaActions({ id: "TASK-7", parent: "bad id", comment: "reply" }, {
    run: async () => { cliCalled = true },
  }), { code: "issue_parent_invalid" })
  assert.equal(cliCalled, false)
})
