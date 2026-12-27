# doubao-acp — 豆包工作（Doubao Work）的 ACP 适配器

把**豆包工作桌面客户端**变成一个标准的 **ACP（Agent Client Protocol）agent**，可以被 Multica、Zed 等任何 ACP 客户端驱动。零 npm 依赖，登录用豆包桌面本身的会话（不需要 API key）。

> 本项目是从 `@magpie-community/opencode-doubao-work-auth`（MIT，原项目只提供 OpenAI 兼容 HTTP API）移植并大幅扩展的独立实现：新增了 **ACP 协议层、本地项目绑定、跨进程并发锁、运行态判活（停止按钮探测）、run 级模型标记、错误上报** 等。非字节官方产品。

---

## 1. 原理（一句话 + 一张图）

豆包工作桌面端是 Electron/Chromium 应用。本适配器用 **CDP（Chrome DevTools Protocol）** 附加到它（`--remote-debugging-port` + 专用 profile），在页面里模拟真人操作：

```
ACP 客户端（Multica / Zed / 任意 hermes 客户端）
   │  NDJSON JSON-RPC over stdio
   ▼
bin/doubao-acp.mjs（CLI + ACP 入口）
   ▼
src/acp.mjs（协议层：initialize / session/new / session/prompt / cancel / set_config_option）
   ▼
runTurn（按 [model:…] 标记选模型 → 项目匹配 → 锁 → 发任务 → 判活轮询）
   ▼
src/doubao.mjs（页面控制：STATE / NEW_TASK / pickModel / fill / SEND / READ / STOP）
   ▼ CDP
豆包工作桌面客户端（真人在用的那个 UI，登录态/权限/会员全部继承）
```

**能力全部来自豆包本身**：20 个模型菜单（GLM-5.4、Kimi-K3.1-Pro、DeepSeek、Qwen…，含「轻快/均衡/深入」档位）、本地电脑模式（读写本地文件+跑命令）、飞书聊天记录与飞书文档（独家）、联网。

---

## 2. 快速开始

```bash
# 前置：装好豆包工作桌面客户端并登录一次；Node ≥ 22
# 启动调试实例（专用 profile，不影响你手动用的豆包）
node scripts/relaunch.mjs          # 或让适配器自动拉起（connect(launch:true)）

# 手动跑一个任务（不经 ACP，验证通道）
node scripts/acp-run.mjs "只回复：收到"

# 作为 ACP agent 被客户端拉起（stdio）
node bin/doubao-acp.mjs --mode local --project <豆包项目名>
```

全量测试（不需要豆包窗口，纯协议/逻辑层）：

```bash
npm test      # 离线协议、权限、DOM fixture 与 Text Mode 回归；不启动豆包桌面端
```

豆包升级后选择器失效？先跑自检：

```bash
node bin/doubaowork.mjs doctor   # 应用发现→连接→登录→新任务→模型菜单/列表，逐步报告哪一步坏了
```

---

## 3. CLI 标志

