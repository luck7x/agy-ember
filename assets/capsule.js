/**
 * agy-ember capsule — the in-page surface.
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
  const VERSION = '1.1.0';
  const HOST_ID = 'ember-capsule-host';
  const BINDING = '__emberHost';
  const LS = {
    pos: 'ember.capsule.pos',
    min: 'ember.capsule.min',
    open: 'ember.capsule.open',
  };

  if (globalThis.__emberCapsule && globalThis.__emberCapsule.version === VERSION) return;
  try { globalThis.__emberCapsule?.dispose?.(); } catch { /* previous instance is gone */ }

  const CSS = `
    :host {
      all: initial;
      position: fixed;
      z-index: 999999;
      right: 16px;
      bottom: 104px;
      font: 12px/1.35 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
      color: #f6e7c8;
      -webkit-font-smoothing: antialiased;
      contain: layout style;
    }
    :host([hidden]) { display: none; }
    * { box-sizing: border-box; }

    .wrap { display: flex; flex-direction: column; align-items: flex-end; gap: 8px; }

    .cap {
      display: inline-flex; align-items: center; gap: 8px;
      padding: 7px 12px 7px 10px; border-radius: 999px;
      background: linear-gradient(150deg, rgba(46,36,22,.92), rgba(20,17,13,.94));
      border: 1px solid rgba(255,193,94,.28);
      box-shadow: 0 10px 30px rgba(0,0,0,.42), inset 0 1px 0 rgba(255,224,168,.16);
      backdrop-filter: blur(14px) saturate(140%);
      -webkit-backdrop-filter: blur(14px) saturate(140%);
      cursor: grab; user-select: none; touch-action: none;
      transition: transform .16s ease, border-color .16s ease, box-shadow .16s ease;
    }
    .cap:hover { border-color: rgba(255,193,94,.5); transform: translateY(-1px); }
    .cap:active { cursor: grabbing; }
    .cap:focus-visible { outline: 2px solid rgba(255,193,94,.75); outline-offset: 2px; }

    :host([data-theme="light"]) .cap {
      background: linear-gradient(150deg, rgba(255,252,246,.95), rgba(248,241,229,.95));
      color: #3a2c18; border-color: rgba(160,110,30,.28);
      box-shadow: 0 10px 26px rgba(90,60,10,.18), inset 0 1px 0 rgba(255,255,255,.8);
    }

    .dot { width: 8px; height: 8px; border-radius: 50%; flex: none; background: #7d7d7d; }
    .dot.s-WARM { background: #ffb454; box-shadow: 0 0 0 0 rgba(255,180,84,.6); animation: breathe 2.4s ease-in-out infinite; }
    .dot.s-ACTIVE { background: #4ade80; box-shadow: 0 0 8px rgba(74,222,128,.55); }
    .dot.s-PREHEAT_COMPACT { background: #ff7a29; box-shadow: 0 0 10px rgba(255,122,41,.65); animation: breathe 1.1s ease-in-out infinite; }
    .dot.s-HIBERNATING { background: #7dd3fc; box-shadow: 0 0 8px rgba(125,211,252,.5); }
    .dot.s-TRIPPED { background: #ef4444; box-shadow: 0 0 10px rgba(239,68,68,.6); }
    .dot.s-OFF, .dot.s-IDLE { background: #6b7280; }

    @keyframes breathe { 0%,100% { opacity: .55; } 50% { opacity: 1; } }

    .m { font-variant-numeric: tabular-nums; letter-spacing: .01em; white-space: nowrap; }
    .m.strong { color: #ffd79a; font-weight: 600; }
    :host([data-theme="light"]) .m.strong { color: #a4641a; }
    .sep { width: 1px; height: 12px; background: currentColor; opacity: .18; }

    .wrap.min .cap { padding: 7px; gap: 0; }
    .wrap.min .m, .wrap.min .sep { display: none; }

    .flame { width: 12px; height: 14px; display: none; }
    .wrap.min .flame { display: block; }

    .panel {
      width: 344px; max-height: min(70vh, 620px); overflow: auto;
      border-radius: 16px; padding: 14px;
      background: linear-gradient(160deg, rgba(38,30,20,.96), rgba(16,14,11,.97));
      border: 1px solid rgba(255,193,94,.24);
      box-shadow: 0 24px 60px rgba(0,0,0,.55), inset 0 1px 0 rgba(255,224,168,.12);
      backdrop-filter: blur(18px) saturate(150%);
      -webkit-backdrop-filter: blur(18px) saturate(150%);
    }
    :host([data-theme="light"]) .panel {
      background: linear-gradient(160deg, rgba(255,253,248,.98), rgba(246,238,225,.98));
      color: #3a2c18; border-color: rgba(160,110,30,.22);
      box-shadow: 0 24px 50px rgba(90,60,10,.22), inset 0 1px 0 #fff;
    }
    .panel[hidden] { display: none; }

    .head { display: flex; align-items: flex-start; gap: 8px; margin-bottom: 10px; }
    .head .t { flex: 1; min-width: 0; }
    .head .title { font-size: 12.5px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .head .sub { opacity: .68; font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .chip { font-size: 10px; letter-spacing: .06em; text-transform: uppercase; padding: 3px 7px; border-radius: 999px; border: 1px solid currentColor; opacity: .85; }
    .x { border: 0; background: transparent; color: inherit; opacity: .6; cursor: pointer; font-size: 15px; line-height: 1; padding: 2px 4px; }
    .x:hover { opacity: 1; }

    .grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; margin-bottom: 10px; }
    .tile { background: rgba(255,255,255,.05); border: 1px solid rgba(255,255,255,.06); border-radius: 10px; padding: 6px 7px; }
    :host([data-theme="light"]) .tile { background: rgba(160,110,30,.06); border-color: rgba(160,110,30,.1); }
    .tile .k { font-size: 9.5px; letter-spacing: .07em; text-transform: uppercase; opacity: .55; }
    .tile .v { font-size: 14px; font-weight: 600; font-variant-numeric: tabular-nums; }

    .bar { height: 4px; border-radius: 999px; background: rgba(255,255,255,.09); overflow: hidden; margin: 2px 0 10px; }
    .bar > i { display: block; height: 100%; width: 0%; background: linear-gradient(90deg, #ffb454, #ff7a29); transition: width .4s ease; }

    .row { display: flex; gap: 6px; margin-bottom: 10px; flex-wrap: wrap; }
    button.act {
      flex: 1 1 auto; min-width: 72px; padding: 6px 8px; border-radius: 9px; cursor: pointer;
      font: inherit; font-size: 11px; color: inherit;
      background: rgba(255,255,255,.06); border: 1px solid rgba(255,255,255,.1);
    }
    :host([data-theme="light"]) button.act { background: rgba(160,110,30,.07); border-color: rgba(160,110,30,.16); }
    button.act:hover { background: rgba(255,193,94,.18); border-color: rgba(255,193,94,.42); }
    button.act.on { background: rgba(74,222,128,.18); border-color: rgba(74,222,128,.5); }
    button.act.danger:hover { background: rgba(239,68,68,.2); border-color: rgba(239,68,68,.5); }

    .sec { border-top: 1px solid rgba(255,255,255,.08); padding-top: 10px; margin-top: 2px; }
    :host([data-theme="light"]) .sec { border-top-color: rgba(160,110,30,.14); }
    .sec h4 { margin: 0 0 8px; font-size: 10px; letter-spacing: .09em; text-transform: uppercase; opacity: .6; font-weight: 600; }

    .field { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
    .field label { font-size: 11.5px; opacity: .85; }
    .field .ctl { display: flex; align-items: center; gap: 4px; }
    input[type="number"], input[type="text"] {
      width: 64px; padding: 4px 6px; border-radius: 7px; font: inherit; font-size: 11.5px;
      color: inherit; background: rgba(255,255,255,.07); border: 1px solid rgba(255,255,255,.12);
    }
    :host([data-theme="light"]) input { background: #fff; border-color: rgba(160,110,30,.22); }
    input[type="range"] { width: 96px; accent-color: #ffb454; }
    .presets { display: flex; gap: 4px; }
    .presets button {
      padding: 3px 6px; border-radius: 6px; cursor: pointer; font: inherit; font-size: 10.5px; color: inherit;
      background: rgba(255,255,255,.05); border: 1px solid rgba(255,255,255,.1);
    }
    .presets button.on { background: rgba(255,193,94,.24); border-color: rgba(255,193,94,.5); }

    details summary { cursor: pointer; font-size: 10px; letter-spacing: .09em; text-transform: uppercase; opacity: .6; margin-bottom: 8px; }

    .foot { border-top: 1px solid rgba(255,255,255,.08); margin-top: 10px; padding-top: 8px; font-size: 10.5px; }
    :host([data-theme="light"]) .foot { border-top-color: rgba(160,110,30,.14); }
    .foot .handoff { opacity: .75; margin-bottom: 6px; }
    .audit { display: flex; flex-direction: column; gap: 2px; max-height: 92px; overflow: auto; }
    .audit .e { display: flex; gap: 6px; opacity: .72; }
    .audit .e b { font-weight: 600; opacity: .95; }
    .audit .e span { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .note { font-size: 10px; opacity: .55; margin-top: 6px; }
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
      const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
      return luminance > 0.6 ? 'light' : 'dark';
    } catch {
      return 'dark';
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
      cap.setAttribute('aria-label', 'agy-ember status');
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
        dot,
        mLeft,
        mCtx,
        mHit,
        mBudget,
        panel,
        title: shadow.querySelector('[data-f="title"]'),
        model: shadow.querySelector('[data-f="model"]'),
        chip: shadow.querySelector('[data-f="chip"]'),
        tiles: shadow.querySelectorAll('[data-f="tile"]'),
        bar: shadow.querySelector('[data-f="bar"]'),
        audit: shadow.querySelector('[data-f="audit"]'),
        handoff: shadow.querySelector('[data-f="handoff"]'),
        armed: shadow.querySelector('[data-act="arm"]'),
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
      const { cap, panel, shadow } = this.refs;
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
      shadow.querySelector('[data-f="mini"]')?.addEventListener('click', () => this.setMin(!this.min));
      shadow.addEventListener('keydown', (event) => { if (event.key === 'Escape') this.setOpen(false); });

      shadow.addEventListener('click', (event) => {
        const action = event.target?.closest?.('[data-act]')?.getAttribute('data-act');
        if (action) {
          this.request(action, {});
          return;
        }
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
        const key = target?.getAttribute?.('data-cfg');
        if (key !== 'minQuotaPercent') return;
        const value = Number(target.value);
        const mirror = shadow.querySelector('[data-mirror="minQuotaPercent"]');
        if (mirror && Number(mirror.value) !== value) mirror.value = String(value);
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

    patch(patch) {
      bridge('config', { patch });
    },

    apply(message) {
      try {
        if (!message || typeof message !== 'object') return;
        if (message.type === 'state' && message.state) {
          this.state = message.state;
          this.host.dataset.theme = detectTheme();
          this.paint();
          return;
        }
        if (message.type === 'error') this.flash(message.error ?? 'request failed');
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
      const show = s.config?.showCapsule !== false;
      this.host.hidden = !show;
      if (!show) return;

      this.host.setAttribute('data-status', s.status);
      this.refs.dot.className = `dot s-${s.status}`;
      this.refs.mLeft.textContent = c ? c.remainingText : '--:--';
      this.refs.mCtx.textContent = c ? c.contextText : '—';
      this.refs.mHit.textContent = c ? c.hitText : '—';
      this.refs.mBudget.textContent = c ? c.budgetText : '—';

      const r = this.refs;
      if (r.title) r.title.textContent = c?.title || s.headline || 'no conversation';
      if (r.model) r.model.textContent = c ? c.modelText : 'no conversation tracked';
      if (r.chip) {
        r.chip.textContent = s.status;
        r.chip.setAttribute('data-status', s.status);
      }
      const tiles = [
        ['window', c ? c.remainingText : '--:--'],
        ['context', c ? c.contextText : '—'],
        ['hit', c ? c.hitText : '—'],
        ['budget', c ? c.budgetText : '—'],
      ];
      r.tiles?.forEach((tile, index) => {
        const [, value] = tiles[index] ?? [];
        const target = tile.querySelector('[data-v]');
        if (target) target.textContent = value ?? '—';
      });
      if (r.bar) r.bar.style.width = `${Math.round((c?.progress ?? 0) * 100)}%`;

      if (r.armed) {
        r.armed.textContent = s.armed ? 'Armed ON' : 'Armed OFF';
        r.armed.classList.toggle('on', Boolean(s.armed));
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
          else if (percentKeys.has(key)) input.value = String(Number((Number(value) * 100).toFixed(2)));
          else input.value = String(value);
        }
      });

      r.presets?.forEach((button) => {
        button.classList.toggle('on', Number(button.getAttribute('data-preset')) === Number(s.config?.targetWarmMinutes));
      });

      if (r.handoff) {
        r.handoff.textContent = s.handoff?.files
          ? `handoff ${s.handoff.clock} · ${s.handoff.files} anchors`
          : 'no handoff yet';
      }

      if (r.audit) {
        const signature = JSON.stringify(s.audit ?? []);
        if (signature !== this.auditSignature) {
          this.auditSignature = signature;
          r.audit.replaceChildren();
          for (const event of (s.audit ?? []).slice().reverse()) {
            const row = el('div', 'e');
            row.append(el('b', '', event.type), el('span', '', event.summary), el('i', '', event.clock));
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

  function panelMarkup() {
    return `
      <div class="head">
        <div class="t">
          <div class="title" data-f="title">—</div>
          <div class="sub" data-f="model">—</div>
        </div>
        <span class="chip" data-f="chip">IDLE</span>
        <button class="x" data-f="close" title="Close" aria-label="Close">×</button>
      </div>

      <div class="grid">
        <div class="tile" data-f="tile"><div class="k">Window</div><div class="v" data-v>--:--</div></div>
        <div class="tile" data-f="tile"><div class="k">Context</div><div class="v" data-v>—</div></div>
        <div class="tile" data-f="tile"><div class="k">Hit</div><div class="v" data-v>—</div></div>
        <div class="tile" data-f="tile"><div class="k">Budget</div><div class="v" data-v>—</div></div>
      </div>
      <div class="bar"><i data-f="bar"></i></div>

      <div class="row">
        <button class="act" data-act="arm">Armed ON</button>
        <button class="act" data-act="reset-window">Reset window</button>
        <button class="act" data-act="hibernate">Hibernate</button>
        <button class="act danger" data-act="clear-trip">Clear trip</button>
      </div>

      <div class="sec">
        <h4>Warm budget</h4>
        <div class="field">
          <label>targetWarmMinutes</label>
          <div class="ctl">
            <input type="number" min="1" max="1440" step="1" data-cfg="targetWarmMinutes">
            <span class="presets">
              <button data-preset="15">15</button>
              <button data-preset="30">30</button>
              <button data-preset="45">45</button>
              <button data-preset="60">60</button>
              <button data-preset="90">90</button>
            </span>
          </div>
        </div>
        <div class="field">
          <label>warmMinTokens (K)</label>
          <div class="ctl"><input type="number" min="0" step="10" data-cfg="warmMinTokens"><span class="note">K</span></div>
        </div>
        <div class="field">
          <label>hot compact</label>
          <div class="ctl">
            <input type="checkbox" data-cfg="hotCompactEnabled">
            <input type="number" min="0" step="10" data-cfg="hotCompactMinTokens" title="hotCompactMinTokens (K)">
            <span class="note">K</span>
          </div>
        </div>
        <div class="field">
          <label>minQuotaPercent</label>
          <div class="ctl">
            <input type="range" min="0" max="100" step="1" data-cfg="minQuotaPercent">
            <input type="number" min="0" max="100" step="1" data-mirror="minQuotaPercent">
          </div>
        </div>
      </div>

      <div class="sec">
        <details>
          <summary>Advanced</summary>
          <div class="field">
            <label>costPerPingThreshold (%)</label>
            <div class="ctl"><input type="number" min="0" max="100" step="0.1" data-cfg="costPerPingThreshold"></div>
          </div>
          <div class="field">
            <label>hitRateThreshold (%)</label>
            <div class="ctl"><input type="number" min="0" max="100" step="1" data-cfg="hitRateThreshold"></div>
          </div>
          <div class="field">
            <label>show capsule</label>
            <div class="ctl"><input type="checkbox" data-cfg="showCapsule"></div>
          </div>
        </details>
      </div>

      <div class="foot">
        <div class="handoff" data-f="handoff">no handoff yet</div>
        <div class="audit" data-f="audit"></div>
        <div class="note" data-f="note"></div>
      </div>
    `;
  }

  // `data-cfg` numeric thresholds are stored as fractions; show them as percentages.
  const percentKeys = new Set(['costPerPingThreshold', 'hitRateThreshold']);

  globalThis.__emberCapsule = capsule;
  capsule.boot(null);
})();
