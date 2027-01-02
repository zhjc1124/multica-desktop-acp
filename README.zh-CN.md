# multica-desktop-acp

[![CI](https://github.com/zhjc1124/multica-desktop-acp/actions/workflows/ci.yml/badge.svg)](https://github.com/zhjc1124/multica-desktop-acp/actions/workflows/ci.yml)

[English](README.md) | [简体中文](README.zh-CN.md)

**通过 ACP v1 将 [Multica](https://github.com/multica-ai/multica) 接入 Windows 上的「豆包工作（Doubao Work）」和「Gemini Desktop」——全程运行在不可见的 Win32 隔离桌面中，不抢前台焦点、不污染剪贴板，支持完整的聊天/工单闭环与模块化协议适配层。**

本项目参考并基于 [`magpie-community/plugins`（`packages/doubao-work`）](https://github.com/magpie-community/plugins/tree/main/packages/doubao-work)（MIT）与 [`Uderwood-TZ/gemini-desktop-bridge`](https://github.com/Uderwood-TZ/gemini-desktop-bridge)（MIT）二次开发与整合。

## 架构图

```mermaid
flowchart TD
    M["Multica（或其他 ACP v1 客户端）"] --> R["ACP v1 Runtime (harness/acp-runtime.mjs)"]
    R --> P["协议适配层 (--adapter multica | none)"]

    subgraph AdapterLayer ["adapters/multica/"]
        P1["sanitize.mjs — 上下文清洗与环境变量脱敏"]
        P2["bridge.mjs — Chat 直通 / Issue 闭环 / 知识库与 Skill 按需预取"]
    end
    P --> P1
    P --> P2

    R --> H["通用 Desktop Agent Harness (harness/desktop-harness.mjs)"]
    H --> H1["任务队列 (最多同时 4 个回合，见 --concurrency)"]
    H --> H2["跨进程会话复用 (chat_session_id / issue_id)"]
    H --> H3["空闲检测、取消与恢复"]
    H --> H4["流式结果回传"]

    H --> X["Doubao Driver (harness/drivers/doubao-driver.mjs)"]
    H --> Y["Gemini Driver (harness/drivers/gemini-driver.mjs)"]

    X --> X1["components/doubao-desktop-bridge (CDP)"]
    X1 --> X2["豆包工作桌面 App (Win32 隔离桌面)"]

    Y --> Y1["components/gemini-desktop-bridge (UIA)"]
    Y1 --> Y2["Gemini 桌面 App (Win32 隔离桌面)"]
```

## 已支持的 Multica 协议能力

所有与 Multica 强耦合的协议处理都已抽离至独立模块 `adapters/multica/`，核心 Harness 保持标准 ACP v1：

- **ACP v1 / `hermes` 协议族**：完整实现 `initialize`、`session/new`、`session/prompt`、`session/set_model`、`session/set_config_option`、`session/cancel` 与流式 `session/update`（`agent_message_chunk` / `agent_thought_chunk`），并兼容 Multica `hermes` 启动时追加的位置参数 `acp`。
- **聊天模式（`chat_session_id`）**：
  - 普通对话走零 CLI 快速通道（无额外开销）。
  - 检测到 `@` 文档/工单/项目、点名 Skill 或命中配置的知识库关键词时，由上层 Harness 按需预取并清洗后注入（绝不调用 `issue comment add`）。
- **工单模式（`issue_id`）**：
  - 自动并发预取项目上下文（`.multica/project/resources.json`、`AGENTS.md` 中的 `## Project Context` 与 `## Repositories`）、工单详情、触发讨论串、父单摘要、干净的 `## Agent Identity`、关联知识库文档及动态扫描的 `SKILL.md`（自动排除 `multica-platform`）。
  - 仅在执行成功且未取消时，通过幂等 `multica issue comment add --content-file --idempotency-key <sha256>` 自动回帖。
- **零泄露上下文与环境隔离（`adapters/multica/sanitize.mjs`）**：剥离聊天包装头、`## On Behalf Of`、`## Session Continuity Notice`、MCP 缺失提示、所有 `multica` CLI 行及飞书桌面点击指令；向子进程传递环境前剔除 `MULTICA_*`（仅保留 `MULTICA_MODEL`）。
- **跨进程对话框复用**：按 `chat_session_id` / `issue_id` 持久化绑定底层对话，多次唤醒尽量复用同一上下文窗口。
- **Gemini 5 小时 / 周限额透传**：解析额度提示并附带 `[GEMINI_QUOTA window=5h|weekly reset_utc8=...]`（当报错文本缺少重置时间时自动兜底调用 `quota` 补齐精确时间戳），同时提供 `scripts\gemini-quota.cmd`（支持 `--compact`）主动查询实时 5h/周用量与重置时间。
- **豆包工作状态标签与子进程自愈**：将失败归一为 `[DOUBAO_STATUS kind=quota|rate_limit|auth|disconnect scope=account|model|session|process retryable=true|false raw=...]`，并在 `doubao-acp` 子进程意外退出后自动清理状态、下次请求自动拉起新进程。

> **兼容性说明**：当前已完整端到端验证的客户端是 **Multica**。T3 Code / Zed / `acp-ui` 等其他 ACP v1 客户端**尚未实测**；如需接入，可用 `--adapter none` 启动无 Multica 逻辑的纯净 ACP Runtime，或在 `adapters/<client>/` 下新增对应适配模块。

## 已支持的桌面客户端

### 1. 豆包工作 Doubao Work（`--driver doubao`）
- **通信方式**：Chrome DevTools Protocol（CDP），代码位于 `components/doubao-desktop-bridge`。
- **桌面隔离**：通过 `desktop_isolation/win32.py` 在不可见的 Win32 桌面（`MulticaDoubao`）运行。
- **默认参数**：`--mode local --project multica --permit full --on-resume-missing recreate`，支持按回合传入 `workId` 复用对话。
- **多模型支持**：可配置 `kimi-k3.1-pro-fast`、`minimax-m4-fast`、`glm-5.4`、`qwen-4-max` 等模型。
- **并行回合**：不同工作的回合可以同时运行，各占一个对话页。启动时加 `--concurrency N`（1 到 4 的整数）。不加该参数时，运行时与适配器都按 4 运行：运行时最多同时放行 4 个回合，适配器最多在 4 个对话页上同时运行。`local` 模式默认开启并行；在环境变量中设置 `DOUBAO_LOCAL_PARALLEL=0` 可让本地回合只使用主窗口。非法值会在启动任何进程之前使运行时以退出码 2 退出。
- **能力边界**：`local` 模式下支持本机 Shell 与已授权服务器 SSH 操作。

### 2. Gemini Desktop（`--driver gemini`）
- **通信方式**：Windows UI Automation（UIA），代码位于 `components/gemini-desktop-bridge`。
- **桌面隔离**：通过 `isolation.py` 在不可见的 Win32 桌面（`MulticaGemini`）运行。
- **Windows 文件夹选择器（`#32770`）**：纯 Win32 消息驱动目录添加与切换（`WM_SETTEXT` / `BM_CLICK`，零 `SendKeys` / `SendInput`），默认挂载 `%USERPROFILE%\Documents\multica` 且不泄露子目录前缀。
- **UIA → Markdown 结构化提取**：`Convert-BodyToMarkdown` 直接遍历 UIA 树还原标题、粗体、无序/有序/嵌套列表、代码块、表格和超链接，自动过滤引用角标与 `U+FFFC` 占位符，不干扰剪贴板。
- **UTF-8 安全与性能优化**：直接以 `py.exe -3 -X utf8 server.py` 启动并做 UTF-8 解码，支持同进程快速完成轮询。
- **模型预设**：支持 `helium`、`neon`、`carbon` 与 `auto`。
- **Gemini Assist（本地仓库增强，默认开启，`--no-gemini-assist` 可禁用）**：
  - **前置 Git 快照**：命中本地 Git 仓库时自动预取分支、HEAD、`git status`、近期 log、`git diff`（洁净审查单自动附 `git show HEAD`）。
  - **白名单命令代理（`[[HARNESS_EXEC]]`）**：支持 `git_status`、`git_diff`、`git_show`、`git_log`、`rg_search`、`list_files`、`run_verify`（严禁任意 shell，最多 3 轮，回复前自动剥离协议标签）。
  - **后置校验与自动自修闭环**：仅当本轮实际改动了文件时触发 `git diff --stat` 与自动识别/配置的本地测试；失败自动回喂同一 `scopeKey` 会话自修（最多 2 轮），并在最终回复附带 `[Harness 本地校验回执]`。
- **并行回合**：不同工作的回合可以同时运行，各自使用独立会话。启动时加 `--concurrency N`（1 到 4 的整数）；桥接最多同时运行 4 个回合。`--concurrency 1` 回到一次一个回合。
- **能力边界**：仅限本地文件读写与上述 Harness 白名单代理（请勿将需要 SSH、远端门禁或 Git 推送/提 MR 的任务派给 Gemini Desktop）。

## 环境要求

- Windows 10 / 11
- Node.js >= 20
- Python 3.10+（`py.exe`）
- PowerShell 7（`pwsh.exe`，Gemini Desktop UIA 必需）
- 已登录的豆包工作 / Gemini 桌面客户端（隔离运行时勿在前台 `Default` 桌面同时打开同实例）
- 锁屏/无人值守运行时，请保持电源计划为「可息屏/锁屏，但不进入睡眠或休眠」（隔离桌面在 `Winlogon` 锁屏态下可继续工作，不会切回前台 `Default` 桌面）。

## 快速开始与 Multica 注册

1. **可选：配置工作区私有桥接规则**（`.local.json` 已被 `.gitignore` 忽略）：

   ```powershell
   Copy-Item config\multica-bridge.example.json config\multica-bridge.local.json
   ```

   读取优先级：`DESKTOP_ACP_BRIDGE_CONFIG` 环境变量 → `config/multica-bridge.local.json` → `%USERPROFILE%\.config\multica-desktop-acp\multica-bridge.json`。

2. **在 Multica 中注册运行时**：

   ```powershell
   $multicaCli = "<path-to-multica.exe>"
   $repoRoot = "C:\path\to\multica-desktop-acp"

   # 豆包工作（Win32 隔离桌面；同时回合数随 --concurrency）
   & $multicaCli --profile <your-profile> runtime profile create --protocol-family hermes --command-name doubao-acp --display-name "豆包工作" --description "Doubao Work via multica-desktop-acp"
   & $multicaCli --profile <your-profile> runtime profile set-path <doubao-profile-id> --path "$repoRoot\scripts\doubao-isolated-acp.cmd"
   # N = 启动命令里 --concurrency 的值（默认 4；2..4 时不同工作的回合可同时运行）
   & $multicaCli --profile <your-profile> runtime concurrency <doubao-runtime-id> 4

   # Gemini Desktop（Win32 隔离桌面；同时回合数随 --concurrency）
   & $multicaCli --profile <your-profile> runtime profile create --protocol-family hermes --command-name gemini-acp --display-name "Gemini Desktop" --description "Gemini Desktop via multica-desktop-acp"
   & $multicaCli --profile <your-profile> runtime profile set-path <gemini-profile-id> --path "$repoRoot\scripts\gemini-acp.cmd"
   # N = 启动命令里 --concurrency 的值（默认 4；2..4 时不同工作的回合可同时运行）
   & $multicaCli --profile <your-profile> runtime concurrency <gemini-runtime-id> 4
   ```

3. **纯净 ACP v1 模式（不启用 Multica 适配层，实验性/未实测）**：

   ```powershell
   node harness\acp-runtime.mjs --driver gemini --adapter none
   ```

4. **主动查询 Gemini Desktop 实时 5 小时 / 周额度**（在隔离桌面读取，返回标准化 `reset_utc8` 与 `available` JSON）：

   ```powershell
   scripts\gemini-quota.cmd
   scripts\gemini-quota.cmd --compact
   ```

5. **桌面实例健康检查与安全自愈重启**（严格保护前台 `Default` 桌面进程与运行中的 Gemini 任务，绝不误杀）：

   ```powershell
   scripts\desktop-health.cmd
   scripts\desktop-health.cmd --target all --repair
   scripts\desktop-health.cmd --target doubao --restart
   ```

## 复用会话的增量上下文

复用的桌面会话每一轮都会被重新发送完整的工单上下文（项目信息、任务、讨论串、参考文档、skill）。`scripts/doubao-isolated-acp.cmd` 与 `scripts/gemini-acp.cmd` 已默认传入 `--context-delta`（直接调用 `harness/acp-runtime.mjs` 时仍默认关闭，需显式传 `--context-delta`）；如需回退，可传入 `--no-context-delta` 或设置 `DESKTOP_ACP_CONTEXT_DELTA=0` 强制关闭。开启后，harness 按工单 scope 维护一份很小的「已送达账本」，bridge 只发送变化的部分：角色段、一段简短的 `[上下文锚点]`（工单、实时状态、父单状态、已送达 skill 与文档的名称和路径）、新增或被编辑的评论、发生变化的项目/任务/文档/skill 文本，以及本轮触发。

- **账本**：每个 scope 一个 JSON 文件，目录依次取 `DESKTOP_ACP_CONTEXT_LEDGER_DIR`、`%LOCALAPPDATA%/multica-desktop-acp/context-ledger`、`~/multica-desktop-acp/context-ledger`。账本只在回复成功投递之后写入；删除文件即可强制下一轮全量。账本里还没有任何记录时，本轮发送的 prompt 与功能关闭时逐字节相同，并把其中实际送达的内容记入账本。落在其他会话里的轮次会被丢弃并恰好重建一次，账本随后只记录这次全量 prompt 实际送达的内容；连续 8 轮增量后下一轮回到全量。若某轮无法绑定到会话（没有会话 id），或豆包增量轮报告会话上下文用量骤降（下降 40% 及以上），账本保持原样，并给该 scope 打上「下一轮全量」标记——标记是账本目录下独立的小文件（`<scope 哈希>.force-full.json`），harness 重启后仍然有效——此后该 scope 每一轮都重新发送全量 prompt，直到再次成功写入账本并清除标记。
- **Skill 注入**（`config/multica-bridge.json` 的 `skillInjection`，仅在该开关开启时生效）：`inline`（默认）首次发送全文；`hybrid` 后续只发名称、路径与一句话摘要；`reference` 在增量轮（delta）只给路径、不内联正文；凡是重新发送全量提示词的轮次（首轮、强制重锚、达到增量轮上限、增量超预算回退、脏轮重建）仍按基线内联全文。`inlineSkills` 列出的 skill 始终内联。豆包直接读取原路径；Gemini 只有在能把 skill 物化到 `<附加目录>/.agents/skills/<name>/SKILL.md` 时才收到路径，附加目录位于 git 仓库内时不物化、也不触碰仓库元数据，改为发送全文。
- **Git 快照（Gemini）**：同一会话中仓库指纹未变化时，快照被替换为一行 `Git 状态同上一轮（HEAD …）`。
- **可观测性**：harness 日志中的 `context-delta scope=… mode=full|delta|reanchor reason=… sent=… full=… reused=…` 与 `context-delta dirty turn …`。被预算截断的内容不会被记为已送达。

## 目录结构

```text
multica-desktop-acp/
├── adapters/multica/                 # Multica 协议适配层（清洗、知识库/Skill 预取、工单闭环）
├── harness/
│   ├── acp-runtime.mjs               # ACP v1 stdio 入口（--driver, --adapter）
│   ├── desktop-harness.mjs           # 通用桌面 Agent Harness（回合队列、空闲检测、回传）
│   └── drivers/                      # Doubao（CDP）与 Gemini（UIA）驱动
├── desktop_isolation/win32.py        # Win32 不可见隔离桌面启动与检查器
├── components/
│   ├── doubao-desktop-bridge/        # 整合后的豆包工作 CDP/ACP 驱动（MIT）
│   └── gemini-desktop-bridge/        # 整合后的 Gemini Desktop UIA 桥接（MIT）
├── config/multica-bridge.example.json
├── scripts/                          # Multica runtime profile Windows 启动脚本
└── tests/                            # 单元与隔离测试
```

## 测试验证

```powershell
npm test
node --test components/doubao-desktop-bridge/test/cdp-launch.test.mjs components/doubao-desktop-bridge/test/prompt-hygiene.test.mjs
py -3 -m unittest discover -s tests -v
py -3 -m unittest discover -s components/gemini-desktop-bridge/tests -v
```

## 致谢与开源协议

本项目基于以下 MIT 协议开源项目二次开发与整合：
- **[`magpie-community/plugins`（`packages/doubao-work`）](https://github.com/magpie-community/plugins/tree/main/packages/doubao-work)**（MIT，来源记录见 `components/doubao-desktop-bridge/NOTICE.md`）
- **[`Uderwood-TZ/gemini-desktop-bridge`](https://github.com/Uderwood-TZ/gemini-desktop-bridge)**（MIT）

采用 [MIT License](LICENSE) 发布，完整第三方说明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
