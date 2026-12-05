// wxa-preview — WeChat mini program live preview inside DeepSeek Harness, powered by wxa-runner.
//
// Host half: owns wxa-runner dev-server child processes and a small control API
// mounted on the DSH web server under /wxa-preview/api/* (consumed by the
// plugin's right-sidebar tab, and served to the agent as the wxa_preview tool).
//
// The dev server runs in a SEPARATE node process (launch.js) so esbuild /
// chokidar / sass never load inside the DSH host process. This half spawns,
// supervises, and reports. Zero runtime imports outside node builtins.
//
// Child protocol: first stdout line is one JSON status
//   {"ok":true,"port":3000,"host":"localhost","pid":1234,"url":"http://localhost:3000"}
// Liveness: GET http://127.0.0.1:<port>/__xapi__/ping  → {"ok":true,"app":"wxa-preview","pid":N}
// Pages:    GET http://127.0.0.1:<port>/__xapi__/pages → {"ok":true,"pages":[...],"entryPage":...}

import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, win32 as w32, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

export const name = 'wxa-preview'
export const inject = ['webServer']

const require0 = createRequire(import.meta.url)
const selfDir = dirname(fileURLToPath(import.meta.url))

const isWin = process.platform === 'win32'
const joinAny = isWin ? w32.join : posix.join
const resolveAny = isWin ? w32.resolve : posix.resolve
const baseName = isWin ? w32.basename : posix.basename
const dirName = isWin ? w32.dirname : posix.dirname

const STATE_DIR = () => joinAny(homedir(), '.dsh', 'wxa-preview')
const STATE_FILE = () => joinAny(STATE_DIR(), 'servers.json')
const WORKSPACE_FILE = () => joinAny(STATE_DIR(), 'workspaces.json')

// ---------------------------------------------------------------------------
// Sidebar bridge: the preview iframe lives in the user's browser tab, so the
// model reaches it through a mailbox the sidebar tab drains by polling. A
// command is queued here, the open tab executes it against the same-origin
// mp iframe, and posts the result back; the tool call waits on the queue.
// The bridge only works while the preview tab is OPEN — that is its one limit.
// ---------------------------------------------------------------------------
const BRIDGE_TTL_MS = 25_000
const BRIDGE_MAX_INFLIGHT = 4
let bridgeSeq = 0

function bridgeNewCommand(state, type, payload) {
  const id = `cmd_${Date.now().toString(36)}_${++bridgeSeq}`
  const cmd = { id, type, payload: payload || {}, createdAt: Date.now(), result: null }
  state.bridge.commands.set(id, cmd)
  return cmd
}

function bridgePrune(state) {
  const now = Date.now()
  for (const [id, cmd] of state.bridge.commands) {
    // results linger so the waiting tool call can pick them up; commands never
    // claimed (tab closed mid-flight) expire twice as late
    if (now - cmd.createdAt > (cmd.result ? BRIDGE_TTL_MS : BRIDGE_TTL_MS * 2)) state.bridge.commands.delete(id)
  }
}
const MAX_REMEMBERED = 8
const LAUNCH_SCRIPT = joinAny(selfDir, 'launch.js')
const API_PREFIX = '/wxa-preview'
const MAX_LOG_LINES = 300
const START_TIMEOUT_MS = 120_000
const IDLE_STOP_MS = 3 * 60 * 60 * 1000 // stop servers nobody touched for 3h
const SWEEP_INTERVAL_MS = 45_000

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

function log(ctx, level, message, error) {
  try {
    const sink = ctx && ctx.logger ? ctx.logger : console
    const line = `wxa-preview: ${message}`
    if (level === 'error') sink.error?.(line, error ?? '')
    else if (level === 'warn') sink.warn?.(line, error ?? '')
    else sink.log?.(line)
  } catch { /* never fail on logging */ }
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms))