| 标志 | 默认 | 说明 |
|---|---|---|
| `--mode` | 有 `--project/--cwd` 时 `local`，否则 `cloud` | 只接受 `local`/`cloud`，拼错启动即报错。`local`=豆包「本地电脑」模式（可读写文件/跑命令）；`cloud`=云端问答（忽略 cwd） |
| `--project` | — | 绑定豆包项目名（本地文件任务的上下文）；`--mode local` 且既无 `--project` 也无 cwd 时**拒绝执行**（避免任务落到豆包默认目录写错地方） |
| `--cwd` | — | 期望工作目录；配合 `cwdToProject` 自动匹配项目（嵌套项目取**最长前缀**） |
| `--channel` | `prod` | 运行数据通道可选 `prod` 或 `dev`，显式参数优先于 `DOUBAO_ACP_CHANNEL`，错误值以退出码 `2` 拒绝 |
| `--model` | `glm-5.4` | 默认模型（豆包模型菜单的 key，如 `glm-5.4`、`kimi-k3.1-pro`，或档位 `quick`/`balanced`/`deep`）；模型表里没有的模型**报错**而非静默降级；未指定时优先 `glm-5.4`，表里没有才用旧版的「自动」 |
| `--effort` | — | 推理强度（OpenAI 名 `low/medium/high/xhigh/max` 或豆包档名 `低/中/高/极高/最高`）；也可由客户端 configOptions 按会话切换 |
| `--permit` | `full` | 权限档：`full`→`always_allow`（全部允许，默认）；`auto`→`ask_risky`（按需确认）；`ask`→`ask_always`。仅在需要收敛权限时显式传 `auto`/`ask` |
| `--confirm` | `allow` | 确认卡策略：`allow` 自动点击"允许"放行；`fail` 只拒绝当前卡并停止；`manual` 等待人工处理 |
| `--strip-multica-cli` | 关闭 | 软约束：从任务提示中移除 CLI 回贴指引；真实状态切换与投递必须由外层负责 |

## 生产发布与开发隔离

生产调用使用安装目录下的固定入口 `bin/doubao-acp.mjs`、`bin/doubao-harness.mjs` 和 `bin/doubaowork.mjs`。发布命令从 Git 提交导出运行文件到 `releases/<releaseId>`，检查通过后再切换 `current.json`。已启动的 harness 默认从同一版本目录启动 adapter。开发调用从检出目录运行，并传 `--channel dev`。

```sh
npm run release -- publish
npm run release -- status
npm run release -- rollback
npm run release -- list
npm run release -- prune --keep 5
npm run release -- install-cmd --dry-run
npm run release -- install-cmd
```

Windows 默认安装到 `%LOCALAPPDATA%\doubao-acp`，macOS 默认安装到 `~/Library/Application Support/doubao-acp`，Linux 使用 `$XDG_DATA_HOME/doubao-acp`（缺省为 `~/.local/share/doubao-acp`）。使用 `--home` 或 `DOUBAO_ACP_HOME` 指定其他安装目录。Windows 的 `install-cmd` 默认将启动命令放到 `~/.local/bin`，可用 `--cmd-dir` 覆盖。

`prod` 沿用 `magpie-doubao-work`，`dev` 使用 `magpie-doubao-work-dev` 和独立登录状态。若设置 `DOUBAO_WORK_HOME`，两个通道都使用该变量指定的数据路径。复用旧登录和对话时，生产入口继续使用 `prod`。

## 可复用文本 Skill（未接生产入口）

`skills/doubao-work/SKILL.md` 说明独立外层 CLI `bin/doubao-harness.mjs` 的 Text Mode：纯文本进、纯文本出，**零 `multica` 调用**，回贴与工单状态切换都留给调用方。它跑一个回合、把回复里声明的 `OUTPUT_FILE:` 文件在验证根内复读一次，并与适配器进程分离。桌面 DOM 兼容性目前仅经离线 fixture，**未实机证实**。

---

## 4. run 级模型标记（万金油模式）

提示词里可带 `[model:xxx]` 标记，**本次任务**用指定模型，标记会被剥离、不污染豆包输入：

```
[model:glm-5.4]        实施/编码（GLM-5.4 编码最强）
[model:kimi-k3.1-pro]  长文档/飞书操作/强验收（Kimi）
（不带标记）            默认模型
```

**优先级**：`[model:…]` run 标记 > 会话模型（客户端下发/默认）> 兜底默认。
实现：`bin/doubao-acp.mjs` 的 `pickModelTag()`；日志会打印 `model tag:` 与 `turn model:`。

---

## 5. 项目绑定与 cwd 匹配（`src/cwd-project.mjs`）

从豆包 IndexedDB（`conversation-list-data-project-v4` 快照）读取项目绑定的本地路径，然后按序匹配任务 cwd：

