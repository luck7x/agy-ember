/**
 * agy-ember capsule — the in-page surface (Chinese UI).
 *
 * Everything lives inside one `attachShadow({mode:'open'})` root: no global stylesheet, no host
 * class names, no React tree mutation. The only host nodes are one `<div id="ember-capsule-host">`
 * appended to `<html>` and the shadow root inside it.
 *
 * Data path: `globalThis.__emberHost(json)` (a CDP `Runtime.addBinding`) carries requests to the
 * sidecar; the sidecar pushes state back with `__emberCapsule.apply({type:'state', state})`.
 * No HTTP, no polling from the page, no CSP surface.
 */
(() => {
  const VERSION = '1.1.2';
  const HOST_ID = 'ember-capsule-host';
  const BINDING = '__emberHost';
  const LS = {
    pos: 'ember.capsule.pos',
    min: 'ember.capsule.min',
    open: 'ember.capsule.open',
  };

  // Always replace whatever is already mounted. The injector only re-injects when the asset's
  // build hash changed, so this is exactly the upgrade path — a version-only guard here would
  // keep a stale build alive inside a live page (learned the hard way in v1.1.0).
  try { globalThis.__emberCapsule?.dispose?.(); } catch { /* previous instance is gone */ }

  const CSS = `
    :host {
      all: initial;
      position: fixed;
      z-index: 999999;
      right: 16px;
      bottom: 104px;
      font: 12px/1.4 ui-sans-serif, system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
      color: #f6e7c8;
      -webkit-font-smoothing: antialiased;
      contain: layout style;
    }
    :host([hidden]) { display: none; }
    * { box-sizing: border-box; min-width: 0; }

    .wrap { display: flex; flex-direction: column; align-items: flex-end; gap: 8px; max-width: 100%; }

    /* ---------- pill ---------- */
    .cap {
      display: inline-flex; align-items: center; gap: 7px;
      padding: 7px 12px 7px 10px; border-radius: 999px;
      background: linear-gradient(150deg, rgba(46,36,22,.94), rgba(20,17,13,.95));
      border: 1px solid rgba(255,193,94,.28);
      box-shadow: 0 10px 30px rgba(0,0,0,.42), inset 0 1px 0 rgba(255,224,168,.16);
      backdrop-filter: blur(14px) saturate(140%);
      -webkit-backdrop-filter: blur(14px) saturate(140%);
      cursor: grab; user-select: none; touch-action: none; white-space: nowrap;
      transition: transform .16s ease, border-color .16s ease;
    }
    .cap:hover { border-color: rgba(255,193,94,.5); transform: translateY(-1px); }
    .cap:active { cursor: grabbing; }
    .cap:focus-visible { outline: 2px solid rgba(255,193,94,.75); outline-offset: 2px; }
    :host([data-theme="light"]) .cap {
      background: linear-gradient(150deg, rgba(255,252,246,.96), rgba(248,241,229,.96));
      color: #3a2c18; border-color: rgba(160,110,30,.28);
      box-shadow: 0 10px 26px rgba(90,60,10,.18), inset 0 1px 0 rgba(255,255,255,.8);
    }

    .dot { width: 8px; height: 8px; border-radius: 50%; flex: none; background: #7d7d7d; }
    .dot.s-WARM { background: #ffb454; animation: breathe 2.4s ease-in-out infinite; }
    .dot.s-ACTIVE { background: #4ade80; box-shadow: 0 0 8px rgba(74,222,128,.55); }
    .dot.s-PREHEAT_COMPACT { background: #ff7a29; box-shadow: 0 0 10px rgba(255,122,41,.65); animation: breathe 1.1s ease-in-out infinite; }
    .dot.s-HIBERNATING { background: #7dd3fc; box-shadow: 0 0 8px rgba(125,211,252,.5); }
    .dot.s-TRIPPED { background: #ef4444; box-shadow: 0 0 10px rgba(239,68,68,.6); }
    .dot.s-OFF, .dot.s-IDLE { background: #6b7280; }
    @keyframes breathe { 0%,100% { opacity: .55; } 50% { opacity: 1; } }

    .m { font-variant-numeric: tabular-nums; white-space: nowrap; }
    .m.strong { color: #ffd79a; font-weight: 600; }
    :host([data-theme="light"]) .m.strong { color: #a4641a; }
    .sep { width: 1px; height: 12px; background: currentColor; opacity: .18; flex: none; }

    .wrap.min .cap { padding: 7px; gap: 0; }
    .wrap.min .m, .wrap.min .sep { display: none; }
    .flame { width: 12px; height: 14px; display: none; }
    .wrap.min .flame { display: block; }

    /* ---------- panel ---------- */
    .panel {
      width: 360px; max-width: 360px;
      max-height: min(72vh, 640px);
      overflow-x: hidden; overflow-y: auto;
      border-radius: 16px; padding: 14px;
      background: linear-gradient(160deg, rgba(38,30,20,.97), rgba(16,14,11,.98));
      border: 1px solid rgba(255,193,94,.24);
      box-shadow: 0 24px 60px rgba(0,0,0,.55), inset 0 1px 0 rgba(255,224,168,.12);
      backdrop-filter: blur(18px) saturate(150%);
      -webkit-backdrop-filter: blur(18px) saturate(150%);
      scrollbar-width: thin;
      scrollbar-color: rgba(255,193,94,.45) transparent;
    }
    .panel::-webkit-scrollbar { width: 6px; }
    .panel::-webkit-scrollbar-track { background: transparent; }
    .panel::-webkit-scrollbar-thumb { background: rgba(255,193,94,.4); border-radius: 999px; }
    .panel::-webkit-scrollbar-thumb:hover { background: rgba(255,193,94,.6); }
    :host([data-theme="light"]) .panel {
      background: linear-gradient(160deg, rgba(255,253,248,.99), rgba(246,238,225,.99));
      color: #3a2c18; border-color: rgba(160,110,30,.22);
      box-shadow: 0 24px 50px rgba(90,60,10,.22), inset 0 1px 0 #fff;
      scrollbar-color: rgba(160,110,30,.4) transparent;
    }
    :host([data-theme="light"]) .panel::-webkit-scrollbar-thumb { background: rgba(160,110,30,.35); }
    .panel[hidden] { display: none; }

    /* ---------- header ---------- */
    .head { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; }
    .brand { display: flex; align-items: center; gap: 6px; flex: 1 1 auto; min-width: 0; }
    .brand-badge {
      width: 20px; height: 20px; flex: none; display: inline-flex; align-items: center; justify-content: center;
      border-radius: 7px; font-size: 12px;
      background: radial-gradient(circle at 35% 30%, rgba(255,193,94,.35), rgba(255,122,41,.12));
      border: 1px solid rgba(255,193,94,.35);
    }
    .brand-text { font-size: 13px; font-weight: 600; letter-spacing: .01em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .chip {
      flex: none; font-size: 10.5px; padding: 3px 8px; border-radius: 999px;
      border: 1px solid currentColor; white-space: nowrap;
    }
    .chip[data-s="WARM"] { color: #ffb454; }
    .chip[data-s="ACTIVE"] { color: #4ade80; }
    .chip[data-s="PREHEAT_COMPACT"] { color: #ff7a29; }
    .chip[data-s="HIBERNATING"] { color: #7dd3fc; }
    .chip[data-s="TRIPPED"] { color: #ef4444; }
    .chip[data-s="OFF"], .chip[data-s="IDLE"] { color: #9ca3af; }
    .x { flex: none; border: 0; background: transparent; color: inherit; opacity: .55; cursor: pointer; font-size: 15px; line-height: 1; padding: 2px 4px; }
    .x:hover { opacity: 1; }

    /* ---------- guarded conversation ---------- */
    .guard {
      border: 1px solid rgba(255,255,255,.08); border-radius: 11px; padding: 8px 10px; margin-bottom: 10px;
      background: rgba(255,255,255,.035);
    }
    :host([data-theme="light"]) .guard { border-color: rgba(160,110,30,.14); background: rgba(160,110,30,.05); }
    .guard-top { display: flex; align-items: center; gap: 6px; margin-bottom: 3px; }
    .guard-k { font-size: 9.5px; letter-spacing: .08em; opacity: .55; flex: 1 1 auto; }
    .focus-btn {
      flex: none; font: inherit; font-size: 10px; padding: 2px 7px; border-radius: 999px; cursor: pointer;
      color: #ffd79a; background: rgba(255,193,94,.14); border: 1px solid rgba(255,193,94,.45);
    }
    :host([data-theme="light"]) .focus-btn { color: #8a5312; }
    .focus-btn:hover { background: rgba(255,193,94,.28); }
    .guard-title { font-size: 12px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .guard-model { font-size: 10.5px; opacity: .7; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .guard-hint { font-size: 10.5px; opacity: .62; margin-top: 2px; }
    .notice { color: #ffd79a; opacity: .95; }
    :host([data-theme="light"]) .notice { color: #8a5312; }
    .notice[hidden] { display: none; }

    /* ---------- trip bar ---------- */
    .trip {
      display: flex; align-items: center; gap: 6px; cursor: pointer;
      font-size: 10.5px; padding: 6px 9px; margin-bottom: 10px; border-radius: 9px;
      color: #ffd7d7; background: rgba(239,68,68,.14); border: 1px solid rgba(239,68,68,.45);
    }
    .trip:hover { background: rgba(239,68,68,.24); }
    .trip[hidden] { display: none; }

    /* ---------- tiles ---------- */
    .grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 6px; }
    .tile { border: 1px solid rgba(255,255,255,.07); border-radius: 10px; padding: 6px 7px; background: rgba(255,255,255,.04); overflow: hidden; }
    :host([data-theme="light"]) .tile { border-color: rgba(160,110,30,.12); background: rgba(160,110,30,.05); }
    .tile .k { font-size: 9.5px; opacity: .55; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .tile .v { font-size: 14px; font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .bar { height: 4px; border-radius: 999px; background: rgba(255,255,255,.09); overflow: hidden; margin: 8px 0 10px; }
    .bar > i { display: block; height: 100%; width: 0; background: linear-gradient(90deg, #ffb454, #ff7a29); transition: width .4s ease; }

    /* ---------- actions ---------- */
    .row { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; margin-bottom: 12px; }
    button.act {
      width: 100%; padding: 7px 6px; border-radius: 9px; cursor: pointer; font: inherit; font-size: 11px;
      color: inherit; background: rgba(255,255,255,.06); border: 1px solid rgba(255,255,255,.1);
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    :host([data-theme="light"]) button.act { background: rgba(160,110,30,.07); border-color: rgba(160,110,30,.16); }
    button.act:hover { background: rgba(255,193,94,.18); border-color: rgba(255,193,94,.42); }
    button.act.on { background: rgba(74,222,128,.18); border-color: rgba(74,222,128,.5); color: #b8f5cd; }
    :host([data-theme="light"]) button.act.on { color: #1c6b3a; }

    /* ---------- sections ---------- */
    .sec { border-top: 1px solid rgba(255,255,255,.08); padding-top: 10px; margin-top: 2px; }
    :host([data-theme="light"]) .sec { border-top-color: rgba(160,110,30,.14); }
    .line { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
    .line > .lbl { flex: 1 1 auto; font-size: 11.5px; opacity: .88; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .line > .ctl { flex: none; display: flex; align-items: center; gap: 4px; }
    .unit { font-size: 10.5px; opacity: .6; }
    input[type="number"] {
      width: 62px; padding: 4px 6px; border-radius: 7px; font: inherit; font-size: 11.5px; text-align: right;
      color: inherit; background: rgba(255,255,255,.07); border: 1px solid rgba(255,255,255,.12);
    }
    :host([data-theme="light"]) input[type="number"] { background: #fff; border-color: rgba(160,110,30,.22); }
    input[type="number"]:focus { outline: none; border-color: rgba(255,193,94,.6); }

    .presets { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 5px; margin-bottom: 10px; }
    .presets button {
      width: 100%; padding: 5px 2px; border-radius: 7px; cursor: pointer; font: inherit; font-size: 10.5px;
      color: inherit; background: rgba(255,255,255,.05); border: 1px solid rgba(255,255,255,.1);
      white-space: nowrap;
    }
    :host([data-theme="light"]) .presets button { background: rgba(160,110,30,.06); border-color: rgba(160,110,30,.16); }
    .presets button.on { background: rgba(255,193,94,.26); border-color: rgba(255,193,94,.55); color: #ffe4b5; }
    :host([data-theme="light"]) .presets button.on { color: #7a4409; }

    input[type="range"] { flex: 1 1 auto; min-width: 0; accent-color: #ffb454; }

    /* amber toggle switch */
    .sw {
      appearance: none; -webkit-appearance: none; flex: none;
      width: 34px; height: 18px; border-radius: 999px; position: relative; cursor: pointer;
      background: rgba(255,255,255,.14); border: 1px solid rgba(255,255,255,.16); transition: background .18s ease, border-color .18s ease;
    }
    .sw::after {
      content: ""; position: absolute; top: 1px; left: 1px; width: 14px; height: 14px; border-radius: 50%;
      background: #f4e3c4; transition: transform .18s ease, background .18s ease;
    }
    .sw:checked { background: linear-gradient(135deg, #ffb454, #ff8a3d); border-color: rgba(255,193,94,.7); }
    .sw:checked::after { transform: translateX(16px); background: #2a1c0c; }
    .sw:focus-visible { outline: 2px solid rgba(255,193,94,.6); outline-offset: 2px; }
    :host([data-theme="light"]) .sw { background: rgba(160,110,30,.18); border-color: rgba(160,110,30,.25); }

    details > summary {
      cursor: pointer; list-style: none; font-size: 10.5px; opacity: .62; margin-bottom: 8px;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    details > summary::-webkit-details-marker { display: none; }
    details > summary::before { content: "▸ "; }
    details[open] > summary::before { content: "▾ "; }

    /* ---------- footer ---------- */
    .foot { border-top: 1px solid rgba(255,255,255,.08); margin-top: 10px; padding-top: 8px; }
    :host([data-theme="light"]) .foot { border-top-color: rgba(160,110,30,.14); }
    .foot h5 { margin: 0 0 6px; font-size: 9.5px; letter-spacing: .08em; opacity: .55; font-weight: 600; }
    .handoff { font-size: 10.5px; opacity: .75; margin-bottom: 6px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .audit { display: flex; flex-direction: column; gap: 3px; max-height: 96px; overflow-y: auto; overflow-x: hidden; scrollbar-width: thin; }
    .audit::-webkit-scrollbar { width: 5px; }
    .audit::-webkit-scrollbar-thumb { background: rgba(255,193,94,.3); border-radius: 999px; }
    .audit .e { display: flex; gap: 6px; font-size: 10.5px; opacity: .78; align-items: baseline; }
    .audit .e b { flex: none; font-weight: 600; opacity: .95; }
    .audit .e span { flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .audit .e i { flex: none; opacity: .5; font-style: normal; }
    .note { font-size: 10px; opacity: .55; margin-top: 6px; min-height: 0; }
  `;

  const FLAME_SVG = '<svg class="flame" viewBox="0 0 12 14" fill="none" aria-hidden="true"><path d="M6 1c1.6 2.4 3.4 3.6 3.4 6.4A3.4 3.4 0 0 1 6 11a3.4 3.4 0 0 1-3.4-3.6C2.6 5.6 3.6 4.4 4.4 3.4c.3 1.1.8 1.6 1.3 1.9C5.4 3.9 5.6 2.5 6 1Z" fill="currentColor" opacity=".92"/></svg>';

  function read(key, fallback) {
    try {
      const raw = globalThis.localStorage?.getItem(key);
      return raw === null || raw === undefined ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  }

  function write(key, value) {
    try { globalThis.localStorage?.setItem(key, JSON.stringify(value)); } catch { /* private mode */ }
  }

  function detectTheme() {
    try {
      const bg = getComputedStyle(document.body).backgroundColor;
      const match = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(bg);
      if (!match) return 'dark';
      const [r, g, b] = [Number(match[1]), Number(match[2]), Number(match[3])];
      return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.6 ? 'light' : 'dark';
    } catch {
      return 'dark';
    }
  }

  /** The conversation this browser window is showing, from `/c/<uuid>`. */
  function windowCascadeId() {
    try {
      const match = /\/c\/([0-9a-fA-F-]{8,})/.exec(globalThis.location?.pathname ?? '');
      return match ? match[1] : null;
    } catch {
      return null;
    }
  }

  let seq = 0;
  function bridge(method, payload) {
    const fn = globalThis[BINDING];
    if (typeof fn !== 'function') return false;
    try {
      fn(JSON.stringify({ id: `c${++seq}`, method, payload: payload ?? {} }));
      return true;
    } catch {
      return false;
    }
  }

  function countdown(ms) {
    if (!Number.isFinite(ms)) return '--:--';
    const total = Math.max(0, Math.round(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const p = (v) => String(v).padStart(2, '0');
    return h > 0 ? `${h}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`;
  }

  function coerce(key, input) {
    if (input.type === 'checkbox') return input.checked;
    const value = Number(input.value);
    if (!Number.isFinite(value)) return 0;
    if (key === 'warmMinTokens' || key === 'hotCompactMinTokens') return Math.round(value * 1000);
    if (key === 'costPerPingThreshold' || key === 'hitRateThreshold') return value / 100;
    return value;
  }

  const el = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  const capsule = {
    version: VERSION,
    host: null,
    shadow: null,
    state: null,
    open: false,
    min: false,

    boot(initial) {
      try {
        this.mount();
        if (initial) this.apply({ type: 'state', state: initial });
        this.requestState();
        this.startTicker();
      } catch { /* never break the host page */ }
    },

    /** The sidecar pushes every ~3 s; the countdown ticks locally in between so it never stutters. */
    startTicker() {
      if (this.ticker) return;
      this.ticker = setInterval(() => {
        try { this.tickLocal(); } catch { /* ignore */ }
      }, 1000);
    },

    tickLocal() {
      const c = this.state && this.state.conversation;
      if (!c || !this.refs) return;
      if (Number.isFinite(c.remainingMs)) {
        c.remainingMs = Math.max(0, c.remainingMs - 1000);
        c.remainingText = countdown(c.remainingMs);
        this.refs.mLeft.textContent = c.remainingText;
        const tile = this.refs.tiles?.[0]?.querySelector('[data-v]');
        if (tile) tile.textContent = c.remainingText;
      }
      if (Number.isFinite(c.nextPingMs)) {
        c.nextPingMs = Math.max(0, c.nextPingMs - 1000);
        c.nextPingText = countdown(c.nextPingMs);
      }
    },

    mount() {
      if (this.host && this.host.isConnected) return;
      try { document.getElementById(HOST_ID)?.remove(); } catch { /* ignore */ }

      const host = document.createElement('div');
      host.id = HOST_ID;
      host.setAttribute('data-ember', VERSION);
      host.dataset.theme = detectTheme();
      const shadow = host.attachShadow({ mode: 'open' });

      const style = document.createElement('style');
      style.textContent = CSS;
      shadow.append(style);

      const wrap = el('div', 'wrap');
      const cap = el('div', 'cap');
      cap.setAttribute('role', 'button');
      cap.setAttribute('tabindex', '0');
      cap.setAttribute('aria-label', 'Ember 缓存保温');
      const dot = el('span', 'dot s-OFF');
      const mLeft = el('span', 'm strong', '--:--');
      const mCtx = el('span', 'm', '—');
      const mHit = el('span', 'm', '—');
      const mBudget = el('span', 'm', '—');
      cap.append(dot, mLeft, el('span', 'sep'), mCtx, el('span', 'sep'), mHit, el('span', 'sep'), mBudget);
      cap.insertAdjacentHTML('beforeend', FLAME_SVG);

      const panel = el('div', 'panel');
      panel.hidden = true;
      panel.innerHTML = panelMarkup();

      wrap.append(panel, cap);
      shadow.append(wrap);
      (document.documentElement || document.body).appendChild(host);

      this.host = host;
      this.shadow = shadow;
      this.refs = {
        wrap,
        cap,
        shadow,
        dot,
        mLeft,
        mCtx,
        mHit,
        mBudget,
        panel,
        title: shadow.querySelector('[data-f="title"]'),
        model: shadow.querySelector('[data-f="model"]'),
        gate: shadow.querySelector('[data-f="gate"]'),
        notice: shadow.querySelector('[data-f="notice"]'),
        chip: shadow.querySelector('[data-f="chip"]'),
        trip: shadow.querySelector('[data-f="trip"]'),
        tripReason: shadow.querySelector('[data-f="tripReason"]'),
        focus: shadow.querySelector('[data-f="focus"]'),
        tiles: shadow.querySelectorAll('[data-f="tile"]'),
        bar: shadow.querySelector('[data-f="bar"]'),
        audit: shadow.querySelector('[data-f="audit"]'),
        handoff: shadow.querySelector('[data-f="handoff"]'),
        arm: shadow.querySelector('[data-act="arm"]'),
        inputs: shadow.querySelectorAll('[data-cfg]'),
        presets: shadow.querySelectorAll('[data-preset]'),
      };

      this.min = read(LS.min, false) === true;
      this.open = read(LS.open, false) === true;
      wrap.classList.toggle('min', this.min);
      panel.hidden = !this.open;

      this.restorePosition();
      this.wire();
      this.paint();
    },

    restorePosition() {
      const pos = read(LS.pos, null);
      if (!pos || !Number.isFinite(pos.left) || !Number.isFinite(pos.top)) return;
      this.host.style.left = `${pos.left}px`;
      this.host.style.top = `${pos.top}px`;
      this.host.style.right = 'auto';
      this.host.style.bottom = 'auto';
    },

    wire() {
      const { cap } = this.refs;
      const shadow = this.shadow;
      let drag = null;

      const onDown = (event) => {
        if (event.button !== undefined && event.button !== 0) return;
        const rect = this.host.getBoundingClientRect();
        drag = { startX: event.clientX, startY: event.clientY, left: rect.left, top: rect.top, moved: false };
        cap.setPointerCapture?.(event.pointerId);
        event.preventDefault();
      };
      const onMove = (event) => {
        if (!drag) return;
        const dx = event.clientX - drag.startX;
        const dy = event.clientY - drag.startY;
        if (Math.abs(dx) + Math.abs(dy) > 4) drag.moved = true;
        const left = Math.max(4, Math.min(globalThis.innerWidth - 60, drag.left + dx));
        const top = Math.max(4, Math.min(globalThis.innerHeight - 40, drag.top + dy));
        this.host.style.left = `${left}px`;
        this.host.style.top = `${top}px`;
        this.host.style.right = 'auto';
        this.host.style.bottom = 'auto';
      };
      const onUp = (event) => {
        if (!drag) return;
        const moved = drag.moved;
        const rect = this.host.getBoundingClientRect();
        drag = null;
        cap.releasePointerCapture?.(event.pointerId);
        if (moved) {
          write(LS.pos, { left: Math.round(rect.left), top: Math.round(rect.top) });
          return;
        }
        this.toggle();
      };

      cap.addEventListener('pointerdown', onDown);
      cap.addEventListener('pointermove', onMove);
      cap.addEventListener('pointerup', onUp);
      cap.addEventListener('pointercancel', () => { drag = null; });
      cap.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); this.toggle(); }
      });

      shadow.querySelector('[data-f="close"]')?.addEventListener('click', () => this.setOpen(false));
      shadow.addEventListener('keydown', (event) => { if (event.key === 'Escape') this.setOpen(false); });

      shadow.addEventListener('click', (event) => {
        const trip = event.target?.closest?.('[data-act="clear-trip"]');
        if (trip) { this.request('clear-trip', {}); return; }

        const focus = event.target?.closest?.('[data-f="focus"]');
        if (focus) {
          const windowId = windowCascadeId();
          if (windowId) this.request('focus-conversation', { cascadeId: windowId, pin: true });
          return;
        }

        const action = event.target?.closest?.('[data-act]')?.getAttribute('data-act');
        if (action === 'arm') {
          // The master switch: armed → off, off → armed.
          this.request(this.state?.armed ? 'off' : 'arm', {});
          return;
        }
        if (action) { this.request(action, {}); return; }

        const preset = event.target?.closest?.('[data-preset]')?.getAttribute('data-preset');
        if (preset) this.patch({ targetWarmMinutes: Number(preset) });
      });

      shadow.addEventListener('change', (event) => {
        const target = event.target;
        const key = target?.getAttribute?.('data-cfg') ?? target?.getAttribute?.('data-mirror');
        if (!key) return;
        this.patch({ [key]: coerce(key, target) });
      });

      shadow.addEventListener('input', (event) => {
        const target = event.target;
        if (target?.getAttribute?.('data-cfg') !== 'minQuotaPercent') return;
        const value = Number(target.value);
        for (const other of shadow.querySelectorAll('[data-cfg="minQuotaPercent"]')) {
          if (other !== target) other.value = String(value);
        }
        this.patch({ minQuotaPercent: value });
      });
    },

    toggle() { this.setOpen(!this.open); },

    setOpen(open) {
      this.open = Boolean(open);
      write(LS.open, this.open);
      if (this.refs?.panel) this.refs.panel.hidden = !this.open;
    },

    setMin(min) {
      this.min = Boolean(min);
      write(LS.min, this.min);
      this.refs?.wrap?.classList.toggle('min', this.min);
    },

    requestState() { bridge('state', {}); },

    request(action, payload) { bridge('action', { action, ...payload }); },

    patch(patch) { bridge('config', { patch }); },

    apply(message) {
      try {
        if (!message || typeof message !== 'object') return;
        if (message.type === 'state' && message.state) {
          this.state = message.state;
          this.host.dataset.theme = detectTheme();
          this.paint();
          return;
        }
        if (message.type === 'error') this.flash(message.error ?? '操作失败');
      } catch { /* never break the host page */ }
    },

    flash(text) {
      const note = this.shadow?.querySelector('[data-f="note"]');
      if (!note) return;
      note.textContent = String(text);
      clearTimeout(this.flashTimer);
      this.flashTimer = setTimeout(() => { note.textContent = ''; }, 4000);
    },

    paint() {
      if (!this.host || !this.state) return;
      const s = this.state;
      const c = s.conversation;
      const r = this.refs;

      const show = s.config?.showCapsule !== false;
      this.host.hidden = !show;
      if (!show) return;

      this.host.setAttribute('data-status', s.status);
      r.dot.className = `dot s-${s.status}`;
      r.mLeft.textContent = c ? c.remainingText : '--:--';
      r.mCtx.textContent = c ? c.contextText : '—';
      r.mHit.textContent = c ? c.hitText : '—';
      r.mBudget.textContent = c ? c.budgetText : '—';

      if (r.chip) {
        r.chip.textContent = s.statusText ?? s.status;
        r.chip.setAttribute('data-s', s.status);
      }

      if (r.title) r.title.textContent = c?.title || s.headline || '暂无守护会话';
      if (r.model) r.model.textContent = c ? c.modelText : '未接入任何对话';
      if (r.gate) r.gate.textContent = c?.gate?.hint ?? '';
      if (r.notice) {
        r.notice.textContent = c?.notice?.text ?? '';
        r.notice.hidden = !c?.notice;
      }

      if (r.trip) {
        const tripped = s.status === 'TRIPPED';
        r.trip.hidden = !tripped;
        if (tripped && r.tripReason) r.tripReason.textContent = c?.tripText ?? '已触发保护';
      }

      if (r.focus) {
        const windowId = windowCascadeId();
        const guarded = c?.cascadeId ?? null;
        r.focus.hidden = !(windowId && guarded && windowId !== guarded);
      }

      const tiles = [
        c ? c.remainingText : '--:--',
        c ? c.contextText : '—',
        c ? c.hitText : '—',
        c ? c.budgetText : '—',
      ];
      r.tiles?.forEach((tile, index) => {
        const target = tile.querySelector('[data-v]');
        if (target) target.textContent = tiles[index] ?? '—';
      });
      if (r.bar) r.bar.style.width = `${Math.round((c?.progress ?? 0) * 100)}%`;

      if (r.arm) {
        r.arm.textContent = s.armed ? '已开启保温' : '点击开启保温';
        r.arm.classList.toggle('on', Boolean(s.armed));
      }

      r.inputs?.forEach((input) => {
        const key = input.getAttribute('data-cfg');
        const value = s.config?.[key];
        if (value === undefined || value === null) return;
        const focused = this.shadow?.activeElement === input;
        if (input.type === 'checkbox') {
          input.checked = Boolean(value);
        } else if (!focused) {
          if (key === 'warmMinTokens' || key === 'hotCompactMinTokens') input.value = String(Math.round(Number(value) / 1000));
          else if (key === 'costPerPingThreshold' || key === 'hitRateThreshold') input.value = String(Number((Number(value) * 100).toFixed(2)));
          else input.value = String(value);
        }
      });

      r.presets?.forEach((button) => {
        button.classList.toggle('on', Number(button.getAttribute('data-preset')) === Number(s.config?.targetWarmMinutes));
      });

      if (r.handoff) r.handoff.textContent = s.handoff?.text ?? '暂无冬眠断点';

      if (r.audit) {
        const signature = JSON.stringify(s.audit ?? []);
        if (signature !== this.auditSignature) {
          this.auditSignature = signature;
          r.audit.replaceChildren();
          for (const event of (s.audit ?? []).slice().reverse()) {
            const row = el('div', 'e');
            row.append(el('b', '', event.label ?? ''), el('span', '', event.summary ?? ''), el('i', '', event.clock ?? ''));
            r.audit.append(row);
          }
        }
      }
    },

    dispose() {
      try { clearInterval(this.ticker); } catch { /* ignore */ }
      this.ticker = null;
      try { this.host?.remove(); } catch { /* ignore */ }
      this.host = null;
      this.shadow = null;
      if (globalThis.__emberCapsule === this) delete globalThis.__emberCapsule;
    },
  };

  function panelMarkup() {
    return `
      <div class="head">
        <div class="brand">
          <span class="brand-badge">🔥</span>
          <span class="brand-text">Ember 缓存保温</span>
        </div>
        <span class="chip" data-f="chip" data-s="IDLE">待命中</span>
        <button class="x" data-f="close" title="关闭" aria-label="关闭">×</button>
      </div>

      <div class="guard">
        <div class="guard-top">
          <span class="guard-k">守护会话</span>
          <button class="focus-btn" data-f="focus" hidden>切到本窗</button>
        </div>
        <div class="guard-title" data-f="title">暂无守护会话</div>
        <div class="guard-model" data-f="model">未接入任何对话</div>
        <div class="guard-hint" data-f="gate"></div>
        <div class="guard-hint notice" data-f="notice" hidden></div>
      </div>

      <div class="trip" data-f="trip" data-act="clear-trip" hidden>
        <span>⚡ 已触发保护熔断（<b data-f="tripReason">已触发保护</b>）· 点击解除</span>
      </div>

      <div class="grid">
        <div class="tile" data-f="tile"><div class="k">剩余保温</div><div class="v" data-v>--:--</div></div>
        <div class="tile" data-f="tile"><div class="k">上下文</div><div class="v" data-v>—</div></div>
        <div class="tile" data-f="tile"><div class="k">缓存命中</div><div class="v" data-v>—</div></div>
        <div class="tile" data-f="tile"><div class="k">剩余额度</div><div class="v" data-v>—</div></div>
      </div>
      <div class="bar"><i data-f="bar"></i></div>

      <div class="row">
        <button class="act" data-act="arm" data-f="arm">点击开启保温</button>
        <button class="act" data-act="reset-window">重置计时</button>
        <button class="act" data-act="hibernate">立即冬眠</button>
      </div>

      <div class="sec">
        <div class="line">
          <span class="lbl">保温时长预算</span>
          <span class="ctl"><input type="number" min="1" max="1440" step="1" data-cfg="targetWarmMinutes"><span class="unit">分钟</span></span>
        </div>
        <div class="presets">
          <button data-preset="15">15分</button>
          <button data-preset="30">30分</button>
          <button data-preset="45">45分</button>
          <button data-preset="60">60分</button>
          <button data-preset="90">90分</button>
        </div>

        <div class="line">
          <span class="lbl">起跳上下文门槛</span>
          <span class="ctl"><input type="number" min="0" step="10" data-cfg="warmMinTokens"><span class="unit">K</span></span>
        </div>

        <div class="line">
          <span class="lbl">到期前趁热压缩</span>
          <span class="ctl">
            <input type="number" min="0" step="10" data-cfg="hotCompactMinTokens" title="压缩门槛（K）">
            <span class="unit">K</span>
            <input type="checkbox" class="sw" data-cfg="hotCompactEnabled" aria-label="到期前趁热压缩">
          </span>
        </div>

        <div class="line">
          <span class="lbl">最低额度保护线</span>
          <span class="ctl">
            <input type="range" min="0" max="100" step="1" data-cfg="minQuotaPercent" aria-label="最低额度保护线">
            <input type="number" min="0" max="100" step="1" data-cfg="minQuotaPercent" aria-label="最低额度保护线（百分比）">
            <span class="unit">%</span>
          </span>
        </div>
      </div>

      <div class="sec">
        <details>
          <summary>高级阈值设置</summary>
          <div class="line">
            <span class="lbl">单次最大扣费比</span>
            <span class="ctl"><input type="number" min="0" max="100" step="0.1" data-cfg="costPerPingThreshold"><span class="unit">%</span></span>
          </div>
          <div class="line">
            <span class="lbl">最低缓存命中率</span>
            <span class="ctl"><input type="number" min="0" max="100" step="1" data-cfg="hitRateThreshold"><span class="unit">%</span></span>
          </div>
          <div class="line">
            <span class="lbl">显示窗口悬浮胶囊</span>
            <span class="ctl"><input type="checkbox" class="sw" data-cfg="showCapsule" aria-label="显示窗口悬浮胶囊"></span>
          </div>
        </details>
      </div>

      <div class="foot">
        <h5>断点与最近动态</h5>
        <div class="handoff" data-f="handoff">暂无冬眠断点</div>
        <div class="audit" data-f="audit"></div>
        <div class="note" data-f="note"></div>
      </div>
    `;
  }

  globalThis.__emberCapsule = capsule;
  capsule.boot(null);
})();
