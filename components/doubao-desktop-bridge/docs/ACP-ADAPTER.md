# 豆包工作的 ACP 适配器（接进 T3 Code / 任意 ACP 客户端）

把「豆包工作桌面版」包装成 **ACP（Agent Client Protocol v1）agent**，于是 T3 Code（"Settings → Providers → Local ACP command"）就能像驱动 Claude Code/Codex 一样驱动豆包：一个线程、发消息、流式看回复、可取消。

- 代码：`src/acp.mjs`（协议核心，零依赖）、`bin/doubao-acp.mjs`（入口，接豆包）。
- 传输：stdout/stdin 上的 **NDJSON JSON-RPC**（ACP stdio 规范）；日志只走 stderr。
- 方法：`initialize` / `authenticate` / `session/new` / `session/prompt` / `session/cancel`（对 `session/set_*` 宽容空实现）。

## 已实测
- 协议单测：**7/7**（initialize、session/new、流式 chunk、cancel→cancelled、未知方法、**模型列表上报**、**set_config_option 切模型**）。全仓 30/30。
- 真实 stdio 握手：`initialize→v1`、`session/new→sessionId + configOptions`（**20 个豆包模型，默认 `glm-5.4`**）通过。
- **真实 ACP 回合**：经适配器驱动真豆包，回复「收到」，`stopReason: end_turn`（脚本 `scripts/acp-live.mjs`）。
- **本地跑命令**：`--mode local` 下让它执行 `node --version`，回传 `v22.23.2`（`scripts/acp-run.mjs`）。
- **权限「全部允许」**：`always_allow` 持久生效；有确认弹窗，一键脚本 `scripts/perm-allowall.mjs`。
- **cwd→项目匹配**：demo-app/sample-repo 精确命中、陌生目录返回 null（`scripts/test-cwd-match.mjs`）。
- **并发**：同窗口**两进程**并发会抢同一个项目下拉、互相干扰（`scripts/acp-concurrent.mjs`）——现有 `src/lock.mjs` 互斥锁把它们排队串行。**单实例多页面**另有真机结论，见下面的「窗口保活、对话持有与并行」。

## 在 T3 Code 里注册

**Settings → Providers → Add provider → Show more → Local ACP command**

- **Executable**：`node`（若不在 PATH，填 node 绝对路径，例如 `C:\Program Files\nodejs\node.exe`；或本机 DSH 自带 node）
- **Arguments（每行一个，字面量，不展开 shell）**：
  ```
  `C:\path\to\multica-desktop-acp\components\doubao-desktop-bridge\bin\doubao-acp.mjs`
  --mode
  local
  --project
  demo-app
  ```
- **Display name**：`豆包工作`

> **权限（分两层，别混淆）**
> - **ACP/T3 层**：适配器**不发起任何审批请求**（从不发 `session/request_permission`），T3 的审批模式对豆包无效；建议线程权限设 **Full access** 只是界面层面。
> - **豆包自身权限下拉**（始终询问/按需确认/全部允许）：持久化在 `localStorage["doubao-authorization-mode"]`，**正确枚举是 `always_allow`（不是 allow_all！写成 allow_all 会被 App 回退成 ask_risky）**。切到"全部允许"时**会弹确认框**，需点"确定/开启全部允许"。适配器 `--permit full|auto|ask` 分别写 `always_allow / ask_risky / ask_always`；`full` 会带上 `confirmedAlwaysAllow:true`。若是全新账号首次需要确认，跑一次 `node scripts/perm-allowall.mjs`（走 UI 菜单→全部允许→确认）即可，之后持久生效。
> **模型选择**：适配器把豆包模型表作为 ACP `configOptions`（`category:"model"` 的 select）上报，**T3 的模型选择器里会出现这 20 个豆包模型，默认 `glm-5.4`**；切换时会发 `session/set_config_option` 并按会话生效。也可用 `--model` 改默认。

> `--mode local --project demo-app`：豆包在**该项目绑定的文件夹**里读写（先在豆包工作里建好项目并绑文件夹，见下）。
> 想只做问答/写作、不碰本地文件：把 `--mode` 改成 `cloud`，去掉 `--project`。

可选参数：`--model <id>`（默认 `glm-5.4`，也可在客户端模型选择器里改）、`--effort high`（推理强度 low|medium|high|xhigh|max）、`--permit full|auto|ask`（默认 `full`=全部允许；`auto`=按需确认、`ask`=始终询问，仅在需要收敛权限时显式传入）、`--confirm allow|fail|manual`（默认 `allow`，确认卡自动点"允许"，不再强杀；`fail` 只拒绝当前卡并停止、`manual` 等待人工）、`--strip-multica-cli`（可选提示词软约束）、`--cwd <目录>`（按工作目录自动匹配项目，见下）。

