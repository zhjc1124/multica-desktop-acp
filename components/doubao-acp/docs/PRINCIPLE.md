# 原理剖析：把「豆包工作」桌面版变成一个 OpenAI 兼容的模型

> 本文讲清楚 `@magpie-community/opencode-doubao-work-auth`（下称「上游插件」）以及本复刻到底是怎么工作的。
> 源码引用以 `src/` 为准（与 `reference/doubao-work-source/` 相同）。

## 0. 核心结论

1. **它不是一个模型。** 豆包工作把 agent loop 跑在字节的云里，没有对外模型接口，所以无法「代理」一次推理。
2. **它像人一样操作桌面版。** 桌面版 = 一个 Electron/Chromium 壳，真正的界面跑在内置 Chromium 里
   （页面在应用内报告为 `doubaowork://doubaowork-chat/chat`，豆包则是 `doubao://doubao-chat/chat`）。
   带上 `--remote-debugging-port` 启动后，这个页面就能被 **Chrome DevTools Protocol（CDP）** 驱动。
3. **一次请求 = 一个新「工作任务」**，并切到「云电脑」执行，交给豆包云端智能体。
4. **请求被压平成一条消息**；**工具调用用文本 ` <tool_call>{json}</tool_call> ` 往返**；
   回复里的思考与正文从页面的 React props 读回来，组装成 OpenAI `chat.completion`。

## 1. 四个模块，各司其职

上游 README 把分层讲得很清楚，也是复刻的骨架：

| 模块 | 负责 | 完全不懂 |
|---|---|---|
| `cdp.mjs` | 启动一个 Chromium 系桌面 App（用**它自己的 profile**）、连上并驱动**一个页面**：`Runtime.evaluate` 执行页面 JS、`Input.dispatchKeyEvent` 模拟按键 | 不懂豆包 |
| `doubao.mjs` | 全是豆包的事：点哪个按钮、输入框/回复在哪、模型/推理强度菜单、安全护栏、额度、签到 | 不懂传输层 |
| `prompt.mjs` | 把 OpenAI chat 请求**压平成一条消息**；把回复里的 `<tool_call>` 解析回 `tool_calls` | 不懂豆包界面 |
| `openai.mjs` | 把一次次读到的回复**组装/流式**成 OpenAI `chat.completion`（`Streamer`/`sse`/`completion`/`usage`） | 不懂豆包界面 |

再上一层 `index.mjs` 是 **Magpie 插件适配**（声明 provider、models、auth、把 HTTP `Request` 交给
`doubao.ask`）；`opencode2.mjs`/`opencode.mjs` 是 OpenCode 适配。**本复刻把这一层换成 `server.mjs`
（独立 OpenAI 兼容 HTTP 服务），底层四个模块原样复用。**

> 换一个 Chromium/Electron 应用，只需重写它自己的 `doubao.mjs` ——这是上游有意做的抽象。

## 2. 为什么必须「自己的 profile + 调试端口」

- Chromium 只允许在**非默认 `user-data-dir`** 上开远程调试。所以不能直接调试你日常那个豆包。
- 插件于是给豆包一个**专属 profile**：`DOUBAO_WORK_HOME/profile`
  （Windows `%LOCALAPPDATA%\magpie-doubao-work\doubaowork\profile`；macOS
  `~/Library/Application Support/magpie-doubao-work/doubaowork/profile`）。
- 第一次在这个「第二个窗口」里登录一次，之后一直复用。
- 平台差异（README 与 `cdp.mjs` `App.start` 均有处理）：
  - **Windows**：不同 `user-data-dir` 的副本可**并存**，所以插件副本和你日常豆包各开各的；
  - **macOS**：单实例，必须先把你自己开的豆包退出（⌘Q），否则打不开/驱动不了。

`cdp.mjs` 关键点（`App` 类，约 147–303 行）：
- `port` 文件缓存上次的调试端口；`running()` 用 `/json/list` 判断端口上的页面是否属于本 App（`owns` 见下）；
- 复用已开的「本版本启动的」副本；否则 `freePort()` 找一个空闲端口，
  `spawn(exe, ['--remote-debugging-port=P', '--user-data-dir=profile', …])`，再轮询 `/json/list` 直到出现 chat 页；
