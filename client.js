// wxa-preview — right-Sidebar tab (client plugin bundle).
//
// A "Mini Program Preview" page tab: project list fed by the host half's
// control API (/wxa-preview/api/*, same-origin on the DSH web server), a
// phone-frame iframe of the wxa-runner host page (http://localhost:<port>
// ?path=<page>), page picker, and reload/open-external controls.
//
// Only runtime import: the platform `react` module. All styles are inlined
// with --dsw-alias-* tokens; strings stay local (this bundle cannot read the
// host locale JSONs).
//
// Robustness contract: the tab must never throw. A missing host API degrades
// to a hint panel.
window.__ModuleLoader__.load({
  id: 'dsh-wxapp-preview',
  factory(require) {
    const React = require('react')

    const PLUGIN_ID = 'dsh-wxapp-preview'
    const TAB_KIND = 'wxa-preview'
    const API = '/wxa-preview/api'
    const STYLE_ID = 'dsh-wxa-preview-style'
    const POLL_MS = 2000

    // ------------------------------------------------------------------ copy
    const STRINGS = {
      zh: {
        guideTitle: '小程序预览',
        guideDescription: '在侧边栏实时预览原生 / uni-app / Taro 编译出的微信小程序（wxa-runner）',
        tabTitle: '小程序预览',
        emptyTitle: '还没有预览中的项目',
        emptyBody: '对 AI 说“预览这个小程序”，或先构建项目（如 npm run dev:mp-weixin）再点击扫描。',
        scan: '扫描工作区',
        scanning: '扫描中…',
        scanningNone: '未发现小程序构建产物（需先构建出含 app.json 的 mp-weixin/weapp 目录）',
        scanningFound: (n) => `发现 ${n} 个小程序构建产物`,
        start: '启动预览',
        starting: '启动中…',
        stop: '停止',
        remove: '移除',
        retry: '重试',
        pageDefault: '入口页',
        openExternal: '在浏览器中打开',
        reloadFrame: '重新载入预览',
        autoStart: '随 DSH 自动启动',
        statusRunning: '运行中',
        statusStarting: '启动中',
        statusStopped: '已停止',
        statusError: '出错',
        frameWait: '等待 dev server…',
        hostOffline: '无法连接插件主机端（/wxa-preview/api）。请确认插件已启用并重启 DSH。',
        errorPrefix: '错误：',
        logToggle: '日志',
        logEmpty: '(无日志)',
        noWorkspace: '无法确定当前会话的工作目录，请让 AI 用 wxa_preview 工具指定目录启动。',
        projects: '项目',
        menuAria: '项目操作',
        expandList: '展开项目列表',
        collapseList: '收起项目列表',
        closeLog: '收起日志',
      },
      en: {
        guideTitle: 'Mini Program Preview',
        guideDescription: 'Live-preview native / uni-app / Taro WeChat mini programs in the sidebar (wxa-runner)',
        tabTitle: 'Mini Program Preview',
        emptyTitle: 'Nothing is being previewed',
        emptyBody: 'Ask the AI to “preview this mini program”, or build the project (e.g. npm run dev:mp-weixin) and press Scan.',
        scan: 'Scan workspace',
        scanning: 'Scanning…',
        scanningNone: 'No mini program build output found (needs a built mp-weixin/weapp dir with app.json)',
        scanningFound: (n) => `Found ${n} mini program build output(s)`,
        start: 'Start preview',
        starting: 'Starting…',
        stop: 'Stop',
        remove: 'Remove',
        retry: 'Retry',
        pageDefault: 'Entry page',
        openExternal: 'Open in browser',
        reloadFrame: 'Reload preview',
        autoStart: 'Auto-start with DSH',
        statusRunning: 'Running',
        statusStarting: 'Starting',
        statusStopped: 'Stopped',
        statusError: 'Error',
        frameWait: 'Waiting for the dev server…',
        hostOffline: 'Cannot reach the plugin host API (/wxa-preview/api). Make sure the plugin is enabled and restart DSH.',
        errorPrefix: 'Error: ',
        logToggle: 'Log',
        logEmpty: '(no log)',
        noWorkspace: 'Current session workspace unknown — ask the AI to start wxa_preview with an explicit dir.',
        projects: 'Projects',
        menuAria: 'Project actions',
        expandList: 'Show project list',
        collapseList: 'Hide project list',
        closeLog: 'Close log',
      },
    }

    let lang = 'zh'
    const langListeners = new Set()
    function detectLang(value) {
      let id = ''
      if (typeof value === 'string') id = value
      else if (value && typeof value === 'object') {
        const active = value.active
        if (typeof active === 'string') id = active
        else if (active && typeof active === 'object') id = String(active.id || active.locale || '')
        else id = String(value.id || value.locale || '')
      }
      return String(id).toLowerCase().indexOf('zh') === 0 ? 'zh' : 'en'
    }
    function t(key, param) {
      const table = STRINGS[lang] || STRINGS.zh
      let text = table[key]
      if (text === undefined) text = STRINGS.zh[key]
      if (typeof text === 'function') return text(param)
      return text === undefined ? String(key) : text
    }
    function useLang() {
      return React.useSyncExternalStore(
        (listener) => { langListeners.add(listener); return () => langListeners.delete(listener) },
        () => lang, () => lang)
    }
    function syncLang(ctx) {
      let next = lang
      try { if (ctx && ctx.locale && ctx.locale.getLocale) next = detectLang(ctx.locale.getLocale()) } catch { /* keep */ }
      if (next !== lang) { lang = next; langListeners.forEach(fn => { try { fn() } catch { /* ignore */ } }) }
    }

    function warn(message, error) {
      try { console.warn(`[${PLUGIN_ID}]`, message, error) } catch { /* ignore */ }
    }

    // ------------------------------------------------------------------ fetch
    async function call(action, options) {
      const response = await fetch(`${API}/${action}`, Object.assign({
        cache: 'no-store',
        headers: { accept: 'application/json' },
      }, options))
      if (!response.ok && response.status >= 500) throw new Error(`HTTP ${response.status}`)
      return response.json()
    }
    const apiGet = (action) => call(action)
    const apiPost = (action, body) => call(action, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    })

    // ------------------------------------------------------------- bridge
    // The model talks to the preview iframe through this tab. The outer
    // simulator iframe is CROSS-origin to the DSH page (different port), so DOM
    // work happens inside the simulator page itself — the vendor fork patch
    // (tools/glass-snippet.js) runs the snapshot/interact executor where the
    // mp page iframe IS same-origin. This tab only relays: poll the host
    // mailbox → postMessage the command into the iframe → collect the reply →
    // post it back to the host. The bridge needs the preview tab OPEN — but
    // NOT visible: the heartbeat rides a Worker timer, which browsers do not
    // throttle for hidden/minimized windows (page setInterval aligns to
    // ~1/min once the window is hidden, which used to kill the bridge).
    let bridgeTimer = 0 // fallback path: page timer, only when Worker is unavailable
    let bridgeWorker = null // preferred: Worker-thread heartbeat
    let bridgeWorkerUrl = ''
    const bridgePending = new Map() // cmd id -> outer iframe we asked (for source check)
    function bridgeOuter() {
      const el = document.querySelector('iframe.wp-frame')
      return el && el.contentWindow ? el : null
    }
    function bridgeRelayReply(event) {
      const data = event && event.data
      if (!data || data.__wxaBridge !== 1 || !data.id) return
      const outer = bridgePending.get(data.id)
      if (!outer || event.source !== outer.contentWindow) return
      bridgePending.delete(data.id)
      apiPost('bridge/done', { id: data.id, result: data.result || { ok: false, error: 'bad-reply' } })
        .catch(() => { /* the tool call times out */ })
    }
    function bridgeRelayCommands(commands) {
      const outer = bridgeOuter()
      for (const cmd of commands) {
        if (!outer) {
          apiPost('bridge/done', { id: cmd.id, result: { ok: false, error: 'no-iframe', hint: '预览页还没渲染出来（项目未运行或页面在加载）' } }).catch(() => {})
          continue
        }
        bridgePending.set(cmd.id, outer)
        setTimeout(() => bridgePending.delete(cmd.id), 30_000)
        try { outer.contentWindow.postMessage({ __wxaBridgeCmd: 1, id: cmd.id, type: cmd.type, payload: cmd.payload || {} }, '*') }
        catch { bridgePending.delete(cmd.id); apiPost('bridge/done', { id: cmd.id, result: { ok: false, error: 'post-failed' } }).catch(() => {}) }
      }
    }
    function bridgeTick() {
      // Fallback heartbeat (no Worker available): poll even without an iframe —
      // the fresh poll is how the host knows a tab is open; commands with
      // nowhere to go settle immediately with a precise error, not a timeout.
      apiGet('bridge/pending').then((data) => {
        if (!data || !data.ok || !Array.isArray(data.commands)) return
        bridgeRelayCommands(data.commands)
      }, () => { /* host offline; the next tick retries */ })
    }
    // Worker source: it owns the 2s cadence and the heartbeat fetch, neither
    // of which browser hidden-window throttling touches. Commands hop to the
    // main thread as message events (never throttled) for the iframe relay.
    function bridgeWorkerSource() {
      return [
        // absolute URL: a blob: worker must not rely on relative-URL resolution
        `var API = ${JSON.stringify(`${location.origin}${API}`)};`,
        'var timer = 0;',
        'function tick() {',
        '  fetch(API + "/bridge/pending", { cache: "no-store", headers: { accept: "application/json" } })',
        '    .then(function (r) { return r.json(); })',
        '    .then(function (d) { if (d && d.ok && Array.isArray(d.commands) && d.commands.length) self.postMessage(d.commands); })',
        '    .catch(function () {});',
        '}',
        'self.onmessage = function (e) {',
        '  if (e.data === "stop") { if (timer) clearInterval(timer); timer = 0; return; }',
        '  if (e.data === "start" && !timer) { tick(); timer = setInterval(tick, 2000); }',
        '};',
      ].join('\n')
    }
    function ensureBridge(on) {
      if (on && !bridgeTimer && !bridgeWorker) {
        try {
          if (!bridgeWorkerUrl) bridgeWorkerUrl = URL.createObjectURL(new Blob([bridgeWorkerSource()], { type: 'text/javascript' }))
          bridgeWorker = new Worker(bridgeWorkerUrl)
          bridgeWorker.onmessage = (e) => { if (Array.isArray(e.data)) bridgeRelayCommands(e.data) }
          bridgeWorker.onerror = () => {
            // CSP or engine refused the worker: degrade to the throttled path
            try { bridgeWorker.terminate() } catch { /* ignore */ }
            bridgeWorker = null
            if (!bridgeTimer) {
              bridgeTick()
              bridgeTimer = setInterval(bridgeTick, 2000)
              window.addEventListener('message', bridgeRelayReply)
            }
          }
          bridgeWorker.postMessage('start')
        } catch {
          bridgeWorker = null
        }
        if (!bridgeWorker) {
          bridgeTick()
          bridgeTimer = setInterval(bridgeTick, 2000)
        }
        window.addEventListener('message', bridgeRelayReply)
      } else if (!on && (bridgeTimer || bridgeWorker)) {
        if (bridgeWorker) {
          try { bridgeWorker.postMessage('stop'); bridgeWorker.terminate() } catch { /* ignore */ }
          bridgeWorker = null
        }
        if (bridgeTimer) {
          clearInterval(bridgeTimer)
          bridgeTimer = 0
        }
        bridgePending.clear()
        window.removeEventListener('message', bridgeRelayReply)
      }
    }

    // ----------------------------------------------------------------- store
    // One observable per session tab group: { servers, offline, scanning, scanNote }
    // MUST be `let` with copy-on-write: useSyncExternalStore compares snapshots
    // by Object.is — mutating the object in place keeps the same reference,
    // React sees "no change", and the tab only updates after a remount
    // (the old "switch sessions and back before it shows" bug).
    let storeState = { servers: [], offline: false, scanning: false, scanNote: '' }
    const storeListeners = new Set()
    let pollTimer = 0
    let pollFailures = 0
    let refreshInFlight = null

    function emit() { storeListeners.forEach(fn => { try { fn() } catch { /* ignore */ } }) }
    function setStore(patch) {
      let changed = false
      for (const key of Object.keys(patch)) {
        if (storeState[key] !== patch[key]) { changed = true; break }
      }
      if (!changed) return
      storeState = Object.assign({}, storeState, patch)
      emit()
    }
    function serversEqual(a, b) {
      if (a.length !== b.length) return false
      for (let i = 0; i < a.length; i++) {
        const x = a[i], y = b[i]
        if (x.id !== y.id || x.status !== y.status || x.port !== y.port || x.pageRev !== y.pageRev
          || x.error !== y.error || x.name !== y.name || x.autoStart !== y.autoStart) return false
      }
      return true
    }
    function refresh() {
      if (refreshInFlight) return refreshInFlight
      refreshInFlight = apiGet('servers').then((data) => {
        pollFailures = 0
        if (data && data.ok && Array.isArray(data.servers)) {
          if (!serversEqual(storeState.servers, data.servers)) setStore({ servers: data.servers, offline: false })
        }
      }, () => {
        pollFailures += 1
        if (pollFailures >= 2 && !storeState.offline) setStore({ offline: true })
      }).finally(() => { refreshInFlight = null })
      return refreshInFlight
    }
    function ensurePolling(on) {
      if (on && !pollTimer) {
        refresh()
        pollTimer = setInterval(refresh, POLL_MS)
      } else if (!on && pollTimer) {
        clearInterval(pollTimer)
        pollTimer = 0
      }
    }
    function useServers() {
      return React.useSyncExternalStore(
        (listener) => { storeListeners.add(listener); return () => storeListeners.delete(listener) },
        () => storeState, () => storeState)
    }

    // ----------------------------------------------------------------- style
    const CSS = [
      `.wxa-preview-root button{cursor:pointer;font-family:inherit}`,
      `.wxa-preview-root button:disabled{cursor:default;opacity:.55}`,
      `.wxa-preview-root .wp-btn:focus-visible,.wxa-preview-root .wp-select:focus-visible,.wxa-preview-root .wp-switch:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4d6bfe);outline-offset:2px}`,
      `.wxa-preview-root .wp-btn-ghost:not(:disabled):hover{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08))}`,
      `.wxa-preview-root .wp-item:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.06))}`,
      `.wxa-preview-root .wp-item[data-selected="1"]{background:var(--dsw-alias-interactive-bg-selected,rgba(77,107,254,.14))}`,
      `.wxa-preview-root .wp-select option{background:var(--dsw-alias-bg-layer-2,#232529);color:var(--dsw-alias-label-primary,#f5f6f7)}`,
      `.wxa-preview-root .wp-log{scrollbar-width:thin}`,
      // ---------------------------------------------------------------- UI rev
      // Scoped chrome: dropdown menu, icon-only buttons, bottom log drawer,
      // collapsible project rail. Kept as CSS (not inline) so hover/focus
      // states work; every token has a fallback for older shells.
      `.wxa-preview-root .wp-menu{position:absolute;z-index:20;min-width:200px;max-height:320px;overflow-y:auto;padding:4px;border:0.5px solid var(--dsw-alias-border-l4,rgba(255,255,255,.18));border-radius:12px;background:var(--dsw-alias-bg-layer-2,#232529);box-shadow:0 12px 32px rgba(0,0,0,.35)}`,
      `.wxa-preview-root .wp-menu-item{display:flex;align-items:center;gap:8px;width:100%;padding:6px 8px;border:0;border-radius:8px;background:transparent;color:inherit;font-size:12.5px;text-align:left}`,
      `.wxa-preview-root .wp-menu-item:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08))}`,
      `.wxa-preview-root .wp-menu-item[data-danger="1"]{color:var(--dsw-alias-state-danger-primary,#e5534b)}`,
      `.wxa-preview-root .wp-menu-sep{height:1px;margin:4px 6px;background:var(--dsw-alias-border-l2,rgba(255,255,255,.12))}`,
      `.wxa-preview-root .wp-menu-caption{padding:6px 8px 2px;font-size:11px;letter-spacing:.04em;color:var(--dsw-alias-label-caption,#6c727d)}`,
      `.wxa-preview-root .wp-icon-btn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:26px;padding:0;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.12));border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary,#c5c8ce)}`,
      `.wxa-preview-root .wp-chip{display:inline-flex;align-items:center;gap:6px;max-width:180px;padding:4px 8px;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.12));border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary,#f5f6f7);font-size:12px;font-weight:600}`,
      `.wxa-preview-root .wp-chip-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}`,
      `.wxa-preview-root .wp-stage{position:relative}`,
      `.wxa-preview-root .wp-drawer{position:absolute;left:10px;right:10px;bottom:10px;z-index:15;display:flex;flex-direction:column;height:min(46%,220px);border:0.5px solid var(--dsw-alias-border-l4,rgba(255,255,255,.18));border-radius:12px;background:var(--dsw-alias-bg-layer-2,#1f2124);box-shadow:0 -6px 24px rgba(0,0,0,.3);overflow:hidden}`,
      `.wxa-preview-root .wp-drawer-head{display:flex;align-items:center;justify-content:space-between;padding:4px 8px;border-bottom:0.5px solid var(--dsw-alias-border-l2,rgba(255,255,255,.12));font-size:11px;color:var(--dsw-alias-label-tertiary,#a0a4ad)}`,
      `.wxa-preview-root .wp-drawer-log{flex:1 1 auto;overflow-y:auto;padding:8px 10px;font-family:ui-monospace,Consolas,monospace;font-size:11px;white-space:pre-wrap;word-break:break-all;color:var(--dsw-alias-label-secondary,#c5c8ce)}`,
      `.wxa-preview-root .wp-rail-btn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:26px;padding:0;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.12));border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary,#c5c8ce)}`,
    ].join('\n')

    function ensureStyle() {
      try {
        if (typeof document === 'undefined' || !document.head) return
        if (document.getElementById(STYLE_ID)) return
        const tag = document.createElement('style')
        tag.id = STYLE_ID
        tag.setAttribute('data-plugin', PLUGIN_ID)
        tag.textContent = CSS
        document.head.appendChild(tag)
      } catch (e) { warn('style injection failed', e) }
    }
    function removeStyle() {
      try { const tag = document.getElementById(STYLE_ID); if (tag) tag.remove() } catch { /* ignore */ }
    }

    // DSH themes are token-based (no .dark class): probe the resolved canvas
    // color to learn which mode the UI is actually in. The simulator page is
    // always light, so the stage matches its gradient in light themes and
    // stays dark-framed in dark themes. Probe the BODY first — token sheets
    // keep light values on :root and override per mode on the body.
    function uiIsDark() {
      try {
        const probe = el => getComputedStyle(el).getPropertyValue('--dsw-alias-bg-base').trim()
        let v = (document.body && probe(document.body)) || probe(document.documentElement)
        let r, g, b
        const hex = v.match(/^#([0-9a-f]{6})$/i)
        if (hex) { const n = parseInt(hex[1], 16); r = (n >> 16) & 255; g = (n >> 8) & 255; b = n & 255 }
        else { const m = v.match(/(\d+)\D+(\d+)\D+(\d+)/); if (m) { r = +m[1]; g = +m[2]; b = +m[3] } else return true }
        return 0.299 * r + 0.587 * g + 0.114 * b < 128
      } catch { return true }
    }

    const S = {
      // The tab paints its own canvas: without this the pane shows through
      // unevenly (header strip vs body) and the zones read as separate cards.
      root: { display: 'flex', height: '100%', minHeight: 0, background: 'var(--dsw-alias-bg-base,#17181a)', color: 'var(--dsw-alias-label-primary,#f5f6f7)', fontSize: '13px', lineHeight: 1.5 },
      rail: { display: 'flex', flexDirection: 'column', width: '216px', flex: '0 0 auto', minWidth: 0, padding: '10px 8px', gap: '6px', overflowY: 'auto' },
      railTitle: { fontSize: '11px', fontWeight: 600, letterSpacing: '0.04em', textTransform: 'uppercase', color: 'var(--dsw-alias-label-caption,#6c727d)', padding: '2px 8px 4px' },
      item: { padding: '8px 8px', borderRadius: '10px', display: 'flex', flexDirection: 'column', gap: '3px', cursor: 'pointer', border: '0', background: 'transparent', textAlign: 'left', color: 'inherit' },
      itemName: { fontSize: '13px', fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
      itemMeta: { fontSize: '11px', color: 'var(--dsw-alias-label-tertiary,#a0a4ad)', display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' },
      dot: { display: 'inline-block', width: '6px', height: '6px', borderRadius: '50%' },
      stage: { flex: '1 1 auto', display: 'flex', flexDirection: 'column', minWidth: 0, padding: 0, gap: 0, minHeight: 0 },
      toolbar: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', padding: '10px 12px 8px' },
      phone: { position: 'relative', flex: '1 1 auto', minHeight: 0, minWidth: 0, display: 'flex' },
      // Full-bleed: the simulator paints its own page background and centers
      // its own device frame, so the iframe fills the stage edge-to-edge —
      // any outer white/gray frame would only re-create a two-tone seam.
      frameBox: { flex: '1 1 auto', minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' },
      // Light-theme canvas: the simulator page is always light (its own
      // gradient #f6f7f9→#e6e9ee). Tinting the whole tab body one constant
      // near that band's middle (~#f3f5f8) makes toolbar, rail, empty states
      // and the iframe read as ONE surface instead of stacked white/gray cards.
      stageTint: '#f3f5f8',
      iframe: { flex: '1 1 auto', width: '100%', height: '100%', border: '0', display: 'block' },
      ghost: { appearance: 'none', WebkitAppearance: 'none', border: '1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.12))', borderRadius: '8px', padding: '4px 10px', fontSize: '12px', background: 'transparent', color: 'var(--dsw-alias-label-secondary,#c5c8ce)' },
      primary: { appearance: 'none', WebkitAppearance: 'none', border: '0', borderRadius: '8px', padding: '4px 12px', fontSize: '12px', background: 'var(--dsw-alias-button-primary-fill,#f5f6f7)', color: 'var(--dsw-alias-label-primary-foreground,#17181a)' },
      select: { maxWidth: '220px', padding: '4px 8px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.12))', background: 'var(--dsw-alias-bg-base,#17181a)', color: 'var(--dsw-alias-label-primary,#f5f6f7)', fontSize: '12px' },
      note: { padding: '10px 12px', borderRadius: '10px', background: 'var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08))', color: 'var(--dsw-alias-label-secondary,#c5c8ce)', fontSize: '12px', lineHeight: 1.55 },
      center: { flex: '1 1 auto', display: 'flex', flexDirection: 'column', justifyContent: 'center', alignItems: 'center', gap: '10px', textAlign: 'center', padding: '24px' },
      title: { fontSize: '15px', fontWeight: 600 },
      sub: { fontSize: '12.5px', color: 'var(--dsw-alias-label-tertiary,#a0a4ad)', maxWidth: '360px' },
    }

    function h(type, props) {
      const children = []
      for (let i = 2; i < arguments.length; i++) {
        const child = arguments[i]
        if (Array.isArray(child)) children.push(...child)
        else children.push(child)
      }
      return React.createElement.apply(React, [type, props || null].concat(children))
    }

    const STATUS_COLOR = {
      running: 'var(--dsw-alias-state-success-primary,#3fbf7f)',
      starting: 'var(--dsw-alias-state-warn-primary,#e2a33c)',
      error: 'var(--dsw-alias-state-danger-primary,#e5534b)',
      stopped: 'var(--dsw-alias-label-caption,#6c727d)',
    }

    function statusLabel(status) {
      return status === 'running' ? t('statusRunning')
        : status === 'starting' ? t('statusStarting')
          : status === 'error' ? t('statusError') : t('statusStopped')
    }

    // ------------------------------------------------------------- glyphs
    function Svg(children, size) {
      return h('svg', { width: size || 14, height: size || 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true }, children)
    }
    const IconScan = () => Svg([
      h('path', { key: 'a', d: 'M2.5 5.5V3.5A1 1 0 0 1 3.5 2.5h2M10.5 2.5h2a1 1 0 0 1 1 1v2M13.5 10.5v2a1 1 0 0 1-1 1h-2M5.5 13.5h-2a1 1 0 0 1-1-1v-2', stroke: 'currentColor', strokeLinecap: 'round' }),
      h('path', { key: 'b', d: 'M4.5 8h7', stroke: 'currentColor', strokeLinecap: 'round' }),
    ])
    const IconLog = () => Svg([
      h('rect', { key: 'a', x: 2.75, y: 2.75, width: 10.5, height: 10.5, rx: 2, stroke: 'currentColor' }),
      h('path', { key: 'b', d: 'M5.5 6h5M5.5 8.5h5M5.5 11h3', stroke: 'currentColor', strokeLinecap: 'round' }),
    ])
    const IconTrash = () => Svg([
      h('path', { key: 'a', d: 'M3.5 4.5h9M6.5 4.5V3.8a.8.8 0 0 1 .8-.8h1.4a.8.8 0 0 1 .8.8v.7M5 4.5l.5 7.2a.9.9 0 0 0 .9.8h3.2a.9.9 0 0 0 .9-.8L11 4.5', stroke: 'currentColor', strokeLinecap: 'round', strokeLinejoin: 'round' }),
    ])
    const IconPower = () => Svg([
      h('path', { key: 'a', d: 'M8 2.5v5', stroke: 'currentColor', strokeLinecap: 'round' }),
      h('path', { key: 'b', d: 'M11.3 4.4a4.4 4.4 0 1 1-6.6 0', stroke: 'currentColor', strokeLinecap: 'round' }),
    ])
    const IconChevron = ({ open }) => Svg(
      h('path', { d: open ? 'M4 9.5 8 5.5l4 4' : 'M4 6.5 8 10.5l4-4', stroke: 'currentColor', strokeLinecap: 'round', strokeLinejoin: 'round' }))
    const IconRows = () => Svg([
      h('path', { key: 'a', d: 'M3 4.5h10M3 8h10M3 11.5h10', stroke: 'currentColor', strokeLinecap: 'round' }),
    ])

    // ---------------------------------------------------- project menu (A+B)
    // One component, two anchors: docked at the bottom of the project rail
    // while the list is visible, and in the toolbar as the project chip's
    // dropdown while the rail is collapsed. Registration-scope actions
    // (scan / auto-start / log / remove) live only here. The parent owns
    // `open`/'up' so the two anchors never open at the same time.
    function ProjectMenu(props) {
      useLang()
      const boxRef = React.useRef(null)
      React.useEffect(() => {
        if (!props.open) return undefined
        const onDoc = (event) => {
          if (boxRef.current && !boxRef.current.contains(event.target)) props.onClose()
        }
        const onKey = (event) => { if (event.key === 'Escape') props.onClose() }
        document.addEventListener('mousedown', onDoc)
        document.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('mousedown', onDoc)
          document.removeEventListener('keydown', onKey)
        }
      }, [props.open])
      const server = props.server
      const item = (label, onClick, opts) => h('button', {
        key: label, type: 'button', className: 'wp-menu-item', role: 'menuitem',
        'data-danger': opts && opts.danger ? '1' : '0',
        disabled: opts && opts.disabled,
        onClick: () => { props.onClose(); onClick() },
      }, opts && opts.icon ? opts.icon : null, h('span', null, label))
      const projects = props.projects && props.projects.length > 1 ? props.projects : null
      return h('div', { ref: boxRef, style: { position: 'relative', display: 'inline-flex' } },
        props.anchorButton !== false ? h('button', {
          type: 'button', className: `wp-btn ${props.anchorClass || 'wp-icon-btn'}`, 'aria-haspopup': 'menu',
          'aria-expanded': props.open ? 'true' : 'false', 'aria-label': t('menuAria'),
          title: t('menuAria'), onClick: props.onToggle,
        }, props.anchorContent || IconChevron({ open: props.open })) : null,
        props.open ? h('div', { className: 'wp-menu', role: 'menu', style: props.up ? { bottom: '30px' } : { top: '30px' } },
          projects ? [h('div', { className: 'wp-menu-caption', key: 'cap' }, t('projects'))].concat(projects.map(p => item(p.name, () => props.onSelect(p.id), {
            icon: h('span', { style: { display: 'inline-block', width: '6px', height: '6px', borderRadius: '50%', background: STATUS_COLOR[p.status] || STATUS_COLOR.stopped, flex: '0 0 auto' } }),
          }))).concat([h('div', { className: 'wp-menu-sep', key: 'sepcap' })]) : null,
          item(t('scan'), props.onScan, { disabled: props.scanning, icon: IconScan() }),
          server ? item(`${t('autoStart')}: ${server.autoStart ? '✓' : '—'}`, () => props.onAutoStart(server, !server.autoStart), { icon: IconPower() }) : null,
          server && server.status === 'running' ? item(t('logToggle'), props.onLog, { icon: IconLog() }) : null,
          h('div', { className: 'wp-menu-sep', key: 'sep' }),
          server ? item(t('remove'), () => props.onRemove(server), { danger: true, icon: IconTrash() }) : null) : null)
    }

    // ------------------------------------------------------------- page list
    function usePages(server) {
      const [pages, setPages] = React.useState([])
      const port = server && server.status === 'running' ? server.port : 0
      const pageRev = server ? server.pageRev : 0
      React.useEffect(() => {
        if (!port) { setPages([]); return }
        let dead = false
        let attempts = 0
        const load = () => {
          attempts += 1
          fetch(`http://localhost:${port}/__xapi__/pages`, { cache: 'no-store' })
            .then(r => r.ok ? r.json() : null)
            .then(data => {
              if (dead) return
              if (data && Array.isArray(data.pages)) setPages(data.pages)
              else if (attempts < 24) setTimeout(load, 1500)
            }, () => { if (!dead && attempts < 24) setTimeout(load, 1500) })
        }
        load()
        return () => { dead = true }
      }, [port, pageRev])
      return pages
    }

    // ------------------------------------------------------------------- tab
    function PreviewTab() {
      useLang()
      ensureStyle()
      const store = useServers()
      React.useEffect(() => { ensurePolling(true); return () => ensurePolling(false) }, [])
      // The model↔preview bridge rides this tab: mounted = the tab is open, so
      // the mailbox is drained only while someone can see the effects.
      React.useEffect(() => { ensureBridge(true); return () => ensureBridge(false) }, [])

      const [selectedId, setSelectedId] = React.useState('')
      const [reloadNonce, setReloadNonce] = React.useState(0)
      const [showLog, setShowLog] = React.useState(false)
      const [logLines, setLogLines] = React.useState(null)
      // Rail: auto-collapses for a single project; once the user toggles it
      // by hand, their choice sticks for this tab's lifetime.
      const [railUserOpen, setRailUserOpen] = React.useState(null)
      const [menuOpen, setMenuOpen] = React.useState(false)

      const servers = store.servers
      const railOpen = railUserOpen === null ? servers.length > 1 : railUserOpen
      const selected = servers.find(s => s.id === selectedId) || servers[0] || null
      const selectedKey = selected ? selected.id : ''
      React.useEffect(() => {
        if (selectedKey !== selectedId) setSelectedId(selectedKey)
      }, [selectedKey, selectedId])
      React.useEffect(() => { setShowLog(false); setLogLines(null) }, [selectedKey])

      const pages = usePages(selected)
      const running = selected && selected.status === 'running' && selected.port
      const currentUrl = React.useMemo(() => {
        if (!running) return ''
        const params = new URLSearchParams()
        if (selected.page) params.set('path', selected.page)
        const query = params.toString()
        return `http://localhost:${selected.port}/${query ? `?${query}` : ''}`
      }, [running ? `${selected.port}|${selected.page}|${reloadNonce}` : ''])

      const onScan = () => {
        setStore({ scanning: true, scanNote: '' })
        apiGet('scan').then(data => {
          if (!data || !data.ok) {
            // 'no-workspace' never has a path worth quoting to the user — prefer the hint
            const note = data && data.error === 'no-workspace'
              ? (data.hint || t('noWorkspace'))
              : (data && data.error ? data.error : t('noWorkspace'))
            setStore({ scanning: false, scanNote: note })
            return
          }
          const fresh = (data.candidates || []).filter(c => !c.registered)
          if (!fresh.length) {
            setStore({ scanning: false, scanNote: (data.candidates || []).length ? t('scanningFound', data.candidates.length) : t('scanningNone') })
            refresh()
            return
          }
          // auto-register every fresh candidate, then start the first
          let chain = Promise.resolve()
          for (const cand of fresh) {
            chain = chain.then(() => apiPost('add', { dir: cand.dir, kind: cand.kind, autoStart: true }))
          }
          chain.then(() => {
            refresh()
            return apiPost('start', { dir: fresh[0].dir })
          }).then(() => {
            setStore({ scanning: false, scanNote: t('scanningFound', fresh.length) })
            refresh()
          }, () => setStore({ scanning: false, scanNote: t('hostOffline') }))
        }, () => setStore({ scanning: false, scanNote: t('hostOffline') }))
      }

      const onStart = (server) => { apiPost('start', { id: server.id }).then(refresh, refresh) }
      const onStop = (server) => { apiPost('stop', { id: server.id }).then(refresh, refresh) }
      const onRemove = (server) => { apiPost('remove', { id: server.id }).then(refresh, refresh) }
      const onAutoStart = (server, value) => { apiPost('autoset', { id: server.id, autoStart: value }).then(refresh, refresh) }
      const onPage = (page) => { if (!selected) return; apiPost('setpage', { id: selected.id, page }).then(refresh, refresh) }
      const onToggleLog = () => {
        if (!selected) return
        if (showLog) { setShowLog(false); return }
        setShowLog(true)
        apiGet(`log?id=${encodeURIComponent(selected.id)}`).then(data => {
          setLogLines(data && Array.isArray(data.log) ? data.log : [])
        }, () => setLogLines([]))
      }

      // One menu, two anchors (rail dock / toolbar chip); only one may be
      // open at a time, hence the shared anchor identity.
      const [menuAnchor, setMenuAnchor] = React.useState('')
      const toggleMenu = (anchor) => {
        if (menuOpen && menuAnchor === anchor) { setMenuOpen(false); return }
        setMenuAnchor(anchor)
        setMenuOpen(true)
      }
      const closeMenu = () => { setMenuOpen(false) }
      const menuProps = {
        server: selected, scanning: store.scanning,
        onScan, onAutoStart, onRemove, onLog: onToggleLog,
        onClose: closeMenu,
      }

      const rail = railOpen && servers.length > 0 ? h('div', { className: 'wp-rail', style: S.rail },
        h('div', { style: Object.assign({}, S.railTitle, { display: 'flex', alignItems: 'center', justifyContent: 'space-between' }) },
          t('projects'),
          h('button', {
            type: 'button', className: 'wp-btn wp-rail-btn', style: { width: '22px', height: '20px', border: '0' },
            title: t('collapseList'), 'aria-label': t('collapseList'),
            onClick: () => { setRailUserOpen(false); closeMenu() },
          }, IconChevron({ open: false }))),
        servers.map(server => h('button', {
          key: server.id,
          type: 'button',
          className: 'wp-item',
          'data-selected': selected && selected.id === server.id ? '1' : '0',
          style: S.item,
          onClick: () => setSelectedId(server.id),
        },
          h('div', { style: S.itemName }, server.name),
          h('div', { style: S.itemMeta },
            h('span', { style: Object.assign({}, S.dot, { background: STATUS_COLOR[server.status] || STATUS_COLOR.stopped }) }),
            statusLabel(server.status),
            server.kind,
            server.port ? `:${server.port}` : ''))),
        store.scanning || store.scanNote ? h('div', { style: Object.assign({}, S.note, { margin: '6px 4px' }) }, store.scanning ? t('scanning') : store.scanNote) : null) : null

      let stage
      if (store.offline) {
        stage = h('div', { style: S.center }, h('div', { style: S.title }, t('hostOffline')),
          h('button', { type: 'button', className: 'wp-btn wp-btn-ghost', style: S.ghost, onClick: () => refresh() }, t('retry')))
      } else if (!selected) {
        stage = h('div', { style: S.center },
          h('div', { style: S.title }, t('emptyTitle')),
          h('div', { style: S.sub }, t('emptyBody')),
          h('button', { type: 'button', className: 'wp-btn', style: S.primary, onClick: onScan, disabled: store.scanning }, store.scanning ? t('scanning') : t('scan')),
          store.scanNote ? h('div', { style: Object.assign({}, S.note, { maxWidth: '380px' }) }, store.scanNote) : null)
      } else {
        const toolbarChildren = [
          // Re-open control for a hand-collapsed rail with several projects.
          !railOpen && servers.length > 1 ? h('button', {
            key: 'expand', type: 'button', className: 'wp-btn wp-rail-btn',
            title: t('expandList'), 'aria-label': t('expandList'),
            onClick: () => { setRailUserOpen(true); closeMenu() },
          }, IconRows()) : null,
          // Collapsed-rail mode: the project chip IS the menu anchor (its
          // dropdown doubles as the project switcher when several are
          // registered). One button — a nested chip+button pair would sit
          // awkwardly in the flex toolbar.
          !railOpen && selected ? h(ProjectMenu, Object.assign({
            key: 'menu-chip', anchor: 'chip', up: false,
            anchorClass: 'wp-chip',
            anchorContent: [
              h('span', { key: 'dot', style: Object.assign({}, S.dot, { background: STATUS_COLOR[selected.status] || STATUS_COLOR.stopped }) }),
              h('span', { key: 'name', className: 'wp-chip-name' }, selected.name),
              h('span', { key: 'chev', style: { display: 'inline-flex', marginLeft: '2px' } }, IconChevron({ open: menuOpen && menuAnchor === 'chip' })),
            ],
            projects: servers, selectedId: selected.id, onSelect: setSelectedId,
          }, menuProps, {
            open: menuOpen && menuAnchor === 'chip', onToggle: () => toggleMenu('chip'),
          })) : null,
          railOpen ? h(ProjectMenu, Object.assign({ key: 'menu-rail-top', anchor: 'railtop', up: false, anchorButton: true }, menuProps, {
            open: menuOpen && menuAnchor === 'railtop', onToggle: () => toggleMenu('railtop'),
          })) : null,
          selected.status === 'running'
            ? h('button', { key: 'stop', type: 'button', className: 'wp-btn wp-btn-ghost', style: S.ghost, onClick: () => onStop(selected) }, t('stop'))
            : h('button', { key: 'start', type: 'button', className: 'wp-btn', style: S.primary, disabled: selected.status === 'starting', onClick: () => onStart(selected) }, selected.status === 'starting' ? t('starting') : t('start')),
          running && pages.length ? h('select', {
            key: 'page', className: 'wp-select', style: S.select, 'aria-label': t('pageDefault'),
            value: selected.page || '',
            onChange: (event) => onPage(event.target.value),
          }, h('option', { value: '' }, t('pageDefault')),
          pages.map(p => h('option', { key: p, value: p }, p))) : null,
          running ? h('button', { key: 'reload', type: 'button', className: 'wp-btn wp-icon-btn', title: t('reloadFrame'), 'aria-label': t('reloadFrame'), onClick: () => setReloadNonce(n => n + 1) }, '⟳') : null,
          running ? h('a', { key: 'ext', href: currentUrl, target: '_blank', rel: 'noreferrer', className: 'wp-btn wp-icon-btn', title: t('openExternal'), 'aria-label': t('openExternal'), style: { textDecoration: 'none' } }, '↗') : null,
        ]
        const frame = running
          // No key on the iframe: React must reuse the node across toolbar
          // re-renders and rail collapse — a remount reloads the simulator.
          ? h('div', { style: S.frameBox }, h('iframe', { className: 'wp-frame', title: selected.name, src: currentUrl, style: S.iframe }))
          : h('div', { style: Object.assign({}, S.note, { width: '100%', maxWidth: '420px', alignSelf: 'center' }) },
            selected.status === 'error'
              ? `${t('errorPrefix')}${selected.error || ''} （${t('retry')}? ${t('start')}）`
              : selected.status === 'starting' ? t('starting') : t('frameWait'))
        // Full-bleed iframe: the simulator's gradient page fills the whole
        // stage, so the former white-band vs gray-page seam is gone — the
        // only canvas left is the root's token background above the iframe
        // (within a few levels of the gradient's top edge, visually flush).
        stage = h('div', { className: 'wp-stage', style: S.stage },
          h('div', { style: S.toolbar }, toolbarChildren),
          !railOpen && (store.scanning || store.scanNote) ? h('div', { style: Object.assign({}, S.note, { padding: '6px 10px', fontSize: '11.5px' }) }, store.scanning ? t('scanning') : store.scanNote) : null,
          h('div', { style: S.phone }, frame),
          showLog && running ? h('div', { className: 'wp-drawer' },
            h('div', { className: 'wp-drawer-head' },
              h('span', null, `${t('logToggle')} · ${selected.name}`),
              h('button', {
                type: 'button', className: 'wp-btn wp-rail-btn', style: { width: '22px', height: '20px', border: '0' },
                title: t('closeLog'), 'aria-label': t('closeLog'), onClick: () => setShowLog(false),
              }, IconChevron({ open: true }))),
            h('div', { className: 'wp-drawer-log wp-log' }, logLines === null ? '…' : (logLines.length ? logLines.join('\n') : t('logEmpty')))) : null)
      }

      // Light themes: one continuous tinted canvas across rail, toolbar and
      // empty states, matching the simulator page's band so no white-vs-gray
      // seam forms beside the phone. Dark themes keep the token canvas.
      return h('div', {
        className: 'wxa-preview-root',
        style: uiIsDark() ? S.root : Object.assign({}, S.root, { background: S.stageTint }),
        'data-plugin': PLUGIN_ID,
      }, rail, stage)
    }

    class ErrorBoundary extends React.Component {
      constructor(props) { super(props); this.state = { error: null } }
      static getDerivedStateFromError(error) { return { error } }
      componentDidCatch(error) { warn('preview tab crashed', error) }
      render() {
        if (this.state.error) {
          return h('div', { style: { padding: '20px', color: 'var(--dsw-alias-state-danger-primary,#e5534b)', fontSize: '13px' } },
            `${t('errorPrefix')}${String(this.state.error && this.state.error.message || this.state.error)}`)
        }
        return this.props.children
      }
    }

    function TabBody() { return h(ErrorBoundary, null, h(PreviewTab)) }

    // Chip title body, mirroring GuideTitle/TextTitle: glyph + tab title,
    // registered under the same id in `sidebar.right.pane.tab.title`.
    function TabTitle(props) {
      useLang()
      let text = t('tabTitle')
      try {
        if (props && props.useTabInfo) {
          const info = props.useTabInfo()
          if (info && info.tab && info.tab.title) text = info.tab.title
        }
      } catch { /* fall back to own copy */ }
      return h(React.Fragment, null,
        h('svg', { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true, style: { marginRight: '6px', flex: '0 0 auto' } },
          h('rect', { x: 3.25, y: 1.75, width: 9.5, height: 12.5, rx: 2.4, stroke: 'currentColor' }),
          h('path', { d: 'M6.4 12.4h3.2', stroke: 'currentColor', strokeLinecap: 'round' })),
        text)
    }

    // ------------------------------------------------------------------ wire
    // Canonical two-stage tab-type registration, mirroring
    // @deepseek-ai/dsh-client-ui-sidebar-documentpreview: the definition into
    // ctx.sidebarRightTabs (declared here so Cordis orders us after the sidebar),
    // the body into the keyed `sidebar.right.pane.tab` seat under the same id.
    return {
      inject: ['slots', 'locale', 'sidebarRightTabs'],
      apply(ctx) {
        try {
          syncLang(ctx)
          try {
            if (ctx.locale && ctx.locale.getLocale) {
              const timer = setInterval(() => syncLang(ctx), 5000)
              timer.unref?.()
              ctx.effect(() => () => clearInterval(timer), `${PLUGIN_ID}: lang poll`)
            }
          } catch { /* language may lag; harmless */ }

          ctx.effect(() => {
            // The tab-type registry lives on ctx.sidebarRightTabs; the service
            // is provided by the sidebar-right package (package.json `dsh.client.inject`
            // orders us after it), but a hot-reconciled runtime can hand us the
            // context a beat early — retry briefly instead of giving up.
            let unregister = null
            let retries = 0
            const attempt = () => {
              if (unregister) return true
              if (!ctx.sidebarRightTabs || !ctx.sidebarRightTabs.register) return false
              try {
                unregister = ctx.sidebarRightTabs.register({
                  id: PLUGIN_ID,
                  kind: TAB_KIND,
                  keepMounted: true,
                  title: () => t('tabTitle'),
                  // Contract (tab-registry): `title`/`description` are THUNKS
                  // re-read on every use — GuideBody calls entry.title() and
                  // entry.description?.() during render. Passing the called
                  // strings throws inside the guide body and blanks the whole
                  // right bar; never call t() at registration time here.
                  guide: [{ id: 'wxa-preview', title: () => t('guideTitle'), description: () => t('guideDescription'), order: 30 }],
                })
                if (typeof unregister !== 'function') unregister = () => {}
                ensureStyle()
                return true
              } catch (e) { warn('tab type registration failed', e); return false }
            }
            if (!attempt()) {
              const poll = setInterval(() => {
                retries += 1
                if (attempt() || retries > 30) clearInterval(poll)
              }, 1000)
              ctx.effect(() => clearInterval(poll), `${PLUGIN_ID}: type retry`)
            }
            return () => { try { if (unregister) unregister() } catch { /* ignore */ } }
          }, `${PLUGIN_ID}: type`)

          ctx.effect(() => {
            try {
              return ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
                name: 'sidebar.right.pane.tab', key: PLUGIN_ID,
              }, TabBody))
            } catch (e) { warn('tab body registration failed', e); return () => {} }
          }, `${PLUGIN_ID}: body`)

          // Chip title body under the same id (mirrors GuideTitle/TextTitle);
          // without it the tab chip falls back to the bare label.
          ctx.effect(() => {
            try {
              return ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
                name: 'sidebar.right.pane.tab.title', key: PLUGIN_ID,
              }, TabTitle))
            } catch (e) { warn('tab title registration failed', e); return () => {} }
          }, `${PLUGIN_ID}: title`)

          ctx.effect(() => removeStyle, `${PLUGIN_ID}: style`)
        } catch (e) {
          // Nothing here may take the client boot down with it.
          warn('apply failed', e)
        }
      },
    }
  },
})