新的可复用 `skills/doubao-work/SKILL.md` 用外层 `bin/doubao-harness.mjs` 跑 Text Mode：纯文本进、纯文本出，适配器自身不执行 Multica CLI、不切状态；此组件尚未注册为生产入口。回复里声明的 `OUTPUT_FILE:` 只在验证根内复读一次并回报字节数。DOM 兼容性仅离线验证，**未实机证实**。

## 生产发布与运行通道

生产客户端将启动参数指向安装目录的 `bin/doubao-acp.mjs`。Text Mode 使用同目录的 `bin/doubao-harness.mjs`。固定入口在进程启动时读取一次 `current.json`，载入 `releases/<releaseId>` 下的实现。harness 默认从已载入的版本目录启动 adapter，显式传入 `--acp-cmd` 时则使用调用者指定的入口。

| 命令 | 用途 |
|---|---|
| `npm run release -- publish` | 检查当前提交，导出运行文件并原子切换版本指针。默认拒绝脏工作树，`--allow-dirty` 仍只发布提交内容 |
| `npm run release -- status` | 查询当前版本、上一版本和固定入口路径 |
| `npm run release -- rollback` | 切回上一版本，可用 `--to <releaseId>` 指定已安装版本 |
| `npm run release -- list` | 列出已安装版本 |
| `npm run release -- prune --keep 5` | 清理旧快照，始终保留当前和上一版本。跨多次发布长期运行的调用结束后再手动清理 |
| `npm run release -- install-cmd --dry-run` | 预览 Windows 启动脚本。移除 `--dry-run` 后写入，`--cmd-dir` 可指定目标目录 |

各发布命令支持 `--home <目录>`，优先于 `DOUBAO_ACP_HOME` 和系统默认路径。`status` 返回的 `entryPaths` 可直接用于客户端配置。

适配器、harness 和 `doubaowork.mjs` 均支持 `--channel prod|dev`。参数优先于 `DOUBAO_ACP_CHANNEL`，默认 `prod`，非法值以退出码 `2` 拒绝。开发时从检出目录传 `--channel dev`，以独立的 `magpie-doubao-work-dev` 保存 profile、调试端口、锁和对话映射。`prod` 继续使用 `magpie-doubao-work`。`DOUBAO_WORK_HOME` 对数据目录有最高优先级。

## 按工作目录自动匹配项目（--cwd / session.new 的 cwd）

不用固定 `--project`：传一个**工作目录**，适配器自动找到**绑定到该文件夹的豆包项目**并选中。

- **入口一（启动参数）**：`--cwd C:\path\to\folder`
- **入口二（会话级，推荐给 Multica/T3）**：客户端在 `session/new` 的 `params.cwd` 里传目录（Multica 每次 run 都会传），适配器按它匹配。
- 匹配顺序：①路径完全一致 → ②`folder_name`/项目名与目录 basename 相同 → ③路径尾部同名。匹配数据来自豆包本地 IndexedDB（项目↔文件夹的历史绑定，已剔除聊天暂存目录的干扰项）。
- **没匹配到**：报错「没有找到绑定到 <目录> 的豆包项目；请在豆包窗口为该文件夹创建一次项目」——因为**创建项目**要弹系统原生文件夹对话框（人工点一次）；之后该目录就永久自动匹配，无需再传 `--project`。

实测（`node scripts/test-cwd-match.mjs`）：

```
C:\...\workspace\demo-app    => { name: "demo-app",    path: "C:\...\demo-app" }    ✅
C:\...\workspace\sample-repo => { name: "sample-repo", path: "C:\...\sample-repo" } ✅
C:\nope\xyz                     => null（报错提示创建）                          ✅
```
## 在 Multica 里注册（自定义运行时 + ACP 协议族）

Multica 内置 31 款工具没有豆包，但支持**自定义 runtime profile**（选一个已支持的协议族 + 你自己的可执行文件）。豆包适配器是 ACP-over-stdio，用 **`hermes` 族**（ACP；Devin/Hermes/OpenClaw 同族）。

1. **wrapper**（`command` 字段不支持 shell，复杂参数放进 `.cmd`）——存为 `C:\Users\<you>\.local\bin\doubao-acp.cmd`：
   ```bat
   @echo off
   "C:\Program Files\nodejs\node.exe" "C:\path\to\multica-desktop-acp\components\doubao-desktop-bridge\bin\doubao-acp.mjs" --permit full --model glm-5.4 %*
   ```
   > 不写死 `--project`/`--cwd`：Multica 的 run 目录会经 `session/new` 的 `cwd` 传入自动匹配。
