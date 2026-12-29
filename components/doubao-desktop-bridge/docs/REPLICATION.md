# 复刻说明：做了哪些、改了什么、没做什么、怎么验证

## 1. 文件映射（上游 → 本复刻）

| 上游 `packages/doubao-work/` | 本复刻 | 处理 |
|---|---|---|
| `cdp.mjs` | `src/cdp.mjs` | **原样移植**（MIT，保留注释） |
| `doubao.mjs` | `src/doubao.mjs` | 移植 + **2 处健壮性修正**（见 §3） |
| `prompt.mjs` | `src/prompt.mjs` | **原样移植** |
| `openai.mjs` | `src/openai.mjs` | **原样移植** |
| `index.mjs`（Magpie 适配） | `src/index.mjs` | 原样移植，复用它做请求处理；`server.mjs` 把它挂到 `node:http` |
| `opencode.mjs` / `opencode2.mjs`（OpenCode 适配） | —（不采用） | 复刻目标是「独立 OpenAI 兼容服务」，不需要 OpenCode 外壳 |
| （无） | `src/server.mjs` | **新增**：`/v1/models`、`/v1/chat/completions`（流式/非流式）、`/v1/images/generations`、`/v1/usage`、`/v1/checkin` |
| （无） | `bin/doubaowork.mjs` | **新增**：CLI（status/models/ask/serve/quota/checkin/login） |
| `doubao-work.test.mjs`、`jsoncall.test.mjs` | `test/*.test.mjs` | **新增**离线测试（含从 `jsoncall.test.mjs` 移植的用例） |
| `README.md` | `README.md` + `docs/` | 重写为本复刻的中文说明与原理剖析 |

> 上游来源：https://github.com/magpie-community/plugins/tree/main/packages/doubao-work （MIT，许可见 `NOTICE.md`）。

## 2. 复刻了哪些能力

- ✅ 独立 profile + `--remote-debugging-port` 启动/复用/附着（Windows 与 macOS 逻辑都保留）
- ✅ CDP 驱动：新工作任务、**切云电脑**、选模型、设推理强度、输入、发送、轮询、停止
- ✅ 从 React props 读回正文 + `reasoning_content`（思考）+ 图片 URL + `context_window_usage`
- ✅ 请求压平（system/tools/多轮）→ 一条消息；`<tool_call>` 文本协议 ↔ `tool_calls`；流式占位
- ✅ OpenAI 兼容：`/v1/models`、`/v1/chat/completions`（含 SSE 流式与 `usage`）、`/v1/images/generations`
- ✅ 模型发现（`brief_list`）+ `models.json` 缓存（v3）
- ✅ 推理强度映射（low/medium/high/xhigh/max ↔ 低/中/高/极高/最高）
- ✅ 安全护栏（`ACTS` 动作块 + 模式离开云电脑 → STOP + `doubao_acted`）
- ✅ 额度（`quotaOf`）与每日签到（`checkinOf`、幂等）
- ✅ 花额度识别 → `429 doubao_quota` + `resets_at`

## 3. 相对上游的修改（必要，否则当前 App 版本会失败）

> **2026-12 review 修复（DEMO-9）后的完整修改清单**（在 §3.1/§3.2 两处上游修正之外）：
> 1. `#follow` 云端轮询也用停止按钮（`r.busy`）判活——深度思考超 idle 不再误杀；
> 2. `#ask`/`askLocalProject` 对模型表里没有的模型**报错**（刷新菜单后仍没有 → `doubao_model`），不再静默降级「自动」；
> 3. 本地模式项目绑定失败**报错**（`doubao_project`），不再静默落默认目录（`DOUBAO_PROJECT_LENIENT=1` 恢复旧行为）；
> 4. 本地模式补齐 `spentNotice` 额度耗尽检测（对齐云端 429）；
> 5. 锁：内容 `{pid, at}`、60s mtime 心跳（挂死 5 分钟可抢）、release 校验归属；不设固定总上限（后续已取消 total，等锁/运行按持有者释放、idle 判活或调用方取消结束）；
> 6. 准备阶段瞬时 UI 失败 reload 重试一次；
> 7. ACP：排队中可取消、改写文本最终全文补发、effort/permit 作为 configOptions、版本号取自 package.json、优雅退出（stdin close 先 STOP 再退出）；
> 8. HTTP 服务：Bearer token 鉴权、abort 改挂 `res.on("close")`、local 端点模型校验 + promptTokens；
> 9. `flatten` 8 万字符预算（超限丢最旧轮次）；`usage` 中文按字计 token；
> 10. `Page.call` 30s / `eval` 60s 超时（渲染进程卡死不再挂死整个 turn）。

