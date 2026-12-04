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