2. **建 profile**（本机 Multica CLI 0.13.0 实测）：
   ```
   multica runtime profile create --protocol-family hermes --command-name doubao-acp --display-name "豆包工作" --description "Doubao Work via ACP"
   multica runtime profile set-path <profile-id> --path "C:\Users\<you>\.local\bin\doubao-acp.cmd"
   multica daemon restart
   ```
   合法协议族（0.13.0 实测全量）：`claude, codebuddy, codex, copilot, opencode, codearts, deveco, openclaw, hermes, pi, cursor, kimi, reasonix, dsh, kiro, antigravity, qoder, qoderclicn, traecli, grok, qwen, qwenpaw, droid, amp, mcode, muse, dim, devin, zeroclaw, museapp, zcode`
3. **智能体**：运行时选「豆包工作」；**并发上限=1**（豆包单窗口，实测并发=2 会互相踩：抢项目下拉）；模型留空（用 wrapper 钉的）；Access 按需。
4. **参数优先级**：`<你的命令> <固定参数> <Multica 协议参数> <智能体自定义参数>`；**智能体上选的模型会覆盖 wrapper 里的 `--model`**（想钉死就智能体 model 留空）；协议关键 flag（`-p`/`--permission-mode` 等）会被 Multica 丢弃。
5. **验证**：Runtimes 页「豆包工作」在线 → 对该智能体发一句话 POC；握手失败看 `multica daemon logs -f`（我们自己的适配器，可按该 ACP 族方言微调）。

## 两种模式

| 模式 | 参数 | 行为 | 适用 |
|---|---|---|---|
| cloud | `--mode cloud` | 豆包在「云电脑」跑，纯文本，**不碰本地文件** | 问答、写作、翻译、联网调研 |
| local | `--mode local --project <名>` | 豆包在**项目绑定的本地文件夹**里读写（会真改文件） | 让豆包当"实施/打杂"的 agent |

**项目绑定（一次性）**：在豆包工作里，任务输入区「项目」按钮 →「通过本地文件夹创建项目」→ 选文件夹（系统原生对话框，人工点一次）。之后项目在列表里显示「名字 + 路径」，例如 `demo-app / ~\...\demo-app`。适配器的 `--project demo-app` 就选它。

## 限制与坑（重要）

1. **两进程并发仍被串行化**：同窗口两个 ACP 进程会抢同一个项目下拉，互斥锁（`src/lock.mjs`）把它们排队；不要绕过锁直接并发驱动同一页面。**单实例多 CDP 页面**可并行，由下节的跨进程页面池统一调度。
2. **不跟随 T3 的 worktree**：local 模式改的是**项目绑定的那个文件夹**，不是 T3 线程的 `cwd/worktree`（桌面 agent 的固有限制）。要"严格在 T3 某个 worktree 里改"目前做不到——要么把豆包项目绑到那个目录，要么主代码用 dsh/opencode。
3. **模型选择**：适配器已通过 ACP `configOptions(category:"model")` 上报豆包模型表，**默认 `glm-5.4`**，T3 应显示模型选择器。若你用的 T3 版本对"Local ACP command"不渲染 configOptions，则退化为：**为每个模型各加一个 provider 实例**，用 `--model <id>` 固定（等价于"选 provider = 选模型"）。
4. **权限/审批**：豆包自己执行动作，T3 的 permission mode 管不到它。用 local 模式时，请确认项目文件夹就是你想让它改的那个。
5. **安全**：调试端口开着时本机任何程序都能驱动你已登录的豆包；local 模式会**真改文件**——专用文件夹 + Git 快照兜底。
6. **stdout 只能有协议**：已在代码里把日志全部导向 stderr。

## 窗口保活、对话持有与并行实测

