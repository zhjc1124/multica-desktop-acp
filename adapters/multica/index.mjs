import { sanitizeDesktopPrompt, scrubMulticaEnv } from "./sanitize.mjs"
import { createMulticaIssueBridge } from "./bridge.mjs"

export * from "./sanitize.mjs"
export * from "./bridge.mjs"

/**
 * Creates the Multica protocol adapter that isolates Multica-specific
 * context wrappers, env vars, KB/skill prefetch, and idempotent issue replies
 * from the generic Desktop Agent Harness.
 */
export function createMulticaAdapter({
  env = process.env,
  log = () => {},
  maxPromptChars = 40000,
  bridgeConfig = null,
  configPath = "",
  driverName = "",
} = {}) {
  return {
    name: "multica",
    sanitizePrompt: sanitizeDesktopPrompt,
    scrubEnv: scrubMulticaEnv,
    issueBridge: createMulticaIssueBridge({ env, log, maxPromptChars, bridgeConfig, configPath, driverName }),
  }
}