- `owns = (list) => list.some(t => isChat(t.url))`，`isChat` 匹配 `(doubao|doubaowork|chrome)://(doubao|doubaowork)-chat/chat`。

`Page` 类（约 305–372 行）：一个 `WebSocket` 到 `webSocketDebuggerUrl`；`call(method, params)` 发 CDP 命令；
`eval(expr)` = `Runtime.evaluate{returnByValue, awaitPromise}`；`key()` = 两次 `Input.dispatchKeyEvent`（keyDown/keyUp）。

## 3. 一次请求的完整生命周期（`doubao.mjs` `#ask`，约 1374 行起）

```
connect(launch)                     # 复用/启动 App，openPage(port, isChat)
STATE                               # 判断 signedIn（sidebar_bottom 有没有「登录」按钮）
NEW_TASK        ── 点 [data-testid=create_office_task_button]，等输入框出现
CLOUD           ── 把模式从「本地电脑」切到「云电脑」  ← 安全关键
（可选）discover(inTask:true)         # 缓存过期时顺手刷新模型列表（只读菜单，不发消息）
pickModel(label)── 打开 [data-testid=chat_input_action_model] 菜单，选模型行
EFFORT(level)   ── 推理强度：悬停「推理强度」行 → ArrowRight 开子菜单 → 选档
fill(prompt)    ── 把整段 flatten 文本写进 tiptap 编辑器 .ProseMirror（一个段落一行 = 一个换行）
SEND            ── 点 [data-testid=chat_input_send_button]，没有就回车
#follow         ── 每 150ms eval(READ) 轮询，直到 ext.is_finish
```

页面侧的这些动作都是 `doubao.mjs` 里以字符串形式存在的 **页面内 JS**（`js(body) => "(async()=>{ ...LIB... body })()"`，
`LIB` 提供 `$`/`$$`/`wait`/`press`/`dismiss`）。要点：
- **用 `press()` 系列指针事件**（pointerdown/mousedown/…/click）而不是简单 `.click()`：Radix 菜单是 `pointerdown` 才展开。
- **`dismiss()`** 在发送前把残留菜单点掉（后台窗口的菜单可能停在开合动画里，占据焦点导致回车不发送）。
- `fill()` 用的是 tiptap 编辑器实例 `.ProseMirror.editor.chain().clearContent().insertContent(段落数组).focus('end').run()`，
  因为硬换行会被豆包丢掉，只有「段落」才是真正的换行。

## 4. 读取回复：读的是 React props，不是 innerText（`READ`，约 641 行）

这是全篇最巧的一处。真正的回复节点是 `[data-testid=receive_message]`，但插件不是抓它的文字，而是：
1. 找到该 DOM 节点上的 `__reactFiber$…`，沿 `fiber.return` 向上最多 40 层找 `memoizedProps.message`
   （带 `message_id` 且 `content_blocks_v2` 的那个对象）——这是豆包**自己渲染时用的那条消息对象**；
2. 遍历 `content_blocks_v2`：
   - `block_type === 10000` 且 `content.text_block.text` 是字符串 → 正文；若它的 `parent_id` 落在某个
     `block_type === 10040`（思考块）的 `block_id` 集合里 → 该文本归入 **`reasoning`**（即 reasoning_content）；
   - `ext.is_finish === "1"` 或 `r.final_status.session` 存在 → **完成**；
   - `ext.context_window_usage` → 计费/prompt token 数（`usageOf` 求和 system_prompt/messages/skills/tools）。
3. 图片：`10010 gen_image_block.images`（`full_size_url`/`main_site_url`/`thumb_url`）、
   `2074 creation_block.creations[].image`、`10084 rich_media_layout_block.media[].creation.image`，
   按 `FULL_SIZE` 键序取原图 URL；`status 3/4`（被禁/失败）只计数不保留。

**为什么不用 innerText**：innerText 会丢掉代码围栏（``` ）、把换行压平、也拿不到「哪段文字属于思考」，
更读不到 token 计数和完成标志。React props 里的原始 markdown 才是豆包真正渲染的数据源。

## 5. 请求压平与工具调用文本协议（`prompt.mjs`）

### 5.1 `flatten(body)`（约 53 行）

把整个 OpenAI 请求写成**一条**给「云端 agent」的消息，结构：

```
You are the language model behind a client application. You cannot run anything yourself and must not
use your own tools, web search, files or computer: you only write text.