function isRecord(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function clip(value, max) {
  if (typeof value !== 'string') return ''
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`
}

function httpGetJson(url, timeoutMs = 3000) {
  return new Promise((resolvePromise, reject) => {
    let target
    try { target = new URL(url) } catch (e) { return reject(e) }
    const mod = target.protocol === 'https:' ? require0('node:https') : require0('node:http')
    const req = mod.request({
      hostname: target.hostname,
      port: target.port ? Number(target.port) : undefined,
      path: `${target.pathname}${target.search}`,
      method: 'GET',
      headers: { 'cache-control': 'no-cache' },
    }, res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { body += chunk })
      res.on('end', () => {
        if (res.statusCode && res.statusCode >= 400) return reject(new Error(`HTTP ${res.statusCode}`))
        try { resolvePromise(JSON.parse(body)) } catch (e) { reject(e) }
      })
    })
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    req.end()
  })
}

// ---------------------------------------------------------------------------
// Project detection — recognise native / uni-app / Taro build outputs
// ---------------------------------------------------------------------------

function safeReadJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
}

function looksLikeMp(dir) {
  if (!dir || !existsSync(dir)) return false
  const app = safeReadJson(joinAny(dir, 'app.json'))
  return !!(app && Array.isArray(app.pages) && app.pages.length > 0)
}

function detectKind(nearDir) {
  // walk up looking for the repo package.json that declares the framework
  let dir = nearDir
  for (let up = 0; up < 6; up++) {
    const pkg = safeReadJson(joinAny(dir, 'package.json'))
    if (pkg) {
      const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) }
      if (deps['@dcloudio/uni-app'] || deps['@dcloudio/uni-mp-weixin']) return 'uniapp'
      if (deps['@tarojs/taro'] || deps['@tarojs/cli'] || deps['@tarojs/webpack5-runner']) return 'taro'
    }
    const parent = dirName(dir)
    if (!parent || parent === dir) break
    dir = parent
  }
  return 'native'
}

function probeCandidate(base, rel, declaredKind) {
  const dir = resolveAny(base, rel)
  if (!looksLikeMp(dir)) return null
  return { dir, kind: declaredKind || detectKind(dir) }
}

/**
 * Candidate mini-program build outputs under a workspace directory.
 * Covers native projects, uni-app (dist/dev|build/mp-weixin), Taro
 * (dist/dev|build/weapp), and custom roots declared by project.config.json.
 */
function findCandidates(base) {
  const out = []
  const seen = new Set()
  const push = (found) => {
    if (!found) return
    const key = found.dir.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    out.push(found)
  }

  push(probeCandidate(base, '.'))

  const wellKnown = [
    'dist/dev/mp-weixin', 'dist/build/mp-weixin',
    'dist/dev/weapp', 'dist/build/weapp',
    'dist/dev/wx', 'dist/build/wx',
    'dist/mp-weixin', 'dist/weapp', 'dist',
    'build/mp-weixin', 'build/weapp',
    'output/dev/mp-weixin', 'output/build/mp-weixin',
    'miniprogram', 'weapp',
  ]
  for (const rel of wellKnown) push(probeCandidate(base, rel))

  // any project.config.json within a few levels, honoring miniprogramRoot
  const cfgCandidates = []
  const scanForConfig = (dir, depth) => {
    if (depth > 3) return
    let entries
    try { entries = require0('node:fs').readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (!e.isDirectory()) continue
      if (/^(node_modules|\.git|\.hbuilderx|unpackage|\.pnpm|miniprogram_npm)$/.test(e.name)) continue
      const child = joinAny(dir, e.name)
      if (existsSync(joinAny(child, 'project.config.json'))) cfgCandidates.push(child)
      if (cfgCandidates.length < 12) scanForConfig(child, depth + 1)
    }
  }
  scanForConfig(base, 0)
  for (const child of cfgCandidates) {
    const cfg = safeReadJson(joinAny(child, 'project.config.json'))
    const mpRoot = cfg && typeof cfg.miniprogramRoot === 'string' && cfg.miniprogramRoot
      ? probeCandidate(child, cfg.miniprogramRoot.replace(/[\\/]+$/, ''))
      : null
    if (mpRoot) push(mpRoot)
    else if (looksLikeMp(child)) push({ dir: child, kind: detectKind(child) })
  }

  return out
}

// ---------------------------------------------------------------------------
// Liveness probe
// ---------------------------------------------------------------------------
// Node >= 17 resolves the literal 'localhost' verbatim, so a dev server told to
// listen on 'localhost' can bind IPv6 ::1 ONLY and IPv4 127.0.0.1 gets nothing.
// Probing a hard-coded 127.0.0.1 then fails, the supervisor kills a perfectly
// healthy server, and the UI reports a bogus "process exited (SIGTERM)".
// Try every loopback form (bracketed ::1 for the URL) and remember which won.
const LOOPBACK_TARGETS = ['localhost', '127.0.0.1', '[::1]']

async function probeLoopback(rec, path, timeoutMs = 2000) {
  const tried = rec.pingHost ? [rec.pingHost, ...LOOPBACK_TARGETS.filter(h => h !== rec.pingHost)] : LOOPBACK_TARGETS
  for (const host of tried) {
    try {
      const info = await httpGetJson(`http://${host}:${rec.port}${path}`, timeoutMs)
      if (isRecord(info) && info.ok === true) { rec.pingHost = host; return info }
    } catch { /* next loopback form */ }
  }
  return null
}

// ---------------------------------------------------------------------------
// Manager state
// ---------------------------------------------------------------------------

function createState(ctx) {
  return {
    ctx,
    wd: null, // workingDirectory service face (bound when tools are injected)
    servers: new Map(), // id -> record
    workspaces: [], // remembered session/repo roots, most recent first (sidebar scan fallback)
    bridge: { commands: new Map(), lastPing: 0 }, // sidebar bridge mailbox (snapshot/interact)
    disposed: false,
  }
}

// ---------------------------------------------------------------------------
// Remembered workspaces
// The right-sidebar tab cannot know the agent session's working directory, and
// the browser cannot ask for it — so the host remembers the roots it has seen
// (tool calls with a resolvable session workspace, plus every registered
// project's repo root) and the sidebar scan falls back to their union.
// ---------------------------------------------------------------------------

function loadWorkspaces(state) {
  let rows = []
  try {
    // BOM-tolerant: hand-edited state files on Windows often carry one
    rows = JSON.parse(readFileSync(WORKSPACE_FILE(), 'utf8').replace(/^\uFEFF/, ''))
  } catch { return }
  if (!Array.isArray(rows)) return
  let repaired = false
  for (const row of rows) {
    if (typeof row !== 'string' || !row) continue
    let abs = ''
    try { abs = resolveAny(row) } catch { continue }
    // a stored path that no longer resolves (typo, drive gone, renamed dir) is
    // rewritten once so a broken hand-edit cannot poison the scan forever
    if (!existsSync(abs)) { repaired = true; continue }
    rememberWorkspace(state, abs, { persist: false })
  }
  if (repaired) persistWorkspaces(state)
}

function persistWorkspaces(state) {
  try {
    mkdirSync(STATE_DIR(), { recursive: true })
    writeFileSync(WORKSPACE_FILE(), JSON.stringify(state.workspaces, null, 2))
  } catch (e) {
    log(state.ctx, 'warn', 'workspace persist failed', e)
  }
}

function rememberWorkspace(state, dir, { persist: doPersist = true } = {}) {
  if (state.disposed) return
  let abs = ''
  try { abs = resolveAny(dir) } catch { return }
  if (!abs || !existsSync(abs)) return
  const key = abs.toLowerCase()
  state.workspaces = [abs, ...state.workspaces.filter(w => w.toLowerCase() !== key)].slice(0, MAX_REMEMBERED)
  if (!doPersist) return
  persistWorkspaces(state)
}

