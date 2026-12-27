// Standalone OpenAI-compatible HTTP front end for the Doubao Work replica.
//
// This file is NOT from upstream: upstream ships a Magpie/OpenCode *plugin*
// (index.mjs / opencode.mjs / opencode2.mjs). Here we reuse the very same
// request pipeline from the ported index.mjs (createPlugin -> auth.loader ->
// fetch(Request) -> Response) and mount it on a plain node:http server, so any
// OpenAI client can talk to it at http://127.0.0.1:<port>/v1.
//
//   GET  /v1/models               list models (from Doubao's own menu / models.json)
//   POST /v1/chat/completions     one Doubao cloud-agent run, as a chat completion
//   POST /v1/images/generations   Seedream text-to-image (doubao-work/seedream)
//   GET  /v1/usage                plan allowance (reads the app's own page)
//   POST /v1/checkin              Doubao daily 签到
//   GET  /health                  liveness
import http from "node:http"
import { createPlugin, _internal } from "./index.mjs"
import { Doubao, lookup, usageOf } from "./doubao.mjs"
import { askLocalProject } from "./local-project.mjs"
import { flatten } from "./prompt.mjs"
import { completion, sse } from "./openai.mjs"

const ID = _internal.ID

// The origin the ported index.mjs recognises as its own (see BASE in index.mjs).
const ORIGIN = "https://doubao-work.invalid"
const MAX_BODY = 32 * 1024 * 1024

function sendJSON(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj))
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": body.length,
    "access-control-allow-origin": "*",
  })
  res.end(body)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on("data", (c) => {
      size += c.length
      if (size > MAX_BODY) {
        reject(Object.assign(new Error("request body too large"), { status: 413 }))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on("end", () => resolve(Buffer.concat(chunks)))
    req.on("error", reject)
  })
}

async function pipeResponse(webRes, res) {
  const headers = {}
  webRes.headers.forEach((v, k) => {
    if (k === "content-length") return // let node chunk; the SSE body is unknown-length
    headers[k] = v
  })
  headers["access-control-allow-origin"] = "*"
  res.writeHead(webRes.status, headers)
  if (!webRes.body) {
    res.end()
    return
  }
  const reader = webRes.body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      res.write(Buffer.from(value))
    }
  } catch {
    // client disconnected, or the upstream (Doubao task) was aborted
  }
  res.end()
}

