import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { findBrowser, openBrowserSession, profileRoot } from "../browser.mjs"

test("浏览器配置与独立目录仅使用 OpenMinds 名称", () => {
  assert.equal(profileRoot({ LOCALAPPDATA: "C:/local" }, "win32"), join("C:/local", "magpie", "openminds-browser"))
  assert.equal(profileRoot({ XDG_CONFIG_HOME: "/tmp/config" }, "linux"), join("/tmp/config", "magpie", "openminds-browser"))
  assert.equal(findBrowser({ OPENMINDS_BROWSER: fileURLToPath(import.meta.url) }, "linux"), fileURLToPath(import.meta.url))
})

test("真实浏览器两次登录隔离、CDP 读取与临时目录清理", { skip: process.env.OPENMINDS_BROWSER_TEST !== "1" }, async () => {
  const root = fileURLToPath(new URL("../.local/", import.meta.url))
  await mkdir(root, { recursive: true })
  const directory = await mkdtemp(join(root, "browser-test-"))
  const seen = []
  const previous = process.env.OPENMINDS_PROFILE
  process.env.OPENMINDS_PROFILE = directory
  const server = createServer((request, response) => {
    if (request.url.startsWith("/capture")) {
      seen.push(new URL(request.url, "http://localhost").searchParams.get("previous"))
      response.end("OK"); return
    }
    response.setHeader("content-type", "text/html")
    response.end('<!doctype html><title>OpenMinds plugin browser fixture</title><p>Local session capture verification</p><script>fetch("/capture?previous="+Boolean(localStorage.getItem("auth_token"))).then(()=>{localStorage.setItem("auth_token","local-test-token");localStorage.setItem("refresh_token","local-test-refresh");localStorage.setItem("token_expires_at",String(Date.now()+3600000))})</script>')
  })
  await new Promise(done => server.listen(0, "127.0.0.1", done))
  try {
    for (let index = 0; index < 2; index++) {
      const browser = await openBrowserSession(`http://127.0.0.1:${server.address().port}/`)
      try {
        const session = await browser.session(20000)
        assert.equal(session.access_token, "local-test-token")
        assert.equal(session.refresh_token, "local-test-refresh")
        assert.ok(session.expires_at > Date.now())
      } finally { await browser.close() }
      assert.deepEqual(await readdir(directory), [])
    }
    assert.deepEqual(seen, ["false", "false"])
  } finally {
    if (previous === undefined) delete process.env.OPENMINDS_PROFILE
    if (previous !== undefined) process.env.OPENMINDS_PROFILE = previous
    server.closeAllConnections()
    await new Promise(done => server.close(done))
    assert.equal(dirname(await realpath(directory)), await realpath(root))
    await rm(directory, { recursive: true, force: true })
  }
})
