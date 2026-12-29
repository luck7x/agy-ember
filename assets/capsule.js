/**
 * agy-ember capsule — the in-page surface (v2).
 *
 * One `attachShadow({mode:'open'})` root. No global CSS, no host class names, no React mutation.
 * Two views inside it:
 *   - 主视图: what the conversation in *this* window is doing (three big numbers, one or two actions,
 *     the background pool);
 *   - ⚙ 设置: every input lives here, never on the first screen.
 *
 * The view follows the window: `history.pushState/replaceState` are hooked, `popstate` is listened
 * to, and a 350 ms pathname poll catches everything else, so switching conversations in the sidebar
 * updates the capsule in well under a second.
 */
(() => {
  const VERSION = '3.6.6';
  const HOST_ID = 'ember-capsule-host';
  const BINDING = '__emberHost';
  const LS = { pos: 'ember.capsule.pos', min: 'ember.capsule.min', open: 'ember.capsule.open', view: 'ember.capsule.view' };
  const VIEW_MARGIN = 8;
  const PANEL_GAP = 8;
  const PANEL_MAX_HEIGHT = 620;
  const PANEL_MIN_HEIGHT = 180;

  try { globalThis.__emberCapsule?.dispose?.(); } catch { /* previous instance is gone */ }

  const CSS = `
    :host {
      all: initial; position: fixed; z-index: 999999; right: 16px; bottom: 104px;
      font: 12px/1.4 ui-sans-serif, system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
      color: #f6e7c8; -webkit-font-smoothing: antialiased; contain: style;
    }
    :host([hidden]) { display: none; }
    * { box-sizing: border-box; min-width: 0; }
    .wrap { display: inline-flex; flex-direction: column; align-items: flex-end; max-width: 100%; }

    /* ---------- pill ---------- */
    .cap {
      display: inline-flex; align-items: center; gap: 7px; padding: 7px 12px 7px 10px; border-radius: 999px;
      background: linear-gradient(150deg, rgba(46,36,22,.94), rgba(20,17,13,.95));
      border: 1px solid rgba(255,193,94,.28);
      box-shadow: 0 10px 30px rgba(0,0,0,.42), inset 0 1px 0 rgba(255,224,168,.16);
      backdrop-filter: blur(14px) saturate(140%); -webkit-backdrop-filter: blur(14px) saturate(140%);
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
    .dot.t-warm { background: #ffb454; animation: breathe 2.4s ease-in-out infinite; }
    .dot.t-hot { background: #4ade80; box-shadow: 0 0 8px rgba(74,222,128,.55); }
    .dot.t-cold { background: #7dd3fc; }
    .dot.t-tripped { background: #ef4444; box-shadow: 0 0 10px rgba(239,68,68,.6); }
    .dot.t-off, .dot.t-idle { background: #6b7280; }
    @keyframes breathe { 0%,100% { opacity: .55; } 50% { opacity: 1; } }

    .text { font-variant-numeric: tabular-nums; white-space: nowrap; }
    .badge {
      flex: none; font-size: 9.5px; padding: 1px 5px; border-radius: 999px;
      background: rgba(255,193,94,.2); border: 1px solid rgba(255,193,94,.45); color: #ffd79a;
    }
    :host([data-theme="light"]) .badge { color: #7a4409; background: rgba(160,110,30,.12); }
    .badge[hidden] { display: none; }
    .flame { width: 12px; height: 14px; display: none; }
    .wrap.min .cap { padding: 7px; gap: 0; }
    .wrap.min .text, .wrap.min .badge { display: none; }
    .wrap.min .flame { display: block; }

    /* ---------- panel ---------- */
    .panel {
      position: fixed; left: 8px; top: 8px;
      width: 352px; max-width: 352px; max-height: min(72vh, 620px);
      overflow-x: hidden; overflow-y: auto; border-radius: 16px; padding: 13px;
      background: linear-gradient(160deg, rgba(38,30,20,.97), rgba(16,14,11,.98));
      border: 1px solid rgba(255,193,94,.24);
      box-shadow: 0 24px 60px rgba(0,0,0,.55), inset 0 1px 0 rgba(255,224,168,.12);
      backdrop-filter: blur(18px) saturate(150%); -webkit-backdrop-filter: blur(18px) saturate(150%);
      scrollbar-width: thin; scrollbar-color: rgba(255,193,94,.45) transparent;
    }
    .panel::-webkit-scrollbar { width: 6px; }
    .panel::-webkit-scrollbar-thumb { background: rgba(255,193,94,.4); border-radius: 999px; }
    :host([data-theme="light"]) .panel {
      background: linear-gradient(160deg, rgba(255,253,248,.99), rgba(246,238,225,.99));
      color: #3a2c18; border-color: rgba(160,110,30,.22);
      box-shadow: 0 24px 50px rgba(90,60,10,.22), inset 0 1px 0 #fff;
      scrollbar-color: rgba(160,110,30,.4) transparent;
    }
    .panel[hidden] { display: none; }

    .head { display: flex; align-items: center; gap: 6px; margin-bottom: 10px; }
    .brand { display: flex; align-items: center; gap: 6px; flex: 1 1 auto; min-width: 0; }
    .brand-badge {
      width: 20px; height: 20px; flex: none; display: inline-flex; align-items: center; justify-content: center;
      border-radius: 7px; font-size: 12px;
      background: radial-gradient(circle at 35% 30%, rgba(255,193,94,.35), rgba(255,122,41,.12));
      border: 1px solid rgba(255,193,94,.35);
    }
    .brand-text { font-size: 13px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .pillbtn {
      flex: none; font: inherit; font-size: 10.5px; padding: 3px 8px; border-radius: 999px; cursor: pointer;
      color: #ffd79a; background: rgba(255,193,94,.14); border: 1px solid rgba(255,193,94,.4); white-space: nowrap;
    }
    .pillbtn.on { color: #b8f5cd; background: rgba(74,222,128,.18); border-color: rgba(74,222,128,.5); }
    :host([data-theme="light"]) .pillbtn { color: #8a5312; }
    :host([data-theme="light"]) .pillbtn.on { color: #1c6b3a; }
    .icon { flex: none; border: 0; background: transparent; color: inherit; opacity: .6; cursor: pointer; font-size: 14px; line-height: 1; padding: 2px 4px; }
    .icon:hover { opacity: 1; }

    .card { border: 1px solid rgba(255,255,255,.08); border-radius: 12px; padding: 9px 10px; margin-bottom: 10px; background: rgba(255,255,255,.035); }
    :host([data-theme="light"]) .card { border-color: rgba(160,110,30,.14); background: rgba(160,110,30,.05); }
    .card-title { font-size: 12.5px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .card-sub { font-size: 10.5px; opacity: .68; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .notice { font-size: 10.5px; color: #ffd79a; margin-top: 3px; }
    :host([data-theme="light"]) .notice { color: #8a5312; }
    .notice[hidden] { display: none; }
    .upd { display: flex; align-items: center; gap: 6px; padding: 6px 8px; border-radius: 10px; margin-bottom: 8px;
      background: rgba(74,222,128,.1); border: 1px solid rgba(74,222,128,.35); font-size: 10.5px; }
    :host([data-theme="light"]) .upd { background: rgba(28,107,58,.08); border-color: rgba(28,107,58,.28); }
    .upd[hidden] { display: none; }
    .upd-msg { flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

    .metrics { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; margin: 9px 0 8px; }
    .metric { border: 1px solid rgba(255,255,255,.07); border-radius: 10px; padding: 7px 8px; background: rgba(255,255,255,.04); overflow: hidden; }
    :host([data-theme="light"]) .metric { border-color: rgba(160,110,30,.12); background: rgba(160,110,30,.05); }
    .metric .k { font-size: 9.5px; opacity: .55; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .metric .v { font-size: 17px; font-weight: 700; font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .metric .s { font-size: 9.5px; opacity: .62; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .metric .v.hot { color: #ffd79a; }
    :host([data-theme="light"]) .metric .v.hot { color: #a4641a; }
    .metric .v.cold { color: #9ca3af; }

    /* ---------- split-pane bar ---------- */
    .panes { display: flex; gap: 4px; margin-bottom: 8px; overflow-x: auto; scrollbar-width: none; }
    .panes::-webkit-scrollbar { display: none; }
    .panes[hidden] { display: none; }
    .pane {
      flex: 1 1 0; min-width: 0; font: inherit; font-size: 10px; padding: 3px 7px; border-radius: 999px;
      cursor: pointer; color: inherit; opacity: .6; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      background: rgba(255,255,255,.04); border: 1px solid rgba(255,255,255,.1);
    }
    :host([data-theme="light"]) .pane { background: rgba(160,110,30,.06); border-color: rgba(160,110,30,.16); }
    .pane.on { opacity: 1; color: #ffd79a; background: rgba(255,193,94,.18); border-color: rgba(255,193,94,.5); }
    :host([data-theme="light"]) .pane.on { color: #8a5312; }
    .pane .dotmark { display: inline-block; width: 5px; height: 5px; border-radius: 50%; background: #4ade80; margin-left: 4px; vertical-align: middle; }

    .bar { height: 3px; border-radius: 999px; background: rgba(255,255,255,.09); overflow: hidden; margin-bottom: 9px; }
    .bar > i { display: block; height: 100%; width: 0; background: linear-gradient(90deg, #ffb454, #ff7a29); transition: width .4s ease; }

    .row { display: grid; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); gap: 6px; margin-bottom: 10px; }
    button.act {
      width: 100%; padding: 7px 6px; border-radius: 9px; cursor: pointer; font: inherit; font-size: 11px; color: inherit;
      background: rgba(255,255,255,.06); border: 1px solid rgba(255,255,255,.1);
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    :host([data-theme="light"]) button.act { background: rgba(160,110,30,.07); border-color: rgba(160,110,30,.16); }
    button.act:hover { background: rgba(255,193,94,.18); border-color: rgba(255,193,94,.42); }
    button.act.danger { color: #ffb4b4; border-color: rgba(239,68,68,.4); }
    button.act.danger:hover { background: rgba(239,68,68,.2); }

    .sec { border-top: 1px solid rgba(255,255,255,.08); padding-top: 9px; margin-top: 2px; }
    :host([data-theme="light"]) .sec { border-top-color: rgba(160,110,30,.14); }
    .sec h5 { margin: 0 0 7px; font-size: 9.5px; letter-spacing: .08em; opacity: .55; font-weight: 600; }
    .pool { display: flex; flex-direction: column; gap: 5px; }
    .pool .row-item { display: flex; align-items: center; gap: 6px; font-size: 10.5px; }
    .pool .t { flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .pool .n { flex: none; font-variant-numeric: tabular-nums; opacity: .8; }
    .pool .stop { flex: none; font: inherit; font-size: 9.5px; padding: 1px 6px; border-radius: 999px; cursor: pointer;
      color: inherit; background: rgba(255,255,255,.06); border: 1px solid rgba(255,255,255,.14); }
    .pool .stop:hover { background: rgba(239,68,68,.22); border-color: rgba(239,68,68,.5); }
    .pool .here { color: #ffd79a; }
    :host([data-theme="light"]) .pool .here { color: #8a5312; }

    .line { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
    .line > .lbl { flex: 1 1 auto; font-size: 11.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .line > .ctl { flex: none; display: flex; align-items: center; gap: 4px; }
    .unit { font-size: 10.5px; opacity: .6; }
    input[type="number"] {
      width: 60px; padding: 4px 6px; border-radius: 7px; font: inherit; font-size: 11.5px; text-align: right;
      color: inherit; background: rgba(255,255,255,.07); border: 1px solid rgba(255,255,255,.12);
    }
    :host([data-theme="light"]) input[type="number"] { background: #fff; border-color: rgba(160,110,30,.22); }
    input[type="number"]:focus { outline: none; border-color: rgba(255,193,94,.6); }
    input[type="range"] { flex: 1 1 auto; min-width: 0; accent-color: #ffb454; }
    .presets { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 5px; margin-bottom: 9px; }
    .presets button { width: 100%; padding: 5px 2px; border-radius: 7px; cursor: pointer; font: inherit; font-size: 10.5px;
      color: inherit; background: rgba(255,255,255,.05); border: 1px solid rgba(255,255,255,.1); }
    :host([data-theme="light"]) .presets button { background: rgba(160,110,30,.06); border-color: rgba(160,110,30,.16); }
    .presets button.on { background: rgba(255,193,94,.26); border-color: rgba(255,193,94,.55); color: #ffe4b5; }
    :host([data-theme="light"]) .presets button.on { color: #7a4409; }
    .win-warm { display: flex; flex-direction: column; gap: 5px; margin-top: 2px; }
    .win-warm[hidden] { display: none; }
    .win-warm-head { display: flex; align-items: center; justify-content: space-between; font-size: 10px; opacity: .68; }
    .win-presets { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 4px; }
    .win-presets button { width: 100%; padding: 3px 1px; border-radius: 6px; cursor: pointer; font: inherit; font-size: 10px;
      color: inherit; background: rgba(255,255,255,.045); border: 1px solid rgba(255,255,255,.1); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    :host([data-theme="light"]) .win-presets button { background: rgba(160,110,30,.05); border-color: rgba(160,110,30,.15); }
    .win-presets button.on { background: rgba(255,193,94,.26); border-color: rgba(255,193,94,.55); color: #ffe4b5; }
    :host([data-theme="light"]) .win-presets button.on { color: #7a4409; }

    .sw {
      appearance: none; -webkit-appearance: none; flex: none; width: 34px; height: 18px; border-radius: 999px;
      position: relative; cursor: pointer; background: rgba(255,255,255,.14); border: 1px solid rgba(255,255,255,.16);
      transition: background .18s ease, border-color .18s ease;
    }
    .sw::after { content: ""; position: absolute; top: 1px; left: 1px; width: 14px; height: 14px; border-radius: 50%;
      background: #f4e3c4; transition: transform .18s ease, background .18s ease; }
    .sw:checked { background: linear-gradient(135deg, #ffb454, #ff8a3d); border-color: rgba(255,193,94,.7); }
    .sw:checked::after { transform: translateX(16px); background: #2a1c0c; }
    :host([data-theme="light"]) .sw { background: rgba(160,110,30,.18); border-color: rgba(160,110,30,.25); }

    details > summary { cursor: pointer; list-style: none; font-size: 10.5px; opacity: .62; margin-bottom: 8px; }
    details > summary::-webkit-details-marker { display: none; }
    details > summary::before { content: "▸ "; }
    details[open] > summary::before { content: "▾ "; }

    .audit { display: flex; flex-direction: column; gap: 3px; max-height: 92px; overflow-y: auto; overflow-x: hidden; scrollbar-width: thin; }
    .audit::-webkit-scrollbar { width: 5px; }
    .audit::-webkit-scrollbar-thumb { background: rgba(255,193,94,.3); border-radius: 999px; }
    .audit .e { display: flex; gap: 6px; font-size: 10.5px; opacity: .78; align-items: baseline; }
    .audit .e b { flex: none; font-weight: 600; opacity: .95; }
    .audit .e span { flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .audit .e i { flex: none; opacity: .5; font-style: normal; }
    .empty { font-size: 10.5px; opacity: .5; }
    .hint { font-size: 10px; opacity: .55; margin: -4px 0 8px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .note { font-size: 10px; opacity: .55; margin-top: 6px; }
  `;

  const FLAME_SVG = '<svg class="flame" viewBox="0 0 12 14" fill="none" aria-hidden="true"><path d="M6 1c1.6 2.4 3.4 3.6 3.4 6.4A3.4 3.4 0 0 1 6 11a3.4 3.4 0 0 1-3.4-3.6C2.6 5.6 3.6 4.4 4.4 3.4c.3 1.1.8 1.6 1.3 1.9C5.4 3.9 5.6 2.5 6 1Z" fill="currentColor" opacity=".92"/></svg>';

  function read(key, fallback) {
    try {
      const raw = globalThis.localStorage?.getItem(key);
      return raw === null || raw === undefined ? fallback : JSON.parse(raw);
    } catch { return fallback; }
  }

  function write(key, value) {
    try { globalThis.localStorage?.setItem(key, JSON.stringify(value)); } catch { /* private mode */ }
  }

  function clamp(value, min, max) {
    if (!Number.isFinite(value)) return min;
    return Math.max(min, Math.min(max, value));
  }

  /**
   * Normalize a saved pill position — either edge-anchored `{ h, x, v, y }` or legacy
   * `{ left, top }` — into a strictly viewport-clamped coordinate pair and its nearest-edge anchor.
   * Nearest-edge anchoring keeps the pill pinned to its corner across window resizes and lets text
   * width changes expand inward instead of spilling off-screen.
   */
  function normalizeAnchor(saved, pillSize, viewport, margin = VIEW_MARGIN) {
    const vw = Math.max(1, Number(viewport?.width) || 1280);
    const vh = Math.max(1, Number(viewport?.height) || 720);
    const pw = Math.max(1, Number(pillSize?.width) || 120);
    const ph = Math.max(1, Number(pillSize?.height) || 32);
    const maxLeft = Math.max(margin, vw - pw - margin);
    const maxTop = Math.max(margin, vh - ph - margin);

    let rawLeft;
    let rawTop;
    if (saved && (saved.h === 'left' || saved.h === 'right') && Number.isFinite(saved.x)
      && (saved.v === 'top' || saved.v === 'bottom') && Number.isFinite(saved.y)) {
      rawLeft = saved.h === 'right' ? (vw - pw - saved.x) : saved.x;
      rawTop = saved.v === 'bottom' ? (vh - ph - saved.y) : saved.y;
    } else if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.top)) {
      rawLeft = saved.left;
      rawTop = saved.top;
    } else {
      return null;
    }

    const left = Math.round(clamp(rawLeft, margin, maxLeft));
    const top = Math.round(clamp(rawTop, margin, maxTop));
    const h = (left + pw / 2) >= vw / 2 ? 'right' : 'left';
    const v = (top + ph / 2) >= vh / 2 ? 'bottom' : 'top';
    const x = Math.round(Math.max(margin, h === 'right' ? vw - (left + pw) : left));
    const y = Math.round(Math.max(margin, v === 'bottom' ? vh - (top + ph) : top));
    return { left, top, anchor: { h, x, v, y } };
  }

  /**
   * Solve the popover panel's viewport box relative to the pill anchor.
   * Guarantees 100% visibility inside `[margin, vw - margin] × [margin, vh - margin]`: opens above
   * the pill by default, flips below when near the top edge, aligns horizontally with the pill's
   * side of the viewport, and caps `maxHeight` on short viewports so it never covers the pill.
   */
  function solvePopoverLayout(pillRect, panelMetrics, viewport, { margin = VIEW_MARGIN, gap = PANEL_GAP } = {}) {
    const vw = Math.max(1, Number(viewport?.width) || 1280);
    const vh = Math.max(1, Number(viewport?.height) || 720);
    const cssMaxH = Math.min(PANEL_MAX_HEIGHT, Math.floor(vh * 0.72));
    const panelW = Math.max(1, Math.min(Math.max(1, vw - 2 * margin), Number(panelMetrics?.width) || 352));
    const intrinsicH = Math.max(1, Number(panelMetrics?.intrinsicHeight) || Number(panelMetrics?.height) || 360);
    const desiredH = Math.min(cssMaxH, intrinsicH);

    const spaceAbove = Math.floor(pillRect.top - margin - gap);
    const spaceBelow = Math.floor(vh - pillRect.bottom - margin - gap);
    const placeAbove = spaceAbove >= desiredH || spaceAbove >= spaceBelow;
    const chosenSpace = placeAbove ? spaceAbove : spaceBelow;

    let maxHeight = cssMaxH;
    if (chosenSpace < desiredH) {
      maxHeight = chosenSpace >= PANEL_MIN_HEIGHT
        ? chosenSpace
        : Math.max(120, Math.min(cssMaxH, vh - 2 * margin));
    }
    const renderedH = Math.min(desiredH, maxHeight);

    const rawTop = placeAbove ? (pillRect.top - gap - renderedH) : (pillRect.bottom + gap);
    const top = Math.round(clamp(rawTop, margin, Math.max(margin, vh - renderedH - margin)));

    const pillCenterX = pillRect.left + pillRect.width / 2;
    const rawLeft = pillCenterX >= vw / 2 ? (pillRect.right - panelW) : pillRect.left;
    const left = Math.round(clamp(rawLeft, margin, Math.max(margin, vw - panelW - margin)));

    return { left, top, maxHeight: Math.max(120, Math.round(maxHeight)), placement: placeAbove ? 'top' : 'bottom' };
  }

  function detectTheme() {
    try {
      const bg = getComputedStyle(document.body).backgroundColor;
      const match = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(bg);
      if (!match) return 'dark';
      const [r, g, b] = [Number(match[1]), Number(match[2]), Number(match[3])];
      return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.6 ? 'light' : 'dark';
    } catch { return 'dark'; }
  }

  /** The conversation this browser window is showing, from `/c/<uuid>`. */
  function windowCascadeId() {
    try {
      const match = /\/c\/([0-9a-fA-F-]{8,})/.exec(globalThis.location?.pathname ?? '');
      return match ? match[1] : null;
    } catch { return null; }
  }

  function rectOf(node) {
    if (!node || typeof node.getBoundingClientRect !== 'function') {
      return { x: 0, y: 0, width: 1, height: 1 };
    }
    return node.getBoundingClientRect();
  }

  function cleanSideTitle(raw) {
    const text = String(raw ?? '').replace(/\s+/g, ' ').trim();
    if (!text) return '';
    const stripped = text
      .replace(/^(?:支线提问|侧边提问|Side\s+Question)\s*[：:]\s*/i, '')
      .replace(/^支线\s*·\s*/, '')
      .trim();
    if (!stripped || /^(?:支线提问|侧边提问|Side\s+Question)$/i.test(stripped)) return '支线提问';
    return `支线 · ${stripped}`.slice(0, 80);
  }

  /**
   * Every visible conversation pane (single view = 1, split view or `/btw` side question = 2+).
   *
   * Measured structures:
   *   1. Tiling panes: `div[data-tiling-pane]` containing `[data-testid="conversation-view"][data-cascade-id]`;
   *      the app marks unfocused sibling tiling panes with `data-pane-unfocused`.
   *   2. `/btw` Side-Question tabs: mounted inside the right Aux Side Panel (`[data-side-panel-focus-scope]`
   *      / `[data-testid="side-question-tab-content"]`) as `[data-testid="side-question-tab-conversation"][data-cascade-id]`.
   */
  function detectPanes() {
    try {
      const rows = [];
      for (const el of [...document.querySelectorAll('[data-tiling-pane]')]) {
        const view = el.querySelector('[data-testid="conversation-view"][data-cascade-id]')
          ?? el.querySelector('[data-cascade-id]');
        const cascadeId = view?.getAttribute?.('data-cascade-id') ?? null;
        if (!cascadeId) continue;
        const rect = rectOf(el);
        if (!(rect.width > 0 && rect.height > 0)) continue;
        if (rows.some((row) => row.cascadeId === cascadeId)) continue;
        const titleBar = el.querySelector('[data-testid="pane-title-bar"]');
        rows.push({
          el,
          cascadeId,
          kind: 'tiling',
          title: String(titleBar?.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 60),
          x: Math.round(rect.x ?? 0),
          unfocused: Boolean(el.querySelector('[data-pane-unfocused]')),
        });
      }

      const sideViews = [
        ...document.querySelectorAll(
          '[data-testid="side-question-tab-conversation"][data-cascade-id], [data-testid="side-question-tab-content"] [data-cascade-id]',
        ),
      ];
      for (const view of sideViews) {
        const cascadeId = view?.getAttribute?.('data-cascade-id') ?? null;
        if (!cascadeId) continue;
        if (view.closest?.('[data-tiling-pane], [data-testid="conversation-list-sidebar"]')) continue;
        const viewRect = rectOf(view);
        if (!(viewRect.width > 0 && viewRect.height > 0)) continue;
        if (rows.some((row) => row.cascadeId === cascadeId)) continue;
        const scope = view.closest?.('[data-side-panel-focus-scope]')
          ?? view.closest?.('[data-testid="side-question-tab-content"]')
          ?? view;
        const scopeRect = rectOf(scope);
        if (!(scopeRect.width > 0 && scopeRect.height > 0)) continue;
        const headerTitle = scope.querySelector?.('[data-testid="side-question-tab-header-title"]')?.textContent
          ?? document.querySelector?.(`[data-tab-id="side_question__${cascadeId}"]`)?.textContent
          ?? '';
        rows.push({
          el: scope,
          cascadeId,
          kind: 'side_question',
          title: cleanSideTitle(headerTitle),
          x: Math.round(scopeRect.x ?? viewRect.x ?? 0),
          unfocused: false,
        });
      }

      rows.sort((a, b) => a.x - b.x);
      rows.forEach((row, index) => { row.index = index; });
      return rows;
    } catch { return []; }
  }

  /** Which pane has the caret — activeElement containment first, tiling markers / sticky hint next. */
  function focusedPaneOf(panes, hintId = null) {
    if (!panes.length) return null;
    if (panes.length === 1) return panes[0];
    const active = document.activeElement;
    if (active && active !== document.body && active !== document.documentElement) {
      const byActive = panes.find((pane) => pane.el?.contains?.(active));
      if (byActive) return byActive;
    }
    const hinted = hintId ? panes.find((pane) => pane.cascadeId === hintId) : null;
    const tiling = panes.filter((pane) => pane.kind !== 'side_question');
    const unfocusedCount = tiling.filter((pane) => pane.unfocused).length;
    if (tiling.length > 1 && unfocusedCount === tiling.length - 1 && hinted?.kind !== 'side_question') {
      return tiling.find((pane) => !pane.unfocused) ?? hinted ?? panes[0];
    }
    return hinted ?? panes[0];
  }

  /** The pane a DOM node belongs to, across both main tiling panes and `/btw` side-question panels. */
  function paneIdAt(node) {
    try {
      const direct = node?.closest?.('[data-testid="side-question-tab-content"], [data-tiling-pane]') ?? null;
      if (direct) {
        const view = direct.querySelector('[data-testid="conversation-view"][data-cascade-id], [data-testid="side-question-tab-conversation"][data-cascade-id]')
          ?? direct.querySelector('[data-cascade-id]');
        const rect = view ? rectOf(view) : null;
        if (view && rect.width > 0 && rect.height > 0) {
          return view.getAttribute?.('data-cascade-id') ?? null;
        }
      }
      const sideScope = node?.closest?.('[data-side-panel-focus-scope]') ?? null;
      if (sideScope) {
        const tabBtn = node?.closest?.('[data-tab-id]');
        if (tabBtn) {
          const tabId = tabBtn.getAttribute?.('data-tab-id') ?? '';
          const match = /^side_question__([^\s]+)$/.exec(tabId);
          return match ? match[1] : null;
        }
        const view = sideScope.querySelector('[data-testid="side-question-tab-conversation"][data-cascade-id], [data-testid="side-question-tab-content"] [data-cascade-id]');
        const rect = view ? rectOf(view) : null;
        if (view && rect.width > 0 && rect.height > 0) {
          return view.getAttribute?.('data-cascade-id') ?? null;
        }
      }
      return null;
    } catch { return null; }
  }

  /** The pane an event happened in — instant, and independent of the app's focus marker. */
  function paneIdFromEvent(event) {
    try {
      const path = typeof event?.composedPath === 'function' ? event.composedPath() : [];
      for (const node of path) {
        const id = paneIdAt(node);
        if (id) return id;
      }
      return paneIdAt(event?.target);
    } catch { return null; }
  }

  /** 左窗 / 中窗 / 右窗 (or 主窗 / 支线 when `/btw` is open). */
  function sideLabel(index, total, pane = null, panes = null) {
    if (pane?.kind === 'side_question') {
      const sidePanes = Array.isArray(panes) ? panes.filter((p) => p?.kind === 'side_question') : [pane];
      if (sidePanes.length <= 1) return '支线';
      const pos = sidePanes.findIndex((p) => p?.cascadeId === pane.cascadeId);
      return `支线${pos >= 0 ? pos + 1 : ''}`;
    }
    if (Array.isArray(panes) && panes.some((p) => p?.kind === 'side_question')) {
      const tiling = panes.filter((p) => p?.kind !== 'side_question');
      if (tiling.length === 1) return '主窗';
      const tilingIdx = tiling.findIndex((p) => p?.cascadeId === pane?.cascadeId);
      if (tilingIdx >= 0) return sideLabel(tilingIdx, tiling.length);
    }
    if (total === 2) return index === 0 ? '左窗' : '右窗';
    if (total === 3) return ['左窗', '中窗', '右窗'][index] ?? `第 ${index + 1} 窗`;
    return `第 ${index + 1} 窗`;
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
    if (['warmMinTokens', 'hotCompactMinTokens', 'heavyCompactMinTokens'].includes(key)) return Math.round(value * 1000);
    if (key === 'costPerPingThreshold' || key === 'hitRateThreshold') return value / 100;
    return value;
  }

  const el = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  let seq = 0;
  function bridge(method, payload) {
    const fn = globalThis[BINDING];
    if (typeof fn !== 'function') return false;
    try { fn(JSON.stringify({ id: `c${++seq}`, method, payload: payload ?? {} })); return true; } catch { return false; }
  }

  const DEFAULT_PING_TEXT = 'Reply OK only. Do not call any tools.';
  const SCROLL_FOLLOW_THRESHOLD_PX = 70;
  const SCROLL_SETTLE_GRACE_MS = 850;
  const LOCAL_SEND_BYPASS_MS = 8000;
  const USER_SCROLL_INTENT_MS = 650;
  const NAV_ACTION_BYPASS_MS = 280;
  const VIEWPORT_ROOT_SELECTOR = '[data-testid="conversation-view"][data-cascade-id], [data-testid="side-question-tab-conversation"][data-cascade-id]';
  const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);
  const deferMicrotask = typeof queueMicrotask === 'function' ? queueMicrotask : (fn) => Promise.resolve().then(fn);

  function findAutoScrollControls(vp) {
    try {
      if (!vp || typeof vp !== 'object') return null;
      const fiberKey = Object.keys(vp).find((key) => key.startsWith('__reactFiber$'));
      if (!fiberKey) return null;
      const start = vp[fiberKey];
      if (!start) return null;

      const stack = start.child ? [start.child] : [];
      let visited = 0;
      while (stack.length && visited < 80) {
        visited += 1;
        const cur = stack.pop();
        if (!cur) continue;
        const props = cur.memoizedProps;
        if (props && typeof props.stopAutoScroll === 'function') {
          return {
            stopAutoScroll: props.stopAutoScroll,
            isFollowingBottom: typeof props.isFollowingBottom === 'function' ? props.isFollowingBottom : null,
          };
        }
        if (cur.sibling) stack.push(cur.sibling);
        if (cur.child) stack.push(cur.child);
      }

      let anc = start;
      let depth = 0;
      while (anc && depth < 10) {
        depth += 1;
        const handle = anc.memoizedProps?.autoScrollRef?.current;
        if (handle && typeof handle.stopAutoScroll === 'function') {
          return {
            stopAutoScroll: handle.stopAutoScroll,
            isFollowingBottom: typeof handle.isFollowingBottom === 'function' ? handle.isFollowingBottom : null,
          };
        }
        anc = anc.return;
      }
    } catch { /* host internals optional */ }
    return null;
  }

  function measureDistanceFromBottom(vp, rawGet = null) {
    try {
      const latest = vp?.querySelector?.('[data-turn-content="latest"]');
      if (latest && typeof latest.getBoundingClientRect === 'function' && typeof vp.getBoundingClientRect === 'function') {
        const vpRect = vp.getBoundingClientRect();
        const latestRect = latest.getBoundingClientRect();
        if (vpRect.height > 0 && latestRect.height > 0) {
          return latestRect.bottom - vpRect.bottom;
        }
      }
    } catch { /* fall through */ }
    const top = typeof rawGet === 'function' ? rawGet() : (Number(vp?.scrollTop) || 0);
    return Math.max(0, (Number(vp?.scrollHeight) || 0) - (Number(vp?.clientHeight) || 0) - top);
  }

  function measureViewportFollowing(vp, controls = null, rawGet = null) {
    if (typeof controls?.isFollowingBottom === 'function') {
      try { return Boolean(controls.isFollowingBottom()); } catch { /* fall through */ }
    }
    return measureDistanceFromBottom(vp, rawGet) <= SCROLL_FOLLOW_THRESHOLD_PX;
  }

  function isPingTurnNode(turnNode, pingText) {
    if (!turnNode || typeof turnNode.querySelector !== 'function') return false;
    const msg = turnNode.querySelector('[data-testid="user-message-content"]')
      ?? turnNode.querySelector('[data-testid="user-input-step"]');
    const text = String(msg?.textContent ?? '').trim();
    if (!text) return false;
    return text === pingText || text === DEFAULT_PING_TEXT;
  }

  function parseScrollTargetTop(args, currentTop, isRelative = false) {
    if (!args || !args.length) return null;
    const first = args[0];
    if (first && typeof first === 'object') {
      if (first.top === undefined || first.top === null) return null;
      const num = Number(first.top);
      if (!Number.isFinite(num)) return null;
      return isRelative ? currentTop + num : num;
    }
    if (args.length >= 2) {
      const num = Number(args[1]);
      if (!Number.isFinite(num)) return null;
      return isRelative ? currentTop + num : num;
    }
    return null;
  }

  function findProtoScrollTopDescriptor(vp) {
    let proto = vp ? Object.getPrototypeOf(vp) : null;
    while (proto && proto !== Object.prototype) {
      const desc = Object.getOwnPropertyDescriptor(proto, 'scrollTop');
      if (desc && typeof desc.get === 'function' && typeof desc.set === 'function') return desc;
      proto = Object.getPrototypeOf(proto);
    }
    return null;
  }

  /**
   * Zero-jump scroll guard for keep-warm pings and background compactions.
   *
   * Antigravity's `AutoScroll` treats every `USER_EXPLICIT` `USER_INPUT` step as an interactive
   * user send and invokes `forceScrollToBottom()` inside `useLayoutEffect` (flipping internal
   * `isFollowing = true` and calling `viewport.scrollTo({ top: scrollHeight })`). Locking the
   * viewport before first paint — and calling `AutoScroll.stopAutoScroll()` when the user was
   * reading earlier messages — keeps the user's reading position motionless across both main
   * tiling panes and `/btw` side-question panels while preserving normal user scrolling.
   */
  function createScrollGuard({ nowFn = () => Date.now() } = {}) {
    let currentPingText = DEFAULT_PING_TEXT;
    const guards = new Map();
    const localSends = new Map();
    const viewports = new Map();

    function cascadeIdOfViewport(vp, fallbackRoot = null) {
      try {
        const root = vp?.closest?.(VIEWPORT_ROOT_SELECTOR) ?? fallbackRoot;
        return root?.getAttribute?.('data-cascade-id') ?? null;
      } catch {
        return fallbackRoot?.getAttribute?.('data-cascade-id') ?? null;
      }
    }

    function clearGuard(cascadeId) {
      const existing = guards.get(cascadeId);
      if (!existing) return;
      if (existing.settleTimer) clearTimeout(existing.settleTimer);
      guards.delete(cascadeId);
    }

    function isRecentLocalSend(cascadeId, now = nowFn()) {
      const until = localSends.get(cascadeId);
      if (!until) return false;
      if (now >= until) {
        localSends.delete(cascadeId);
        return false;
      }
      return true;
    }

    function findEntryForCascade(cascadeId) {
      for (const [vp, entry] of viewports) {
        if (vp.isConnected === false) continue;
        if (cascadeIdOfViewport(vp, entry.root) === cascadeId) return entry;
      }
      return null;
    }

    function refreshSteadyState(entry) {
      const { vp, rawGet } = entry;
      const latestTurn = vp.querySelector?.('[data-turn-content="latest"]') ?? null;
      if (isPingTurnNode(latestTurn, currentPingText)) return;
      const controls = findAutoScrollControls(vp);
      entry.steadyScrollTop = rawGet();
      entry.steadyMaxScrollTop = Math.max(0, (Number(vp.scrollHeight) || 0) - (Number(vp.clientHeight) || 0));
      entry.steadyFollowing = measureViewportFollowing(vp, controls, rawGet);
    }

    function scheduleRestoreNotFollowing(entry, guard) {
      if (entry.restoreQueued) return;
      entry.restoreQueued = true;
      deferMicrotask(() => {
        entry.restoreQueued = false;
        try {
          if (Math.abs(entry.rawGet() - guard.lockedScrollTop) > 1) {
            entry.rawSet(guard.lockedScrollTop);
          }
          findAutoScrollControls(entry.vp)?.stopAutoScroll?.();
        } catch { /* ignore */ }
      });
    }

    function finalizeGuard(cascadeId, expectedGuard) {
      const current = guards.get(cascadeId);
      if (!current || current !== expectedGuard) return;
      clearGuard(cascadeId);
      const entry = findEntryForCascade(cascadeId);
      if (!entry) return;
      try {
        const controls = findAutoScrollControls(entry.vp);
        if (current.captured && !current.wasFollowing) {
          if (Math.abs(entry.rawGet() - current.lockedScrollTop) > 2) {
            entry.rawSet(current.lockedScrollTop);
          }
          controls?.stopAutoScroll?.();
        }
        refreshSteadyState(entry);
      } catch { /* ignore */ }
    }

    function endMutation({ cascadeId, immediate = false } = {}) {
      if (!cascadeId) return;
      const guard = guards.get(cascadeId);
      if (!guard) return;
      if (immediate) {
        clearGuard(cascadeId);
        return;
      }
      if (guard.settlingUntil > 0) return;
      const now = nowFn();
      guard.settlingUntil = now + SCROLL_SETTLE_GRACE_MS;
      guard.settleTimer = setTimeout(() => finalizeGuard(cascadeId, guard), SCROLL_SETTLE_GRACE_MS + 20);
    }

    function resolveActiveGuard(cascadeId, entry, now = nowFn()) {
      if (!cascadeId) return null;
      if (isRecentLocalSend(cascadeId, now)) {
        clearGuard(cascadeId);
        return null;
      }
      let guard = guards.get(cascadeId) ?? null;
      if (guard) {
        if (now > guard.untilMs || (guard.settlingUntil > 0 && now > guard.settlingUntil)) {
          finalizeGuard(cascadeId, guard);
          guard = null;
        } else if (guard.autonomous && guard.settlingUntil === 0) {
          const latestTurn = entry.vp.querySelector?.('[data-turn-content="latest"]') ?? null;
          if (!isPingTurnNode(latestTurn, currentPingText)) {
            endMutation({ cascadeId });
          }
        }
      }

      if (!guard) {
        const latestTurn = entry.vp.querySelector?.('[data-turn-content="latest"]') ?? null;
        if (latestTurn && latestTurn !== entry.checkedTurnEl) {
          entry.checkedTurnEl = latestTurn;
          if (isPingTurnNode(latestTurn, currentPingText)) {
            guard = {
              cascadeId,
              kind: 'ping',
              untilMs: now + 45000,
              settlingUntil: 0,
              settleTimer: null,
              wasFollowing: entry.steadyFollowing,
              lockedScrollTop: entry.rawGet(),
              preMutationMaxScrollTop: entry.steadyMaxScrollTop,
              captured: true,
              mountedMidPing: false,
              autonomous: true,
              fromState: false,
            };
            guards.set(cascadeId, guard);
          }
        }
      }

      if (guard && !guard.captured) {
        const controls = findAutoScrollControls(entry.vp);
        const curTop = entry.rawGet();
        const maxTop = Math.max(0, (Number(entry.vp.scrollHeight) || 0) - (Number(entry.vp.clientHeight) || 0));
        guard.lockedScrollTop = curTop;
        guard.preMutationMaxScrollTop = maxTop;
        guard.wasFollowing = measureViewportFollowing(entry.vp, controls, entry.rawGet);
        guard.captured = true;
        guard.mountedMidPing = true;
      }
      return guard;
    }

    function interceptProgrammatic(entry, targetTop, passThrough, viaSetter = false) {
      const { vp, rawGet, rawSet } = entry;
      const now = nowFn();
      const cascadeId = cascadeIdOfViewport(vp, entry.root);
      if (!cascadeId) {
        passThrough();
        return;
      }
      const guard = resolveActiveGuard(cascadeId, entry, now);
      if (!guard || targetTop === null) {
        passThrough();
        if (!guard) refreshSteadyState(entry);
        return;
      }

      if (guard.kind === 'compact' && guard.wasFollowing) {
        passThrough();
        return;
      }

      if (now - entry.lastNavActionAt < NAV_ACTION_BYPASS_MS) {
        passThrough();
        guard.lockedScrollTop = rawGet();
        guard.wasFollowing = measureViewportFollowing(vp, findAutoScrollControls(vp), rawGet);
        return;
      }

      // When a background conversation is opened mid-ping, allow Antigravity's initial mount
      // scroll restoration (`vp.scrollTop = storedScrollPosition`) when restoring above the bottom.
      if (viaSetter && guard.mountedMidPing) {
        const maxNow = Math.max(0, (Number(vp.scrollHeight) || 0) - (Number(vp.clientHeight) || 0));
        if (targetTop < maxNow - SCROLL_FOLLOW_THRESHOLD_PX) {
          passThrough();
          guard.lockedScrollTop = rawGet();
          guard.wasFollowing = false;
          guard.mountedMidPing = false;
          return;
        }
      }

      if (!guard.wasFollowing) {
        scheduleRestoreNotFollowing(entry, guard);
        return;
      }

      const capTop = Math.max(0, guard.preMutationMaxScrollTop);
      const clampedTop = Math.max(0, Math.min(targetTop, capTop));
      if (Math.abs(rawGet() - clampedTop) <= 1) return;
      rawSet(clampedTop);
    }

    function instrumentViewport(vp, root = null) {
      if (!vp || typeof vp !== 'object') return null;
      const existing = viewports.get(vp);
      if (existing) {
        if (root) existing.root = root;
        return existing;
      }

      const protoDesc = findProtoScrollTopDescriptor(vp);
      const ownDesc = !protoDesc ? Object.getOwnPropertyDescriptor(vp, 'scrollTop') : null;
      let backingTop = !protoDesc ? (Number(vp.scrollTop) || 0) : 0;
      const rawGet = protoDesc
        ? () => Number(protoDesc.get.call(vp)) || 0
        : () => backingTop;
      const rawSet = protoDesc
        ? (val) => { protoDesc.set.call(vp, Math.max(0, Number(val) || 0)); }
        : (val) => { backingTop = Math.max(0, Number(val) || 0); };

      const hadOwnScrollTo = Object.prototype.hasOwnProperty.call(vp, 'scrollTo');
      const hadOwnScroll = Object.prototype.hasOwnProperty.call(vp, 'scroll');
      const hadOwnScrollBy = Object.prototype.hasOwnProperty.call(vp, 'scrollBy');
      const origScrollTo = typeof vp.scrollTo === 'function' ? vp.scrollTo : null;
      const origScroll = typeof vp.scroll === 'function' ? vp.scroll : null;
      const origScrollBy = typeof vp.scrollBy === 'function' ? vp.scrollBy : null;

      const controls = findAutoScrollControls(vp);
      const initTop = rawGet();
      const initMax = Math.max(0, (Number(vp.scrollHeight) || 0) - (Number(vp.clientHeight) || 0));
      const entry = {
        vp,
        root: root ?? vp.closest?.(VIEWPORT_ROOT_SELECTOR) ?? null,
        rawGet,
        rawSet,
        steadyScrollTop: initTop,
        steadyMaxScrollTop: initMax,
        steadyFollowing: measureViewportFollowing(vp, controls, rawGet),
        checkedTurnEl: null,
        lastUserInputAt: 0,
        lastNavActionAt: 0,
        pointerScrolling: false,
        restoreQueued: false,
        cleanup: null,
      };

      const callRawScrollMethod = (fn, args, fallbackTop) => {
        if (typeof fn === 'function') fn.apply(vp, args);
        else if (Number.isFinite(fallbackTop)) rawSet(fallbackTop);
      };

      vp.scrollTo = function emberScrollTo(...args) {
        const targetTop = parseScrollTargetTop(args, rawGet(), false);
        interceptProgrammatic(entry, targetTop, () => callRawScrollMethod(origScrollTo, args, targetTop));
      };
      vp.scroll = function emberScroll(...args) {
        const targetTop = parseScrollTargetTop(args, rawGet(), false);
        interceptProgrammatic(entry, targetTop, () => callRawScrollMethod(origScroll ?? origScrollTo, args, targetTop));
      };
      vp.scrollBy = function emberScrollBy(...args) {
        const targetTop = parseScrollTargetTop(args, rawGet(), true);
        interceptProgrammatic(entry, targetTop, () => callRawScrollMethod(origScrollBy, args, targetTop));
      };

      try {
        Object.defineProperty(vp, 'scrollTop', {
          configurable: true,
          enumerable: ownDesc ? ownDesc.enumerable !== false : true,
          get: rawGet,
          set(nextVal) {
            const targetTop = Number(nextVal);
            if (!Number.isFinite(targetTop)) return;
            interceptProgrammatic(entry, targetTop, () => rawSet(targetTop), true);
          },
        });
      } catch { /* non-configurable mock */ }

      const onUserWheelOrTouch = () => { entry.lastUserInputAt = nowFn(); };
      const onPointerDown = (event) => {
        if (event?.pointerType === 'touch') {
          entry.pointerScrolling = true;
          entry.lastUserInputAt = nowFn();
          return;
        }
        if (event?.target === vp) {
          const scrollbarW = (Number(vp.offsetWidth) || 0) - (Number(vp.clientWidth) || 0);
          if (scrollbarW > 0) {
            entry.pointerScrolling = true;
            entry.lastUserInputAt = nowFn();
          }
        }
      };
      const onPointerEnd = () => { entry.pointerScrolling = false; };
      const onKeyDown = (event) => {
        if (!SCROLL_KEYS.has(event?.key)) return;
        const tag = String(event?.target?.tagName ?? '').toUpperCase();
        if (tag === 'INPUT' || tag === 'TEXTAREA' || event?.target?.isContentEditable) return;
        entry.lastUserInputAt = nowFn();
      };
      const onRootNavInteract = (event) => {
        const target = event?.target;
        const btn = target?.closest?.('button, [role="button"]');
        if (!btn) return;
        const isLoadOlder = btn.getAttribute?.('data-testid') === 'load-older-messages-button';
        const outsideViewport = typeof vp.contains === 'function' ? !vp.contains(btn) : false;
        if (isLoadOlder || outsideViewport) {
          entry.lastNavActionAt = nowFn();
        }
      };
      const onScroll = () => {
        const now = nowFn();
        const curTop = rawGet();
        const cascadeId = cascadeIdOfViewport(vp, entry.root);
        const guard = cascadeId ? resolveActiveGuard(cascadeId, entry, now) : null;
        if (!guard) {
          refreshSteadyState(entry);
          return;
        }
        const userInitiated = entry.pointerScrolling
          || (now - entry.lastUserInputAt < USER_SCROLL_INTENT_MS)
          || (now - entry.lastNavActionAt < NAV_ACTION_BYPASS_MS);
        if (userInitiated) {
          guard.lockedScrollTop = curTop;
          guard.mountedMidPing = false;
          if (curTop < guard.preMutationMaxScrollTop - SCROLL_FOLLOW_THRESHOLD_PX) {
            guard.wasFollowing = false;
          } else if (curTop >= guard.preMutationMaxScrollTop - 10) {
            guard.wasFollowing = true;
          }
          return;
        }
        if (!guard.wasFollowing && Math.abs(curTop - guard.lockedScrollTop) > 2) {
          rawSet(guard.lockedScrollTop);
          findAutoScrollControls(vp)?.stopAutoScroll?.();
        } else if (guard.wasFollowing && guard.kind === 'ping' && curTop > guard.preMutationMaxScrollTop + 2) {
          rawSet(guard.preMutationMaxScrollTop);
        }
      };

      try { vp.addEventListener?.('wheel', onUserWheelOrTouch, { passive: true }); } catch { /* ignore */ }
      try { vp.addEventListener?.('touchstart', onUserWheelOrTouch, { passive: true }); } catch { /* ignore */ }
      try { vp.addEventListener?.('touchmove', onUserWheelOrTouch, { passive: true }); } catch { /* ignore */ }
      try { vp.addEventListener?.('pointerdown', onPointerDown, { passive: true }); } catch { /* ignore */ }
      try { globalThis.addEventListener?.('pointerup', onPointerEnd, { passive: true, capture: true }); } catch { /* ignore */ }
      try { globalThis.addEventListener?.('pointercancel', onPointerEnd, { passive: true, capture: true }); } catch { /* ignore */ }
      try { document.addEventListener?.('keydown', onKeyDown, { passive: true, capture: true }); } catch { /* ignore */ }
      try { vp.addEventListener?.('scroll', onScroll, { passive: true }); } catch { /* ignore */ }
      const navScope = entry.root ?? vp.parentElement ?? null;
      try { navScope?.addEventListener?.('pointerdown', onRootNavInteract, { passive: true, capture: true }); } catch { /* ignore */ }
      try { navScope?.addEventListener?.('click', onRootNavInteract, { passive: true, capture: true }); } catch { /* ignore */ }

      entry.onScroll = onScroll;
      entry.cleanup = () => {
        try { vp.removeEventListener?.('wheel', onUserWheelOrTouch); } catch { /* ignore */ }
        try { vp.removeEventListener?.('touchstart', onUserWheelOrTouch); } catch { /* ignore */ }
        try { vp.removeEventListener?.('touchmove', onUserWheelOrTouch); } catch { /* ignore */ }
        try { vp.removeEventListener?.('pointerdown', onPointerDown); } catch { /* ignore */ }
        try { globalThis.removeEventListener?.('pointerup', onPointerEnd, true); } catch { /* ignore */ }
        try { globalThis.removeEventListener?.('pointercancel', onPointerEnd, true); } catch { /* ignore */ }
        try { document.removeEventListener?.('keydown', onKeyDown, true); } catch { /* ignore */ }
        try { vp.removeEventListener?.('scroll', onScroll); } catch { /* ignore */ }
        try { navScope?.removeEventListener?.('pointerdown', onRootNavInteract, true); } catch { /* ignore */ }
        try { navScope?.removeEventListener?.('click', onRootNavInteract, true); } catch { /* ignore */ }

        if (hadOwnScrollTo) vp.scrollTo = origScrollTo;
        else delete vp.scrollTo;
        if (hadOwnScroll) vp.scroll = origScroll;
        else delete vp.scroll;
        if (hadOwnScrollBy) vp.scrollBy = origScrollBy;
        else delete vp.scrollBy;

        try {
          const finalTop = rawGet();
          if (protoDesc) {
            delete vp.scrollTop;
          } else if (ownDesc) {
            Object.defineProperty(vp, 'scrollTop', { ...ownDesc, value: finalTop });
          }
        } catch { /* ignore */ }
      };

      viewports.set(vp, entry);
      return entry;
    }

    function scanViewports() {
      try {
        for (const [vp, entry] of [...viewports]) {
          if (vp.isConnected === false) {
            entry.cleanup?.();
            viewports.delete(vp);
          }
        }
        if (typeof document?.querySelectorAll !== 'function') return [];
        const roots = [...document.querySelectorAll(VIEWPORT_ROOT_SELECTOR)];
        const out = [];
        for (const root of roots) {
          const vp = root.querySelector?.('[data-testid="autoscroll-viewport"]');
          if (!vp) continue;
          const entry = instrumentViewport(vp, root);
          if (entry) out.push(entry);
        }
        return out;
      } catch {
        return [];
      }
    }

    function setPingText(text) {
      if (typeof text === 'string' && text.trim()) currentPingText = text.trim();
    }

    function noteLocalSend(cascadeId) {
      if (!cascadeId) return;
      localSends.set(cascadeId, nowFn() + LOCAL_SEND_BYPASS_MS);
      clearGuard(cascadeId);
    }

    function beginMutation({ cascadeId, kind = 'ping', pingText, untilMs, fromState = false } = {}) {
      if (!cascadeId) return null;
      if (pingText) setPingText(pingText);
      const now = nowFn();
      if (isRecentLocalSend(cascadeId, now)) return null;
      scanViewports();

      const deadline = Number.isFinite(untilMs) && untilMs > now ? untilMs : (now + 45000);
      const existing = guards.get(cascadeId);
      if (existing && now <= existing.untilMs) {
        if (existing.settleTimer) {
          clearTimeout(existing.settleTimer);
          existing.settleTimer = null;
        }
        existing.settlingUntil = 0;
        existing.kind = kind || existing.kind;
        existing.untilMs = Math.max(existing.untilMs, deadline);
        if (fromState) existing.fromState = true;
        return existing;
      }
      if (existing) clearGuard(cascadeId);

      const entry = findEntryForCascade(cascadeId);
      let guard;
      if (entry) {
        const latestTurn = entry.vp.querySelector?.('[data-turn-content="latest"]') ?? null;
        const alreadyInDom = isPingTurnNode(latestTurn, currentPingText);
        let lockedScrollTop;
        let preMutationMaxScrollTop;
        let wasFollowing;
        if (!alreadyInDom) {
          const controls = findAutoScrollControls(entry.vp);
          lockedScrollTop = entry.rawGet();
          preMutationMaxScrollTop = Math.max(0, (Number(entry.vp.scrollHeight) || 0) - (Number(entry.vp.clientHeight) || 0));
          wasFollowing = measureViewportFollowing(entry.vp, controls, entry.rawGet);
          entry.steadyScrollTop = lockedScrollTop;
          entry.steadyMaxScrollTop = preMutationMaxScrollTop;
          entry.steadyFollowing = wasFollowing;
        } else {
          lockedScrollTop = entry.steadyScrollTop;
          preMutationMaxScrollTop = entry.steadyMaxScrollTop;
          wasFollowing = entry.steadyFollowing;
        }
        guard = {
          cascadeId,
          kind,
          untilMs: deadline,
          settlingUntil: 0,
          settleTimer: null,
          wasFollowing,
          lockedScrollTop,
          preMutationMaxScrollTop,
          captured: true,
          mountedMidPing: false,
          autonomous: false,
          fromState: Boolean(fromState),
        };
      } else {
        guard = {
          cascadeId,
          kind,
          untilMs: deadline,
          settlingUntil: 0,
          settleTimer: null,
          wasFollowing: false,
          lockedScrollTop: 0,
          preMutationMaxScrollTop: 0,
          captured: false,
          mountedMidPing: false,
          autonomous: false,
          fromState: Boolean(fromState),
        };
      }
      guards.set(cascadeId, guard);
      return guard;
    }

    function syncMutations(list, statePingText) {
      if (statePingText) setPingText(statePingText);
      if (!Array.isArray(list)) return;
      const seen = new Set();
      for (const item of list) {
        if (!item?.cascadeId) continue;
        seen.add(item.cascadeId);
        beginMutation({
          cascadeId: item.cascadeId,
          kind: item.kind === 'compact' ? 'compact' : 'ping',
          untilMs: item.untilMs,
          fromState: true,
        });
      }
      for (const [id, guard] of [...guards]) {
        if (guard.fromState && !seen.has(id) && guard.settlingUntil === 0) {
          endMutation({ cascadeId: id });
        }
      }
    }

    function dispose() {
      for (const [id] of [...guards]) clearGuard(id);
      localSends.clear();
      for (const [, entry] of [...viewports]) {
        try { entry.cleanup?.(); } catch { /* ignore */ }
      }
      viewports.clear();
    }

    return {
      beginMutation,
      endMutation,
      syncMutations,
      noteLocalSend,
      setPingText,
      scanViewports,
      instrumentViewport,
      getGuard: (cascadeId) => guards.get(cascadeId) ?? null,
      dispose,
    };
  }

  const scrollGuard = createScrollGuard();

  /** Bodies may arrive as a string, a typed array or an ArrayBuffer; all three are decodable. */
  function bodyToText(body) {
    try {
      if (typeof body === 'string') return body;
      if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body));
      if (ArrayBuffer.isView(body)) return new TextDecoder().decode(body);
    } catch { /* fall through */ }
    return null;
  }

  function captureFromText(text, cascadeIdHint) {
    const stats = globalThis.__emberFetchStats;
    if (typeof text !== 'string' || text.length > 2000000) { if (stats) stats.skipped = 'size'; return; }
    let body;
    try { body = JSON.parse(text); } catch { if (stats) stats.skipped = 'json'; return; }
    if (!body || typeof body !== 'object') { if (stats) stats.skipped = 'shape'; return; }
    const cascadeId = body.cascadeId || cascadeIdHint || null;
    if (!cascadeId) { if (stats) stats.skipped = 'no-cascade'; return; }
    scrollGuard.noteLocalSend(cascadeId);
    const items = Array.isArray(body.items) ? body.items : [];
    if (items.some((item) => item && item.item && item.item.slashCommand)) { if (stats) stats.skipped = 'slash'; return; }
    const template = {};
    for (const key of ['cascadeConfig', 'metadata', 'clientType']) {
      if (body[key] !== undefined) template[key] = body[key];
    }
    if (!template.cascadeConfig) { if (stats) stats.skipped = 'no-config'; return; }
    if (stats) { stats.captured += 1; stats.skipped = null; }
    setTimeout(() => {
      try { bridge('template', { cascadeId, template }); } catch { /* ignore */ }
    }, 0);
  }

  /**
   * Capture the renderer's *real* SendUserCascadeMessage body.
   *
   * Replaying that exact body (minus `items`) is what makes a ping byte-identical to a user turn:
   * same system prompt, same tools, same thinking tier. The wrapper is passive — it clones nothing,
   * parses only that one URL, reports on a 0 ms timer, and never touches the promise chain.
   */
  function captureRequestTemplate(init) {
    try {
      const stats = globalThis.__emberFetchStats;
      if (stats) { stats.sends += 1; stats.lastBody = typeof init?.body; }
      const text = bodyToText(init && init.body);
      if (text !== null) { captureFromText(text, null); return; }
      if (stats) stats.skipped = init && init.body ? typeof init.body : 'no-body';
    } catch { /* ignore */ }
  }

  let quotaStore;
  let quotaSignature;
  let quotaReportAt = 0;

  function reportQuotaGroups(raw, observedAt) {
    if (!Array.isArray(raw) || !raw.length) return;
    const hasNumericBuckets = raw.some((group) => Array.isArray(group?.buckets)
      && group.buckets.some((bucket) => {
        if (!bucket || bucket.disabled) return false;
        if (bucket.remainingFraction !== undefined && bucket.remainingFraction !== null && Number.isFinite(Number(bucket.remainingFraction))) return true;
        return Boolean((bucket.resetTime || Number.isFinite(Number(bucket.resetTimeMs)))
          && (bucket.window === '5h' || bucket.window === 'weekly' || /5h|weekly|week|7d/i.test(String(bucket.bucketId ?? ''))));
      }));
    if (!hasNumericBuckets) return;
    const groups = raw.slice(0, 16).map((group) => ({
      displayName: group?.displayName,
      buckets: Array.isArray(group?.buckets) ? group.buckets.slice(0, 16).map((bucket) => ({
        bucketId: bucket?.bucketId, window: bucket?.window, disabled: bucket?.disabled === true,
        remainingFraction: bucket?.remainingFraction, resetTimeMs: bucket?.resetTimeMs, resetTime: bucket?.resetTime,
      })) : [],
    }));
    const signature = JSON.stringify([observedAt, groups]);
    const now = Date.now();
    if (signature === quotaSignature && now - quotaReportAt < 30000) return;
    if (bridge('quota-groups', { groups, observedAt })) {
      quotaSignature = signature;
      quotaReportAt = now;
    }
  }

  function readPageQuotaGroups() {
    try {
      if (!quotaStore) {
        const root = document.getElementById('root');
        if (!root) return;
        const stack = Object.keys(root).filter((key) => /^__react(?:Container|Fiber)\$/.test(key))
          .map((key) => root[key]?.stateNode?.current ?? root[key]);
        const seen = new Set();
        while (stack.length && seen.size < 2048) {
          const fiber = stack.pop();
          if (!fiber || seen.has(fiber)) continue;
          seen.add(fiber);
          const store = fiber.memoizedProps?.value?.store ?? fiber.memoizedProps?.store;
          if (typeof store?.getState === 'function' && store.getState()?.modelQuotaApi) {
            quotaStore = store;
            break;
          }
          stack.push(fiber.return, fiber.sibling, fiber.child);
        }
      }
      const query = quotaStore?.getState()?.modelQuotaApi?.queries?.all;
      // Never re-label cached data from an older request as a new account observation.
      if (query?.status !== 'pending') reportQuotaGroups(query?.data?.groups, query?.startedTimeStamp ?? query?.fulfilledTimeStamp);
    } catch { /* host internals may not be available */ }
  }

  function watchFetch() {
    const original = globalThis.fetch;
    if (typeof original !== 'function') return;
    let active = true;
    const patched = function patchedFetch(input, init) {
      let quotaRequestAt = null;
      if (active) {
        try {
          const url = typeof input === 'string' ? input : (input?.url ?? '');
          if (url.includes('RetrieveUserQuotaSummary')) quotaRequestAt = Date.now();
          if (url.includes('SendUserCascadeMessage')) {
            captureRequestTemplate(init);
            if (init?.body === undefined && typeof input?.clone === 'function') {
              input.clone().text().then((text) => { if (active) captureFromText(text, null); }).catch(() => {});
            }
          }
        } catch { /* never break the host's fetch */ }
      }
      const promise = original.apply(this, arguments);
      if (quotaRequestAt !== null) {
        promise.then(async (response) => {
          if (!response.ok || !active) return;
          const data = await response.clone().json();
          if (active) reportQuotaGroups(data?.response?.groups ?? data?.data?.groups ?? data?.groups, quotaRequestAt);
        }).catch(() => {});
      }
      return promise;
    };
    globalThis.fetch = patched;
    globalThis.__emberFetchHooked = true;
    return () => {
      active = false;
      if (globalThis.fetch === patched) globalThis.fetch = original;
    };
  }

  const capsule = {
    version: VERSION,
    host: null,
    shadow: null,
    state: null,
    open: false,
    min: false,
    view: 'main',
    localUiTouched: null,
    pendingUi: null,
    lastRemoteUi: null,

    boot(initial) {
      try {
        scrollGuard.scanViewports();
        this.mount();
        if (initial) this.apply({ type: 'state', state: initial });
        this.requestState();
        this.startTicker();
        this.watchFocus();
        this.restoreFetch = watchFetch();
        readPageQuotaGroups();
        this.quotaTicker = setInterval(readPageQuotaGroups, 5000);
      } catch { /* never break the host page */ }
    },

    /** The sidecar pushes every ~3 s; the countdown ticks locally in between. */
    startTicker() {
      if (this.ticker) return;
      this.ticker = setInterval(() => { try { this.tickLocal(); } catch { /* ignore */ } }, 1000);
    },

    tickLocal() {
      const v = this.state && this.state.view;
      if (!v || !this.refs) return;
      if (Number.isFinite(v.remainingMs) && v.warming) {
        v.remainingMs = Math.max(0, v.remainingMs - 1000);
        v.remainingText = countdown(v.remainingMs);
        const mins = v.effectiveWarmMinutes ?? this.state.config.targetWarmMinutes;
        v.warmText = `${v.remainingText} / ${mins}分${v.customWarmMinutes != null ? '·自定' : ''}`;
        if (this.refs.mRemaining) this.refs.mRemaining.textContent = v.remainingText;
      }
      // Only the countdown ticks locally — the big number is owned by the view model and must stay
      // short (`99% 命中`), never re-expanded into the old long sentence.
      if (v.warming && v.physicallyHot && Number.isFinite(v.nextPingMs)) {
        v.nextPingMs = Math.max(0, v.nextPingMs - 1000);
        v.nextPingText = countdown(v.nextPingMs);
        v.cacheSub = v.nextPingMs > 0 ? `${v.nextPingText} 后续命` : '';
        if (this.refs.sCache) this.refs.sCache.textContent = v.cacheSub;
      }
      if (!v.warming && v.physicallyHot && Number.isFinite(v.warmthMs)) {
        v.warmthMs = Math.max(0, v.warmthMs - 1000);
        v.warmthWarm = v.warmthMs > 0;
        v.warmthText = countdown(v.warmthMs);
        if (v.warmthWarm) {
          v.cacheSub = `${v.warmthText} 后过期`;
          if (this.refs.sCache) this.refs.sCache.textContent = v.cacheSub;
        } else if (v.cacheText !== '已冷却') {
          v.cacheText = '已冷却';
          if (this.refs.mCache) this.refs.mCache.textContent = v.cacheText;
          if (this.refs.sCache) this.refs.sCache.textContent = '';
        }
      }
    },

    /**
     * Follow the *focused pane*, not the URL.
     *
     * In a split view the pathname contains both conversation ids (`/c/<left>+<right>`) and never
     * changes when the user moves between panes — reading it was the bug. Focus is tracked with
     * `focusin` + `pointerdown` (capture, passive) for instant reaction, with the history API and a
     * 350 ms poll as safety nets.
     */
    watchFocus() {
      if (this.locWatch) return;
      let last = null;
      let booted = false;
      const knownSideIds = new Set();

      const announce = (id, { sticky = false, manual = false } = {}) => {
        const panes = detectPanes();
        this.localPanes = panes;
        this.lastPaneId = id;
        if (manual) this.manualPaneId = id;
        if (sticky || manual) {
          // A deliberate click wins for a moment, so the 350 ms poll cannot undo it while the app is
          // still updating its own focus marker.
          this.paneStick = { id, at: Date.now() };
          this.pendingView = id;
        }
        const signature = `${id}|${panes.map((pane) => `${pane.cascadeId}:${pane.kind}:${pane.title}`).join(',')}`;
        if (signature === last) return;
        last = signature;
        bridge('view', {
          cascadeId: id,
          panes: panes.map((pane) => ({ cascadeId: pane.cascadeId, title: pane.title, kind: pane.kind })),
        });
        try { this.paint(); } catch { /* ignore */ }
      };

      this.selectPane = (id) => {
        if (!id) return;
        announce(id, { sticky: true, manual: true });
      };

      const fire = () => {
        scrollGuard.scanViewports();
        const panes = detectPanes();
        this.localPanes = panes;
        let newlyOpenedSide = null;
        for (const pane of panes) {
          if (pane.kind !== 'side_question') continue;
          if (!knownSideIds.has(pane.cascadeId)) {
            knownSideIds.add(pane.cascadeId);
            if (booted) newlyOpenedSide = pane;
          }
        }
        for (const id of [...knownSideIds]) {
          if (!panes.some((pane) => pane.cascadeId === id)) knownSideIds.delete(id);
        }
        booted = true;

        if (newlyOpenedSide) {
          this.manualPaneId = null;
          announce(newlyOpenedSide.cascadeId, { sticky: true });
          return;
        }

        if (this.manualPaneId) {
          if (panes.some((pane) => pane.cascadeId === this.manualPaneId)) {
            announce(this.manualPaneId);
            return;
          }
          this.manualPaneId = null;
        }

        const stick = this.paneStick;
        if (stick && panes.some((pane) => pane.cascadeId === stick.id)) {
          // A deliberate click keeps the view until the app's own focus marker agrees (or 2.5 s pass).
          const markerSays = focusedPaneOf(panes, this.lastPaneId)?.cascadeId;
          if (markerSays === stick.id || Date.now() - stick.at < 2500) {
            announce(stick.id);
            return;
          }
          this.paneStick = null;
        }
        const focused = focusedPaneOf(panes, this.lastPaneId);
        const id = focused?.cascadeId ?? windowCascadeId();
        if (id) announce(id);
      };

      const fromHost = (event) => {
        try {
          const path = typeof event?.composedPath === 'function' ? event.composedPath() : [];
          return Boolean(this.host) && (path.includes(this.host) || this.host.contains(event?.target));
        } catch { return false; }
      };
      const onFocus = (event) => {
        if (fromHost(event)) return;
        // Fast path: the pane the event landed in, read from the tree. This is what makes a click in
        // the right pane or `/btw` side question switch the view immediately.
        const id = paneIdFromEvent(event);
        if (id) {
          this.manualPaneId = null;
          announce(id, { sticky: true });
          return;
        }
        fire();
      };

      try { document.addEventListener('focusin', onFocus, { capture: true, passive: true }); } catch { /* ignore */ }
      try { document.addEventListener('pointerdown', onFocus, { capture: true, passive: true }); } catch { /* ignore */ }
      try {
        for (const name of ['pushState', 'replaceState']) {
          const original = globalThis.history?.[name];
          if (typeof original !== 'function') continue;
          globalThis.history[name] = function patched(...args) {
            const result = original.apply(this, args);
            try { setTimeout(fire, 0); } catch { /* ignore */ }
            return result;
          };
        }
      } catch { /* ignore */ }
      try { globalThis.addEventListener('popstate', fire); } catch { /* ignore */ }
      this.locWatch = setInterval(fire, 350);
      fire();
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
      cap.setAttribute('aria-label', 'Ember');
      const dot = el('span', 'dot t-off');
      const text = el('span', 'text', '—');
      const badge = el('span', 'badge', '');
      badge.hidden = true;
      cap.append(dot, text, badge);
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
        wrap, cap, shadow, dot, text, badge, panel,
        title: shadow.querySelector('[data-f="title"]'),
        sub: shadow.querySelector('[data-f="sub"]'),
        notice: shadow.querySelector('[data-f="notice"]'),
        mContext: shadow.querySelector('[data-f="m-context"]'),
        sContext: shadow.querySelector('[data-f="s-context"]'),
        mCache: shadow.querySelector('[data-f="m-cache"]'),
        sCache: shadow.querySelector('[data-f="s-cache"]'),
        mRemaining: shadow.querySelector('[data-f="m-remaining"]'),
        sRemaining: shadow.querySelector('[data-f="s-remaining"]'),
        bar: shadow.querySelector('[data-f="bar"]'),
        winWarm: shadow.querySelector('[data-f="win-warm"]'),
        winWarmLbl: shadow.querySelector('[data-f="win-warm-lbl"]'),
        winPresets: shadow.querySelectorAll('[data-win-preset]'),
        winInput: shadow.querySelector('[data-win-cfg="customWarmMinutes"]'),
        winRow: shadow.querySelector('[data-f="win-row"]'),
        actions: shadow.querySelector('[data-f="actions"]'),
        pool: shadow.querySelector('[data-f="pool"]'),
        poolTitle: shadow.querySelector('[data-f="pool-title"]'),
        poolHint: shadow.querySelector('[data-f="pool-hint"]'),
        panes: shadow.querySelector('[data-f="panes"]'),
        arm: shadow.querySelector('[data-f="arm"]'),
        upd: shadow.querySelector('[data-f="upd"]'),
        updMsg: shadow.querySelector('[data-f="upd-msg"]'),
        updGo: shadow.querySelector('[data-f="upd-go"]'),
        updCheck: shadow.querySelector('[data-f="upd-check"]'),
        ver: shadow.querySelector('[data-f="ver"]'),
        audit: shadow.querySelector('[data-f="audit"]'),
        inputs: shadow.querySelectorAll('[data-cfg]'),
        presets: shadow.querySelectorAll('[data-preset]'),
      };

      this.localUiTouched = { open: false, pos: false, view: false };
      this.pendingUi = {};
      this.lastRemoteUi = null;
      this.min = read(LS.min, false) === true;
      this.open = read(LS.open, false) === true;
      this.view = read(LS.view, 'main') === 'settings' ? 'settings' : 'main';
      wrap.classList.toggle('min', this.min);
      panel.hidden = !this.open;
      this.renderView();

      this.restorePosition();
      this.wire();
      this.paint();
    },

    restorePosition() {
      this.pos = read(LS.pos, null);
      this.clampHost();
      if (this.open) this.layoutPanel();
    },

    applyAnchor(anchor) {
      if (!this.host || !anchor) return;
      if (anchor.h === 'right') {
        this.host.style.right = `${anchor.x}px`;
        this.host.style.left = 'auto';
      } else {
        this.host.style.left = `${anchor.x}px`;
        this.host.style.right = 'auto';
      }
      if (anchor.v === 'bottom') {
        this.host.style.bottom = `${anchor.y}px`;
        this.host.style.top = 'auto';
      } else {
        this.host.style.top = `${anchor.y}px`;
        this.host.style.bottom = 'auto';
      }
    },

    clampHost() {
      if (!this.host || this.host.hidden) return;
      const vw = Math.max(1, globalThis.innerWidth || 1280);
      const vh = Math.max(1, globalThis.innerHeight || 720);
      const rect = this.host.getBoundingClientRect();
      const pillSize = { width: rect.width || 120, height: rect.height || 32 };
      if (this.pos) {
        const norm = normalizeAnchor(this.pos, pillSize, { width: vw, height: vh });
        if (!norm) return;
        this.applyAnchor(norm.anchor);
        return;
      }
      if (rect.width > 0 && rect.height > 0
        && (rect.left < VIEW_MARGIN || rect.top < VIEW_MARGIN
          || rect.right > vw - VIEW_MARGIN || rect.bottom > vh - VIEW_MARGIN)) {
        const norm = normalizeAnchor({ left: rect.left, top: rect.top }, pillSize, { width: vw, height: vh });
        if (norm) this.applyAnchor(norm.anchor);
      }
    },

    layoutPanel() {
      if (!this.open || !this.host || this.host.hidden || !this.refs?.panel || this.refs.panel.hidden) return;
      const panel = this.refs.panel;
      const vw = Math.max(1, globalThis.innerWidth || 1280);
      const vh = Math.max(1, globalThis.innerHeight || 720);
      const pillRect = this.host.getBoundingClientRect();
      const borderY = Math.max(0, (panel.offsetHeight || 0) - (panel.clientHeight || 0));
      const intrinsicHeight = Math.max(panel.offsetHeight || 0, (panel.scrollHeight || 0) + borderY);
      const panelWidth = panel.offsetWidth || panel.getBoundingClientRect().width || 352;
      const layout = solvePopoverLayout(
        pillRect,
        { width: panelWidth, height: panel.offsetHeight || intrinsicHeight, intrinsicHeight },
        { width: vw, height: vh },
      );
      const nextMaxH = `${layout.maxHeight}px`;
      const nextLeft = `${layout.left}px`;
      const nextTop = `${layout.top}px`;
      if (panel.style.maxHeight !== nextMaxH) panel.style.maxHeight = nextMaxH;
      if (panel.style.left !== nextLeft) panel.style.left = nextLeft;
      if (panel.style.top !== nextTop) panel.style.top = nextTop;
    },

    scheduleLayout() {
      if (!this.open) return;
      if (this.layoutRaf) return;
      const raf = typeof globalThis.requestAnimationFrame === 'function'
        ? globalThis.requestAnimationFrame
        : (fn) => setTimeout(fn, 0);
      this.layoutRaf = raf(() => {
        this.layoutRaf = null;
        try { this.clampHost(); this.layoutPanel(); } catch { /* ignore */ }
      });
    },

    wire() {
      const { cap, panel, shadow } = this.refs;

      this.onResize = () => {
        try {
          this.clampHost();
          if (this.open) this.layoutPanel();
        } catch { /* ignore */ }
      };
      try { globalThis.addEventListener('resize', this.onResize, { passive: true }); } catch { /* ignore */ }
      if (typeof globalThis.ResizeObserver === 'function') {
        try {
          this.resizeObserver = new globalThis.ResizeObserver(() => {
            if (this.open) this.scheduleLayout();
            else try { this.clampHost(); } catch { /* ignore */ }
          });
          this.resizeObserver.observe(panel);
          this.resizeObserver.observe(cap);
        } catch { /* ignore */ }
      }

      const DRAG_THRESHOLD_PX = 8;
      let suppressClickUntil = 0;
      let activeDrag = null;

      const detachDragWindow = () => {
        try { globalThis.removeEventListener('pointermove', onMove, true); } catch { /* ignore */ }
        try { globalThis.removeEventListener('pointerup', onUp, true); } catch { /* ignore */ }
        try { globalThis.removeEventListener('pointercancel', onCancel, true); } catch { /* ignore */ }
      };

      const finishGesture = (cancelled) => {
        if (!activeDrag) return;
        const current = activeDrag;
        activeDrag = null;
        detachDragWindow();
        if (current.captured) {
          try { cap.releasePointerCapture?.(current.pointerId); } catch { /* ignore */ }
        }
        if (cancelled) return;
        if (!current.moved) {
          // Even if the pointer drifted 1-8 px off the pill edge before release (where native
          // `click` won't fire), complete the toggle here and deduplicate the native click.
          suppressClickUntil = Date.now() + 400;
          this.toggle();
          return;
        }
        suppressClickUntil = Date.now() + 400;
        const rect = this.host.getBoundingClientRect();
        const norm = normalizeAnchor(
          { left: rect.left, top: rect.top },
          { width: rect.width || 120, height: rect.height || 32 },
          { width: globalThis.innerWidth, height: globalThis.innerHeight },
        );
        if (norm) {
          this.pos = norm.anchor;
          this.applyAnchor(norm.anchor);
          write(LS.pos, norm.anchor);
          this.saveUi({ pos: norm.anchor });
        }
        if (this.open) this.layoutPanel();
      };

      const onMove = (event) => {
        if (!activeDrag || event.pointerId !== activeDrag.pointerId) return;
        const dx = event.clientX - activeDrag.startX;
        const dy = event.clientY - activeDrag.startY;
        if (!activeDrag.moved) {
          if (Math.hypot(dx, dy) <= DRAG_THRESHOLD_PX) return;
          activeDrag.moved = true;
          // Capture only after crossing the drag threshold so plain clicks never invoke pointer capture.
          try {
            cap.setPointerCapture?.(activeDrag.pointerId);
            activeDrag.captured = true;
          } catch { /* ignore */ }
        }
        const vw = Math.max(1, globalThis.innerWidth || 1280);
        const vh = Math.max(1, globalThis.innerHeight || 720);
        const left = Math.round(clamp(activeDrag.left + dx, VIEW_MARGIN, Math.max(VIEW_MARGIN, vw - activeDrag.width - VIEW_MARGIN)));
        const top = Math.round(clamp(activeDrag.top + dy, VIEW_MARGIN, Math.max(VIEW_MARGIN, vh - activeDrag.height - VIEW_MARGIN)));
        this.host.style.left = `${left}px`;
        this.host.style.top = `${top}px`;
        this.host.style.right = 'auto';
        this.host.style.bottom = 'auto';
        if (this.open) this.layoutPanel();
      };

      const onUp = (event) => {
        if (!activeDrag || event.pointerId !== activeDrag.pointerId) return;
        finishGesture(false);
      };

      const onCancel = (event) => {
        if (!activeDrag || event.pointerId !== activeDrag.pointerId) return;
        finishGesture(true);
      };

      const onDown = (event) => {
        if (event.button !== undefined && event.button !== 0) return;
        const rect = this.host.getBoundingClientRect();
        activeDrag = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          left: rect.left,
          top: rect.top,
          width: rect.width || 120,
          height: rect.height || 32,
          moved: false,
          captured: false,
        };
        try { globalThis.addEventListener('pointermove', onMove, true); } catch { /* ignore */ }
        try { globalThis.addEventListener('pointerup', onUp, true); } catch { /* ignore */ }
        try { globalThis.addEventListener('pointercancel', onCancel, true); } catch { /* ignore */ }
      };

      this.detachDragWindow = detachDragWindow;
      cap.addEventListener('pointerdown', onDown);
      // Native click fallback: if Electron/OS/touch/pen drops pointerup or fires pointercancel,
      // a standard click still expands or collapses the card reliably (deduplicated against onUp).
      cap.addEventListener('click', (event) => {
        if (Date.now() < suppressClickUntil) return;
        if (event.button !== undefined && event.button !== 0) return;
        this.toggle();
      });
      cap.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); this.toggle(); }
      });

      shadow.addEventListener('keydown', (event) => { if (event.key === 'Escape') this.setOpen(false); });

      shadow.addEventListener('click', (event) => {
        const target = event.target;

        if (target?.closest?.('[data-f="close"]')) { this.setOpen(false); return; }
        if (target?.closest?.('[data-f="gear"]')) { this.setView('settings'); return; }
        if (target?.closest?.('[data-f="back"]')) { this.setView('main'); return; }
        if (target?.closest?.('[data-f="arm"]')) {
          this.request(this.state?.armed ? 'off' : 'arm', {});
          return;
        }
        if (target?.closest?.('[data-f="upd-go"]')) {
          if (this.refs.updGo) { this.refs.updGo.disabled = true; this.refs.updGo.textContent = '更新中…'; }
          this.request('apply-update', {});
          return;
        }
        if (target?.closest?.('[data-f="upd-no"]')) {
          this.request('dismiss-update', { version: this.state?.update?.latestVersion ?? null });
          return;
        }
        if (target?.closest?.('[data-f="upd-check"]')) {
          if (this.refs.updCheck) { this.refs.updCheck.disabled = true; this.refs.updCheck.textContent = '检查中…'; }
          this.flash('正在检查 GitHub 最新版本…');
          this.request('check-update', {});
          return;
        }

        const stop = target?.closest?.('[data-stop]');
        if (stop) {
          this.request('pause-conversation', { cascadeId: stop.getAttribute('data-stop') });
          return;
        }

        const pane = target?.closest?.('[data-pane]');
        if (pane) {
          const id = pane.getAttribute('data-pane');
          if (!id) return;
          if (typeof this.selectPane === 'function') {
            this.selectPane(id);
          } else {
            const panes = detectPanes();
            bridge('view', {
              cascadeId: id,
              panes: panes.map((row) => ({ cascadeId: row.cascadeId, title: row.title, kind: row.kind })),
            });
          }
          return;
        }

        const action = target?.closest?.('[data-act]')?.getAttribute('data-act');
        if (action) {
          const cascadeId = this.state?.view?.cascadeId ?? null;
          this.request(action, cascadeId ? { cascadeId } : {});
          return;
        }

        const winPreset = target?.closest?.('[data-win-preset]')?.getAttribute('data-win-preset');
        if (winPreset !== null && winPreset !== undefined) {
          const cascadeId = this.state?.view?.cascadeId ?? null;
          if (!cascadeId) return;
          const minutes = Number(winPreset) > 0 ? Number(winPreset) : null;
          this.request('set-warm-minutes', { cascadeId, minutes });
          return;
        }

        if (target?.closest?.('[data-win-reset]')) {
          const cascadeId = this.state?.view?.cascadeId ?? null;
          if (cascadeId) this.request('set-warm-minutes', { cascadeId, minutes: null });
          return;
        }

        const preset = target?.closest?.('[data-preset]')?.getAttribute('data-preset');
        if (preset) this.patch({ targetWarmMinutes: Number(preset) });
      });

      shadow.addEventListener('change', (event) => {
        const target = event.target;
        if (target?.getAttribute?.('data-win-cfg') === 'customWarmMinutes') {
          const cascadeId = this.state?.view?.cascadeId ?? null;
          if (!cascadeId) return;
          const raw = String(target.value ?? '').trim();
          const minutes = raw === '' || Number(raw) <= 0 ? null : Math.round(Number(raw));
          this.request('set-warm-minutes', { cascadeId, minutes });
          return;
        }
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

    saveUi(patch) {
      if (!patch || typeof patch !== 'object') return;
      this.localUiTouched = this.localUiTouched ?? {};
      this.pendingUi = this.pendingUi ?? {};
      for (const [key, value] of Object.entries(patch)) {
        this.localUiTouched[key] = true;
        this.pendingUi[key] = value;
      }
      bridge('ui', patch);
    },

    syncRemoteUi(remote) {
      if (!remote || typeof remote !== 'object') return;
      const next = {
        open: remote.open === true,
        pos: remote.pos ?? null,
        view: remote.view === 'settings' ? 'settings' : 'main',
      };
      const prev = this.lastRemoteUi;
      const pending = this.pendingUi ?? {};
      const touched = this.localUiTouched ?? {};

      for (const key of ['open', 'pos', 'view']) {
        if (Object.prototype.hasOwnProperty.call(pending, key)) {
          if (JSON.stringify(next[key]) === JSON.stringify(pending[key])) delete pending[key];
          continue;
        }
        const changedRemotely = prev !== null && JSON.stringify(next[key]) !== JSON.stringify(prev[key]);
        const initialHydrate = prev === null && !touched[key];
        if (!initialHydrate && !changedRemotely) continue;

        if (key === 'open') {
          const hasLocalOpen = initialHydrate && read(LS.open, null) !== null;
          if ((!hasLocalOpen || next.open === true) && this.open !== next.open) {
            this.setOpen(next.open, { sync: false });
          }
        } else if (key === 'pos') {
          if (next.pos && JSON.stringify(this.pos) !== JSON.stringify(next.pos)) {
            this.pos = next.pos;
            write(LS.pos, next.pos);
            this.clampHost();
            if (this.open) this.layoutPanel();
          }
        } else if (key === 'view') {
          const hasLocalView = initialHydrate && read(LS.view, null) !== null;
          if ((!hasLocalView || next.view !== 'main') && this.view !== next.view) {
            this.setView(next.view, { sync: false });
          }
        }
      }
      this.lastRemoteUi = next;
    },

    setOpen(open, { sync = true } = {}) {
      this.open = Boolean(open);
      write(LS.open, this.open);
      if (sync) this.saveUi({ open: this.open });
      if (this.refs?.panel) this.refs.panel.hidden = !this.open;
      if (this.open) {
        this.clampHost();
        this.layoutPanel();
        this.scheduleLayout();
      }
    },

    setView(view, { sync = true } = {}) {
      this.view = view === 'settings' ? 'settings' : 'main';
      write(LS.view, this.view);
      if (sync) this.saveUi({ view: this.view });
      this.renderView();
      this.paint();
    },

    renderView() {
      const main = this.shadow?.querySelector('[data-view="main"]');
      const settings = this.shadow?.querySelector('[data-view="settings"]');
      if (main) main.hidden = this.view !== 'main';
      if (settings) settings.hidden = this.view !== 'settings';
    },

    requestState() { bridge('state', {}); },
    request(action, payload) { bridge('action', { action, ...payload }); },
    patch(patch) { bridge('config', { patch }); },

    apply(message) {
      try {
        if (!message || typeof message !== 'object') return;
        if (message.type === 'mutation' && message.cascadeId) {
          if (message.phase === 'start') {
            scrollGuard.beginMutation({
              cascadeId: message.cascadeId,
              kind: message.kind === 'compact' ? 'compact' : 'ping',
              pingText: message.pingText,
              untilMs: message.untilMs,
            });
          } else if (message.phase === 'end') {
            scrollGuard.endMutation({ cascadeId: message.cascadeId });
          }
          return;
        }
        if (message.type === 'state' && message.state) {
          this.state = message.state;
          scrollGuard.syncMutations(message.state.mutations, message.state.config?.pingText);
          this.syncRemoteUi(message.state.ui);
          if (this.host) this.host.dataset.theme = detectTheme();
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
      const r = this.refs;
      const show = s.config?.showCapsule !== false;
      this.host.hidden = !show;
      if (!show) return;

      const tone = s.capsule?.tone ?? 'off';
      this.host.setAttribute('data-status', s.status ?? '');
      this.host.setAttribute('data-tone', tone);
      r.dot.className = `dot t-${tone}`;
      r.text.textContent = s.capsule?.text ?? '—';
      const badge = s.capsule?.badge ?? null;
      r.badge.textContent = badge ?? '';
      r.badge.hidden = !badge;

      if (r.arm) {
        r.arm.textContent = s.armed ? '保活开启' : '保活已关';
        r.arm.classList.toggle('on', Boolean(s.armed));
      }
      const upd = s.update;
      if (r.upd) {
        const showUpd = Boolean(upd?.hasUpdate && upd?.latestVersion);
        r.upd.hidden = !showUpd;
        if (showUpd && r.updMsg) {
          r.updMsg.textContent = `发现新版本 v${upd.latestVersion}`;
          r.updMsg.title = upd.notes
            ? `当前 v${upd.currentVersion ?? VERSION} → v${upd.latestVersion}\n${upd.notes}`
            : `当前 v${upd.currentVersion ?? VERSION} → v${upd.latestVersion}`;
        }
        if (r.updGo) {
          r.updGo.disabled = upd?.status === 'updating';
          r.updGo.textContent = upd?.status === 'updating' ? '更新中…' : '立即更新';
        }
      }
      if (r.updCheck) {
        r.updCheck.disabled = false;
        r.updCheck.textContent = upd?.hasUpdate ? '立即更新' : '检查更新';
        r.updCheck.setAttribute('data-f', upd?.hasUpdate ? 'upd-go' : 'upd-check');
      }
      if (r.ver) {
        const cur = upd?.currentVersion ?? s.pluginVersion ?? VERSION;
        const suffix = upd?.hasUpdate
          ? ` · 有新版 v${upd.latestVersion}`
          : upd?.status === 'error' && upd?.error
            ? ` · 检查失败`
            : upd?.checkedAt
              ? ' · 已是最新'
              : '';
        r.ver.textContent = `版本 v${cur}${suffix}`;
        if (upd?.error) r.ver.title = upd.error;
      }

      const v = s.view;
      if (r.title) r.title.textContent = v?.title ?? '暂无会话';
      if (r.sub) r.sub.textContent = v ? v.modelText : '未接入任何对话';
      if (r.notice) {
        r.notice.textContent = v?.notice?.text ?? '';
        r.notice.hidden = !v?.notice;
      }

      if (r.panes) {
        // Prefer the sidecar's view model (it has each pane's K and status); fall back to what this
        // page can see itself, so the bar appears even before the first round-trip.
        const remote = Array.isArray(s.panes) ? s.panes : [];
        const localPanes = this.localPanes ?? [];
        const local = localPanes.map((pane, index) => remote.find((row) => row.cascadeId === pane.cascadeId) ?? {
          cascadeId: pane.cascadeId,
          title: pane.title,
          kind: pane.kind,
          side: sideLabel(index, localPanes.length, pane, localPanes),
          contextText: '—',
          focused: pane.cascadeId === s.viewCascadeId,
          statusText: '',
        });
        const list = remote.length >= 2 ? remote : (local.length >= 2 ? local : []);
        // Until the sidecar echoes the new view back, highlight the pane the user just clicked.
        const activeId = this.pendingView ?? s.viewCascadeId;
        if (this.pendingView && s.viewCascadeId === this.pendingView) this.pendingView = null;
        const marked = list.map((pane) => ({ ...pane, focused: pane.cascadeId === activeId }));
        r.panes.hidden = marked.length < 2;
        const signature = JSON.stringify(marked.map((pane) => [pane.cascadeId, pane.focused, pane.contextText, pane.statusText]));
        if (r.panes.hidden) {
          r.panes.replaceChildren();
          this.panesSignature = null;
        } else if (signature !== this.panesSignature) {
          this.panesSignature = signature;
          r.panes.replaceChildren();
          for (const pane of marked) {
            const tab = el('button', `pane${pane.focused ? ' on' : ''}`, `${pane.side} · ${pane.contextText}`);
            tab.setAttribute('data-pane', pane.cascadeId);
            tab.title = `${pane.title} · ${pane.statusText}`;
            if (pane.focused) tab.insertAdjacentHTML('beforeend', '<span class="dotmark"></span>');
            r.panes.append(tab);
          }
        }
      }
      if (r.mContext) r.mContext.textContent = v?.contextText ?? '—';
      if (r.sContext) r.sContext.textContent = v?.contextLabel ?? '';
      if (r.mCache) {
        r.mCache.textContent = v?.cacheText ?? '—';
        r.mCache.className = `v ${v?.cacheTone === 'hot' ? 'hot' : 'cold'}`;
      }
      if (r.sCache) r.sCache.textContent = v?.cacheSub ?? '';
      if (r.mRemaining) r.mRemaining.textContent = v ? (v.warming ? v.remainingText : (v.remainingValue ?? '免保')) : '—';
      if (r.sRemaining) r.sRemaining.textContent = v?.warmText ?? '';
      if (r.bar) r.bar.style.width = `${Math.round((v?.progress ?? 0) * 100)}%`;
      if (r.winWarm) r.winWarm.hidden = !v?.cascadeId;
      if (r.winWarmLbl && v) {
        const defMin = s.config?.targetWarmMinutes ?? 45;
        r.winWarmLbl.textContent = v.customWarmMinutes != null
          ? `本窗保活时长 · 独立 ${v.customWarmMinutes}分`
          : `本窗保活时长 · 跟随默认 (${defMin}分)`;
      }
      r.winPresets?.forEach((button) => {
        const val = Number(button.getAttribute('data-win-preset'));
        const active = v?.customWarmMinutes == null ? val === 0 : val === Number(v.customWarmMinutes);
        button.classList.toggle('on', active);
      });
      if (r.winRow) r.winRow.hidden = !v?.cascadeId;
      if (r.winInput && this.shadow?.activeElement !== r.winInput) {
        r.winInput.value = v?.customWarmMinutes != null ? String(v.customWarmMinutes) : '';
        r.winInput.placeholder = String(s.config?.targetWarmMinutes ?? 45);
      }

      // Contextual actions: at most two, only what is useful right now.
      if (r.actions) {
        const signature = JSON.stringify([v?.cascadeId, v?.warming, v?.paused, s.status, v?.contextTokens, v?.canHotCompact]);
        if (signature !== this.actionsSignature) {
          this.actionsSignature = signature;
          r.actions.replaceChildren();
          const add = (label, act, cls) => {
            const button = el('button', `act${cls ? ` ${cls}` : ''}`, label);
            button.setAttribute('data-act', act);
            r.actions.append(button);
          };
          if (!v) {
            // nothing to act on
          } else if (s.status === 'TRIPPED') {
            add('⚡ 解除暂停恢复保活', 'clear-trip');
          } else if (v.paused) {
            add('恢复此会话保活', 'resume-conversation');
          } else if (v.warming) {
            if (v.canHotCompact) add('立即趁热压缩休眠', 'compact-now');
            else add('立即休眠存断点', 'hibernate');
            add('暂停此会话', 'pause-conversation', 'danger');
          } else if ((v.contextTokens ?? 0) > 20000) {
            add('强制保活此会话', 'warm-conversation');
          }
        }
      }

      if (r.poolTitle) {
        const limit = s.poolLimit ?? 0;
        const count = s.pool?.length ?? 0;
        r.poolTitle.textContent = limit > 0 ? `正在保活的会话 (${count}/${limit})` : `正在保活的会话 (${count})`;
      }
      if (r.poolHint) {
        const limit = s.config?.maxConcurrentSessions ?? 0;
        r.poolHint.textContent = limit > 0 ? `最多同时守护 ${limit} 个` : '0 = 不限，默认全部守护';
      }
      if (r.pool) {
        const signature = JSON.stringify(s.pool ?? []);
        if (signature !== this.poolSignature) {
          this.poolSignature = signature;
          r.pool.replaceChildren();
          if (!(s.pool ?? []).length) {
            r.pool.append(el('div', 'empty', '暂无后台保活会话'));
          } else {
            for (const item of s.pool) {
              const row = el('div', 'row-item');
              const title = el('span', `t${item.isView ? ' here' : ''}`, `${item.isView ? '本窗 · ' : ''}${item.title}`);
              title.title = item.title;
              const number = el('span', 'n', `${item.contextText} · ${item.hibernated ? '已冬眠' : item.remainingText} · ${item.hitText}`);
              const stop = el('button', 'stop', item.hibernated ? '删除' : '停止');
              stop.setAttribute('data-stop', item.cascadeId);
              row.append(title, number, stop);
              r.pool.append(row);
            }
          }
        }
      }

      r.inputs?.forEach((input) => {
        const key = input.getAttribute('data-cfg');
        const value = s.config?.[key];
        if (value === undefined || value === null) return;
        const focused = this.shadow?.activeElement === input;
        if (input.type === 'checkbox') input.checked = Boolean(value);
        else if (!focused) {
          if (['warmMinTokens', 'hotCompactMinTokens', 'heavyCompactMinTokens'].includes(key)) input.value = String(Math.round(Number(value) / 1000));
          else if (key === 'costPerPingThreshold' || key === 'hitRateThreshold') input.value = String(Number((Number(value) * 100).toFixed(2)));
          else input.value = String(value);
        }
      });
      r.presets?.forEach((button) => {
        button.classList.toggle('on', Number(button.getAttribute('data-preset')) === Number(s.config?.targetWarmMinutes));
      });

      if (r.audit) {
        const signature = JSON.stringify(s.audit ?? []);
        if (signature !== this.auditSignature) {
          this.auditSignature = signature;
          r.audit.replaceChildren();
          if (!(s.audit ?? []).length) r.audit.append(el('div', 'empty', '暂无续命或压缩记录'));
          for (const event of (s.audit ?? []).slice().reverse()) {
            const row = el('div', 'e');
            row.append(el('b', '', event.label ?? ''), el('span', '', event.summary ?? ''), el('i', '', event.clock ?? ''));
            r.audit.append(row);
          }
        }
      }

      this.clampHost();
      if (this.open) this.layoutPanel();
    },

    geometry: { normalizeAnchor, solvePopoverLayout },
    dom: { detectPanes, focusedPaneOf, paneIdAt, paneIdFromEvent, sideLabel, cleanSideTitle },
    scrollGuard,
    createScrollGuard,

    dispose() {
      clearInterval(this.quotaTicker);
      this.restoreFetch?.();
      try { scrollGuard.dispose(); } catch { /* ignore */ }
      try { clearInterval(this.ticker); } catch { /* ignore */ }
      try { clearInterval(this.locWatch); } catch { /* ignore */ }
      try { if (this.onResize) globalThis.removeEventListener('resize', this.onResize); } catch { /* ignore */ }
      try { this.detachDragWindow?.(); } catch { /* ignore */ }
      try { this.resizeObserver?.disconnect(); } catch { /* ignore */ }
      try {
        if (this.layoutRaf) {
          if (typeof globalThis.cancelAnimationFrame === 'function') globalThis.cancelAnimationFrame(this.layoutRaf);
          else clearTimeout(this.layoutRaf);
        }
      } catch { /* ignore */ }
      this.ticker = null;
      this.locWatch = null;
      this.onResize = null;
      this.resizeObserver = null;
      this.layoutRaf = null;
      try { this.host?.remove(); } catch { /* ignore */ }
      this.host = null;
      this.shadow = null;
      if (globalThis.__emberCapsule === this) delete globalThis.__emberCapsule;
    },
  };

  function panelMarkup() {
    return `
      <div class="head">
        <div class="brand"><span class="brand-badge">🔥</span><span class="brand-text">Ember</span></div>
        <button class="pillbtn" data-f="arm">保活开启</button>
        <button class="icon" data-f="gear" title="设置" aria-label="设置">⚙</button>
        <button class="icon" data-f="close" title="关闭" aria-label="关闭">×</button>
      </div>

      <div data-view="main">
        <div class="upd" data-f="upd" hidden>
          <span class="upd-msg" data-f="upd-msg">发现新版本</span>
          <button class="pillbtn on" data-f="upd-go">立即更新</button>
          <button class="icon" data-f="upd-no" title="忽略此版本" aria-label="忽略此版本">×</button>
        </div>
        <div class="panes" data-f="panes" hidden></div>
        <div class="card">
          <div class="card-title" data-f="title">暂无会话</div>
          <div class="card-sub" data-f="sub">未接入任何对话</div>
          <div class="notice" data-f="notice" hidden></div>

          <div class="metrics">
            <div class="metric">
              <div class="k">当前上下文</div>
              <div class="v" data-f="m-context">—</div>
              <div class="s" data-f="s-context"></div>
            </div>
            <div class="metric">
              <div class="k">缓存状态</div>
              <div class="v" data-f="m-cache">—</div>
              <div class="s" data-f="s-cache"></div>
            </div>
            <div class="metric">
              <div class="k">保活剩余</div>
              <div class="v" data-f="m-remaining">—</div>
              <div class="s" data-f="s-remaining"></div>
            </div>
          </div>
          <div class="bar"><i data-f="bar"></i></div>
          <div class="win-warm" data-f="win-warm" hidden>
            <div class="win-warm-head"><span data-f="win-warm-lbl">本窗保活时长</span></div>
            <div class="win-presets">
              <button data-win-preset="0">默认</button><button data-win-preset="15">15分</button>
              <button data-win-preset="30">30分</button><button data-win-preset="45">45分</button>
              <button data-win-preset="60">60分</button><button data-win-preset="90">90分</button>
            </div>
          </div>
        </div>

        <div class="row" data-f="actions"></div>

        <div class="sec">
          <h5 data-f="pool-title">正在保活的会话 (0/3)</h5>
          <div class="pool" data-f="pool"></div>
        </div>
      </div>

      <div data-view="settings" hidden>
        <div class="line" style="margin-bottom:10px">
          <span class="lbl" style="font-weight:600">设置</span>
          <button class="pillbtn" data-f="back">← 返回</button>
        </div>

        <div class="line">
          <span class="lbl">默认保活时长</span>
          <span class="ctl"><input type="number" min="1" max="1440" step="1" data-cfg="targetWarmMinutes"><span class="unit">分钟</span></span>
        </div>
        <div class="presets">
          <button data-preset="15">15分</button><button data-preset="30">30分</button>
          <button data-preset="45">45分</button><button data-preset="60">60分</button>
          <button data-preset="90">90分</button>
        </div>
        <div class="line" data-f="win-row" hidden>
          <span class="lbl">本窗独立时长</span>
          <span class="ctl">
            <input type="number" min="1" max="1440" step="1" placeholder="默认" data-win-cfg="customWarmMinutes" aria-label="本窗独立保活时长">
            <span class="unit">分</span>
            <button class="pillbtn" data-win-reset>默认</button>
          </span>
        </div>

        <div class="line">
          <span class="lbl">自动起跳门槛</span>
          <span class="ctl"><input type="number" min="0" step="10" data-cfg="warmMinTokens"><span class="unit">K</span></span>
        </div>

        <div class="line">
          <span class="lbl">同时保活上限</span>
          <span class="ctl"><input type="number" min="0" max="10" step="1" data-cfg="maxConcurrentSessions"><span class="unit">个</span></span>
        </div>
        <div class="hint" data-f="pool-hint">0 = 不限，默认全部守护</div>

        <div class="line">
          <span class="lbl">到期趁热压缩</span>
          <span class="ctl">
            <input type="number" min="0" step="10" data-cfg="hotCompactMinTokens" title="压缩门槛（K）">
            <span class="unit">K</span>
            <input type="checkbox" class="sw" data-cfg="hotCompactEnabled" aria-label="到期趁热压缩">
          </span>
        </div>

        <div class="line">
          <span class="lbl">超大上下文快压</span>
          <span class="ctl">
            <input type="number" min="0" step="10" style="width:50px" data-cfg="heavyCompactMinTokens" aria-label="快压门槛（K）">
            <span class="unit">K · 静置</span>
            <input type="number" min="1" style="width:42px" data-cfg="heavyCompactIdleMinutes" aria-label="快压静置分钟">
            <span class="unit">分</span>
          </span>
        </div>
        <div class="line">
          <span class="lbl">最低额度底线</span>
          <span class="ctl">
            <input type="range" min="0" max="100" step="1" data-cfg="minQuotaPercent" aria-label="最低额度底线">
            <input type="number" min="0" max="100" step="1" data-cfg="minQuotaPercent" aria-label="最低额度底线（百分比）">
            <span class="unit">%</span>
          </span>
        </div>

        <div class="sec">
          <details>
            <summary>高级阈值</summary>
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
            <div class="line">
              <span class="lbl">自动检查更新</span>
              <span class="ctl"><input type="checkbox" class="sw" data-cfg="autoUpdateCheck" aria-label="自动检查更新"></span>
            </div>
          </details>
        </div>

        <div class="sec">
          <h5>最近续命 / 压缩记录</h5>
          <div class="audit" data-f="audit"></div>
        </div>
        <div class="line" style="margin-top:8px;margin-bottom:2px">
          <span class="lbl" data-f="ver">版本 v3.6.5</span>
          <span class="ctl"><button class="pillbtn" data-f="upd-check">检查更新</button></span>
        </div>
        <div class="note" data-f="note"></div>
      </div>
    `;
  }

  globalThis.__emberCapsule = capsule;
  capsule.boot(null);
})();