上游代码是针对某个豆包版本写的；在本机（豆包工作 **2.38.11** / Chromium **147**）实测暴露两个会直接失败的脆弱点。
修正都很小、只影响健壮性，不改变协议与语义：

1. **默认推理强度是「自动」的模型会设置失败**
   `doubao.mjs#ask` 原逻辑：`level = effortFor(effort, m.efforts) || (m.efforts.includes(m.effort) ? m.effort : "")`。
   对 `自动` 模型，`m.effort === "自动"`，而「自动」不是可选档位（可选只有 低/中/高/极高/最高），
   于是会去执行 `EFFORT("自动")` → 「推理强度 stayed …」失败。
   **修正**：只有当 `m.effort` 确实是 `EFFORTS` 里的真实档位时才用它：
   ```js
   const level = effortFor(effort, m.efforts) ||
     (m.efforts?.includes(m.effort) && EFFORTS.some(([n]) => n === m.effort) ? m.effort : "")
   ```
   → 自动模型就保持 App 自己的「自动」，不发 EFFORT。

2. **发送后「云电脑」启动瞬间模式短暂显示「本地电脑」会误触发安全停**
   `#follow` 原逻辑：`if (r.acts?.length || local(r.mode)) throw doubao_acted`。切到云电脑、点发送后，
   云电脑刚起的那一下模式按钮可能瞬时读成「本地电脑」，导致把正常任务当「动手了」停掉。
   **修正**：真正的安全信号是 `r.acts`（回复里出现动作块）——它仍然**立即**中止；而「模式变成非云」只在
   **已经发出消息后且已过 8 秒**才判为越界：
   ```js
   const localDrift = sent && local(r.mode) && Date.now() - start > 8000
   if (r.acts?.length || localDrift) { /* STOP + doubao_acted */ }
   ```

> 这两处已在本机实测：修正前 ask 分别报「设置推理强度失败 / 切到了本地电脑」，修正后成功拿到回复。

## 3.5 新增能力：本地项目模式（本地电脑 + 指定文件夹）

上游默认强制「云电脑 + 一碰文件就中止」。按用户需求新增 `src/local-project.mjs`（**新代码，非上游**）：

- 入口：`bin/doubaowork.mjs ask-local --project <名>`；HTTP `POST /v1/local/chat/completions`（body 带 `project`，可 `stream`）。
- 流程：`NEW_TASK` →（等页面稳定）点输入区「项目」按钮 → 页面内 listbox 选中已有项目（任务即绑定该项目本地文件夹）→ 保持/切「本地电脑」→ 选模型/推理强度 → 填入并发送 → 轮询（**不因 `ACTS`/本地模式中止**）。
- **关键发现**：输入区那个「项目」按钮弹出的是**页面内 listbox**（每项形如 `名字 / 本地路径`，如 `demo-app / ~\Documents\workspace\demo-app`），已有项目**已经绑定本地文件夹**，可直接用 CDP 选中；只有列表底部「通过本地文件夹创建项目」会弹系统原生文件夹对话框，所以**新建项目需人工一次**（一次性），此后按名字选题即可。
- 实测：项目 `demo-app`（绑定 `C:\Users\<you>\Documents\workspace\demo-app`）→ 本地任务回复的路径正确；CLI 与 HTTP 均通过。
- 风险：放弃 `doubao_acted` 保护，豆包会真改文件 → 建议专用文件夹 + Git 快照 + harness 交棒后停手 + 单并发。
- 注意：侧栏「项目」行点一下并不会把文件夹挂进新任务（实测新任务落在豆包默认 `...\DoubaoWork\chats\...`）；**必须走输入区的「项目」按钮**才真正绑定。