1. 路径精确相等
2. **cwd 在项目目录内部（前缀）**——任务 workdir 常是绑定目录的子目录
3. 文件夹名相等（项目绑定目录最后一段 === cwd 最后一段）
4. 路径以 `\文件夹名` 结尾

命中 → 自动绑定项目；不命中 → 报错提示人工在豆包里绑定一次（原生绑定对话框只能手点）。
推荐做法：**豆包项目绑最高层工作区目录**，所有任务 workdir 都在其子树下，前缀匹配一次配置永久生效。

---

## 6. 并发、判活与错误上报

### 跨进程锁（`src/lock.mjs`）
豆包只有一个桌面窗口/输入区，两个进程同时驱动会互踩。`<dataDir>\run.lock` 互斥：
- 后来的进程排队等锁（上限 = 任务 total 上限 + 15 分钟余量，每 1.5s 重试）
- 残留自动清理：锁文件带 PID（进程死→立即可抢）+ 持有者每 60s 心跳刷 mtime，
  心跳停 5 分钟（持有者挂死）或锁文件超过 30 分钟 → 可抢
- release 前校验锁内容仍是自己的 PID，不会误删后来者的锁
- 急删：手动删 `<豆包数据目录>\run.lock`

### 运行态判活（停止按钮探测）
"长时间不吐字"≠"任务停了"——深度思考/连续工具调用/限流排队都正常。判活信号用**豆包 App 自己的停止按钮**，本地模式与云端模式一致：
```
停止按钮可见（busy）        → 任务活着，继续等（idle 计时重置）
busy 消失 + finished 标记   → 正常完成，返回文本
busy 消失 + 无 finished + 30s 无变化 → 意外终止，报错（带豆包侧 status/reason）
豆包 error_details 异常     → 直接报错
idle（从未见运行态且无变化）/ total → 兜底（默认 10 分钟 / 30 分钟）
```
发送前的准备阶段（新任务/绑项目/选模型/设强度）瞬时失败会自动 reload 页面重试一次。

### 错误上报（ACP 语义）
`runTurn` 抛错时：`[豆包出错] <原因>` 作为文本块发进对话（队长/人可见），同时 **`session/prompt` 以 JSON-RPC error 应答**——客户端（Multica）会正确把 run 标记为**失败**，而不是"成功但内容是报错"的假绿灯。

---

## 7. Multica 集成

1. **注册自定义运行时**（protocol family = hermes/ACP），command 指向 wrapper：
   ```cmd
   @echo off
   node "C:\path\to\doubao-acp\bin\doubao-acp.mjs" --permit full %*
   ```
   放进 PATH（如 `%APPDATA%\npm\doubao-acp.cmd`）。**不要钉 --model**（模型交给 run 标记/客户端）。
2. **智能体**：模型字段留空；并发 **1**（豆包单窗口；跨进程锁只是兜底，常态靠路由串行）。
3. **派活带模型标记**：`@DoubaoWork [model:glm-5.4] 实施…` / `[model:kimi-k3.1-pro] 文档…`。
4. **项目绑定**：豆包项目绑最高层工作区目录（见 §5），任务 workdir 前缀匹配自动命中。
5. 客户端会尝试跨 run 继续会话；适配器声明 `loadSession: false`（每 run 新进程），Multica 会自动降级为"从 issue 记录重建"——这是设计内行为。

---

## 8. 文件导览

