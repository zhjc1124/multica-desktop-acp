// Zero-dependency PDF text extractor (best-effort) for the review PDF.
import fs from "node:fs"
import zlib from "node:zlib"

const path = process.argv[2]
const buf = fs.readFileSync(path)
const latin = buf.toString("latin1")

// Collect ToUnicode CMaps: map code(hex) -> unicode string, per font object is ideal,
// but a merged global map is a decent first pass.
function parseToUnicode(str) {
  const map = new Map()
  // Match "beginbfchar ... endbfchar"
  const bfchar = /beginbfchar([\s\S]*?)endbfchar/g
  let m
  while ((m = bfchar.exec(str))) {
    const pairs = m[1].match(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g) || []
    for (const p of pairs) {
      const mm = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/.exec(p)
      const code = parseInt(mm[1], 16)
      const u = Buffer.from(mm[2], "hex").toString("utf16le")
      map.set(code, u)
    }
  }
  const bfrange = /beginbfrange([\s\S]*?)endbfrange/g
  while ((m = bfrange.exec(str))) {
    const triples = m[1].match(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g) || []
    for (const t of triples) {
      const mm = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/.exec(t)
      const lo = parseInt(mm[1], 16), hi = parseInt(mm[2], 16), dst = parseInt(mm[3], 16)
      for (let c = lo; c <= hi && c - lo < 512; c++) map.set(c, String.fromCodePoint(dst + (c - lo)))
    }
  }
  return map
}

let cmap = new Map()
const streams = []
const re = /stream\r?\n/g
let m
while ((m = re.exec(latin))) {
  const start = m.index + m[0].length
  const end = latin.indexOf("endstream", start)
  if (end < 0) continue
  let raw = buf.subarray(start, end)
  // strip trailing newline
  let data = null
  try {
    data = zlib.inflateSync(raw)
  } catch {
    try { data = zlib.inflateRawSync(raw) } catch {}
  }
  if (!data) continue
  const s = data.toString("latin1")
  if (s.includes("beginbfchar") || s.includes("beginbfrange")) {
    const mm = parseToUnicode(s)
    for (const [k, v] of mm) if (!cmap.has(k)) cmap.set(k, v)
  }
  if (s.includes("BT") && (s.includes("Tj") || s.includes("TJ"))) streams.push(s)
}

function decodeLiteral(t) {
  // t is inside ( ... ); handle escapes
  let out = ""
  for (let i = 0; i < t.length; i++) {
    const c = t[i]
    if (c === "\\") {
      const n = t[++i]
      if (n === "n") out += "\n"
      else if (n === "r") out += "\r"
      else if (n === "t") out += "\t"
      else if (n === "b") out += "\b"
      else if (n === "f") out += "\f"
      else if (n === "(" || n === ")" || n === "\\") out += n
      else if (/[0-7]/.test(n)) { let oct = n; while (/[0-7]/.test(t[i + 1]) && oct.length < 3) oct += t[++i]; out += String.fromCharCode(parseInt(oct, 8)) }
      else if (n === "\n") {}
      else out += n
    } else out += c
  }
  return out
}

function mapBytes(lit) {
  // If the literal is a sequence of 2-byte codes and we have a cmap, map them.
  if (cmap.size) {
    let out = ""
    let ok = 0, tot = 0
    for (let i = 0; i + 1 < lit.length; i += 2) {
      const code = (lit.charCodeAt(i) << 8) | lit.charCodeAt(i + 1)
      tot++
      if (cmap.has(code)) { out += cmap.get(code); ok++ } else out += ""
    }
    if (tot && ok / tot > 0.5) return out
  }
  return lit
}

function extract(content) {
  let out = ""
  // token scan
  const tokenRe = /\((?:\\.|[^\\()])*\)|\bT[Jj]\b|\bTd\b|\bTD\b|\bT\*\b|\bET\b|\[|\]|<([0-9A-Fa-f\s]+)>/g
  let lastWasText = false
  let pending = []
  let tm
  while ((tm = tokenRe.exec(content))) {
    const tok = tm[0]
    if (tok === "TJ" || tok === "Tj") {
      // join pending string pieces
      for (const t of pending) out += t
      pending = []
      lastWasText = true
    } else if (tok === "Td" || tok === "TD" || tok === "T*") {
      out += "\n"
      lastWasText = false
    } else if (tok === "ET") {
      // no-op
    } else if (tok.startsWith("(")) {
      const lit = decodeLiteral(tok.slice(1, -1))
      pending.push(mapBytes(lit))
    } else if (tm[1] !== undefined) {
      // hex string
      const hex = tm[1].replace(/\s+/g, "")
      let s = ""
      for (let i = 0; i + 3 < hex.length + 1 && i + 4 <= hex.length; i += 4) s += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16))
      if (hex.length % 4 === 2) s += String.fromCharCode(parseInt(hex.slice(-2), 16))
      pending.push(mapBytes(s))
    }
  }
  // flush
  for (const t of pending) out += t
  return out
}

let text = ""
for (const s of streams) text += extract(s).replace(/\r/g, "") + "\n"

// collapse excessive blank lines
text = text.replace(/\n{3,}/g, "\n\n").trim()
console.log("streams:", streams.length, "cmap:", cmap.size, "chars:", text.length)
console.log("-----FIRST 4000-----")
console.log(text.slice(0, 4000))
fs.writeFileSync(new URL("../.pdf-text.txt", import.meta.url), text, "utf8")
