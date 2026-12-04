// wxa-preview — dev-server launcher (child process).
//
// Spawned by the plugin host half with ELECTRON_RUN_AS_NODE=1 or plain node.
// Boots a wxa-runner DevServer for one mini-program build output and speaks a
// tiny protocol on stdio: the FIRST stdout line is a JSON status
//   {"ok":true,"port":3000,"host":"localhost","pid":1234}
//   {"ok":false,"error":"..."}
// Everything after that first line is free-form log output.
//
// The server mounts one extension middleware under /__xapi__ (outside the
// runner's reserved /__wxa__ space) exposing:
//   GET /__xapi__/ping  → {"ok":true,"pid":...}   (liveness probe used by the host)
//
// Environment:
//   WXA_PROJECT     absolute project directory (mp build output)  [required]
//   WXA_RUNNER_CORE path to the @open-wxa/wxa-runner-core package  [required]
//   WXA_PORT        explicit port, "0"/empty = auto from 3000
//   WXA_HOST        localhost | 0.0.0.0 (default localhost)
//   WXA_KIND        native | uniapp | taro (informational)
//   WXA_BASELIB     optional base library version pin

import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)

function fail(message) {
  try { process.stdout.write(`${JSON.stringify({ ok: false, error: String(message).slice(0, 1000) })}\n`) } catch { /* ignore */ }
  process.exit(1)
}

process.on('uncaughtException', err => fail(err && err.stack || err))
process.on('unhandledRejection', err => fail(err && err.stack || err))

const projectPath = process.env.WXA_PROJECT || ''
const coreSpec = process.env.WXA_RUNNER_CORE || ''
if (!projectPath || !coreSpec) fail('WXA_PROJECT / WXA_RUNNER_CORE 未设置')

let core
try {
  core = require(coreSpec)
  if (!core || typeof core.DevServer !== 'function') {
    // fall back to the explicit dist entry
    core = require(`${coreSpec.replace(/[\\/]+$/, '')}/dist/index.js`)
  }
} catch (e) {
  fail(`加载 wxa-runner-core 失败 (${coreSpec}): ${e.message}`)
}
const { DevServer } = core

const portRaw = Number.parseInt(process.env.WXA_PORT || '0', 10)
const host = process.env.WXA_HOST === '0.0.0.0' ? '0.0.0.0' : 'localhost'

// Express strips the mount prefix from req.url, so compare against the
// remainder — but accept the full form too in case a version differs.
function mountedPath(req) {
  const raw = String(req.url || '').split('?')[0]
  const base = String(req.baseUrl || '')
  const full = String(req.originalUrl || '').split('?')[0]
  if (raw.startsWith('/__xapi__')) return raw.slice('/__xapi__'.length) || '/'
  if (full.startsWith('/__xapi__')) return full.slice('/__xapi__'.length) || '/'
  if (base && raw.startsWith(base)) return raw.slice(base.length) || '/'
  return raw
}

// Liveness + page catalog for the DSH sidebar. Cross-origin readable on
// purpose: the sidebar lives on the DSH origin and only ever reads loopback
// metadata (never page content).
const controlMiddleware = {
  path: '/__xapi__',
  handler: (req, res, next) => {
    const path = mountedPath(req)
    const send = (value) => {
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'access-control-allow-origin': '*',
      })
      res.end(JSON.stringify(value))
    }
    if (req.method === 'GET' && (path === '/ping' || path === '/')) {
      return send({ ok: true, app: 'wxa-preview', pid: process.pid })
    }
    if (req.method === 'GET' && path === '/pages') {
      // Cheap path: read app.json from disk (never triggers a rebuild).
      try {
        const fs = require('node:fs')
        const path0 = require('node:path')
        const root = controlTarget ? controlTarget.project.root : projectPath
        const appJson = JSON.parse(fs.readFileSync(path0.join(root, 'app.json'), 'utf8'))
        const pages = Array.isArray(appJson.pages) ? appJson.pages.slice() : []
        const subpackages = Array.isArray(appJson.subpackages) || Array.isArray(appJson.subPackages)
        if (subpackages) {
          const list = appJson.subpackages || appJson.subPackages
          for (const pkg of list) {
            if (pkg && Array.isArray(pkg.pages)) {
              for (const p of pkg.pages) pages.push(`${pkg.root}/${p}`)
            }
          }
        }
        const entry = typeof appJson.entryPagePath === 'string' && appJson.entryPagePath
          ? appJson.entryPagePath.replace(/\.html$/, '')
          : (pages[0] || '')
        return send({ ok: true, pages, entryPage: entry })
      } catch (e) {
        return send({ ok: false, error: String(e && e.message || e), pages: [], entryPage: '' })
      }
    }
    next()
  },
}

// stdout is the protocol channel (first line = status JSON). All runner logs
// go to stderr so nothing ever precedes the status line on stdout.
const quietLogger = {
  log: (...args) => console.error('[runner]', ...args),
  warn: (...args) => console.error('[runner]', ...args),
  error: (...args) => console.error('[runner]', ...args),
}

// The control middleware needs the project root, but it is mounted before the
// server instance exists. Assign the live server here right after construction
// (before listen) so a very early request never hits a TDZ/dead reference.
let controlTarget = null

/**
 * Start the dev server once; on EADDRINUSE with an explicit port, retry auto.
 */
async function boot(port) {
  const options = {
    projectPath,
    host,
    logger: quietLogger,
    extensions: [{ name: 'wxa-preview-control', setup: () => ({ middlewares: [controlMiddleware] }) }],
  }
  if (Number.isInteger(port) && port > 0) options.port = port
  if (process.env.WXA_BASELIB) options.baseLibVersion = process.env.WXA_BASELIB
  const server = new DevServer(options)
  controlTarget = server
  const url = await server.start()
  return { server, url }
}

let started
try {
  started = await boot(Number.isInteger(portRaw) && portRaw > 0 ? portRaw : undefined)
} catch (e) {
  const msg = String(e && e.message || e)
  // An explicitly remembered port went stale — retry with the runner's own picker.
  if (Number.isInteger(portRaw) && portRaw > 0 && /EADDRINUSE|address already in use/i.test(msg)) {
    try { started = await boot(undefined) }
    catch (e2) { fail(msg) }
  } else {
    fail(msg)
  }
}

const { server, url } = started
let port = 0
try { port = Number(new URL(url).port) || (host === 'localhost' ? 3000 : 80) } catch { /* keep 0 */ }

process.stdout.write(`${JSON.stringify({ ok: true, port, host, pid: process.pid, url })}\n`)

let closing = false
const shutdown = (signal) => {
  if (closing) return
  closing = true
  const timer = setTimeout(() => process.exit(0), 4000)
  timer.unref?.()
  Promise.resolve()
    .then(() => server.close())
    .catch(() => {})
    .finally(() => process.exit(0))
}
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
