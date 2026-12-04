// Fork patch for @open-wxa/wxa-runner-core dist/runtime/host.js — appended verbatim
// by tools/apply-glass.mjs (vendor/package.json postinstall). Keep this file
// self-contained; it must run as a plain browser script appended to host.js.
// ==== wxa-preview fork patch: frosted-glass backdrop around the device ====
// Reads the CURRENT page's rendered background color (the webview iframe is
// same-origin with this host page — no cross-origin wall) and floats two
// tinted glass panels flanking the phone, fading toward the device edge.
// Self-contained: any throw leaves the plain gradient page.
  (() => {
    try {
      if (window.__wxaGlassInstalled) return;
      window.__wxaGlassInstalled = true;
      const sheet = document.createElement("style");
      sheet.textContent = `
        .wxa-glass-layer { position: fixed; inset: 0; z-index: 0; pointer-events: none; overflow: hidden; }
        .wxa-glass {
          position: absolute; display: none;
          backdrop-filter: blur(30px) saturate(1.5); -webkit-backdrop-filter: blur(30px) saturate(1.5);
          border: 0.5px solid rgba(255, 255, 255, 0.38); border-radius: 26px;
          box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22);
          transition: background 900ms ease;
        }
        .wxa-glass.l { mask-image: linear-gradient(to right, #000 34%, rgba(0,0,0,.55) 72%, transparent 99%); -webkit-mask-image: linear-gradient(to right, #000 34%, rgba(0,0,0,.55) 72%, transparent 99%); }
        .wxa-glass.r { mask-image: linear-gradient(to left, #000 34%, rgba(0,0,0,.55) 72%, transparent 99%); -webkit-mask-image: linear-gradient(to left, #000 34%, rgba(0,0,0,.55) 72%, transparent 99%); }
      `;
      document.head.appendChild(sheet);
      const layer = document.createElement("div");
      layer.className = "wxa-glass-layer";
      const mkPanel = (side) => { const el = document.createElement("div"); el.className = `wxa-glass ${side}`; layer.appendChild(el); return el; };
      const panelL = mkPanel("l");
      const panelR = mkPanel("r");
      document.body.prepend(layer);
      const currentFrameDoc = () => {
        const frame = document.querySelector("iframe[data-current]") || (() => {
          const all = document.querySelectorAll("iframe[data-webview-id]");
          return all.length ? all[all.length - 1] : null;
        })();
        if (!frame) return null;
        try { return frame.contentDocument; } catch { return null; }
      };
      const rgbOf = (doc) => {
        if (!doc || !doc.body) return null;
        for (const el of [doc.body, doc.documentElement]) {
          const bg = getComputedStyle(el).backgroundColor;
          const m = bg && bg.match(/rgba?\((\d+)\D+(\d+)\D+(\d+)(?:\D+([\d.]+))?\s*\)/);
          if (m && !(m[4] !== undefined && Number(m[4]) === 0)) return [Number(m[1]), Number(m[2]), Number(m[3])];
        }
        return null;
      };
      let lastKey = "";
      const update = () => {
        try {
          const slot = document.querySelector(".wxa-device-slot") || document.querySelector(".wxa-device");
          if (!slot) { panelL.style.display = panelR.style.display = "none"; return; }
          const r = slot.getBoundingClientRect();
          const vw = innerWidth, vh = innerHeight;
          if (r.width < 2 || r.height < 2) { panelL.style.display = panelR.style.display = "none"; return; }
          const grow = 26;
          const tintRGB = rgbOf(currentFrameDoc()) || [250, 250, 252];
          const tint = `rgba(${tintRGB[0]}, ${tintRGB[1]}, ${tintRGB[2]}, 0.42)`;
          const lw = Math.floor(r.left) - 6;
          const rw = Math.floor(vw - r.right) - 6;
          const place = (panel, x, w) => {
            if (w < 30) { panel.style.display = "none"; return; }
            panel.style.display = "block";
            panel.style.left = `${x}px`;
            panel.style.width = `${w}px`;
            panel.style.top = `${Math.max(6, Math.floor(r.top) - grow)}px`;
            panel.style.height = `${Math.max(0, Math.min(vh - 12, Math.ceil(r.height + grow * 2)) - 12)}px`;
          };
          place(panelL, -8, lw + 8);
          place(panelR, Math.floor(r.right) + 6, rw + 8);
          const key = `${tint}|${lw}|${rw}|${Math.floor(r.top)}`;
          if (key !== lastKey) {
            lastKey = key;
            panelL.style.background = tint;
            panelR.style.background = tint;
          }
        } catch { /* keep the plain page */ }
      };
      setInterval(update, 900);
      addEventListener("resize", update);
      update();
    } catch { /* the fork patch is cosmetic; never break the runner */ }
  })();