/** Repo root of a build output: the nearest ancestor with package.json (else the dir itself). */
function projectRootOf(dir) {
  let cur = dir
  for (let up = 0; up < 8; up++) {
    if (existsSync(joinAny(cur, 'package.json'))) return cur
    const parent = dirName(cur)
    if (!parent || parent === cur) break
    cur = parent
  }
  return dir
}

/** Union candidate scan over the given roots, deduped by directory. */
function scanRoots(state, roots) {
  const out = []
  const seen = new Set()
  for (const root of roots) {
    if (!root || !existsSync(root)) continue
    for (const found of findCandidates(root)) {
      const key = found.dir.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      out.push(found)
    }
  }
  const known = new Set([...state.servers.values()].map(r => r.projectDir.toLowerCase()))
  return out.map(f => ({ dir: f.dir, kind: f.kind, name: baseName(f.dir), registered: known.has(f.dir.toLowerCase()) }))
}

function recordView(state, rec) {
  return {
    id: rec.id,
    projectDir: rec.projectDir,
    name: rec.name,
    kind: rec.kind,
    status: rec.status,
    port: rec.port || null,
    url: rec.port ? `http://localhost:${rec.port}` : null,
    page: rec.page || '',
    pageRev: rec.pageRev || 0,
    autoStart: !!rec.autoStart,
    error: rec.error || null,
    startedAt: rec.startedAt || null,
    lastSeen: rec.lastSeen || null,
  }
}

function pushLog(rec, line) {
  const text = clip(String(line).replace(/\r$/, ''), 500)
  if (!text.trim()) return
  rec.log.push(`[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${text}`)
  while (rec.log.length > MAX_LOG_LINES) rec.log.shift()
}

function persist(state) {
  try {
    mkdirSync(STATE_DIR(), { recursive: true })
    const rows = []
    for (const rec of state.servers.values()) {
      rows.push({
        id: rec.id, projectDir: rec.projectDir, name: rec.name, kind: rec.kind,
        port: rec.port || 0, autoStart: !!rec.autoStart, page: rec.page || '',
      })
    }
    writeFileSync(STATE_FILE(), JSON.stringify(rows, null, 2))
  } catch (e) {
    log(state.ctx, 'warn', 'state persist failed', e)
  }
}

function makeId(dir) {
  return `${baseName(dir.replace(/[\\/]+$/, '')) || 'project'}-${randomBytes(3).toString('hex')}`
}

function restore(state) {
  let rows = []
  try { rows = JSON.parse(readFileSync(STATE_FILE(), 'utf8')) } catch { return }
  if (!Array.isArray(rows)) return
  for (const row of rows) {
    if (!isRecord(row) || typeof row.projectDir !== 'string') continue
    if (!looksLikeMp(row.projectDir)) continue
    const id = typeof row.id === 'string' ? row.id : makeId(row.projectDir)
    if (state.servers.has(id)) continue
    state.servers.set(id, {
      id,
      projectDir: row.projectDir,
      name: typeof row.name === 'string' && row.name ? row.name : baseName(row.projectDir),
      kind: row.kind === 'uniapp' || row.kind === 'taro' ? row.kind : 'native',
      port: Number.isInteger(row.port) && row.port > 0 ? row.port : undefined,
      page: typeof row.page === 'string' ? row.page : '',
      pageRev: 0,
      status: 'stopped',
      autoStart: !!row.autoStart,
      proc: null, log: [], error: null,
      lastSeen: null, startedAt: null,
    })
  }
}

function newRec(state, dir, opts = {}) {
  return {
    id: makeId(dir), projectDir: dir,
    name: typeof opts.name === 'string' && opts.name ? opts.name : baseName(dir),
    kind: opts.kind === 'uniapp' || opts.kind === 'taro' ? opts.kind : detectKind(dir),
    port: Number.isInteger(opts.port) && opts.port > 0 ? opts.port : undefined,
    page: typeof opts.page === 'string' ? opts.page : '',
    pageRev: 0,
    status: 'stopped',
    autoStart: opts.autoStart !== false,
    proc: null, log: [], error: null,
    lastSeen: null, startedAt: null,
  }
}

function findWxaRunner(projectDir) {
  const tryPaths = [joinAny(selfDir, 'vendor', 'node_modules', '@open-wxa', 'wxa-runner-core')]
  let dir = projectDir
  for (let up = 0; up < 8; up++) {
    tryPaths.push(joinAny(dir, 'node_modules', '@open-wxa', 'wxa-runner-core'))
    const parent = dirName(dir)
    if (!parent || parent === dir) break
    dir = parent
  }
  for (const p of tryPaths) if (existsSync(joinAny(p, 'package.json'))) return p
  return null
}

/**
 * Boot one dev server: spawn launch.js, wait for its status JSON line,
 * verify /__xapi__/ping, mark running.
 */
