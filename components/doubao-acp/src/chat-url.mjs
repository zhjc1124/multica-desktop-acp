// Which pages are the chat app, and which conversation a chat page shows.
// Shared by the adapter (doubao.mjs) and the page pool (page-pool.mjs) so
// the two never disagree about what a page is.

// isChat says whether a page is either app's chat page. The page reports
// itself as chrome://doubao(work)-chat/chat from inside.
export const isChat = (url) => /^(doubao|doubaowork|chrome):\/\/(doubao|doubaowork)-chat\/chat/.test(String(url))

export const TASK_URL = /^(?:doubao|doubaowork|chrome):\/\/(?:doubao|doubaowork)-chat\/chat\/\d+\/?$/

// conversationIdOf reduces the app's own URL (any scheme, optional trailing
// slash) to the numeric conversation id. Raw URL equality broke across
// chrome:// vs doubaowork:// and a trailing slash, splitting one work into two.
export function conversationIdOf(url) {
  const match = /^(?:doubao|doubaowork|chrome):\/\/(?:doubao|doubaowork)-chat\/chat\/(\d+)\/?$/.exec(String(url ?? ""))
  return match ? match[1] : ""
}