// ==== wxa-preview fork patch: model bridge (snapshot / interact) ====
// The DSH sidebar page is cross-origin to this host page, so it cannot read
// this DOM; it postMessages commands here, and THIS script — running inside
// the simulator host page, same-origin with the mini-program page iframe —
// executes them and posts the result back through event.source.
  (() => {
    try {
      if (window.__wxaBridgeInstalled) return;
      window.__wxaBridgeInstalled = true;
      let refs = new Map(); // ref id -> element, valid until the next snapshot
      const mpFrame = () => {
        const frame = document.querySelector("iframe[data-current]") || (() => {
          const all = document.querySelectorAll("iframe[data-webview-id]");
          return all.length ? all[all.length - 1] : null;
        })();
        if (!frame) return null;
        try { return frame.contentDocument && frame.contentDocument.body ? frame : null; } catch { return null; }
      };
      const INTERACTIVE = { A: 1, BUTTON: 1, INPUT: 1, TEXTAREA: 1, SELECT: 1 };
      const doSnapshot = (payload) => {
        const frame = mpFrame();
        if (!frame) return { ok: false, error: "no-iframe", hint: "预览页还没渲染出来（项目未运行或页面在加载）" };
        const doc = frame.contentDocument;
        const win = frame.contentWindow;
        const maxNodes = Math.min(800, Math.max(50, (payload && payload.maxNodes) || 400));
        const nodes = [];
        refs = new Map();
        let truncated = false;
        const walk = (el, depth) => {
          for (const child of el.children) {
            if (nodes.length >= maxNodes) { truncated = true; return; }
            let rect = null;
            try {
              const r = child.getBoundingClientRect();
              if (r.width >= 2 && r.height >= 2) rect = [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)];
            } catch { /* ignore */ }
            if (!rect) continue;
            const cs = win.getComputedStyle(child);
            if (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0") continue;
            const ref = `n${nodes.length}`;
            refs.set(ref, child);
            let text = "";
            for (const kn of child.childNodes) {
              if (kn.nodeType === 3) { const s = (kn.textContent || "").trim(); if (s) { text += (text ? " " : "") + s; if (text.length > 120) break; } }
            }
            const node = { ref, tag: child.tagName.toLowerCase(), depth, rect };
            if (text) node.text = text.slice(0, 160);
            if (typeof child.className === "string" && child.className) node.cls = child.className.slice(0, 60);
            if (INTERACTIVE[child.tagName] || cs.cursor === "pointer") node.tap = 1;
            if (child.tagName === "INPUT" || child.tagName === "TEXTAREA") node.input = 1;
            nodes.push(node);
            walk(child, depth + 1);
            if (truncated) return;
          }
        };
        walk(doc.body, 0);
        return {
          ok: true,
          snapshot: {
            page: String(win.location.href).replace(/^https?:\/\/[^/]+/, ""),
            width: win.innerWidth, height: win.innerHeight, scrollY: Math.round(win.scrollY),
            nodes, truncated,
          },
        };
      };
      const mouse = (el, win, type, x, y) => {
        el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: win, clientX: x, clientY: y, button: 0 }));
      };
      const doInteract = (p) => {
        p = p || {};
        const frame = mpFrame();
        if (!frame) return { ok: false, error: "no-iframe", hint: "预览页还没渲染出来（项目未运行或页面在加载）" };
        const type = String(p.action || "");
        if (type === "reload") {
          try { frame.contentWindow.location.reload(); return { ok: true, reloaded: true }; }
          catch (e) { return { ok: false, error: String(e && e.message || e) }; }
        }
        const doc = frame.contentDocument;
        const win = frame.contentWindow;
        let el = typeof p.ref === "string" ? refs.get(p.ref) || null : null;
        if (!el && typeof p.selector === "string") {
          try { const hit = doc.querySelectorAll(p.selector); if (hit.length === 1) el = hit[0]; } catch { /* invalid selector */ }
        }
        let x = Number.isFinite(p.x) ? p.x : NaN;
        let y = Number.isFinite(p.y) ? p.y : NaN;
        if (!el && (Number.isNaN(x) || Number.isNaN(y))) return { ok: false, error: "target-not-found", hint: "ref 已失效就先 snapshot 一次拿新 ref，或改用 x/y 坐标" };
        if (type === "scroll") {
          const dy = Number.isFinite(p.dy) ? p.dy : 300;
          try {
            if (el && el.scrollHeight > el.clientHeight) el.scrollBy({ top: dy });
            else win.scrollBy(0, dy);
            return { ok: true, scrollY: Math.round(win.scrollY) };
          } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
        }
        if (!el) { el = doc.elementFromPoint(x, y); if (!el) return { ok: false, error: "target-not-found", hint: "该坐标上没有元素" }; }
        if (Number.isNaN(x) || Number.isNaN(y)) {
          const r = el.getBoundingClientRect();
          x = r.left + r.width / 2; y = r.top + r.height / 2;
        }
        if (type === "tap") {
          // frame.js captures mousedown/mouseup at the mp window level and
          // synthesizes the touchstart → tap chain: synthetic MouseEvents are
          // exactly what the simulator sees from a human pointer.
          mouse(el, win, "mousedown", x, y);
          setTimeout(() => mouse(el, win, "mouseup", x, y), 40);
          return { ok: true, tapped: (el.tagName || "").toLowerCase(), at: [Math.round(x), Math.round(y)] };
        }
        if (type === "input") {
          const text = typeof p.text === "string" ? p.text : "";
          if (el.tagName !== "INPUT" && el.tagName !== "TEXTAREA") {
            const inner = el.querySelector("input,textarea");
            if (inner) el = inner;
            else return { ok: false, error: "not-an-input", hint: "目标不是输入框：先 snapshot 找 input 标记的 ref" };
          }
          try {
            el.focus();
            const proto = el.tagName === "TEXTAREA" ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
            Object.getOwnPropertyDescriptor(proto, "value").set.call(el, text);
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
            return { ok: true, typed: text.length };
          } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
        }
        return { ok: false, error: `未知 interact action: ${type}` };
      };
      window.addEventListener("message", (event) => {
        const d = event && event.data;
        if (!d || d.__wxaBridgeCmd !== 1 || !d.id) return;
        if (typeof event.source !== "object" || !event.source || typeof event.source.postMessage !== "function") return;
        let result;
        try {
          result = d.type === "snapshot" ? doSnapshot(d.payload) : doInteract(d.payload);
        } catch (e) { result = { ok: false, error: String(e && e.message || e) }; }
        try { event.source.postMessage({ __wxaBridge: 1, id: d.id, result }, "*"); } catch { /* the caller times out */ }
      });
    } catch { /* the fork patch is optional; never break the runner */ }
  })();