（若有工具）当需要动作时，只输出 <tool_call>{"name":"<tool>","arguments":{...}}</tool_call> 块，后面不要再写别的；
客户端执行后把结果放在下一条消息里。若不需要动作，就用纯文本回答，不要 <tool_call>。

# Instructions from the client
<所有 system/developer 消息拼起来>

# Tools
## <name>
<description>
Arguments (JSON Schema): <schema json>

# Conversation so far
[user]
...
[assistant]
...（历史里的 tool_calls 会被还原成 <tool_call> 文本）
[tool result of <name>]
...

Write the next [assistant] turn now, without the [assistant] label.
```

细节：`response_format=json_object/json_schema` 会追加「只回一个 JSON」；图片/文件 part 变成
`[image omitted…]`/`[file omitted…]` 占位（**只传文字**）；`tool_choice` 会翻成「必须调用至少一个/必须调用 X/不要调用」。

### 5.2 `parse(text)`（约 191 行）

把回复里的每个 `<tool_call>…</tool_call>` 解析成 `{id,type:"function",function:{name,arguments}}`：
- 块内 JSON 解析失败或没有 name → **原样留在文本里**（不丢模型写的字）；
- 未闭合的最后一个块读到结尾也尝试解析；
- 兼容「整行就是 `{"tool_calls":[{...}]}`」这种 OpenAI 原生 wire 形状（`jsonStarts`/`jsonCalls`，忽略代码围栏内的）；
- 若产生了调用，正文里空的 ``` 围栏会被清掉。

### 5.3 流式占位 `heldFrom(text)`（约 161 行）

流式时，一旦文本里出现 `<tool_call>`，或出现**可能是** `{"tool_calls"` 开头的一行/尾串，就「暂扣」从这里往后
的内容不显示；等回复结束再统一用 `parse` 变成 `tool_calls`。这样 `tool_calls` 永远不会先以「文本」流给客户端。
`openai.mjs` 的 `Streamer` 就用它决定已展示到哪、结尾再补 `tool_calls` 帧。

## 6. 安全：不让豆包动你的电脑（`ACTS` + `local`，约 579/605 行；`#follow` 约 1432 行）

- 工作任务**默认「本地电脑」**——那一刻豆包 agent 能读、写、运行你本机的东西。所以每个请求都应切「云电脑」。
- 但「云电脑」**不是墙**：上有出现过云电脑任务又「已切回 Mac 环境」去编辑客户端项目目录的案例。
- 因此 `#follow` 每轮都检查：
  - `r.acts.length > 0`：回复里出现任一动作块即视为「豆包动手了」。`ACTS` 是一张 `block_type → 名字` 的表
    （10008 运行代码、10019/10063 操作/读写文件、10020/10030 生成文件/产物、10047/10068/10100 操作电脑、
     10069 操作浏览器、10016/10024/10071 调用工具、10086 调用 MCP、10066 申请权限、10041 请求确认… 共 ~20 种）。
    一旦命中 → 立即按 `STOP`（`chat_input_local_break_button` 或 `stop_generate`，还会确认「停止/确定」对话框）
    → 抛 `doubao_acted`(502)，**这次回复不采用**；
  - `local(r.mode)`：模式按钮文字不含「云」→ 也停止（切到本地/设备了）。
  - **例外**：搜索（10004/10005）只读网页，放行；生图任务若已出图则保留图片再停。
- 任何提前结束（客户端取消、超时、agent 动手）都会在 `#ask` 的 `finally` 里 `STOP`，不让任务在后台继续跑。

## 7. 模型发现与推理强度（`LIST`/`listOf`/`tableFrom`/`effortFor`）

- **模型列表来自豆包自己**：`POST /alice/slot/action_bar_v3/brief_list`（带页面 cookie 与 App 自带 query，
  `bot_id=7338286299411103781`），取 `coco_deep_thinking` 的 `menu_conf_v2`，去掉 icon。
  `listOf` 取 `mode_id===3`（工作任务/office 模式）的 `model_list`，读出每个模型的 `name`、`model_item_key`、
  推理强度 `option_list` 与默认档、以及 `tag_list`（倍率/新上线）。
