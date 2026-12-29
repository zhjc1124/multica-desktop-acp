---
name: doubao-work
description: Run one Doubao Work turn through the local ACP adapter: Text Mode plain text in and out, file outputs verified by the harness; zero Multica calls in this path.
---

# Doubao Work handoff

Locate this repository root from this file: `../..` relative to `skills/doubao-work/SKILL.md`. Resolve `bin/doubao-harness.mjs` from that root, not the caller's current directory. Requires Node 22+ and a signed-in Doubao desktop instance for real runs.

An outer agent owns all Multica decisions: this path makes **zero Multica CLI calls** — never post, never change an issue status from here, and do not make Doubao run `multica` commands or infer issue/parent IDs from its text.

## 外层封装（DoubaoWrapper）约定

这些是**外层 agent（DoubaoWrapper）自己要遵守的路由规则**，不写进发给豆包工作的任务提示：

1. **默认执行转发**：任务里的操作（信息检索、文件与目录读写、整理计算、文档/表格处理、内容生成等）默认通过本 skill（`bin/doubao-harness.mjs`）转发给豆包工作直接执行并返回结果，不要自己动手做或只给步骤；仅当确实超出豆包工作能力时才自己处理，并说明原因。
2. **复用窗口与对话**：复用已登录的豆包工作窗口和同一工作的对话（adapter 会按工作恢复现场），不要每次新建任务或重开窗口，任务完成也不要关闭窗口。
3. **飞书走内部能力**：任务需要飞书聊天记录、飞书文档、飞书日历等内容时，转发给豆包工作用其内置的飞书能力获取；不要自己打开飞书客户端，也不要做桌面操控或模拟点击。
4. **信息隔离**：转发时只提供任务需要的目录与信息（`--cwd`/`--allowed-root`/`--workspace-info`），不要把其他 Multica 相关内容带进任务文本。

## 选择生产或开发入口

生产调用从发布安装目录启动 `bin/doubao-harness.mjs`，入口在启动时选定快照，默认从同一快照启动 adapter。发布、查看和回滚分别使用 `npm run release -- publish`、`npm run release -- status` 和 `npm run release -- rollback`，均在源码检出目录执行。部署时可以从 `status` 的 `entryPaths.harness` 取得生产入口。开发验证从源码检出目录启动 harness 并传 `--channel dev`。

`--channel` 优先于 `DOUBAO_ACP_CHANNEL`。`prod` 默认沿用现有数据和登录状态，`dev` 使用独立数据目录，首次使用需要在对应窗口登录。`DOUBAO_WORK_HOME` 始终优先于通道默认路径。通道取值错误时退出码为 `2`。

## Default: Text Mode (plain text in, plain text out)

```sh
node <repo>/bin/doubao-harness.mjs --prompt "Summarise the repository" --workspace-info "repo: doubao-acp; branch: main"
```

| Flag | Default | Meaning |
|---|---|---|
| `--mode` | `local` | DoubaoWrapper 强制默认 local（项目绑定 `multica`）；显式 `--mode cloud` 才走云（此时不能带 `--project`/`--cwd`） |
| `--project` | `multica` | Doubao 项目名，默认绑定 `multica`；local 模式下可用其他项目名覆盖 |
| `--cwd` | unset | Doubao working directory and the default verification root |
| `--permit` | `full` | `full` grants Doubao full permission (default), `auto` asks on demand, `ask` always asks |
| `--confirm` | `allow` | `allow` auto-clicks the allow button on confirmation cards, `fail` aborts on an unexpected confirmation card, `manual` waits for a person |
| `--model` | `glm-5.4` | Recommended: `glm-5.4` for general work, `kimi-k3.1-pro` for long-form and chat-heavy tasks |
| `--effort` | unset | `low`, `medium`, `high`, `xhigh` or `max` |
| `--workspace-info` | empty | Extra plain-text context, rendered as the `[工作区信息]` block |
| `--work-id` | stable chat/work id | Work identifier (e.g. `DEMO-12`, or a 36-character UUID); scopes output to `<base>/<work-id>` and reuses the same Doubao dialog for that id. Default priority: `--work-id` > `DOUBAO_WORK_ID` > `MULTICA_CHAT_ID` > `MULTICA_ISSUE_ID` > `OPENCODE_SESSION_ID` > shared `chat`. A per-run task id (`MULTICA_TASK_ID`) is never used as a dialog key |
| `--on-resume-missing` | `fail` | `fail` (default) refuses to send when the bound dialog cannot be restored; `recreate` starts a new dialog and rebinds the work |
| `--allowed-root` | derived | Explicit verification root; may repeat and overrides the defaults |
| `--output` | `text` | `text` prints the reply body, `json` prints `{ok,text,documents}` |
| `--channel` | `prod` | `prod` 沿用生产数据，`dev` 使用独立的开发数据 |
| `--acp-cmd` | `<repo>/bin/doubao-acp.mjs` | Adapter entry point |

