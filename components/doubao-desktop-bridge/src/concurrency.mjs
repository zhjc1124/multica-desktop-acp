// Concurrency settings shared by the entry points (text harness, ACP adapter)
// and the adapter core. No process or platform access here: the ACP entry
// imports this file and must stay free of child_process.

// Hard ceiling on chat pages driven at once: more and the client's memory
// and the account's limits are at risk.
export const MAX_CONCURRENCY = 4
// The default when neither --concurrency nor DOUBAO_MAX_CONCURRENCY says.
export const DEFAULT_CONCURRENCY = 2

// Whether local mode (files written on this computer) may run on a secondary
// page. Set from the real-client gate (scripts/verify-parallel.mjs, local
// mode: both pages busy at once, files isolated, follow-ups answered). false
// keeps local work on the primary window, one turn at a time; cloud work
// still runs in parallel. DOUBAO_LOCAL_PARALLEL=1|0 overrides it.
export const DEFAULT_LOCAL_PARALLEL = false

// parseConcurrency reads a --concurrency value: an integer 1..MAX_CONCURRENCY.
// Anything else is an invalid argument, rejected before a subprocess starts
// or the desktop app is touched.
export function parseConcurrency(value, { fallback = DEFAULT_CONCURRENCY, env = process.env } = {}) {
  const raw = value !== undefined && value !== "" ? value : env.DOUBAO_MAX_CONCURRENCY
  if (raw === undefined || raw === "") return fallback
  if (!/^\d+$/.test(String(raw).trim())) throw new Error(`Invalid argument: --concurrency must be an integer 1..${MAX_CONCURRENCY}, received ${raw}`)
  const n = Number(raw)
  if (n < 1 || n > MAX_CONCURRENCY) throw new Error(`Invalid argument: --concurrency must be an integer 1..${MAX_CONCURRENCY}, received ${raw}`)
  return n
}

// localParallel says whether a local-mode turn may take a secondary page.
export function localParallel({ env = process.env } = {}) {
  const override = env.DOUBAO_LOCAL_PARALLEL
  if (override === "1") return true
  if (override === "0") return false
  return DEFAULT_LOCAL_PARALLEL
}
