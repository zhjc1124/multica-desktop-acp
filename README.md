# multica-desktop-acp

[![CI](https://github.com/zhjc1124/multica-desktop-acp/actions/workflows/ci.yml/badge.svg)](https://github.com/zhjc1124/multica-desktop-acp/actions/workflows/ci.yml)

[English](README.md) | [简体中文](README.zh-CN.md)

**Connect [Multica](https://github.com/multica-ai/multica) to Doubao Work (豆包工作) and Gemini Desktop on Windows via ACP v1 — running silently on invisible Win32 isolated desktops with zero focus stealing, full Chat/Issue closed-loop support, and a modular protocol adapter layer.**

Built with reference to [`magpie-community/plugins` (`packages/doubao-work`)](https://github.com/magpie-community/plugins/tree/main/packages/doubao-work) (MIT) and [`Uderwood-TZ/gemini-desktop-bridge`](https://github.com/Uderwood-TZ/gemini-desktop-bridge) (MIT).

## Architecture

```mermaid
flowchart TD
    M["Multica (or other ACP v1 client)"] --> R["ACP v1 Runtime (harness/acp-runtime.mjs)"]
    R --> P["Protocol Adapter (--adapter multica | none)"]

    subgraph AdapterLayer ["adapters/multica/"]
        P1["sanitize.mjs — Prompt & env isolation"]
        P2["bridge.mjs — Chat fast path / Issue closed loop / KB & skill prefetch"]
    end
    P --> P1
    P --> P2

    R --> H["Desktop Agent Harness (harness/desktop-harness.mjs)"]
    H --> H1["Task Queue (up to 4 turns at once, see --concurrency)"]
    H --> H2["Session Reuse (chat_session_id / issue_id)"]
    H --> H3["Idle Detection, Cancel & Recovery"]
    H --> H4["Streaming Result Delivery"]

    H --> X["Doubao Driver (harness/drivers/doubao-driver.mjs)"]
    H --> Y["Gemini Driver (harness/drivers/gemini-driver.mjs)"]

    X --> X1["components/doubao-desktop-bridge (CDP)"]
    X1 --> X2["Doubao Work Desktop (Win32 Isolated Desktop)"]

    Y --> Y1["components/gemini-desktop-bridge (UIA)"]
    Y1 --> Y2["Gemini Desktop (Win32 Isolated Desktop)"]
```

## Multica Protocol Support

The Multica-specific protocol logic is cleanly isolated in `adapters/multica/` so the core harness stays standard ACP v1:

- **ACP v1 / `hermes` protocol family**: implements `initialize`, `session/new`, `session/prompt`, `session/set_model`, `session/set_config_option`, `session/cancel`, and streaming `session/update` (`agent_message_chunk` / `agent_thought_chunk`), ignoring the trailing positional `acp` argument passed by Multica's `hermes` launcher.
- **Chat Mode (`chat_session_id`)**:
  - Zero-CLI fast path for casual messages (zero extra latency).
  - On-demand expansion when messages include `@`-mentioned docs/issues/projects, named skills, or configured knowledge-base keywords (never calls `issue comment add`).
- **Issue Mode (`issue_id`)**:
  - Automatically pre-fetches project context (`.multica/project/resources.json`, `AGENTS.md` `## Project Context`, `## Repositories`), issue detail, triggering comment thread, parent issue summary, clean `## Agent Identity`, referenced KB docs, and dynamically discovered `SKILL.md` files (excluding `multica-platform`).
  - Posts the completed answer back via idempotent `multica issue comment add --content-file --idempotency-key <sha256>`.
- **Zero-leakage context & env isolation (`adapters/multica/sanitize.mjs`)**: strips Multica chat wrappers, `## On Behalf Of`, `## Session Continuity Notice`, MCP missing notices, CLI action lines, and desktop-clicking Feishu instructions; scrubs all `MULTICA_*` environment variables (keeping only `MULTICA_MODEL`) before spawning desktop apps.
- **Cross-process dialog reuse**: reuses the underlying Doubao Work / Gemini Desktop conversation across separate ACP processes whenever `chat_session_id` or `issue_id` matches.
- **Gemini 5h / weekly quota pass-through**: parses quota limit notices into `[GEMINI_QUOTA window=5h|weekly reset_utc8=...]` tags (with best-effort live `quota` lookup when a failure banner omits the reset timestamp), and provides an active CLI query via `scripts\gemini-quota.cmd` (`--compact` for single-line JSON).
- **Doubao status tags & auto-recovery**: classifies failures into `[DOUBAO_STATUS kind=quota|rate_limit|auth|disconnect scope=account|model|session|process retryable=true|false raw=...]` and automatically respawns the `doubao-acp` subprocess after an unexpected exit.

> **Compatibility note**: Multica is verified end-to-end today. Other ACP v1 clients (such as T3 Code, Zed, or `acp-ui`) have **not** been tested yet; use `--adapter none` to run the bare ACP v1 runtime without Multica-specific sanitization or bridges, or add a sibling adapter under `adapters/<client>/`.

## Supported Desktop Apps

### 1. Doubao Work (`--driver doubao`)
- **Transport**: Chrome DevTools Protocol (CDP) via `components/doubao-desktop-bridge`.
- **Desktop isolation**: launches on an invisible non-input Win32 desktop (`MulticaDoubao`) via `desktop_isolation/win32.py`.
- **Defaults**: `--mode local --project multica --permit full --on-resume-missing recreate`, supporting per-turn `workId` dialog reuse.
- **Multi-model ready**: supports selecting Doubao Work models such as `kimi-k3.1-pro-fast`, `minimax-m4-fast`, `glm-5.4`, `qwen-4-max`, etc.
- **Parallel turns**: turns of different works can run at the same time, one chat page each. Start the runtime with `--concurrency N` (an integer from 1 to 4). Without the flag both the runtime and the adapter use 4: the runtime admits up to 4 turns and the adapter runs them on up to 4 chat pages. In `local` mode this is on by default; set `DOUBAO_LOCAL_PARALLEL=0` in the environment to keep every local turn on the primary window. An invalid value stops the runtime with exit code 2 before anything starts.
- **Capability boundary**: in `local` mode, Doubao Work can execute local shell commands and authorized SSH tasks.

### 2. Gemini Desktop (`--driver gemini`)
- **Transport**: Windows UI Automation (UIA) via `components/gemini-desktop-bridge`.
- **Desktop isolation**: launches on an invisible non-input Win32 desktop (`MulticaGemini`) via `isolation.py`.
- **Windows folder picker (`#32770`)**: deterministic folder attach/switch using pure Win32 messages (`WM_SETTEXT` / `BM_CLICK`, no `SendKeys` / `SendInput`), defaulting to `%USERPROFILE%\Documents\multica` without leaking subfolder prefixes.
- **Structured UIA-to-Markdown**: `Convert-BodyToMarkdown` preserves headings, bold text, ordered/unordered lists, nested lists, code blocks, tables, and hyperlinks while stripping inline citation chip noise (`U+FFFC`) — zero clipboard interference.
- **UTF-8 safe & fast**: direct `py.exe -3 -X utf8 server.py` invocation with UTF-8 buffer decoding and same-process fast-completion polling.
- **Model presets**: supports `helium`, `neon`, `carbon`, and `auto`.
- **Gemini Assist (local-repo augmentation, enabled by default; pass `--no-gemini-assist` to disable)**:
  - **Pre-turn Git snapshot**: when a local Git repo is resolved, automatically injects branch, HEAD, `git status`, recent log, and `git diff` (plus `git show HEAD` for clean review turns).
  - **Whitelisted command proxy (`[[HARNESS_EXEC]]`)**: supports `git_status`, `git_diff`, `git_show`, `git_log`, `rg_search`, `list_files`, and `run_verify` (no arbitrary shell; up to 3 rounds; protocol tags are stripped before delivery).
  - **Post-turn verification & auto self-heal**: only when files were actually modified during the turn, runs `git diff --stat` plus auto-detected/configured local tests, feeds failures back to the same `scopeKey` session (up to 2 rounds), and appends a factual `[Harness 本地校验回执]` footer.
- **Parallel turns**: turns of different works can run at the same time, each in its own conversation. Start the runtime with `--concurrency N` (an integer from 1 to 4); the bridge runs at most 4 turns at once. `--concurrency 1` returns to one turn at a time.
- **Capability boundary**: limited to local file read/write and the Harness whitelisted proxy above (do not route SSH, remote gates, or Git push/MR creation tasks to Gemini Desktop).

## Requirements

- Windows 10 / 11
- Node.js >= 20
- Python 3.10+ (`py.exe`)
- PowerShell 7 (`pwsh.exe`) for Gemini Desktop UI Automation
- Signed-in Doubao Work and/or Gemini Desktop app (not open on the visible `Default` desktop when running isolated)
- Keep Windows power settings configured to allow display-off / screen lock **without** sleep or hibernation for unattended runs (both isolated desktops continue operating while Windows is locked on `Winlogon`).

## Quick Start & Multica Registration

1. **Optional: configure workspace-specific Multica bridge rules** (`.local.json` is gitignored):

   ```powershell
   Copy-Item config\multica-bridge.example.json config\multica-bridge.local.json
   ```

   Lookup order: `DESKTOP_ACP_BRIDGE_CONFIG` env var → `config/multica-bridge.local.json` → `%USERPROFILE%\.config\multica-desktop-acp\multica-bridge.json`.

2. **Register runtimes in Multica**:

   ```powershell
   $multicaCli = "<path-to-multica.exe>"
   $repoRoot = "C:\path\to\multica-desktop-acp"

   # Doubao Work (isolated Win32 desktop; turns at once follow --concurrency)
   & $multicaCli --profile <your-profile> runtime profile create --protocol-family hermes --command-name doubao-acp --display-name "Doubao Work" --description "Doubao Work via multica-desktop-acp"
   & $multicaCli --profile <your-profile> runtime profile set-path <doubao-profile-id> --path "$repoRoot\scripts\doubao-isolated-acp.cmd"
   # N = the --concurrency value of the launch command (default 4; 2..4 runs turns of different works at once)
   & $multicaCli --profile <your-profile> runtime concurrency <doubao-runtime-id> 4

   # Gemini Desktop (isolated Win32 desktop; turns at once follow --concurrency)
   & $multicaCli --profile <your-profile> runtime profile create --protocol-family hermes --command-name gemini-acp --display-name "Gemini Desktop" --description "Gemini Desktop via multica-desktop-acp"
   & $multicaCli --profile <your-profile> runtime profile set-path <gemini-profile-id> --path "$repoRoot\scripts\gemini-acp.cmd"
   # N = the --concurrency value of the launch command (default 4; 2..4 runs turns of different works at once)
   & $multicaCli --profile <your-profile> runtime concurrency <gemini-runtime-id> 4
   ```

3. **Pure ACP v1 mode (without Multica adapter, experimental/untested)**:

   ```powershell
   node harness\acp-runtime.mjs --driver gemini --adapter none
   ```

4. **Query Gemini Desktop live 5h / weekly quota** (runs on the isolated desktop and prints normalized `reset_utc8` + `available` JSON):

   ```powershell
   scripts\gemini-quota.cmd
   scripts\gemini-quota.cmd --compact
   ```

5. **Run desktop health check & safe auto-repair** (never touches processes running on the visible `Default` desktop or active Gemini jobs):

   ```powershell
   scripts\desktop-health.cmd
   scripts\desktop-health.cmd --target all --repair
   scripts\desktop-health.cmd --target doubao --restart
   ```

## Incremental Context for Reused Conversations

A reused desktop conversation is sent the whole issue context again on every turn: project block, task, thread, documents and skills. `scripts/doubao-isolated-acp.cmd` and `scripts/gemini-acp.cmd` pass `--context-delta` by default (calling `harness/acp-runtime.mjs` directly still leaves it off unless `--context-delta` is passed); pass `--no-context-delta` or set `DESKTOP_ACP_CONTEXT_DELTA=0` to force it off. With incremental context enabled, the harness keeps a small ledger per issue scope of what the conversation already received, and the bridge sends only what changed: the role block, a short `[上下文锚点]` (issue, live status, parent status, the names and paths of the skills and documents already delivered), the new or edited comments, changed project / task / document / skill text, and the trigger.

- **Ledger**: one JSON file per scope under `DESKTOP_ACP_CONTEXT_LEDGER_DIR`, else `%LOCALAPPDATA%/multica-desktop-acp/context-ledger`, else `~/multica-desktop-acp/context-ledger`. It is written only after the reply was delivered; delete a file to force a full turn. A turn with nothing recorded yet sends exactly the prompt the feature-off path sends, byte for byte, and records what that prompt held. A turn that lands in another conversation is discarded and rebuilt once in full, and the ledger then describes that full prompt only; after `8` delta turns the next turn is full again. When a turn cannot be bound to a conversation (no conversation id) or a Doubao delta turn reports that the conversation lost most of its context (`contextUsage` down by 40 % or more), the ledger is left as it was and the scope is marked for a full turn — the mark is a small file of its own (`<scope hash>.force-full.json`) beside the ledger, so it survives a harness restart — and every following turn of that scope sends the full prompt again until a commit succeeds and the mark is removed.
- **Skill injection** (`skillInjection` in `config/multica-bridge.json`, active only with the flag): `inline` (default) sends a skill in full the first time it is seen; `hybrid` later sends only its name, path and one-line summary; `reference` names the path instead of inlining the body on a delta turn; any turn that sends the full prompt again — the first turn, a forced re-anchor, the delta-turn limit, an over-budget delta, or the rebuild after a dirty turn — still carries the skill body in full. Skills listed in `inlineSkills` always stay inline. Doubao reads the original path; Gemini only gets a path when the skill can be materialized under `<attached folder>/.agents/skills/<name>/SKILL.md`, which never happens inside a git repository and never touches repository metadata — otherwise the full text is sent.
- **Git snapshot (Gemini)**: when the repository fingerprint is unchanged since the previous turn of the same conversation, the snapshot is replaced by one line (`Git 状态同上一轮（HEAD …）`).
- **Observability**: `context-delta scope=… mode=full|delta|reanchor reason=… sent=… full=… reused=…` and `context-delta dirty turn …` in the harness log. Content cut by the prompt budget is never recorded as delivered.

## Repository Structure

```text
multica-desktop-acp/
├── adapters/multica/                 # Multica-specific sanitization, KB/skill prefetch, Issue bridge
├── harness/
│   ├── acp-runtime.mjs               # ACP v1 stdio entrypoint (--driver, --adapter)
│   ├── desktop-harness.mjs           # Desktop agent harness (turn queue, idle detection, delivery)
│   └── drivers/                      # Doubao (CDP) & Gemini (UIA) drivers
├── desktop_isolation/win32.py        # Non-input Win32 isolated desktop launcher & inspector
├── components/
│   ├── doubao-desktop-bridge/        # Integrated Doubao Work CDP/ACP driver (MIT)
│   └── gemini-desktop-bridge/        # Integrated Gemini Desktop UIA bridge (MIT)
├── config/multica-bridge.example.json
├── scripts/                          # Windows .cmd launchers for Multica runtime profiles
└── tests/                            # Unit & isolation tests
```

## Verification

```powershell
npm test
node --test components/doubao-desktop-bridge/test/cdp-launch.test.mjs components/doubao-desktop-bridge/test/prompt-hygiene.test.mjs
py -3 -m unittest discover -s tests -v
py -3 -m unittest discover -s components/gemini-desktop-bridge/tests -v
```

## Credits & License

This repository builds directly on the MIT-licensed work of:
- **[`magpie-community/plugins` (`packages/doubao-work`)](https://github.com/magpie-community/plugins/tree/main/packages/doubao-work)** (MIT, upstream provenance in `components/doubao-desktop-bridge/NOTICE.md`)
- **[`Uderwood-TZ/gemini-desktop-bridge`](https://github.com/Uderwood-TZ/gemini-desktop-bridge)** (MIT)

Released under the [MIT License](LICENSE). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for details and upstream attribution.
