#!/usr/bin/env node
import { createGeminiDriver } from "./drivers/gemini-driver.mjs"

const compact = process.argv.includes("--compact")

async function main() {
  const driver = createGeminiDriver()
  const quota = await driver.getQuota()
  const out = compact ? JSON.stringify(quota) : JSON.stringify(quota, null, 2)
  process.stdout.write(`${out}\n`)
  process.exitCode = quota?.status === "ready" ? 0 : 1
}

main().catch((err) => {
  const payload = {
    status: "error",
    message: err?.message ?? String(err),
  }
  process.stdout.write(`${compact ? JSON.stringify(payload) : JSON.stringify(payload, null, 2)}\n`)
  process.exitCode = 1
})