// makeHandler builds the request handler around a plugin instance. `plugin` is
// whatever createPlugin() returns; tests can pass one wrapping a fake Doubao.
// `token` enables auth: when set, every /v1/* and /local/* request must carry
// `Authorization: Bearer <token>` — the service drives a signed-in Doubao that
// can write local files, so an unauthenticated localhost API is not safe.
export function makeHandler(plugin, { log = () => {}, token = "" } = {}) {
  const loaderPromise = plugin.auth.loader()
  return async function handler(req, res) {
    const path = (req.url || "/").split("?")[0]
    const method = req.method || "GET"
    if (method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": "authorization, content-type",
      })
      res.end()
      return
    }
    if (token && path !== "/" && path !== "/health" && req.headers.authorization !== "Bearer " + token) {
      return sendJSON(res, 401, {
        error: { message: "需要鉴权：Authorization: Bearer <token>（token 由启动方生成，DOUBAO_HTTP_TOKEN 可固定）。", type: "unauthorized" },
      })
    }
    try {
      if (method === "GET" && (path === "/" || path === "/health")) {
        let count = 0
        try {
          count = Object.keys(await plugin.provider.models()).length
        } catch {}
        return sendJSON(res, 200, { ok: true, provider: ID, models: count })
      }
      if (method === "GET" && path === "/v1/models") {
        const table = await plugin.provider.models()
        const data = Object.entries(table).map(([id, m]) => ({
          id,
          object: "model",
          created: 0,
          owned_by: ID,
          name: m?.name,
          ...(m?.rate > 0 ? { rate: m.rate } : {}),
        }))
        return sendJSON(res, 200, { object: "list", data })
      }
      if (method === "GET" && path === "/v1/usage") {
        return sendJSON(res, 200, await plugin.auth.usage())
      }
      if (method === "POST" && path === "/v1/checkin") {
        return sendJSON(res, 200, await plugin.auth.checkin())
      }
      // 本地项目模式（本复刻新增）：本地电脑 + 指定项目文件夹，允许豆包在该文件夹里动手。
      // body: { model, messages, project: "<已绑定的项目名>", reasoning_effort?, stream? }
      if (method === "POST" && (path === "/v1/local/chat/completions" || path === "/local/chat/completions")) {
        let body
        try {
          body = JSON.parse((await readBody(req)).toString("utf8"))
        } catch {
          return sendJSON(res, 400, { error: { message: "请求不是 JSON。", type: "invalid_request_error" } })
        }
        const project = String(body.project ?? body.project_name ?? "").trim()
        if (!project)
          return sendJSON(res, 400, {
            error: { message: "local-project 模式需要在 body.project 指定一个已绑定的项目名（如 demo-app）。", type: "invalid_request_error" },
          })
        const model = String(body.model ?? "auto").replace(/^doubao-work\//, "")
        const effort = String(body.reasoning_effort ?? body.reasoning?.effort ?? "")
        const permit = ["full", "auto", "ask"].includes(body.permit) ? body.permit : "auto"
        const prompt = flatten(body)
        const promptTokens = (r) => usageOf(r?.usage) || Math.ceil(prompt.length / 3)
        const newId = () => "call_" + Math.random().toString(36).slice(2, 14)
        const id = "chatcmpl-" + Math.random().toString(36).slice(2)
        const ac = new AbortController()
        // 客户端断开才 abort：req 的 'close' 在请求体读完时就触发（早于响应），
        // 会把刚起步的任务直接掐掉——必须挂在 res 上并检查响应是否已结束。
        res.on("close", () => { if (!res.writableEnded) ac.abort() })
        const db = new Doubao()
        try {
          // 模型校验只查缓存表（绝不为校验拉起豆包窗口）；缓存里没有的模型
          // 会在 runLocked 内部（锁内）刷新菜单后再校验，仍没有 → doubao_model。
          if (!lookup(db.modelList(), model)) {
            return sendJSON(res, 404, {
              error: { message: `没有模型 ${model}。豆包工作的模型有：${Object.keys(db.modelList()).join("、")}。`, type: "model_not_found" },
            })
          }
          if (body.stream) {
            const webRes = await sse({
              id,
              model,
              signal: ac.signal,
              newId,
              promptTokens,
              ask: (onUpdate, sig) => askLocalProject(db, prompt, { project, model, effort, permit, signal: sig, onUpdate }),
            })
            return await pipeResponse(webRes, res)
          }
          const final = await askLocalProject(db, prompt, { project, model, effort, permit, signal: ac.signal })
          return sendJSON(res, 200, completion({ id, model, final, promptTokens: promptTokens(final), newId }))
        } catch (e) {
          // 锁内刷新菜单后仍没有该模型 → model_not_found（404），不是 502
          const status = e?.code === "doubao_model" ? 404 : e?.status && Number(e.status) >= 400 ? Number(e.status) : 502
          if (!res.headersSent)
            return sendJSON(res, status, {
              error: { message: String(e?.message ?? e), type: e?.code === "doubao_model" ? "model_not_found" : (e?.code ?? "doubao_error") },
            })
          try {
            res.end()
          } catch {}
          return
        } finally {
          try {
            db.page?.close?.()
          } catch {}
        }
      }
      if (
        method === "POST" &&
        (path === "/v1/chat/completions" ||
          path === "/v1/images/generations" ||
          path === "/chat/completions" ||
          path === "/images/generations")
      ) {
        const body = await readBody(req)
        const url = new URL(req.url, ORIGIN)
        const headers = new Headers()
        for (const [k, v] of Object.entries(req.headers)) {
          if (v === undefined || k === "host" || k === "content-length" || k === "connection") continue
          headers.set(k, Array.isArray(v) ? v.join(", ") : v)
        }
        const request = new Request(url, { method: "POST", headers, body })
        const webRes = await (await loaderPromise).fetch(request)
        return await pipeResponse(webRes, res)
      }
      return sendJSON(res, 404, {
        error: { message: `未知路径 ${path}：只提供 /v1/models、/v1/chat/completions、/v1/images/generations。`, type: "not_found" },
      })
    } catch (e) {
      log("[doubao-work] error:", e)
      if (!res.headersSent) {
        return sendJSON(res, e?.status && Number(e.status) >= 400 ? Number(e.status) : 500, {
          error: { message: String(e?.message ?? e), type: e?.code ?? "doubao_error" },
        })
      }
      try {
        res.end()
      } catch {}
    }
  }
}

export function createServer({ plugin = createPlugin(), log = console.error, token = "" } = {}) {
  return http.createServer(makeHandler(plugin, { log, token }))
}

// Allow `node src/server.mjs [port]` for a quick run.
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("server.mjs")) {
  const port = Number(process.argv[2] || process.env.PORT || 8787)
  const token = process.env.DOUBAO_HTTP_TOKEN || Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2)
  const server = createServer({ token })
  server.listen(port, "127.0.0.1", () => {
    console.error(`doubao-work replica listening on http://127.0.0.1:${port}/v1`)
    console.error(`auth token: ${token}  (固定 token: 设 DOUBAO_HTTP_TOKEN；请求带 Authorization: Bearer <token>)`)
  })
}