- **窗口保活**：Windows 上 `App.start()` 通过 `CreateProcessW(..., CREATE_BREAKAWAY_FROM_JOB | CREATE_NEW_PROCESS_GROUP)` 在调用方作业对象之外拉起桌面端；作业对象禁止 breakaway 时降级为 Shell 委托启动，再失败退回原 `spawn(detached:true)` 并告警。适配器任何结束/超时路径都不发送 `Browser.close`、不终止桌面进程；未完成的回合只用页面内停止按钮取消。离线用例：`node --test test/cdp-launch.test.mjs`（真实启动冒烟测试可设 `DOUBAO_LAUNCH_REAL=1` 开启）。
- **同一工作持有同一对话**：`--work-id`（或 `DOUBAO_WORK_ID` / `MULTICA_CHAT_ID` / `MULTICA_ISSUE_ID` / `OPENCODE_SESSION_ID`）派生稳定会话键，不再使用每次运行都变的单次任务 id；作用域键不含 cwd。映射文件为 JSON（`v`/`conversationId`/`url`/`updatedAt`），兼容旧纯 URL 文件，对话 ID 按数字归一（`chrome://` 与 `doubaowork://`、有无尾斜杠等价）。恢复先走侧栏/单页路由，失效时冷导航并等待消息回填；原对话仍在生成、`--on-resume-missing fail`（默认）下不可恢复时拒绝发送，`recreate` 才重建。
- **并行验证脚本**：`node scripts/verify-parallel.mjs --mode both --rounds 2 --output json`（可选 `--no-cleanup`、`--project`、`--model`）。实验 A 同时跑两个 harness 进程，采集退出码、正文隔离、对话 ID 与重叠窗口；实验 B 在 cloud/local 各建两个独立 CDP 页面，同时发送、每 200 ms 采样两页的 `READ`/`STATE`，记录 6 项信号并判定 `PASS`/`PARTIAL`/`FAIL`，结束时关闭额外页面但保留主窗口。报告写 stdout，错误写 stderr；仅未登录或脚本自身异常时退出码 1。
- **真机结论（客户端 147.0.7727.149，2026-12-22）**：两进程基线在同一锁下整体错开但仍各自成功、正文与对话 ID 隔离；单实例双页面在 cloud 模式 2/2 轮 `PASS`（同一时刻双页 busy、重叠 25–30 s、回复与对话 ID 隔离、均可续聊）；local 模式 2/2 轮回复与对话隔离、重叠 21–50 s，但未生成输出文件、文件隔离未被验证，故整体判定 `PARTIAL`。桌面窗口在全部回合结束后仍存活。

## 完整版多页面并行调度（页面池、按工作锁、并发上限与降级）

