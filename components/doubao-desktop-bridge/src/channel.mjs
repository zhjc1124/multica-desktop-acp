// Runtime data channel selection. "prod" keeps the existing signed-in
// profile; "dev" uses a separate data directory so development runs never
// touch production conversations, locks or port state.
export const CHANNELS = ["prod", "dev"]
export const DEFAULT_CHANNEL = "prod"

export function parseChannel(value, { fallback = DEFAULT_CHANNEL, env = process.env } = {}) {
  const raw = value === undefined ? env?.DOUBAO_ACP_CHANNEL ?? fallback : value
  const chosen = String(raw).trim().toLowerCase()
  if (!CHANNELS.includes(chosen)) {
    throw new Error(`Invalid argument: --channel must be prod|dev, received ${raw || chosen}`)
  }
  return chosen
}