async function startServer(state, rec, { page } = {}) {
  if (rec.status === 'running' || rec.status === 'starting') return recordView(state, rec)
  rec.status = 'starting'
  rec.error = null
  rec.log = []
  if (typeof page === 'string' && page) { rec.page = page; rec.pageRev += 1 }

  const runnerPkg = findWxaRunner(rec.projectDir)
  if (!runnerPkg) {
    rec.status = 'error'
    rec.error = '找不到 @open-wxa/wxa-runner-core：插件 vendor/ 目录缺失且项目未安装 wxa-runner。在插件 vendor 目录 npm install，或在小程序项目里 npm i -D wxa-runner。'
    return recordView(state, rec)
  }

  const env = {
    ...process.env,
    WXA_PROJECT: rec.projectDir,
    WXA_RUNNER_CORE: runnerPkg,
    WXA_PORT: String(rec.port || 0), // 0 = let the runner pick a free port
    WXA_HOST: 'localhost',
    WXA_KIND: rec.kind,
    ELECTRON_RUN_AS_NODE: '1',
  }

  let proc
  try {
    proc = spawn(process.execPath, [LAUNCH_SCRIPT], {
      cwd: selfDir, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    })
  } catch (e) {
    rec.status = 'error'
    rec.error = `启动子进程失败: ${e.message}`
    return recordView(state, rec)
  }
  rec.proc = proc
  rec.startedAt = Date.now()

  proc.on('exit', (code, signal) => {
    if (rec.status !== 'stopping') {
      rec.status = 'error'
      rec.error = `dev server 进程退出 (code=${code} signal=${signal ?? 'none'})`
      rec.proc = null
    }
  })
  proc.stderr.on('data', chunk => { for (const line of String(chunk).split('\n')) pushLog(rec, line) })

  // first stdout line = JSON status from the launcher
  const statusLine = await new Promise((resolvePromise) => {
    let buf = ''
    const onData = chunk => {
      buf += String(chunk)
      const idx = buf.indexOf('\n')
      if (idx >= 0) {
        proc.stdout.off('data', onData)
        proc.stdout.on('data', c => { for (const line of String(c).split('\n')) pushLog(rec, line) })
        resolvePromise(buf.slice(0, idx))
      }
    }
    proc.stdout.on('data', onData)
    const failEarly = () => { proc.stdout.off('data', onData); resolvePromise(null) }
    const timer = setTimeout(failEarly, START_TIMEOUT_MS)
    proc.once('exit', () => { clearTimeout(timer); setTimeout(failEarly, 100) })
  }).catch(() => null)

  let status = null
  if (statusLine) { try { status = JSON.parse(statusLine) } catch { status = null } }
  if (!status || status.ok !== true || !Number.isInteger(status.port)) {
    rec.status = 'error'
    rec.error = status && status.error ? status.error : `启动器返回异常: ${clip(statusLine || '(无输出/超时)', 300)}`
    try { proc.kill() } catch { /* ignore */ }
    return recordView(state, rec)
  }

  rec.port = status.port

  // health: ping the control middleware inside the runner process (probeLoopback
  // covers IPv4/IPv6 loopback — a localhost-only IPv6 bind must not read as dead)
  let healthy = false
  for (let i = 0; i < 16; i++) {
    if (await probeLoopback(rec, '/__xapi__/ping')) { healthy = true; break }
    await sleep(400)
  }
  if (!healthy) {
    rec.status = 'error'
    rec.error = 'dev server 已启动但健康检查失败（/__xapi__/ping 无响应）'
    try { proc.kill() } catch { /* ignore */ }
    return recordView(state, rec)
  }

  rec.status = 'running'
  rec.lastSeen = Date.now()
  persist(state)
  log(state.ctx, 'info', `dev server ready: ${rec.projectDir} → http://localhost:${rec.port}`)
  return recordView(state, rec)
}

async function stopServer(state, rec, { keepAutoStart = false } = {}) {
  if (!keepAutoStart) rec.autoStart = false
  if (!rec.proc || rec.proc.exitCode !== null || rec.status === 'stopped') {
    rec.status = 'stopped'
    rec.proc = null
    persist(state)
    return recordView(state, rec)
  }
  rec.status = 'stopping'
  const proc = rec.proc
  const exited = new Promise(resolvePromise => proc.once('exit', () => resolvePromise()))
  try {
    if (isWin) {
      spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    } else {
      proc.kill('SIGTERM')
      const killer = setTimeout(() => { try { proc.kill('SIGKILL') } catch { /* ignore */ } }, 4000)
      killer.unref?.()
    }
  } catch { /* ignore */ }
  await Promise.race([exited, sleep(6000)])
  rec.proc = null
  rec.status = 'stopped'
  persist(state)
  return recordView(state, rec)
}

async function probeAlive(state, rec) {
  if (!rec.port || !rec.proc || rec.proc.exitCode !== null) return false
  const info = await probeLoopback(rec, '/__xapi__/ping')
  if (info) { rec.lastSeen = Date.now(); return true }
  return false
}

function findRec(state, input) {
  if (typeof input.dir === 'string' && input.dir) {
    const dir = resolveAny(input.dir)
    return [...state.servers.values()].find(r => r.projectDir.toLowerCase() === dir.toLowerCase())
  }
  if (typeof input.id === 'string' && input.id) return state.servers.get(input.id)
  const active = [...state.servers.values()].filter(r => r.status === 'running' || r.status === 'starting')
  if (active.length === 1) return active[0]
  return null
}

// ---------------------------------------------------------------------------
// Control API (mounted on the DSH web server under /wxa-preview/api/*)
// ---------------------------------------------------------------------------

const ORIGIN_OK = /^(http:\/\/(localhost|127\.0\.0\.1)(:\d+)?|dsh-app:\/\/app|file:\/\/)$/

function corsHeaders(req) {
  const origin = req.headers && typeof req.headers.origin === 'string' ? req.headers.origin : ''
  const headers = { 'vary': 'origin' }
  if (ORIGIN_OK.test(origin)) headers['access-control-allow-origin'] = origin
  return headers
}

function sendJson(req, res, code, value) {
  const body = JSON.stringify(value)
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...corsHeaders(req),
  })
  res.end(body)
}

async function readBody(req, limit = 64 * 1024) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('body too large')
    chunks.push(chunk)
  }
  if (!chunks.length) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function actionOf(rawUrl) {
  const path = decodeURIComponent((rawUrl || '').split('?')[0])
  const rest = path.startsWith(`${API_PREFIX}/api/`) ? path.slice(`${API_PREFIX}/api/`.length) : path.slice(API_PREFIX.length)
  return rest.replace(/^\/+|\/+$/g, '')
}