- **并发参数**：`--concurrency <N>`（`bin/doubao-harness.mjs` 与 `bin/doubao-acp.mjs` 均支持）或环境变量 `DOUBAO_MAX_CONCURRENCY`，取整数 `1..4`，优先级 `--concurrency` > `DOUBAO_MAX_CONCURRENCY` > 默认 `2`。非法值（非整数、`< 1`、`> 4`）在拉起任何子进程或连接桌面端之前以退出码 `2` 拒绝（harness 输出 `{ ok: false, code: "doubao_harness_failed", message: "Invalid argument: --concurrency ..." }`，adapter 写中文错误到 stderr）。`--concurrency 1` 或 `DOUBAO_MAX_CONCURRENCY=1` 即回到严格串行：单窗口、全局 `run.lock`。
- **按工作加锁**：带工作作用域（固定 `--work-id`；未固定且并发 > 1 时按 ACP `sessionId` 生成会话级作用域，避免多个会话撞进同一个对话）的回合持 `<dataDir>/locks/work-<sha256>.lock`；同一工作的回合跨进程串行、始终在同一对话上续聊，不同工作在并发上限内并行。无作用域的传统调用仍走全局锁。
- **跨进程页面池**（`src/page-pool.mjs`）：租约落盘在 `<dataDir>/page-leases/<targetId>.json`（原子写、`0o600`），对账与选页由短时 `<dataDir>/pool.lock` 保护，拿到页面并标记 `busy` 后立即释放；加锁顺序固定为先工作锁、后短时池锁。选页优先级：空闲且 `workKey` 或当前 `conversationId` 匹配的温热页 → 其他空闲页 → 存活页数小于上限时 `Target.createTarget` 建新页 → 建页失败时向 stderr 记 `multi_page_unavailable` 并降级等待现有空闲页（等效并发 1，任务不中断）。租约持有期间每 60 秒刷新心跳；持有进程已死或心跳超过 5 分钟的租约在下次 `acquire()` 时自动回收；闲置超过 10 分钟或超出 `maxWarmPages` 的**次级**空闲页在释放时被 `Target.closeTarget`，**主窗口永不关闭**（`isPrimary: true` 硬拦截）。
- **次级页面无「新建任务」按钮的兜底**（`ensureFreshTask`）：新分配的页面已停在 `/chat`（无 `/chat/<id>`、`sends === 0`、输入框可用）时直接视为空白任务；复用历史对话的次级页缺少按钮时用 `Page.navigate` 重置到空白聊天页并等待就绪（上限 15 秒），仍失败才报 `doubao_ui`。
- **ACP 多会话并发**（`src/acp.mjs`）：每个 `sessionId` 独立持有 `session.chain` 与 `session.abort`，同一会话的 `session/prompt` 严格 FIFO；跨会话按 `maxConcurrentTurns`（默认 1，adapter 按 `--concurrency` 传入）并行；排队中的回合可被 `session/cancel` 取消且不进入 `runTurn`；`idle()` 等待所有会话链 settle。`runTurn` 收到只读字段 `sessionId`。
- **本地模式分级策略**：`DEFAULT_LOCAL_PARALLEL = false`（`src/concurrency.mjs`）——本地模式固定分配主窗口串行（`primaryOnly`），云端模式按 `maxConcurrency` 并行；`DOUBAO_LOCAL_PARALLEL=1|0` 可显式覆盖，但只有在 `scripts/verify-parallel.mjs --mode local --rounds 2 --output json` 于当前客户端实测 `PASS`（双页同时 busy、重叠、文件隔离、续聊）后才建议打开。本轮真机门禁结论见下。
- **本地模式双页门禁与 `isolated=false` 根因（客户端 147.0.7727.149，2026-12-22）**：此前 `node scripts/verify-parallel.mjs --mode both --rounds 2 --output json` 出现 cloud 第 1 轮 `isolated=false`，但产物未保存回复原文。补齐 `replyExcerpt` / `isolationDetail` / `replyMeta` 后先跑 `--mode cloud --rounds 2`：第 1 轮一页 `replyExcerpt=""`、`isolationDetail={own:false,other:false}`，另一页只含本方标记——**没有跨页串标记**；根因是验证脚本的轮询在首个带 `id` 的回复出现时即停止，而该消息是空文本占位/工具卡片，正文尚未到达。脚本改为等待非空回复文本后重跑 `--mode both --rounds 2 --output json --harness-parallel`：cloud 2/2 轮 `PASS`（重叠 24–28 s、回复与对话 ID 隔离、均 `finished: Success`、续聊通过），主窗口全程存活。该探针直接驱动两个原始 CDP target、不经过页面池，因此与并发实现无关。
- **双进程 harness 真机回归（同次运行，`--harness-parallel`）**：两个不同 `--work-id` 的 `bin/doubao-harness.mjs --concurrency 2` 进程均退出码 `0`、时间窗重叠 11.2 s、正文隔离、对话 ID 不同；第 2 轮各自命中首轮对话并回忆首轮标记；相同 `--work-id` 双进程均退出码 `0`、同一对话、无 `doubao_resume_unavailable`（进程墙钟重叠含两次 adapter 启动，不是 turn 重叠，turn 由工作锁串行）。
- **本地模式结论与安全缺省**：早前一轮 local 2/2 轮 `PASS`（两工作目录各自落盘、文件内容互不串写），最新一轮 local 2/2 轮 `PARTIAL`（客户端未写出输出文件，文件隔离未复验）。本地文件落盘在当前客户端不稳定，因此默认将 `DEFAULT_LOCAL_PARALLEL` 保持为 `false`：本地模式固定主窗口串行，云端按 `--concurrency` 并行；`DOUBAO_LOCAL_PARALLEL=1` 仅在连续真机门禁全模式 `PASS` 后才考虑打开。
- **平台侧外层并发**：仓库并发能力就绪后，外层封装智能体的 `max_concurrent_tasks`（当前为 1）需由管理员调到与 `--concurrency` 一致（如 2；真机实测支持更高时可到 4），平台多聊天场景才会真正同时派发两路任务；本仓库不修改平台配置。
- **回滚**：传 `--concurrency 1` 即零改码回到串行；整体回退 `git revert <HEAD>`，既有 `work-conversations` 映射完全兼容。

## 自测

```bash
cd "…/doubao-work-replica"
node --test test/acp.test.mjs          # 协议单测
node scripts/acp-smoke.mjs             # 真实 stdio 握手
node scripts/acp-live.mjs "只回复两个字：收到"   # 真实回合（需豆包调试窗口在跑）
node scripts/acp-run.mjs "执行 node --version 并回复输出"      # 本地模式跑命令
node scripts/perm-allowall.mjs         # 首次切「全部允许」（走 UI 确认弹窗）
node scripts/test-cwd-match.mjs        # cwd→项目匹配
node scripts/relaunch.mjs              # 拉起/恢复豆包窗口（同 profile，登录保留）
node scripts/verify-parallel.mjs --mode both --rounds 2 --output json  # 真机并行验证（需已登录）
```