Rules the harness applies:

- `--mode cloud` cannot be combined with `--project` or `--cwd`. Every invalid flag value or conflicting combination exits `2` before any Doubao process starts.
- `--work-id` scopes one work dialog and its default output folder: the harness creates `<base>/<work-id>` (base = `--cwd`, a single `--allowed-root`, default `<home>/Documents/multica/DoubaoWork`), narrows the `OUTPUT_FILE` verification root to it, and turns turns with the same work-id into the same Doubao dialog. The project stays the default `multica` (bound to `Documents/multica`): output documents default to the work folder, and Doubao can still read and write other files.
- Long tasks belong in `--mode local`: local waits on the stop-button liveness signal and has no fixed total cap (the idle watchdog only aborts when the task is not running and nothing changes for 10 min); cancel manually when needed. Cloud aborts when no reply block appears within 120 s — multi-minute research tasks misjudge there.
- The task text and `--workspace-info` are cleaned **line by line**: a line containing a recognisable Multica CLI command (`multica issue comment add`/`status`, `--content-file`, `--content-stdin`, `--idempotency-key`, the Multica CLI environment variable) is dropped as a whole line. If business text shares that line with a command, the business text is dropped too — keep commands on their own lines. Ordinary paths such as `C:\Users\alice\Documents\multica` are kept.
- A task that is empty after cleaning fails with `doubao_empty_prompt` (exit `2`) before any Doubao process starts; an empty `--workspace-info` is simply omitted.

## Documents: `OUTPUT_FILE:`

Ask Doubao to append one line per produced file:

```
OUTPUT_FILE: <path>
```

The harness removes every `OUTPUT_FILE:` line from the reply body and verifies at most five distinct paths through `readVerifiedFile` in `src/verified-file.mjs` (confined to the verification roots, 512 KiB per file). `--output text` appends a `[OUTPUT_FILES]` block:

```
[OUTPUT_FILES]
- [verified] report.md (6144 bytes)
- [unverified:doubao_handoff_path_denied] ../secret.txt (...)
```

- `reportedPath` is only a hint. The harness never resolves it a second time, so the outer consumer must verify the file again through its own reader before using it.
- A **relative** `reportedPath` is anchored at the first verification root, which by default is the `--cwd` directory. Resolve it against that root, not the caller's directory.
- Paths outside the verification roots, missing files and files over 512 KiB are marked `verified: false` with the reader's original error code. A reply keeps its body; an empty body with no verified document exits `1` (`doubao_empty_reply`).
- More than five entries are never dropped silently: the extras are listed with `doubao_handoff_too_many`.
- An explicit non-`multica` `--project`, or `--mode cloud`, has no default verification root; pass `--allowed-root` when documents are expected.

## Window lifetime, dialog holding and parallelism