async function api(state, ctx, req, res, action) {
  // loopback CSRF guard: reuse the DSH connection auth when it can answer
  try {
    if (ctx.connection && typeof ctx.connection.requestRejection === 'function') {
      const rejection = ctx.connection.requestRejection(req)
      if (rejection === 401 || rejection === 403) {
        return sendJson(req, res, rejection, { ok: false, error: 'unauthorized' })
      }
    }
  } catch { /* the guard is best effort */ }

  if (req.method === 'OPTIONS') {
    res.writeHead(204, { ...corsHeaders(req), 'access-control-allow-methods': 'GET,POST,OPTIONS', 'access-control-allow-headers': 'content-type' })
    return res.end()
  }

  if (action === 'health') return sendJson(req, res, 200, { ok: true, app: 'dsh-wxapp-preview' })

  if (req.method === 'GET' && action === 'servers') {
    return sendJson(req, res, 200, { ok: true, servers: [...state.servers.values()].map(rec => recordView(state, rec)) })
  }
  if (req.method === 'GET' && action === 'scan') {
    const url = new URL(req.url, 'http://localhost')
    const ws = url.searchParams.get('ws') || ''
    if (ws) {
      const base = resolveAny(ws)
      if (!existsSync(base)) return sendJson(req, res, 200, { ok: false, error: 'workspace 目录不存在' })
      rememberWorkspace(state, base)
      return sendJson(req, res, 200, { ok: true, roots: [base], candidates: scanRoots(state, [base]) })
    }
    // no explicit workspace (sidebar tab): scan the remembered roots plus the
    // repo roots of everything already registered
    const seenRoot = new Set()
    const roots = []
    const pushRoot = (r) => { if (r && !seenRoot.has(r.toLowerCase())) { seenRoot.add(r.toLowerCase()); roots.push(r) } }
    for (const w of state.workspaces) pushRoot(w)
    for (const rec of state.servers.values()) { pushRoot(projectRootOf(rec.projectDir)); pushRoot(rec.projectDir) }
    if (!roots.length) {
      return sendJson(req, res, 200, {
        ok: false,
        error: 'no-workspace',
        hint: '还没记录过任何工作区：让 AI 跑一次 wxa_preview scan，或在 URL 上加 ?ws=<目录> 再扫描',
      })
    }
    return sendJson(req, res, 200, { ok: true, roots, candidates: scanRoots(state, roots) })
  }
  if (req.method === 'GET' && action === 'log') {
    const url = new URL(req.url, 'http://localhost')
    const rec = state.servers.get(url.searchParams.get('id') || '')
    if (!rec) return sendJson(req, res, 200, { ok: false, error: 'not-found' })
    return sendJson(req, res, 200, { ok: true, status: rec.status, error: rec.error, page: rec.page, log: rec.log.slice(-80) })
  }

  // --- sidebar bridge (model ⇄ preview iframe): mailbox polled by the tab ---
  // GET bridge/pending: hand the open tab any queued commands (claim once).
  if (req.method === 'GET' && action === 'bridge/pending') {
    state.bridge.lastPing = Date.now()
    bridgePrune(state)
    const out = []
    for (const cmd of state.bridge.commands.values()) {
      if (!cmd.result && !cmd.claimed) { cmd.claimed = true; out.push({ id: cmd.id, type: cmd.type, payload: cmd.payload }) }
    }
    return sendJson(req, res, 200, { ok: true, commands: out })
  }

  if (req.method === 'POST') {
    let body = {}
    // snapshots ride bridge/done and can be large; everything else stays small
    const bodyLimit = action === 'bridge/done' ? 512 * 1024 : 64 * 1024
    try { body = await readBody(req, bodyLimit) } catch (e) { return sendJson(req, res, 400, { ok: false, error: e.message }) }

    // bridge heartbeat: the tab pings so a tool call can tell "a tab is open"
    if (action === 'bridge/ping') { state.bridge.lastPing = Date.now(); return sendJson(req, res, 200, { ok: true }) }
    // bridge result: the tab posts back a command's outcome
    if (action === 'bridge/done') {
      state.bridge.lastPing = Date.now()
      const cmd = state.bridge.commands.get(String(body.id || ''))
      if (cmd) cmd.result = isRecord(body.result) ? body.result : { ok: false, error: 'bad-result' }
      return sendJson(req, res, 200, { ok: true })
    }

    const rec = findRec(state, body)

    if (action === 'start') {
      if (!rec) return sendJson(req, res, 200, { ok: false, error: 'not-found' })
      if (rec.status === 'running' && await probeAlive(state, rec)) {
        if (typeof body.page === 'string' && body.page && body.page !== rec.page) { rec.page = body.page; rec.pageRev += 1; persist(state) }
        return sendJson(req, res, 200, { ok: true, server: recordView(state, rec) })
      }
      if (rec.status === 'starting') return sendJson(req, res, 200, { ok: false, error: 'starting' })
      await startServer(state, rec, { page: body.page })
      return sendJson(req, res, 200, { ok: rec.status === 'running', server: recordView(state, rec), error: rec.error || undefined })
    }
    if (action === 'stop') {
      if (!rec) return sendJson(req, res, 200, { ok: false, error: 'not-found' })
      return sendJson(req, res, 200, { ok: true, server: await stopServer(state, rec) })
    }
    if (action === 'restart') {
      if (!rec) return sendJson(req, res, 200, { ok: false, error: 'not-found' })
      await stopServer(state, rec, { keepAutoStart: true })
      await startServer(state, rec, { page: body.page })
      return sendJson(req, res, 200, { ok: rec.status === 'running', server: recordView(state, rec), error: rec.error || undefined })
    }
    if (action === 'add') {
      const dir = typeof body.dir === 'string' ? resolveAny(body.dir) : ''
      if (!dir || !looksLikeMp(dir)) return sendJson(req, res, 200, { ok: false, error: '目录不是小程序构建产物（缺 app.json 或无 pages）' })
      const existing = [...state.servers.values()].find(r => r.projectDir.toLowerCase() === dir.toLowerCase())
      if (existing) return sendJson(req, res, 200, { ok: true, server: recordView(state, existing), existed: true })
      const rec2 = newRec(state, dir, body)
      state.servers.set(rec2.id, rec2)
      persist(state)
      rememberWorkspace(state, projectRootOf(dir))
      return sendJson(req, res, 200, { ok: true, server: recordView(state, rec2) })
    }
    if (action === 'remove') {
      if (!rec) return sendJson(req, res, 200, { ok: false, error: 'not-found' })
      await stopServer(state, rec)
      state.servers.delete(rec.id)
      persist(state)
      return sendJson(req, res, 200, { ok: true })
    }
    if (action === 'autoset') {
      if (!rec) return sendJson(req, res, 200, { ok: false, error: 'not-found' })
      rec.autoStart = !!body.autoStart
      persist(state)
      return sendJson(req, res, 200, { ok: true, server: recordView(state, rec) })
    }
    if (action === 'setpage') {
      if (!rec) return sendJson(req, res, 200, { ok: false, error: 'not-found' })
      rec.page = typeof body.page === 'string' ? body.page : ''
      rec.pageRev += 1
      persist(state)
      return sendJson(req, res, 200, { ok: true, server: recordView(state, rec) })
    }
  }
  return sendJson(req, res, 404, { ok: false, error: `unknown api: ${req.method} ${action}` })
}