| 文件 | 职责 |
|---|---|
| `bin/doubao-acp.mjs` | CLI 入口：解析标志、模型标记、启动 ACP agent |
| `src/acp.mjs` | ACP v1 协议层（NDJSON JSON-RPC over stdio）：initialize/session/new/prompt/cancel/set_config_option；错误→JSON-RPC error |
| `src/doubao.mjs` | 核心：App 生命周期（拉起/端口/就绪）、页面 JS（STATE/NEW_TASK/pickModel/EFFORT/fill/SEND/READ/STOP/SET_AUTH）、模型表缓存、`ask()`/`draw()` |
| `src/local-project.mjs` | 「本地电脑+项目」任务流：登录等待（signedIn 且输入框就绪）→新建任务→切本地模式→绑项目（按钮 5s 轮询；控件未就绪重试一次，项目名不存在直接报错；`DOUBAO_PROJECT_LENIENT=1` 才放行）→选模型→发送→busy 判活轮询 |
| `src/cwd-project.mjs` | IndexedDB 读项目绑定路径 + 四级 cwd 匹配 |
| `src/lock.mjs` | 跨进程互斥锁（PID+超时自愈） |
| `src/hidewin.mjs` | 窗口最小化/任务栏隐藏（Win32，**默认关闭**，`DOUBAO_HIDE_WINDOW=1` 开启；Electron 上不稳定） |
| `src/cdp.mjs` | CDP 底座（App/Page/targets，源自原项目） |
| `src/openai.mjs` `src/server.mjs` `bin/doubaowork.mjs` | 原项目的 OpenAI 兼容 HTTP API（保留，与本 ACP 层独立）。HTTP 服务需要 Bearer token 鉴权：`serve` 自动生成并打印，`DOUBAO_HTTP_TOKEN` 可固定 |
| `reference/doubao-work-source/` | 原项目源码存档（学习参考） |
| `docs/` | ACP-ADAPTER（适配器细节）、PRINCIPLE（原理逆向）、REPLICATION（复刻记录） |
| `scripts/` | 诊断/自检工具（`doctor` 见 `bin/doubaowork.mjs`、窗口就绪、busy 探测、并发、权限枚举、IndexedDB 探针、多页面并行…）；历史一次性探针已归档到 `scripts/archive/` |

---

## 9. 已知边界与坑

| 坑 | 说明 |
|---|---|
| 单窗口并发 | 豆包一个输入区，**串行是常态**；锁保证不互踩，队列等待别当常态 |
| 冷启动登录竞态 | 窗口拉起后 webview 加载期 `signedIn=false`（假阴性）→ 适配器轮询最多 60s 才判定 |
| 服务端限流 | 重任务可能数分钟无正文（工具调用中）→ busy 判活已处理；极端时整体变慢，等恢复 |
| 页面结构变更 | 豆包升级改 `data-testid` 会破坏选择器 → 先跑 `doubaowork doctor` 定位；历史探针在 `scripts/archive/` |
| 147.0.7727.149 结构 | 模式按钮从 `chat_input_action_mode` 挪进 `config-action-toolbar`（读作「云端运行 / 本地运行」，菜单项「在云端运行 / 在本地电脑运行」）；模型菜单 20 项全部带 `aria-haspopup="menu"`（每项下挂「推理强度」子菜单），且不再有「自动」，改为「轻快 / 均衡 / 深入」档位 |
| `brief_list` 冷读慢 | 刚切过任务/长时间空闲后，第一次 `brief_list` 实测可达 ~37s（之后 0.5–1.5s）；请求自带 15s 超时 + 1 次重试，冷读超时会让 `doctor` 的 `model-list` 判败一次，重跑即恢复 |
| 长提示词 | 数千字提示词依赖输入框 `fill`，超长请分段或让客户端拆任务（`flatten` 默认 8 万字符预算，超限丢最旧轮次） |
| 窗口隐藏 | Win32 方案在 Electron 上会被覆盖，默认关闭；需要后台就手动最小化（禁节流参数已内置） |

---

## 10. 来源与许可

- 移植自 [@magpie-community/opencode-doubao-work-auth](https://www.npmjs.com/package/@magpie-community/opencode-doubao-work-auth)（MIT）——CDP 底座与 OpenAI API 层保留原设计，原源码存档在 `reference/`
- 本扩展部分同样以 **MIT** 发布（见 `NOTICE.md`）
- 非字节官方产品；豆包工作客户端的字体会说话——升级可能破坏选择器，`scripts/probe-*.mjs` 是你的朋友
