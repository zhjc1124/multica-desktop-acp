import { spawn } from "node:child_process"

/**
 * Terminates a child process and, on Windows, its entire process tree
 * (e.g. Node/Python grandchildren spawned via cmd.exe). Safe to call multiple times.
 */
export function killProcessTree(child) {
  if (!child) return
  const pid = child.pid
  if (process.platform === "win32" && Number.isInteger(pid) && pid > 0) {
    try {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
        shell: false,
      })
      killer.on("error", () => {
        try { child.kill() } catch {}
      })
      killer.unref?.()
      return
    } catch {
      // fall through to direct kill
    }
  }
  try { child.kill() } catch {}
}

/**
 * Writes content to a unique temp file beside filePath and renames it into
 * place with bounded backoff retry for transient Windows EPERM/EBUSY/EACCES errors.
 */
export function atomicWriteSyncWithRetry(fsImpl, pathImpl, filePath, content, { encoding = "utf8", mode } = {}) {
  fsImpl.mkdirSync(pathImpl.dirname(filePath), { recursive: true })
  const suffix = `${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`
  const tmp = `${filePath}.${suffix}`
  const opts = mode !== undefined ? { encoding, mode } : encoding
  fsImpl.writeFileSync(tmp, content, opts)
  const delays = [25, 50, 100, 150, 200]
  for (let attempt = 0; ; attempt++) {
    try {
      fsImpl.renameSync(tmp, filePath)
      return
    } catch (err) {
      const retryable = err?.code === "EPERM" || err?.code === "EBUSY" || err?.code === "EACCES"
      if (!retryable || attempt >= delays.length) {
        try { fsImpl.unlinkSync(tmp) } catch {}
        throw err
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delays[attempt])
    }
  }
}