// ---------------------------------------------------------------------------
// Agent tool (conservative raw shape — no @deepseek-ai/dsh-tools import)
// ---------------------------------------------------------------------------

const TOOL_PARAMETERS = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: ['status', 'scan', 'start', 'stop', 'restart', 'add', 'setpage', 'log', 'snapshot', 'interact'],
      description: 'status: list servers; scan: detect mp build outputs in a workspace; start: launch preview for a dir (auto-registers); stop/restart: control one; add: register a dir without starting; setpage: switch the previewed page; log: tail the dev-server log; snapshot: read the rendered page inside the preview iframe (element tree with refs + coordinates — requires the sidebar preview tab open); interact: drive the preview (tap/input/scroll/reload) using coordinates or refs from a snapshot.',
    },
    dir: { type: 'string', description: 'Mini program build output directory (contains app.json), e.g. <project>/dist/dev/mp-weixin. For scan: workspace root to search instead of the session working directory.' },
    kind: { type: 'string', enum: ['native', 'uniapp', 'taro'], description: 'Project flavor hint; auto-detected from package.json when omitted.' },
    page: { type: 'string', description: 'Page route to display, e.g. "pages/index/index". Omit for the app entry page.' },
    port: { type: 'number', description: 'Preferred port for start/add. Omit to auto-pick from 3000.' },
    autoStart: { type: 'boolean', description: 'For add: also restart this server when DSH restarts. Default false (register only).' },
    maxNodes: { type: 'number', description: 'For snapshot: cap on returned elements (50–800, default 400).' },
    input: {
      type: 'object',
      description: 'For interact: the interaction. {action:"tap"|"input"|"scroll"|"reload", ref?, x?, y?, text?, dy?, selector?}. tap/input prefer ref (from snapshot; refs are valid until the next snapshot); x/y are viewport px as reported by snapshot rects. input.text = text to type into the focused/matched field. scroll dy: negative = up.',
    },
  },
  required: ['action'],
}

const TOOL_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    error: { type: 'string' },
    hint: { type: 'string' },
    servers: { type: 'array', items: { type: 'object' } },
    candidates: { type: 'array', items: { type: 'object' } },
    server: { type: 'object' },
    log: { type: 'array', items: { type: 'string' } },
    snapshot: { type: 'object' },
    result: { type: 'object' },
  },
  required: ['ok'],
}

function renderResult(_args, value) {
  const v = isRecord(value) ? value : {}
  let text
  if (v.ok === false) text = `wxa-preview 失败: ${v.error || '未知错误'}${v.hint ? `\n提示: ${v.hint}` : ''}`
  else if (Array.isArray(v.candidates)) {
    text = v.candidates.length
      ? `发现 ${v.candidates.length} 个小程序构建输出:\n${v.candidates.map(c => `- ${c.dir} [${c.kind}]${c.registered ? ' (已注册)' : ''}`).join('\n')}`
      : '未发现小程序构建输出（先运行项目的 mp-weixin/weapp 构建）'
  } else if (v.server) {
    const s = v.server
    text = `${s.name}: ${s.status}${s.url ? ` → ${s.url}` : ''}${s.error ? `\nerror: ${s.error}` : ''}`
  } else if (Array.isArray(v.servers)) {
    text = v.servers.length
      ? v.servers.map(s => `- ${s.name} [${s.kind}] ${s.status}${s.url ? ` ${s.url}` : ''}`).join('\n')
      : '暂无已注册的小程序预览服务器'
  } else if (Array.isArray(v.log)) text = v.log.join('\n') || '(空)'
  else if (v.snapshot && Array.isArray(v.snapshot.nodes)) {
    const s = v.snapshot
    const line = (n) => {
      const bits = [`[${n.ref}] <${n.tag}>`]
      if (n.text) bits.push(JSON.stringify(n.text.length > 60 ? `${n.text.slice(0, 57)}…` : n.text))
      if (n.cls) bits.push(`.${String(n.cls).split(/\s+/).slice(0, 2).join('.')}`)
      if (n.tap) bits.push('tap')
      if (n.input) bits.push('input')
      if (n.rect) bits.push(`@${n.rect[0]},${n.rect[1]} ${n.rect[2]}x${n.rect[3]}`)
      return `${'  '.repeat(Math.min(6, n.depth || 0))}${bits.join(' ')}`
    }
    text = `页面 ${s.page || '?'} (${s.scrollY || 0}px↓, ${s.width}x${s.height}):\n${s.nodes.map(line).join('\n')}${s.truncated ? '\n(已截断，可加大 maxNodes)' : ''}`
  } else if (v.result) text = `交互完成: ${JSON.stringify(v.result).slice(0, 400)}`
  else text = 'ok'
  if (v.hint && v.ok !== false) text += `\n提示: ${v.hint}`
  return [{ type: 'text', text }]
}