## 4. 没有复刻 / 有意简化

- **Magpie 插件的 UI 与配置模型**：provider 声明、Settings 页面、额度卡片、Models 列表注入、`config()` 合并等
  都是 Magpie 宿主概念，改成独立 HTTP 服务后不再需要。模型信息通过 `/v1/models` 暴露。
- **OpenCode 适配**（`opencode.mjs`/`opencode2.mjs`）：本复刻直接提供 OpenAI 兼容端点，任何 OpenAI 客户端都能用。
- **多账号 / 账号导入导出、DPAPI 加密、日志页**：属于 Magpie 宿主层，未复刻。
- **签到/额度的定时调度**：保留了 `checkin`/`quota` 的**能力**（CLI 与 `/v1/checkin`、`/v1/usage`），
  但不像 Magpie 那样「每天自动、失败重试」；需要自行用计划任务/调度器调用。
- **macOS 的 `open -n` / TCC 辅助功能归因细节**：`cdp.mjs` 原样保留其逻辑，但本机是 Windows，未在 mac 上实测。

## 5. 验证

### 5.1 离线（无需桌面版）——`npm test`，43/43 通过
- `test/prompt.test.mjs`：`<tool_call>` 解析、裸 `{"tool_calls":[…]}`、非调用的 JSON 保持文本、
  流式占位 `heldFrom`、`flatten` 的 system/tools/图片占位、超预算丢最旧轮次。
- `test/openai.test.mjs`：`Streamer` 增量、`completion`（含 tool_calls 与 reasoning_content）、usage（中文按字计）。
- `test/doubao.test.mjs`：`idFor`/`effortFor`/`rateOf`/`tableFrom`/`lookup`/`listOf`/`quotaOf`/`spentNotice`/
  `maySpend`/`backAt`/`ratioOf`/`drawPrompt`/Windows 安装位置发现。
- `test/acp.test.mjs`：协议握手、流式 chunk、**排队中取消**、**改写全文补发**、模型列表上报、
  set_config_option（model/effort/permit）、未知方法、错误路径（JSON-RPC error）。
- `test/lock.test.mjs`：锁获取/释放、内容带 PID、release 校验归属、同进程排队、挂死抢占、旧格式死 PID。
- `test/cwd-project.test.mjs`：`norm` 归一、匹配优先级（精确 > 最长前缀 > 文件夹名 > 后缀）。
- `test/server.test.mjs`：用**假后端**跑 HTTP 服务——`/v1/models`、非流式 completion、SSE 流式、
  未知模型 404、**token 鉴权 401**、local 端点未知模型 404。

### 5.2 现场（本机真实豆包工作，附着调试端口 46501）
- `node bin/doubaowork.mjs status` → `running:true, signedIn:true`，`chatPage=doubaowork://doubaowork-chat/chat/…`
- `node scripts/live-probe.mjs` → `LIST` HTTP 200 / `listOf` 17 个模型 / `MENU` 17 行
- `node bin/doubaowork.mjs ask "请只回复两个字：收到"` → 回复「收到」，`finished=true`，4.1s
- `POST /v1/chat/completions`（Node fetch，UTF-8）→ `"你好"`，`finish_reason: stop`
- `POST /v1/chat/completions {stream:true}` → SSE 内容 `"流式成功"`

> 说明：PowerShell 的 `Invoke-WebRequest` 会把中文 body 编码成 `?`，live 测试用 Node `fetch` 才是正确的 UTF-8 客户端。

## 6. 如何用

见 `README.md`。核心三步：`status`（确认窗口）→ `serve`（起 OpenAI 兼容服务）→ 用任意 OpenAI 客户端指向
`http://127.0.0.1:8787/v1`。切换模型用 `model` 字段（`auto`、`doubao-2.1-pro`、`deepseek-v4.1-flash`…，
也可用豆包自己的 key 或菜单名）；推理强度用 `reasoning_effort`（low/medium/high/xhigh/max）。