- The adapter starts the Doubao Work window **outside the caller's Windows job object** (`CREATE_BREAKAWAY_FROM_JOB`, with a shell-launch fallback). A completed, timed-out or interrupted turn never closes the window or kills the desktop process; only the in-page stop control cancels an unfinished turn. Later turns attach to the same running window, so a caller finishing does not lose the signed-in session.
- Each `--work-id` owns one persistent dialog. The work scope key is stable: it does not include the working directory, so passing a different `--cwd` for the same work still resumes the same dialog. The binding is stored as JSON (`conversationId`, `url`, `updatedAt`) and older plain-URL bindings are still readable; `chrome://` and `doubaowork://` URLs with or without a trailing slash identify the same dialog.
- Recovery first asks the app's own history list to reopen the bound dialog, then falls back to a cold navigation with a message-backfill wait. A dialog that is still generating is rejected without a second write. By default an unrecoverable dialog fails closed with `doubao_resume_unavailable` and does not overwrite the binding; use `--on-resume-missing recreate` only when a fresh dialog is intended.
- Parallel capability was measured on the real signed-in client (client 147.0.7727.149) with `node scripts/verify-parallel.mjs --mode both --rounds 2 --output json`. Two independent CDP page targets ran at once: both were busy at the same instant, their busy windows overlapped, reply text and conversation IDs stayed isolated, and each dialog accepted a follow-up. Cloud mode passed both rounds; the earlier run's local mode passed reply/conversation isolation and overlap but did not exercise output-file isolation, so that overall verdict was `PARTIAL`. The full machine-readable evidence is produced by that script; re-run it after any client upgrade before changing the concurrency architecture.

## Parallel turns: `--concurrency` and the page pool

- `--concurrency <N>` (text harness and ACP adapter) or `DOUBAO_MAX_CONCURRENCY` sets how many turns run at once: an integer `1..4`, priority `--concurrency` > `DOUBAO_MAX_CONCURRENCY` > default `2`. Anything else is refused with exit code `2` before any subprocess or the desktop app is started. `--concurrency 1` (or `DOUBAO_MAX_CONCURRENCY=1`) is the strict serial path of the previous release: one window, one global lock.
- With a work scope (`--work-id`, or the ACP session id when no `--work-id` is fixed) and concurrency above 1, each turn holds its **work's own lock** (`<dataDir>/locks/work-<sha256>.lock`) and leases a chat page from the cross-process **page pool** (`<dataDir>/page-leases/<targetId>.json`, guarded by the short `<dataDir>/pool.lock`). Different works run on different pages at once; the same work is always serialized on its one dialog, across processes. The work lock is always taken before the short pool lock, never the other way round.
- A page already showing the work's dialog is picked first (warm reuse: the follow-up turn resumes with no cold navigation). When every page is busy the pool opens one more with `Target.createTarget`, up to the concurrency limit; when that fails it logs `multi_page_unavailable` to stderr and waits for an existing page instead (effective concurrency 1) — the turn is never lost. A new page that renders no `create_office_task_button` is already a blank task when it sits on `/chat` with nothing sent; one that is not is reset by navigating to the blank chat URL.
- Leases whose holder died or stopped heart-beating (5 minutes) are recovered on the next acquire. Idle secondary pages are closed after 10 minutes or beyond `maxWarmPages`; **the primary window is never closed**, so the signed-in session outlives every turn.
- **Local mode** (files written on this computer) is pinned to the primary window, one turn at a time (`DEFAULT_LOCAL_PARALLEL = false` in `src/concurrency.mjs`). An earlier gate run passed local mode 2/2 rounds with isolated output files, but the latest full run was `PARTIAL` (the client wrote no output files for two rounds), so local file isolation is not stable enough to enable by default. Cloud mode passed 2/2 rounds and the two-process `--concurrency 2` harness check passed (overlap, isolated replies and dialogs, warm follow-ups, same-work queue); an earlier cloud `isolated=false` was traced to the probe stopping on an empty-text reply snapshot, not to cross-page leakage or the page pool. `DOUBAO_LOCAL_PARALLEL=1` overrides the default only after `scripts/verify-parallel.mjs --mode both --rounds 2 --output json` reports `PASS` for every mode on the client in use.
- Rolling back: pass `--concurrency 1` (no code change), or revert the commit; existing `work-conversations` bindings stay readable. The outer agent's `max_concurrent_tasks` is a platform setting and must be raised to match `--concurrency` by an administrator for two platform chats to really dispatch at once.

## Exit codes

- `0` — reply captured (and any reported documents verified).
- `1` — failed or uncertain (`doubao_empty_reply`, adapter errors, timeouts).
- `2` — invalid arguments or empty cleaned prompt.