function sessionWorkspace(state, exec) {
  if (!state.wd || !exec) return ''
  const keys = [exec.agent, exec.agent?.session, exec.session].filter(v => v !== undefined && v !== null)
  for (const key of keys) {
    try {
      const got = state.wd.get(key)
      if (typeof got === 'string' && existsSync(got)) return got
    } catch { /* try the next shape */ }
  }
  try {
    for (const value of typeof state.wd.all === 'function' ? state.wd.all() : []) {
      if (typeof value === 'string' && existsSync(value)) return value
    }
  } catch { /* the service face may not expose more */ }
  return ''
}

// Queue a bridge command and wait for the sidebar tab to execute it. Resolves
// with the tab's result, or an error-shaped object when no tab is listening or
// the tab stayed busy. The tab's heartbeat rides a Web Worker (no hidden-tab
// throttling), but the command EXECUTOR lives in the preview iframe — a
// minimized window throttles THAT page's timers, so allow generous headroom.
function bridgeDispatch(state, type, payload, timeoutMs = 30_000) {
  return new Promise((resolve) => {
    const fresh = Date.now() - state.bridge.lastPing < 6_000
    if (!fresh) {
      resolve({ ok: false, error: 'no-bridge', hint: '右侧边栏「小程序预览」标签没打开：桥需要该标签处于打开状态（窗口可以最小化，标签不能关）' })
      return
    }
    bridgePrune(state)
    let inflight = 0
    for (const cmd of state.bridge.commands.values()) if (!cmd.result) inflight += 1
    if (inflight >= BRIDGE_MAX_INFLIGHT) { resolve({ ok: false, error: 'bridge-busy' }); return }
    const cmd = bridgeNewCommand(state, type, payload)
    const timer = setTimeout(() => {
      if (!cmd.result) { state.bridge.commands.delete(cmd.id); resolve({ ok: false, error: 'bridge-timeout', hint: '侧栏标签可能在指令送达前被关闭了' }) }
    }, timeoutMs)
    timer.unref?.()
    const watch = setInterval(() => {
      if (cmd.result) {
        clearInterval(watch)
        clearTimeout(timer)
        state.bridge.commands.delete(cmd.id)
        resolve(cmd.result)
      }
    }, 200)
    watch.unref?.()
  })
}

