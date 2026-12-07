import { spawn, execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { createServer } from "node:net"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"

const processes = new Set()
process.once("exit", () => {
  for (const child of processes) child.kill()
})

export function findBrowser(env = process.env, platform = process.platform) {
  const candidates = [
    env.OPENMINDS_BROWSER,
    ...(platform === "win32" ? [
      join(env.PROGRAMFILES ?? "C:/Program Files", "Google/Chrome/Application/chrome.exe"),
      join(env["PROGRAMFILES(X86)"] ?? "C:/Program Files (x86)", "Microsoft/Edge/Application/msedge.exe"),
      join(env.LOCALAPPDATA ?? tmpdir(), "Google/Chrome/Application/chrome.exe"),
      join(env.PROGRAMFILES ?? "C:/Program Files", "Microsoft/Edge/Application/msedge.exe"),
    ] : platform === "darwin" ? [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ] : ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge"]),
  ]
  return candidates.find(path => path && existsSync(path))
}

export function profileRoot(env = process.env, platform = process.platform) {
  if (env.OPENMINDS_PROFILE) return resolve(env.OPENMINDS_PROFILE)
  const parent = platform === "win32" ? env.LOCALAPPDATA ?? tmpdir() : env.XDG_CONFIG_HOME ?? join(homedir(), ".config")
  return join(parent, "magpie", "openminds-browser")
}

async function reservePort() {
  const server = createServer()
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const port = server.address().port
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  return port
}

export async function findPage(port, origin) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1000) })
  const targets = await response.json()
  return targets.find(target => target.type === "page" && new URL(target.url).origin === origin && target.webSocketDebuggerUrl)
}

export function evaluateCdp(websocket, expression) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(websocket)
    const timer = setTimeout(() => finish(new Error("读取登录页超时")), 3000)
    const finish = (error, value) => {
      clearTimeout(timer)
      socket.close()
      if (error) { reject(error); return }
      resolve(value)
    }
    socket.onopen = () => socket.send(JSON.stringify({
      id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true },
    }))
    socket.onerror = () => finish(new Error("浏览器调试连接失败"))
    socket.onmessage = event => {
      const payload = JSON.parse(String(event.data))
      if (payload.id !== 1) return
      if (payload.error || payload.result.exceptionDetails) {
        finish(new Error(payload.error?.message ?? payload.result.exceptionDetails.text))
        return
      }
      finish(undefined, payload.result.result.value)
    }
  })
}

export async function openBrowserSession(url, { signal } = {}) {
  signal?.throwIfAborted()
  const executable = findBrowser()
  if (!executable) throw new Error("未找到 Chrome 或 Edge，请设置 OPENMINDS_BROWSER 或使用网页令牌登录")
  const origin = new URL(url).origin
  const root = profileRoot()
  await mkdir(root, { recursive: true, mode: 0o700 })
  const parent = await realpath(root)
  const profile = await mkdtemp(join(parent, "login-"))
  const port = await reservePort()
  const child = spawn(executable, [
    `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, "--remote-debugging-address=127.0.0.1",
    "--no-first-run", "--no-default-browser-check", "--disable-sync", "--disable-background-mode", "--new-window", url,
  ], { stdio: "ignore", windowsHide: true })
  processes.add(child)
  let exited = false
  let launchError
  let closing
  child.once("exit", () => { exited = true; processes.delete(child) })
  child.once("error", error => { launchError = error; exited = true; processes.delete(child) })

  const close = () => {
    if (closing) return closing
    signal?.removeEventListener("abort", abort)
    closing = (async () => {
      if (!exited && process.platform === "win32" && child.pid) {
        await new Promise(done => execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, done))
      }
      if (!exited) child.kill("SIGKILL")
      processes.delete(child)
      const target = await realpath(profile)
      if (dirname(target) !== parent || !basename(target).startsWith("login-")) {
        throw new Error("浏览器临时目录超出本次登录目录")
      }
      await rm(target, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 })
    })()
    return closing
  }
  const abort = () => { void close().catch(() => {}) }
  signal?.addEventListener("abort", abort, { once: true })
  if (signal?.aborted) abort()

  return {
    close,
    async session(timeoutMs = 300000, callbackSignal = signal) {
      const deadline = Date.now() + timeoutMs
      while (!closing && !exited && Date.now() < deadline) {
        callbackSignal?.throwIfAborted()
        const page = await findPage(port, origin).catch(() => undefined)
        if (page) {
          const result = await evaluateCdp(page.webSocketDebuggerUrl,
            '({access_token:localStorage.getItem("auth_token"),refresh_token:localStorage.getItem("refresh_token"),expires_at:Number(localStorage.getItem("token_expires_at"))})',
          ).catch(() => undefined)
          if (typeof result?.access_token === "string" && result.access_token.trim()) return result
        }
        await new Promise(done => setTimeout(done, 500))
      }
      if (launchError) throw new Error(`浏览器启动失败：${launchError.message}`)
      throw new Error("未取得 OpenMinds 登录会话，请重新登录")
    },
  }
}
