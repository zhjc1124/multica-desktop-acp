const MULTICA_CLI_LINE = /\bmultica(?:\.exe)?["']?\s+(?:issue|doc|squad|agent|workflow|skill|runtime|attachment|repo)\s+(?:comment|status|create|update|delete|archive|wakeup|member|set-role|skills|upload|checkout)\b|--content-(?:file|stdin)|--idempotency-key|\bMULTICA_CLI_PATH\b|Remove-Item\s+[^\s]*reply\.md|\brm\s+[^\s]*reply\.md/i
const MULTICA_REPLY_LEFTOVER_LINE = /^\s*(?:if\s*\(\s*\$LASTEXITCODE\s*-ne\s*0\s*\)\s*\{\s*exit\s+\$LASTEXITCODE\s*\}|Do NOT drop the exit-code check or the `?&&`?:|Do NOT write literal `?\\n`? escapes to simulate line breaks)/i
const FEISHU_DESKTOP_CLICK_RE = /(?:^|[，,；;。])\s*(?:请\s*)?(?:(?:(?:先|再)?(?:打开|启动|切换到)[^，,；;。]*?(?:飞书|Lark|Feishu)(?:桌面)?(?:客户端|应用)|(?:通过|使用|用)(?:桌面操控|模拟点击)[^，,；;。]*|(?:open|launch)\s+(?:the\s+)?(?:signed[- ]in\s+)?(?:Lark|Feishu)(?:\s+desktop)?\s+(?:client|app))\s*)(?:[，,；;。]\s*(?:再|然后)?(?:进入|打开|点击)(?:飞书)?(?:日历|聊天|文档)[^，,；;。]*)*(?:[，,；;。]\s*(?:然后|再)?\s*)?/gi

/**
 * Strips Multica chat/issue wrapper headers, platform boilerplate sections, CLI action lines,
 * reply-posting shell templates, and desktop-clicking Feishu instructions while preserving
 * ordinary local paths (e.g. C:\Users\...\Documents\multica\...) and all user/business text.
 * Never appends any Multica-related footer.
 */
export function sanitizeDesktopPrompt(prompt) {
  let text = String(prompt ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n")

  // 1. Strip Multica chat & issue wrapper headers at the top
  text = text.replace(/^\s*You are running as a (?:chat assistant|local coding agent) for a Multica workspace\.\s*\n+/gim, "")
  text = text.replace(/^\s*Your assigned issue ID is:\s*[^\n]+\n*/gim, "")
  text = text.replace(/^\s*Audience:\s*[^\n]+\n+/i, "")
  text = text.replace(/^\s*User message:\s*\n+/i, "")

  // 2. Strip Multica platform boilerplate paragraphs / sections
  text = text.replace(/(?:^|\n)To include a file or image you produced in your reply, run `?multica attachment upload[\s\S]*?(?=\n\s*\n|$)/gi, "\n")
  text = text.replace(/(?:^|\n)For repository work, use the listed checkout command directly with --ref[\s\S]*?(?=\n\s*\n|$)/gi, "\n")
  text = text.replace(/(?:^|\n)##\s+On Behalf Of\b[ \t]*\n+[\s\S]*?(?=\n##\s+|\nThis runtime could not load|\n\[NEW COMMENT\]|\nPost your reply as a comment\b|\n\s*\n\s*\n|$)/gi, "\n")
  text = text.replace(/(?:^|\n)##\s+Session Continuity Notice\b[ \t]*\n+[\s\S]*?(?=\n##\s+|\n\[NEW COMMENT\]|\nPost your reply as a comment\b|\n\s*\n\s*\n|$)/gi, "\n")
  text = text.replace(/(?:^|\n)This runtime could not load these MCP servers in this run:[\s\S]*?(?=\n\s*\n|$)/gi, "\n")
  text = text.replace(
    /(?:^|\n)Post your reply as a comment[^\n]*(?:\n+(?:(?:PowerShell|Git Bash):[ \t]*|```[\s\S]*?```|[ \t]+[^\n]+|[^\n]*(?:multica(?:\.exe)?|--content-(?:file|stdin)|--idempotency-key|\$LASTEXITCODE|reply\.md)[^\n]*|Do NOT drop the exit-code check[^\n]*|Do NOT write literal [^\n]*))*/gi,
    "\n",
  )

  // 3. Drop remaining single Multica CLI lines and Feishu desktop-clicking phrases
  let cleaned = text
    .split("\n")
    .filter((line) => !MULTICA_CLI_LINE.test(line))
    .filter((line) => !MULTICA_REPLY_LEFTOVER_LINE.test(line))
    .map((line) => (/飞书|\b(?:Feishu|Lark)\b/i.test(line) ? line.replace(FEISHU_DESKTOP_CLICK_RE, "") : line))
    .join("\n")

  // Remove orphaned empty PowerShell: / Git Bash: headings left after CLI lines are stripped
  cleaned = cleaned
    .replace(/(?:^|\n)[ \t]*(?:PowerShell|Git Bash):[ \t]*(?=\n[ \t]*(?:\n|$|(?:PowerShell|Git Bash):)|$)/gi, "\n")
    .replace(/(?:^|\n)[ \t]*(?:PowerShell|Git Bash):[ \t]*(?=\n[ \t]*(?:\n|$|(?:PowerShell|Git Bash):)|$)/gi, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()

  if (!cleaned) {
    throw Object.assign(new Error("Prompt is empty after removing Multica CLI instructions."), {
      code: "desktop_empty_prompt",
    })
  }
  return cleaned
}

/**
 * Removes MULTICA_* environment variables except MULTICA_MODEL so tokens,
 * CLI paths, profiles, and workspace IDs never leak into desktop child processes.
 */
export function scrubMulticaEnv(env = {}) {
  const clean = { ...env }
  for (const key of Object.keys(clean)) {
    if (/^MULTICA_/i.test(key) && key.toUpperCase() !== "MULTICA_MODEL") {
      delete clean[key]
    }
  }
  return clean
}