function buildTool(state) {
  return {
    name: 'wxa_preview',
    description:
      'Run and control WeChat mini program live previews (native / uni-app / Taro) via wxa-runner: the compiled mp output runs in a browser simulator with hot reload, visible in the DSH right sidebar (Mini Program Preview tab). Typical flow: scan → start(dir,kind from scan results) → tell the user to open the preview tab. After code edits rebuild the mp output (the project dev watcher, e.g. npm run dev:mp-weixin) and the preview hot-reloads by itself; use restart only when the dev server itself misbehaves.',
    parameters: TOOL_PARAMETERS,
    output: { schema: TOOL_OUTPUT_SCHEMA, render: renderResult },
    async execute(args, exec) {
      if (state.disposed) return { ok: false, error: 'plugin-disposed' }
      const input = isRecord(args) ? args : {}
      const action = input.action

      try {
        if (action === 'scan') {
          let base = typeof input.dir === 'string' && input.dir ? resolveAny(input.dir) : ''
          if (!base) base = sessionWorkspace(state, exec)
          if (!base) return { ok: false, error: 'no-workspace', hint: '传入 dir 参数指定要扫描的目录' }
          if (!existsSync(base)) return { ok: false, error: `目录不存在: ${base}` }
          rememberWorkspace(state, base)
          const candidates = scanRoots(state, [base])
          return {
            ok: true,
            hint: candidates.length ? '把候选的 dir/kind 传给 action=start 启动预览' : '先用项目的 dev 脚本构建出 mp-weixin/weapp 输出再扫描',
            candidates,
          }
        }

        if (action === 'status') {
          return { ok: true, servers: [...state.servers.values()].map(rec => recordView(state, rec)) }
        }

        if (action === 'log') {
          const rec = findRec(state, input)
          if (!rec) return { ok: false, error: 'not-found', hint: '用 status 查看已注册的服务器' }
          return { ok: true, server: recordView(state, rec), log: rec.log.slice(-50) }
        }

        if (action === 'stop') {
          const rec = findRec(state, input)
          if (!rec) return { ok: false, error: 'not-found', hint: '用 status 查看已注册的服务器' }
          return { ok: true, server: await stopServer(state, rec) }
        }

        if (action === 'restart') {
          const rec = findRec(state, input)
          if (!rec) return { ok: false, error: 'not-found' }
          await stopServer(state, rec, { keepAutoStart: true })
          await startServer(state, rec, { page: input.page })
          return rec.status === 'running'
            ? { ok: true, server: recordView(state, rec), hint: `预览地址 ${rec.port ? `http://localhost:${rec.port}` : ''}` }
            : { ok: false, error: rec.error, server: recordView(state, rec) }
        }

        if (action === 'setpage') {
          const rec = findRec(state, input)
          if (!rec) return { ok: false, error: 'not-found' }
          rec.page = typeof input.page === 'string' ? input.page : ''
          rec.pageRev += 1
          persist(state)
          return { ok: true, server: recordView(state, rec) }
        }

        // --- model ⇄ preview-iframe bridge (needs the sidebar tab open) -----
        if (action === 'snapshot') {
          return await bridgeDispatch(state, 'snapshot', {
            maxNodes: Number.isInteger(input.maxNodes) ? Math.min(800, Math.max(50, input.maxNodes)) : 400,
          })
        }
        if (action === 'interact') {
          const p = isRecord(input.input) ? input.input : {}
          if (typeof p.action !== 'string') {
            return { ok: false, error: 'interact-input-required', hint: 'input 形如 {action:"tap", ref:"n12"} 或 {action:"tap", x:187, y:420} / {action:"input", ref, text} / {action:"scroll", dy:-300} / {action:"reload"}；ref 来自上一次 snapshot' }
          }
          return await bridgeDispatch(state, 'interact', p)
        }

        if (action === 'add' || action === 'start') {
          const dir = typeof input.dir === 'string' && input.dir ? resolveAny(input.dir) : ''
          if (!dir) return { ok: false, error: 'dir-required', hint: '传入小程序构建输出目录（含 app.json）' }
          if (!looksLikeMp(dir)) return { ok: false, error: `目录不是小程序构建产物: ${dir}`, hint: '需要 app.json 且 pages 非空；uni-app/taro 先跑构建' }
          rememberWorkspace(state, projectRootOf(dir))
          let rec = [...state.servers.values()].find(r => r.projectDir.toLowerCase() === dir.toLowerCase())
          if (!rec) {
            rec = newRec(state, dir, { kind: input.kind, port: input.port, page: input.page, autoStart: action === 'start' ? true : input.autoStart === true })
            state.servers.set(rec.id, rec)
            persist(state)
          }
          if (action === 'add') return { ok: true, server: recordView(state, rec), hint: '已登记；action=start 可随时启动' }
          if (rec.status === 'running' && await probeAlive(state, rec)) {
            return { ok: true, server: recordView(state, rec), hint: '已在运行；右侧边栏 Mini Program Preview 标签选择该项目即可查看' }
          }
          await startServer(state, rec, { page: input.page })
          if (rec.status !== 'running') {
            return { ok: false, error: rec.error, server: recordView(state, rec), hint: '若缺依赖：构建项目，或在插件 vendor 目录 npm install' }
          }
          return {
            ok: true,
            server: recordView(state, rec),
            hint: `预览地址 http://localhost:${rec.port}；打开 DSH 右侧边栏 Mini Program Preview 标签即可查看。改代码后重新构建（dev watcher）即热更新。`,
          }
        }
      } catch (e) {
        return { ok: false, error: e && e.message ? e.message : String(e) }
      }
      return { ok: false, error: `未知 action: ${action}` }
    },
  }
}

// ---------------------------------------------------------------------------
// apply
// ---------------------------------------------------------------------------

export function apply(ctx) {
  const state = createState(ctx)
  loadWorkspaces(state)
  restore(state)
  // every restored project root is a known workspace for the sidebar scan
  for (const rec of state.servers.values()) rememberWorkspace(state, projectRootOf(rec.projectDir), { persist: false })

  // --- control API on the DSH web server --------------------------------
  ctx.effect(() => {
    let dispose
    try {
      const result = ctx.webServer.register({
        kind: 'prefix',
        path: API_PREFIX,
        handler: async (req, res) => {
          try { await api(state, ctx, req, res, actionOf(req.url)) }
          catch (e) { try { sendJson(req, res, 500, { ok: false, error: String(e && e.message || e) }) } catch { /* ignore */ } }
        },
      })
      if (typeof result === 'function') dispose = result
      else if (result && typeof result.then === 'function') result.then(fn => { if (typeof fn === 'function') dispose = fn })
    } catch (e) {
      log(ctx, 'warn', 'webServer route failed', e)
    }
    return () => { try { if (dispose) dispose() } catch { /* ignore */ } }
  }, 'wxa-preview: api route')

  // --- agent tool ---------------------------------------------------------
  ctx.inject(['tools'], (toolsCtx) => {
    try { state.wd = toolsCtx.workingDirectory ?? null } catch { /* optional */ }
    toolsCtx.effect(() => {
      try {
        return toolsCtx.tools.register(buildTool(state), { detail: '基于 wxa-runner 的小程序实时预览控制' })
      } catch (e) {
        log(ctx, 'warn', 'tool registration failed', e)
        return () => {}
      }
    }, 'wxa-preview: tool')
  })

  // --- supervisor -----------------------------------------------------------
  ctx.effect(() => {
    const timer = setInterval(async () => {
      if (state.disposed) return
      for (const rec of state.servers.values()) {
        if (rec.status === 'running') {
          if (!await probeAlive(state, rec)) { rec.status = 'error'; rec.error = '进程失联' }
          continue
        }
        if ((rec.status === 'error' || rec.status === 'stopped') && rec.autoStart) {
          // crash-retry with a backoff so a broken project cannot hot-loop
          const sinceBoot = rec.startedAt ? Date.now() - rec.startedAt : 0
          if (sinceBoot > 30_000 || !rec.startedAt) await startServer(state, rec)
        }
      }
      const now = Date.now()
      for (const rec of state.servers.values()) {
        if (rec.status === 'running' && rec.lastSeen && now - rec.lastSeen > IDLE_STOP_MS) {
          pushLog(rec, 'wxa-preview: 闲置超时自动停止')
          await stopServer(state, rec, { keepAutoStart: true })
        }
      }
    }, SWEEP_INTERVAL_MS)
    timer.unref?.()
    return () => clearInterval(timer)
  }, 'wxa-preview: sweeper')

  ctx.effect(() => {
    const t = setTimeout(() => {
      for (const rec of state.servers.values()) {
        if (rec.autoStart && rec.status === 'stopped') {
          startServer(state, rec).catch(e => log(state.ctx, 'warn', `autostart ${rec.name} failed`, e))
        }
      }
    }, 2500)
    return () => clearTimeout(t)
  }, 'wxa-preview: autostart')

  ctx.effect(() => async () => {
    state.disposed = true
    const pending = []
    for (const rec of state.servers.values()) {
      if (rec.proc && rec.proc.exitCode === null) pending.push(stopServer(state, rec, { keepAutoStart: true }))
    }
    await Promise.allSettled(pending)
  }, 'wxa-preview: shutdown')

  log(ctx, 'info', 'ready')
}
