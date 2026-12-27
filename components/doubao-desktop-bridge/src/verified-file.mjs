import fs from "node:fs"
import path from "node:path"

const failure = (code, message) => Object.assign(new Error(message), { code })
export const BODY_LIMIT = 512 * 1024

export function readBoundedFd(fd, maxBytes, fsImpl = fs) {
  const chunks = []
  let total = 0
  const buffer = Buffer.alloc(65536)
  for (;;) {
    const count = fsImpl.readSync(fd, buffer, 0, Math.min(buffer.length, maxBytes - total + 1), null)
    if (!count) return Buffer.concat(chunks, total)
    total += count
    if (total > maxBytes) throw failure("doubao_handoff_too_large", `File exceeds ${maxBytes} bytes`)
    chunks.push(Buffer.from(buffer.subarray(0, count)))
  }
}

const within = (root, file) => {
  const relative = path.relative(root, file)
  return !!relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}
const sameStat = (left, right) => left.isFile() && right.isFile() && ["dev", "ino", "size", "mtimeMs", "ctimeMs"].every((key) => left[key] === right[key])

// Read one file only if it stays inside an allowed root and does not change
// between the precheck and the read. The reply never exposes a resolved path.
export function readVerifiedFile(file, { cwd = process.cwd(), allowedRoots = [cwd], maxBytes, fsImpl = fs, noSymlink = false } = {}) {
  const requested = path.resolve(cwd, file)
  const deny = () => failure("doubao_handoff_path_denied", requested)
  let real, pre
  try {
    const roots = allowedRoots.map((root) => ({ absolute: path.resolve(cwd, root), real: fsImpl.realpathSync(path.resolve(cwd, root)) }))
    real = fsImpl.realpathSync(requested)
    if (!roots.some((root) => within(root.absolute, requested) && within(root.real, real)) || (noSymlink && fsImpl.lstatSync(requested).isSymbolicLink())) throw deny()
    pre = fsImpl.lstatSync(real)
    if (!pre.isFile()) throw deny()
  } catch { throw deny() }
  if (pre.size > maxBytes) throw failure("doubao_handoff_too_large", `File exceeds ${maxBytes} bytes`)
  const changed = () => failure("doubao_handoff_file_changed", requested)
  let fd
  try { fd = fsImpl.openSync(real, fs.constants.O_RDONLY | (process.platform === "win32" ? 0 : fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)) } catch { throw changed() }
  try {
    const before = fsImpl.fstatSync(fd)
    if (!sameStat(pre, before) || fsImpl.realpathSync(requested) !== real || (noSymlink && fsImpl.lstatSync(requested).isSymbolicLink())) throw changed()
    const data = readBoundedFd(fd, maxBytes, fsImpl)
    if (!sameStat(before, fsImpl.fstatSync(fd)) || data.length !== before.size || fsImpl.realpathSync(requested) !== real || (noSymlink && fsImpl.lstatSync(requested).isSymbolicLink())) throw changed()
    return data
  } finally { fsImpl.closeSync(fd) }
}
