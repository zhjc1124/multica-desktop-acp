#!/usr/bin/env node
import { createGeminiDriver } from "./drivers/gemini-driver.mjs"
import { createGeminiQuotaGuardLoader } from "./gemini-quota-guard.mjs"

const compact = process.argv.includes("--compact")

async function main() {
  const quotaGuard = createGeminiQuotaGuardLoader({ env: process.env })
  const driver = createGeminiDriver({ persistentBridge: false, quotaGuard })
  try {
    const quota = await driver.getQuota()
    const payload = {
      ...quota,
      guard: driver.inspectQuotaGuard(quota),
    }
    const out = compact ? JSON.stringify(payload) : JSON.stringify(payload, null, 2)
    process.stdout.write(`${out}\n`)
    process.exitCode = quota?.status === "ready" ? 0 : 1
  } finally {
    await driver.close?.()
  }
}

main().catch((err) => {
  const payload = {
    status: "error",
    message: err?.message ?? String(err),
  }
  process.stdout.write(`${compact ? JSON.stringify(payload) : JSON.stringify(payload, null, 2)}\n`)
  process.exitCode = 1
})
