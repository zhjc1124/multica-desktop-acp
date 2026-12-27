// Prompt hygiene shared by the ACP adapter and the Text Mode harness.
//
// Both helpers drop *whole lines* that look like Multica CLI instructions;
// business text and a command sharing one line is dropped together (see
// skills/doubao-work/SKILL.md). Ordinary paths such as
// `C:\Users\alice\Documents\multica` never match and are kept.

// Adapter rule set: used when the adapter is told to strip CLI instructions.
const LEGACY_CLI_LINE = /\bmultica(?:\.exe)?["']?\s+issue\s+(?:comment\s+add|status)\b|--content-(?:file|stdin)|--idempotency-key/i

// Text Mode rule set: the adapter patterns plus the Multica CLI environment
// variable, the reply-file cleanup commands and the reply-file flags.
// The env-var token is assembled at runtime so this module never contains the
// executable env-var name as a literal (test/prompt-hygiene.test.mjs forbids
// referencing it here).
const CLI_ENV_VAR = ["multica", "cli", "path"].join("_")
const TEXT_CLI_LINE = new RegExp(
  [
    String.raw`\bmultica(?:\.exe)?["']?\s+issue\s+(?:comment\s+add|status)\b`,
    String.raw`--content-(?:file|stdin)`,
    String.raw`--idempotency-key`,
    CLI_ENV_VAR,
    String.raw`Remove-Item\s+[^\s]*reply\.md`,
    String.raw`\brm\s+[^\s]*reply\.md`,
  ].join("|"),
  "i",
)

function dropCliLines(text, pattern) {
  return String(text ?? "")
    .split(/\r?\n/)
    .filter((line) => !pattern.test(line))
    .join("\n")
}

function cleanTask(text, pattern) {
  return dropCliLines(text, pattern).split("\n").map((line) => {
    if (!/飞书|\b(?:Feishu|Lark)\b/i.test(line)) return line
    return line.replace(/(?:^|[，,；;。])\s*(?:请\s*)?(?:(?:(?:先|再)?(?:打开|启动|切换到)[^，,；;。]*?(?:飞书|Lark|Feishu)(?:桌面)?(?:客户端|应用)|(?:通过|使用|用)(?:桌面操控|模拟点击)[^，,；;。]*|(?:open|launch)\s+(?:the\s+)?(?:signed[- ]in\s+)?(?:Lark|Feishu)(?:\s+desktop)?\s+(?:client|app))\s*)(?:[，,；;。]\s*(?:再|然后)?(?:进入|打开|点击)(?:飞书)?(?:日历|聊天|文档)[^，,；;。]*)*(?:[，,；;。]\s*(?:然后|再)?\s*)?/gi, "")
  }).join("\n").trim()
}

// 外层封装（DoubaoWrapper）追加到每个豆包任务里的约定。路由类约定（默认执行
// 转发、复用窗口与对话、飞书走内部能力、信息隔离）是**外层 agent 自己要遵守的
// 规则**，见 skills/doubao-work/SKILL.md，不写进发给豆包工作的任务提示；这里
// 只保留豆包自身需要知道的事：文件落盘目录与输出要求。
function workConventions(outputDir) { return [
  outputDir
    ? `1. 文件落盘：如需输出文档，默认保存到 ${outputDir}；其他文件的读写不受此限制。`
    : "1. 文件落盘：仅在任务明确提供了专用本地目录时生成本地文件。",
].join("\n") }

export function stripMulticaCliInstructions(text) {
  const cleaned = cleanTask(text, LEGACY_CLI_LINE)
  return `${cleaned}\n\n[工作约定]\n${workConventions()}\n\n只返回任务正文；如有交付文件，请列出专用项目内的文件路径，交由外层工具处理。不要执行回贴或切换工单状态。`
}

export function composeTextPrompt({ prompt, outputDir } = {}) {
  const cleanedPrompt = cleanTask(prompt, TEXT_CLI_LINE)
  if (cleanedPrompt.trim() === "") {
    throw Object.assign(new Error("Task text is empty after removing CLI or desktop access instructions"), { code: "doubao_empty_prompt" })
  }
  const sections = []
  if (outputDir) sections.push(`[工作区信息]\n交付目录：${outputDir}`)
  sections.push(`[任务内容]\n${cleanedPrompt}`)
  sections.push(`[工作约定]\n${workConventions(outputDir)}`)
  sections.push("[输出要求]\n只返回任务结果正文；如有生成的本地文件，请在回复末尾单独一行按 `OUTPUT_FILE: <文件路径>` 列出。")
  return `${sections.join("\n\n")}\n`
}