- **id 由名字生成**（`idFor`）：`自动→auto`、`豆包 2.1 Lite→doubao-2.1-lite`、`Kimi K3.1 Pro 高速→kimi-k3.1-pro-fast`…
  纯中文名生成稳定哈希 `model-xxxx`。请求也可用豆包自己的 key 或菜单名来指定模型（`lookup`）。
- **缓存**：`models.json`（`{v:3, at, models}`）在 `DOUBAO_WORK_HOME`；缓存超过 6 小时或请求了缓存里没有的模型时重读
  （后者每分钟最多一次）；读不到 `brief_list` 就新开工作任务读菜单（读菜单不发消息）。
- **推理强度**：`EFFORTS = 低low / 中medium / 高high / 极高xhigh / 最高max`。`effortFor(asked, efforts)` 取该模型
  **有**的最近一档（平局取更高）；`asked` 为空则用**模型自己的默认档**（不是上一个请求留在界面上的档）。
  注意：像 `自动` 这种模型的「默认档」本身叫「自动」，并不是一个可选档——复刻对此做了修正（见 REPLICATION §3）。

## 8. 额度与签到（`QUOTA`/`quotaOf`/`ALICE`/`checkinOf`）

- **额度**：`POST /alice/commerce/sale/subscription/quota/summary/`（用页面 cookie），`quotaOf` 汇总所有带
  `window_limit_groups` 的 section（付费 `window_limit_section`、企业 `enterprise_window_limit_section`、
  免费/活动 `incentive_quota_section`…），每个窗口给出 `used%`、`已用 / 总量`、`resetsAt`。
- **签到**：两套界面都问——桌面 App 自己的「每日签到」任务（`/alice/ug/campaign/v3/detail/` 读
  `daily_signin.checked_in_today`，`landing/checkin` 按一次）以及成长活动落地页（`landing/get` + `landing/report`）。
  按一次是**幂等**的：当天第二次返回 `checked_in + idempotent:true`，所以「不确定是否自己签的」不算 claimed。
- **额度花完**也是「正常回复」：「本月/本周/今日额度已用完，下个月恢复为你服务。升级…」。`spentNotice` 只在
  「整段就是这句 + 升级引导」时判定，转成 `429 doubao_quota`，带 `resets_at`（按**北京时区**算恢复时刻）。

## 9. 边界与代价

- **一次一个请求**：只有一个窗口（上游 `magpie.maxConcurrency: 1`）。
- **文本为主**：图片/文件不进请求；生图是另一个模型 `doubao-work/seedream`（`/images/generations`，不可改图）。
- **慢**：新任务要几秒开；回复约每秒读 7 次（`poll=150ms`）。
- **token 是估算**：豆包只给 prompt 侧计数，回复按「3 字符≈1 token」估（`openai.mjs usage`）。
- **非官方**：账号风险自负；调试端口开着时本机任何程序都能驱动你已登录的豆包。

## 10. 源码定位速查

| 关心的事 | 位置（`src/`） |
|---|---|
| App 启动/复用/端口/profile | `cdp.mjs` `App`（147–303）、`freePort`、`copies`、`targets` |
| CDP 会话与按键 | `cdp.mjs` `Page`（305–372） |
| 新任务/云电脑/模型/推理强度/输入/发送/回复/停止 | `doubao.mjs` `NEW_TASK` `CLOUD` `pickModel` `EFFORT` `fill` `SEND` `READ` `STOP`（443–721） |
| 请求压平 / 工具协议 / 流式占位 | `prompt.mjs` `flatten`(53) `parse`(191) `heldFrom`(161) |
| completion / SSE / usage | `openai.mjs` `Streamer`(11) `sse`(68) `completion`(137) `usage`(47) |
| 模型发现/缓存/推理强度映射 | `doubao.mjs` `LIST`(945) `listOf`(145) `tableFrom`(108) `idFor`(70) `effortFor`(50) `Doubao#discover`(1207) |
| 额度/签到/花额度 | `doubao.mjs` `QUOTA`(736) `quotaOf`(987) `ALICE`(757) `checkinOf`(888) `spentNotice`(1055) |
| 请求处理与路由 | `index.mjs` `createPlugin`(88) loader.fetch(191) |
| 独立 HTTP 服务 | `server.mjs`（本复刻新增） |
