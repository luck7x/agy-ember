/*
 * agy-ember v5.2.1 — Zero-Reflow, Zero-Blur Dual-Mode Floating Master Console.
 * Pure DOM + inline SVG inside Shadow DOM: zero CSS blur, zero <1000ms timers,
 * zero DOM subtree observers, zero response cloning, ?focused=/%2B split routing, lazy scrollGuard.
 */
(function () {
  if (globalThis.window && globalThis.window.top && globalThis.window !== globalThis.window.top) return;
  const HOST_ID = 'ember-capsule-host';
  const BINDING = '__emberHost';
  const VERSION = '5.2.1';
  const UI_STORE_KEY = 'ember.ui.v5';
  const VIEW_MARGIN = 8;
  const PANEL_GAP = 8;
  const PANEL_MIN_H = 200;
  const PANEL_MAX_H = 600;
  const DEFAULT_PING_TEXT = 'Reply OK only. Do not call any tools.';
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const SCROLL_FOLLOW_PX = 70;
  const SCROLL_SETTLE_MS = 850;
  const LOCAL_SEND_BYPASS_MS = 8000;
  const USER_SCROLL_INTENT_MS = 650;
  const NAV_ACTION_BYPASS_MS = 280;
  const VIEWPORT_ROOT_SEL = '[data-testid="conversation-view"][data-cascade-id], [data-testid="side-question-tab-conversation"][data-cascade-id]';
  const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);
  const deferMicrotask = typeof queueMicrotask === 'function' ? queueMicrotask : (fn) => Promise.resolve().then(fn);

  if (globalThis.__emberCapsule) {
    try { globalThis.__emberCapsule?.dispose?.(); } catch { /* ignore */ }
  }
  globalThis.__emberFetchStats = { sends: 0, captured: 0, skipped: null, lastBody: null };

  const CSS = `
    :host {
      --font: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      --mono: ui-monospace, "Cascadia Code", Consolas, monospace;
      --ease: cubic-bezier(0.22, 1, 0.36, 1);
      --pill-bg: rgba(22, 24, 30, 0.96); --panel: rgba(20, 22, 28, 0.98); --rail: rgba(16, 18, 23, 0.98);
      --card: rgba(255, 255, 255, 0.038); --card-h: rgba(255, 255, 255, 0.068); --input-bg: rgba(12, 14, 18, 0.88);
      --line: rgba(255, 255, 255, 0.08); --line-s: rgba(255, 255, 255, 0.14);
      --t1: #eceff4; --t2: #9aa4b4; --t3: #697385;
      --accent: #8b9cf7; --accent-bg: rgba(139, 156, 247, 0.14); --accent-bd: rgba(139, 156, 247, 0.34);
      --ember: #e0a95c; --ember-bg: rgba(224, 169, 92, 0.14); --ember-bd: rgba(224, 169, 92, 0.34);
      --sage: #4cc38a; --sage-bg: rgba(76, 195, 138, 0.13); --sage-bd: rgba(76, 195, 138, 0.30);
      --alert: #d9776c; --alert-bg: rgba(217, 119, 108, 0.13); --alert-bd: rgba(217, 119, 108, 0.34);
      --scroll: rgba(255, 255, 255, 0.16); --scroll-h: rgba(255, 255, 255, 0.28);
      --shadow: 0 20px 50px rgba(0, 0, 0, 0.56), 0 2px 10px rgba(0, 0, 0, 0.32), inset 0 1px 0 rgba(255, 255, 255, 0.06);
      --pill-shadow: 0 8px 22px rgba(0, 0, 0, 0.44), inset 0 1px 0 rgba(255, 255, 255, 0.07);
      --backdrop: rgba(8, 10, 14, 0.52);
      position: fixed; right: 16px; bottom: 18px; z-index: 999999; contain: style;
      font-family: var(--font); font-size: 12px; color: var(--t1);
    }
    :host([data-theme="light"]) {
      --pill-bg: rgba(252, 253, 255, 0.97); --panel: rgba(250, 251, 254, 0.98); --rail: rgba(243, 246, 251, 0.98);
      --card: rgba(15, 23, 42, 0.032); --card-h: rgba(15, 23, 42, 0.06); --input-bg: #ffffff;
      --line: rgba(15, 23, 42, 0.09); --line-s: rgba(15, 23, 42, 0.16);
      --t1: #161b26; --t2: #526075; --t3: #7f8ea3;
      --accent: #5468e7; --accent-bg: rgba(84, 104, 231, 0.11); --accent-bd: rgba(84, 104, 231, 0.28);
      --ember: #b9751b; --ember-bg: rgba(185, 117, 27, 0.11); --ember-bd: rgba(185, 117, 27, 0.28);
      --sage: #1c8c58; --sage-bg: rgba(28, 140, 88, 0.11); --sage-bd: rgba(28, 140, 88, 0.26);
      --alert: #c5483d; --alert-bg: rgba(197, 72, 61, 0.10); --alert-bd: rgba(197, 72, 61, 0.28);
      --scroll: rgba(15, 23, 42, 0.16); --scroll-h: rgba(15, 23, 42, 0.28);
      --shadow: 0 20px 48px rgba(15, 23, 42, 0.18), 0 2px 8px rgba(15, 23, 42, 0.08), inset 0 1px 0 rgba(255, 255, 255, 0.9);
      --pill-shadow: 0 8px 20px rgba(15, 23, 42, 0.14), inset 0 1px 0 rgba(255, 255, 255, 0.9);
      --backdrop: rgba(15, 23, 42, 0.24);
    }
    :host([hidden]), [hidden] { display: none !important; }
    * { box-sizing: border-box; min-width: 0; }
    ::-webkit-scrollbar { width: 4px; height: 4px; }
    ::-webkit-scrollbar-track { background: transparent; }
    ::-webkit-scrollbar-thumb { background: var(--scroll); border-radius: 999px; }
    ::-webkit-scrollbar-thumb:hover { background: var(--scroll-h); }
    @keyframes pulseRelay { 0%,100% { opacity: 0.55; } 50% { opacity: 1; } }
    .wrap { display: inline-flex; flex-direction: column; align-items: flex-end; max-width: 100%; }
    .cap {
      display: inline-flex; align-items: center; gap: 7px; height: 32px; padding: 0 12px 0 10px;
      border-radius: 16px; background: var(--pill-bg); border: 1px solid var(--line-s); box-shadow: var(--pill-shadow);
      color: var(--t1); font-size: 12px; font-weight: 500; font-variant-numeric: tabular-nums;
      cursor: grab; user-select: none; touch-action: none; white-space: nowrap;
      transition: transform 0.14s var(--ease), border-color 0.14s var(--ease);
    }
    .cap:hover { border-color: var(--accent-bd); transform: translateY(-1px); }
    .cap:active { cursor: grabbing; }
    .dot { width: 7px; height: 7px; border-radius: 50%; flex: none; background: var(--t3); }
    .dot.t-warm { background: var(--ember); } .dot.t-hot { background: var(--sage); }
    .dot.t-relay { background: var(--accent); animation: pulseRelay 1.4s ease-in-out infinite; }
    .dot.t-cold { background: transparent; border: 1.5px solid var(--ember); }
    .dot.t-tripped { background: var(--alert); }
    .badge { flex: none; font-size: 10px; font-weight: 600; padding: 1px 5px; border-radius: 999px; background: var(--ember-bg); border: 1px solid var(--ember-bd); color: var(--ember); }
    .cap-sep { width: 1px; height: 12px; background: var(--line-s); flex: none; margin: 0 1px; }
    .cap-anchor { font-size: 11px; font-weight: 600; color: var(--t2); }
    .cap-anchor.alert { color: var(--alert); }
    .flame { width: 12px; height: 14px; display: none; color: var(--ember); }
    .wrap.min .cap { width: 32px; padding: 0; justify-content: center; gap: 0; }
    .wrap.min .text, .wrap.min .badge, .wrap.min .cap-sep, .wrap.min .cap-anchor { display: none; }
    .wrap.min .flame { display: block; }
    .backdrop { position: fixed; inset: 0; z-index: 999997; background: var(--backdrop); }
    .panel {
      position: fixed; left: 8px; top: 8px; z-index: 999998; width: 388px; max-width: calc(100vw - 16px);
      max-height: min(78vh, 600px); display: flex; flex-direction: column; overflow: hidden;
      contain: layout style paint; border-radius: 15px; background: var(--panel);
      border: 1px solid var(--line-s); box-shadow: var(--shadow); color: var(--t1);
    }
    .panel.wide { width: 696px; max-width: calc(100vw - 24px); height: min(560px, calc(100vh - 48px)); max-height: calc(100vh - 24px); left: 50% !important; top: 50% !important; bottom: auto !important; transform: translate(-50%, -50%); }
    .hd { display: flex; align-items: center; gap: 8px; padding: 10px 12px; border-bottom: 1px solid var(--line); flex: none; }
    .hd-info { flex: 1; display: flex; flex-direction: column; gap: 2px; }
    .hd-title { font-size: 13px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .hd-sub { font-size: 10.5px; color: var(--t3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .hd-acts { display: flex; align-items: center; gap: 4px; flex: none; }
    .ibtn { width: 26px; height: 26px; border-radius: 7px; border: 1px solid transparent; background: transparent; color: var(--t2); cursor: pointer; display: inline-flex; align-items: center; justify-content: center; font-size: 12px; }
    .ibtn:hover { background: var(--card-h); color: var(--t1); border-color: var(--line); }
    .ibtn.on { background: var(--accent-bg); color: var(--accent); border-color: var(--accent-bd); }
    .pane-bar { display: flex; gap: 4px; padding: 6px 12px; border-bottom: 1px solid var(--line); flex: none; overflow-x: auto; }
    .pane-chip { flex: none; padding: 3px 8px; border-radius: 7px; font-size: 11px; cursor: pointer; border: 1px solid var(--line); background: var(--card); color: var(--t2); display: inline-flex; align-items: center; gap: 5px; }
    .pane-chip.on { background: var(--accent-bg); border-color: var(--accent-bd); color: var(--accent); font-weight: 600; }
    .body { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
    .panel.wide .body { flex-direction: row; }
    .ember-box { flex: none; padding: 10px 12px; border-bottom: 1px solid var(--line); background: var(--rail); display: flex; flex-direction: column; gap: 8px; }
    .panel.wide .ember-box { width: 248px; border-bottom: none; border-right: 1px solid var(--line); padding: 12px; overflow-y: auto; }
    .inst-top { display: flex; align-items: center; gap: 10px; }
    .gauge { width: 54px; height: 54px; flex: none; position: relative; }
    .gauge svg { width: 54px; height: 54px; transform: rotate(-90deg); }
    .gauge-val { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; font-size: 11.5px; font-weight: 700; font-variant-numeric: tabular-nums; line-height: 1.05; }
    .gauge-cap { font-size: 8.5px; font-weight: 500; color: var(--t3); margin-top: 1px; }
    .inst-meta { flex: 1; display: flex; flex-direction: column; gap: 4px; }
    .inst-row { display: flex; align-items: baseline; justify-content: space-between; gap: 6px; font-variant-numeric: tabular-nums; }
    .inst-lbl { font-size: 10.5px; color: var(--t3); }
    .inst-num { font-size: 11.5px; font-weight: 600; color: var(--t1); }
    .inst-num.hot { color: var(--sage); } .inst-num.warm { color: var(--ember); } .inst-num.cold { color: var(--t2); } .inst-num.alert { color: var(--alert); }
    .cta-row { display: flex; gap: 6px; flex-wrap: wrap; }
    .btn { flex: 1; height: 27px; padding: 0 9px; border-radius: 7px; border: 1px solid var(--line-s); background: var(--card); color: var(--t1); font-size: 11px; font-weight: 500; cursor: pointer; white-space: nowrap; display: inline-flex; align-items: center; justify-content: center; gap: 4px; }
    .btn:hover:not(:disabled) { background: var(--card-h); border-color: var(--accent-bd); }
    .btn:disabled { opacity: 0.42; cursor: not-allowed; }
    .btn.pri { background: var(--accent-bg); border-color: var(--accent-bd); color: var(--accent); font-weight: 600; }
    .btn.warn { background: var(--ember-bg); border-color: var(--ember-bd); color: var(--ember); font-weight: 600; }
    .btn.danger { background: var(--alert-bg); border-color: var(--alert-bd); color: var(--alert); font-weight: 600; }
    .btn.sm { flex: none; height: 23px; padding: 0 7px; font-size: 10.5px; }
    .notice { padding: 6px 9px; border-radius: 8px; font-size: 11px; line-height: 1.4; background: var(--ember-bg); border: 1px solid var(--ember-bd); color: var(--ember); }
    .notice.alert { background: var(--alert-bg); border-color: var(--alert-bd); color: var(--alert); cursor: pointer; }
    .notice.info { background: var(--accent-bg); border-color: var(--accent-bd); color: var(--accent); }
    .main-col { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
    .tabs { display: flex; gap: 2px; padding: 6px 10px 0; border-bottom: 1px solid var(--line); flex: none; }
    .tab { flex: 1; height: 28px; border: none; border-bottom: 2px solid transparent; background: transparent; color: var(--t2); font-size: 11.5px; font-weight: 500; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; gap: 4px; }
    .tab:hover { color: var(--t1); } .tab.on { color: var(--accent); border-bottom-color: var(--accent); font-weight: 600; }
    .tab-cnt { font-size: 10px; padding: 0 4px; border-radius: 999px; background: var(--card-h); color: var(--t2); }
    .tab.on .tab-cnt { background: var(--accent-bg); color: var(--accent); }
    .pane { flex: 1; min-height: 0; overflow-x: hidden; overflow-y: auto; padding: 10px 12px; display: flex; flex-direction: column; gap: 9px; }
    .chips { display: flex; gap: 5px; flex-wrap: wrap; align-items: center; }
    .chip { font-size: 10.5px; padding: 2px 7px; border-radius: 999px; border: 1px solid var(--line-s); background: var(--card); color: var(--t2); display: inline-flex; align-items: center; gap: 4px; }
    .chip.green { background: var(--sage-bg); border-color: var(--sage-bd); color: var(--sage); }
    .chip.blue { background: var(--accent-bg); border-color: var(--accent-bd); color: var(--accent); }
    .chip.purple { background: var(--ember-bg); border-color: var(--ember-bd); color: var(--ember); }
    .chip.alert { background: var(--alert-bg); border-color: var(--alert-bd); color: var(--alert); }
    .card { padding: 8px 10px; border-radius: 10px; border: 1px solid var(--line); background: var(--card); display: flex; flex-direction: column; gap: 5px; }
    .card-h { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
    .card-t { font-size: 11.5px; font-weight: 600; color: var(--t1); }
    .card-link { border: none; background: transparent; color: var(--accent); font-size: 10.5px; cursor: pointer; padding: 0; }
    .card-link:hover { text-decoration: underline; }
    .card-sub { font-size: 10.5px; color: var(--t3); }
    .digest-row { display: flex; gap: 6px; align-items: baseline; font-size: 11px; line-height: 1.45; color: var(--t1); word-break: break-word; }
    .digest-k { flex: none; font-size: 9.5px; font-weight: 600; padding: 1px 5px; border-radius: 5px; background: var(--card-h); color: var(--t2); }
    .digest-k.warn { background: var(--alert-bg); color: var(--alert); } .digest-k.blue { background: var(--accent-bg); color: var(--accent); } .digest-k.green { background: var(--sage-bg); color: var(--sage); }
    .bullet { font-size: 11.5px; line-height: 1.5; color: var(--t1); padding-left: 10px; position: relative; word-break: break-word; }
    .bullet::before { content: ""; position: absolute; left: 1px; top: 7px; width: 4px; height: 4px; border-radius: 50%; background: var(--t3); }
    .tomb-item { padding: 7px 9px; border-radius: 8px; border: 1px solid var(--alert-bd); background: var(--alert-bg); display: flex; flex-direction: column; gap: 3px; font-size: 11px; line-height: 1.45; }
    .tomb-old { color: var(--t3); text-decoration: line-through; } .tomb-new { color: var(--t1); font-weight: 500; } .tomb-why { color: var(--t2); font-size: 10.5px; }
    .row-item { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 6px 8px; border-radius: 8px; border: 1px solid var(--line); background: var(--card); }
    .row-main { flex: 1; display: flex; flex-direction: column; gap: 2px; }
    .row-title { font-size: 11.5px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .row-sub { font-size: 10px; color: var(--t3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .inp { flex: 1; height: 27px; padding: 0 8px; border-radius: 7px; border: 1px solid var(--line-s); background: var(--input-bg); color: var(--t1); font-size: 11.5px; }
    .inp:focus { outline: none; border-color: var(--accent); }
    .line { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 5px 0; border-bottom: 1px solid var(--line); }
    .line:last-child { border-bottom: none; }
    .lbl { font-size: 11.5px; color: var(--t2); } .ctl { display: inline-flex; align-items: center; gap: 5px; }
    input[type="number"] { width: 64px; height: 24px; padding: 0 6px; border-radius: 6px; border: 1px solid var(--line-s); background: var(--input-bg); color: var(--t1); font-size: 11.5px; font-variant-numeric: tabular-nums; }
    .sw { width: 15px; height: 15px; accent-color: var(--accent); cursor: pointer; }
    .dropdown { border: 1px solid var(--line-s); border-radius: 8px; background: var(--panel); max-height: 150px; overflow-y: auto; display: flex; flex-direction: column; gap: 2px; padding: 4px; }
    .dd-opt { text-align: left; border: none; background: transparent; color: var(--t1); padding: 5px 7px; border-radius: 6px; cursor: pointer; font-size: 11px; display: flex; justify-content: space-between; gap: 8px; }
    .dd-opt:hover { background: var(--card-h); }
    .muted { font-size: 11px; color: var(--t3); text-align: center; padding: 12px 6px; }
    .err-bar { padding: 6px 10px; font-size: 11px; background: var(--alert-bg); color: var(--alert); border-top: 1px solid var(--alert-bd); }
    .ft { display: flex; align-items: center; justify-content: space-between; padding: 6px 12px; border-top: 1px solid var(--line); font-size: 10px; color: var(--t3); flex: none; }
    .details-toggle { background: transparent; border: none; color: var(--t2); font-size: 10.5px; cursor: pointer; display: inline-flex; align-items: center; gap: 4px; padding: 2px 0; }
    .details-toggle:hover { color: var(--t1); }
    .audit-row { display: flex; gap: 6px; font-size: 10.5px; line-height: 1.4; color: var(--t2); }
    .audit-clk { color: var(--t3); font-family: var(--mono); flex: none; }
  `;

  // --- Helpers & Geometry ---
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
  const svgEl = (tag, attrs = {}) => { const n = document.createElementNS(SVG_NS, tag); for (const [k, v] of Object.entries(attrs)) if (v != null) n.setAttribute(k, String(v)); return n; };
  const readLocal = (k, fb) => { try { const r = globalThis.localStorage?.getItem(k); return r == null ? fb : JSON.parse(r); } catch { return fb; } };
  const writeLocal = (k, v) => { try { globalThis.localStorage?.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } };
  const clamp = (v, min, max) => (Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : min);
  const fmtKb = (b) => ((Number(b) || 0) / 1024).toFixed(1);
  const plainDigest = (raw, max = 92) => { const s = String(raw ?? '').replace(/^(?:[-*+]|\d+\.)\s+/, '').replace(/`?\[(?:E\d+|\d{4}-\d{2}-\d{2})\]`?\s*/gi, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[*_`~]+/g, '').replace(/\s+/g, ' ').trim(); return s.length > max ? `${s.slice(0, max - 1)}…` : s; };
  const countdown = (ms) => {
    if (!Number.isFinite(ms)) return '--:--';
    const t = Math.max(0, Math.round(ms / 1000));
    const p = (v) => String(v).padStart(2, '0');
    const h = Math.floor(t / 3600);
    return h > 0 ? `${h}:${p(Math.floor((t % 3600) / 60))}:${p(t % 60)}` : `${p(Math.floor(t / 60))}:${p(t % 60)}`;
  };

  function normalizeAnchor(saved, pillSize, viewport, margin = VIEW_MARGIN) {
    const vw = Math.max(1, Number(viewport?.width) || 1280);
    const vh = Math.max(1, Number(viewport?.height) || 720);
    const pw = Math.max(1, Number(pillSize?.width) || 120);
    const ph = Math.max(1, Number(pillSize?.height) || 32);
    let rawL; let rawT;
    if (saved && (saved.h === 'left' || saved.h === 'right') && Number.isFinite(saved.x) && (saved.v === 'top' || saved.v === 'bottom') && Number.isFinite(saved.y)) {
      rawL = saved.h === 'right' ? vw - pw - saved.x : saved.x;
      rawT = saved.v === 'bottom' ? vh - ph - saved.y : saved.y;
    } else if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.top)) {
      rawL = saved.left; rawT = saved.top;
    } else return null;
    const left = Math.round(clamp(rawL, margin, Math.max(margin, vw - pw - margin)));
    const top = Math.round(clamp(rawT, margin, Math.max(margin, vh - ph - margin)));
    const h = (left + pw / 2) >= vw / 2 ? 'right' : 'left';
    const v = (top + ph / 2) >= vh / 2 ? 'bottom' : 'top';
    return { left, top, anchor: { h, x: Math.round(Math.max(margin, h === 'right' ? vw - (left + pw) : left)), v, y: Math.round(Math.max(margin, v === 'bottom' ? vh - (top + ph) : top)) } };
  }

  function solvePopoverLayout(pillRect, panelMetrics, viewport, { margin = VIEW_MARGIN, gap = PANEL_GAP } = {}) {
    const vw = Math.max(1, Number(viewport?.width) || 1280);
    const vh = Math.max(1, Number(viewport?.height) || 720);
    const cssMaxH = Math.min(PANEL_MAX_H, Math.floor(vh * 0.72));
    const panelW = Math.max(1, Math.min(Math.max(1, vw - 2 * margin), Number(panelMetrics?.width) || 388));
    const desiredH = Math.min(cssMaxH, Math.max(1, Number(panelMetrics?.intrinsicHeight) || Number(panelMetrics?.height) || 400));
    const above = Math.floor(pillRect.top - margin - gap);
    const below = Math.floor(vh - pillRect.bottom - margin - gap);
    const placeAbove = above >= desiredH || above >= below;
    const chosen = placeAbove ? above : below;
    const maxHeight = chosen < desiredH ? (chosen >= PANEL_MIN_H ? chosen : Math.max(120, Math.min(cssMaxH, vh - 2 * margin))) : cssMaxH;
    const renderedH = Math.min(desiredH, maxHeight);
    const bottom = Math.max(margin, Math.round(vh - pillRect.top + gap));
    const top = Math.round(clamp(placeAbove ? pillRect.top - gap - renderedH : pillRect.bottom + gap, margin, Math.max(margin, vh - renderedH - margin)));
    const rawL = (pillRect.left + pillRect.width / 2) >= vw / 2 ? pillRect.right - panelW : pillRect.left;
    const left = Math.round(clamp(rawL, margin, Math.max(margin, vw - panelW - margin)));
    return { left, top, bottom, maxHeight: Math.max(120, Math.round(maxHeight)), placement: placeAbove ? 'top' : 'bottom' };
  }

  const detectTheme = () => {
    try {
      const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(getComputedStyle(document.body).backgroundColor);
      return m && (0.299 * +m[1] + 0.587 * +m[2] + 0.114 * +m[3]) / 255 > 0.6 ? 'light' : 'dark';
    } catch { return 'dark'; }
  };
  function parseUrlCascadeIds() {
    try {
      const loc = globalThis.location;
      if (!loc) return { focused: null, ids: [] };
      const search = String(loc.search || '');
      const focused = typeof URLSearchParams === 'function'
        ? (new URLSearchParams(search).get('focused')?.trim() || null)
        : (/[?&]focused=([^&#]+)/.exec(search)?.[1] ? decodeURIComponent(/[?&]focused=([^&#]+)/.exec(search)[1]).trim() : null);
      const m = /\/c\/([^/?#]+)/.exec(loc.pathname || '');
      const raw = m ? decodeURIComponent(m[1]) : '';
      const ids = raw ? raw.split('+').map((s) => s.trim()).filter((s) => /^[0-9a-fA-F-]{8,}$/.test(s)) : [];
      return { focused: focused && /^[0-9a-fA-F-]{8,}$/.test(focused) ? focused : (ids[0] ?? null), ids };
    } catch { return { focused: null, ids: [] }; }
  }
  const windowCascadeId = () => parseUrlCascadeIds().focused;
  const cleanSideTitle = (raw) => {
    const s = String(raw ?? '').replace(/\s+/g, ' ').trim().replace(/^(?:支线提问|侧边提问|Side\s+Question)\s*[：:]\s*/i, '').replace(/^支线\s*·\s*/, '').trim();
    return (!s || /^(?:支线提问|侧边提问|Side\s+Question)$/i.test(s)) ? '支线提问' : `支线 · ${s}`.slice(0, 80);
  };

  let seq = 0;
  const bridge = (method, payload) => {
    const fn = globalThis[BINDING];
    if (typeof fn !== 'function') return false;
    try { fn(JSON.stringify({ id: `c${++seq}`, method, payload: payload ?? {} })); return true; } catch { return false; }
  };

  // --- Zero-Reflow Split-Pane & `/btw` Detection (ZERO getBoundingClientRect / ZERO subtree observer) ---
  const isVis = (n) => Boolean(n && n.isConnected !== false && n.hidden !== true && n.getAttribute?.('aria-hidden') !== 'true' && n.style?.display !== 'none');
  function detectPanes() {
    try {
      const tilingEls = [...document.querySelectorAll('[data-tiling-pane]')];
      const sideEls = [...document.querySelectorAll('[data-testid="side-question-tab-conversation"][data-cascade-id], [data-testid="side-question-tab-content"] [data-cascade-id]')];
      const urlOrder = parseUrlCascadeIds().ids;
      const rows = [];
      for (const node of tilingEls) {
        const view = node.querySelector('[data-testid="conversation-view"][data-cascade-id]') ?? node.querySelector('[data-cascade-id]');
        const cascadeId = view?.getAttribute?.('data-cascade-id') ?? null;
        if (!cascadeId || !isVis(node) || !isVis(view) || rows.some((r) => r.cascadeId === cascadeId)) continue;
        const pos = urlOrder.indexOf(cascadeId);
        rows.push({ el: node, cascadeId, kind: 'tiling', title: String(node.querySelector('[data-testid="pane-title-bar"]')?.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 60), x: pos >= 0 ? pos : rows.length, unfocused: Boolean(node.querySelector('[data-pane-unfocused]')) });
      }
      for (const view of sideEls) {
        const cascadeId = view?.getAttribute?.('data-cascade-id') ?? null;
        if (!cascadeId || !isVis(view) || rows.some((r) => r.cascadeId === cascadeId) || view.closest?.('[data-tiling-pane], [data-testid="conversation-list-sidebar"]')) continue;
        const scope = view.closest?.('[data-side-panel-focus-scope]') ?? view.closest?.('[data-testid="side-question-tab-content"]') ?? view;
        if (!isVis(scope)) continue;
        const hdr = scope.querySelector?.('[data-testid="side-question-tab-header-title"]')?.textContent ?? document.querySelector?.(`[data-tab-id="side_question__${cascadeId}"]`)?.textContent ?? '';
        rows.push({ el: scope, cascadeId, kind: 'side_question', title: cleanSideTitle(hdr), x: 9999 + rows.length, unfocused: false });
      }
      if (rows.length > 1) rows.sort((a, b) => a.x - b.x);
      rows.forEach((r, i) => { r.index = i; });
      return rows;
    } catch { return []; }
  }

  function focusedPaneOf(panes, hintId = null) {
    if (!panes.length) return null;
    if (panes.length === 1) return panes[0];
    const active = document.activeElement;
    if (active && active !== document.body && active !== document.documentElement) {
      const hit = panes.find((p) => p.el?.contains?.(active));
      if (hit) return hit;
    }
    const hinted = hintId ? panes.find((p) => p.cascadeId === hintId) : null;
    const tiling = panes.filter((p) => p.kind !== 'side_question');
    if (tiling.length > 1 && tiling.filter((p) => p.unfocused).length === tiling.length - 1 && hinted?.kind !== 'side_question') {
      return tiling.find((p) => !p.unfocused) ?? hinted ?? panes[0];
    }
    return hinted ?? panes[0];
  }

  function paneIdAt(node) {
    try {
      const direct = node?.closest?.('[data-testid="side-question-tab-content"], [data-tiling-pane]');
      if (direct) {
        const v = direct.querySelector('[data-testid="conversation-view"][data-cascade-id], [data-testid="side-question-tab-conversation"][data-cascade-id]') ?? direct.querySelector('[data-cascade-id]');
        if (v && isVis(v)) return v.getAttribute?.('data-cascade-id') ?? null;
      }
      const scope = node?.closest?.('[data-side-panel-focus-scope]');
      if (scope) {
        const tabBtn = node?.closest?.('[data-tab-id]');
        if (tabBtn) return /^side_question__([^\s]+)$/.exec(tabBtn.getAttribute?.('data-tab-id') ?? '')?.[1] ?? null;
        const v = scope.querySelector('[data-testid="side-question-tab-conversation"][data-cascade-id], [data-testid="side-question-tab-content"] [data-cascade-id]');
        if (v && isVis(v)) return v.getAttribute?.('data-cascade-id') ?? null;
      }
    } catch { /* ignore */ }
    return null;
  }
  const paneIdFromEvent = (ev) => {
    try { for (const n of (typeof ev?.composedPath === 'function' ? ev.composedPath() : [])) { const id = paneIdAt(n); if (id) return id; } return paneIdAt(ev?.target); } catch { return null; }
  };
  function sideLabel(index, total, pane = null, panes = null) {
    if (pane?.kind === 'side_question') {
      const sides = Array.isArray(panes) ? panes.filter((p) => p?.kind === 'side_question') : [pane];
      return sides.length <= 1 ? '支线' : `支线${Math.max(1, sides.findIndex((p) => p?.cascadeId === pane.cascadeId) + 1)}`;
    }
    if (Array.isArray(panes) && panes.some((p) => p?.kind === 'side_question')) {
      const tiling = panes.filter((p) => p?.kind !== 'side_question');
      if (tiling.length === 1) return '主窗';
      const idx = tiling.findIndex((p) => p?.cascadeId === pane?.cascadeId);
      if (idx >= 0) return sideLabel(idx, tiling.length);
    }
    return total === 2 ? (index === 0 ? '左窗' : '右窗') : total === 3 ? (['左窗', '中窗', '右窗'][index] ?? `第 ${index + 1} 窗`) : `第 ${index + 1} 窗`;
  }

  // --- Lazy Scroll Guard (Mounted ONLY on background mutation + autonomous CLI ping fallback) ---
  function findAutoScrollControls(vp) {
    try {
      const key = vp && typeof vp === 'object' ? Object.keys(vp).find((k) => k.startsWith('__reactFiber$')) : null;
      if (!key || !vp[key]) return null;
      const stack = vp[key].child ? [vp[key].child] : [];
      for (let i = 0; stack.length && i < 80; i += 1) {
        const cur = stack.pop();
        const p = cur?.memoizedProps;
        if (p && typeof p.stopAutoScroll === 'function') return { stopAutoScroll: p.stopAutoScroll, isFollowingBottom: typeof p.isFollowingBottom === 'function' ? p.isFollowingBottom : null };
        if (cur?.sibling) stack.push(cur.sibling);
        if (cur?.child) stack.push(cur.child);
      }
      for (let anc = vp[key], d = 0; anc && d < 10; d += 1, anc = anc.return) {
        const h = anc.memoizedProps?.autoScrollRef?.current;
        if (h && typeof h.stopAutoScroll === 'function') return { stopAutoScroll: h.stopAutoScroll, isFollowingBottom: typeof h.isFollowingBottom === 'function' ? h.isFollowingBottom : null };
      }
    } catch { /* optional */ }
    return null;
  }
  const isFollowingVp = (vp, ctl, rawGet) => {
    if (typeof ctl?.isFollowingBottom === 'function') { try { return Boolean(ctl.isFollowingBottom()); } catch { /* fall through */ } }
    const top = typeof rawGet === 'function' ? rawGet() : (Number(vp?.scrollTop) || 0);
    return Math.max(0, (Number(vp?.scrollHeight) || 0) - (Number(vp?.clientHeight) || 0) - top) <= SCROLL_FOLLOW_PX;
  };
  const isPingTurn = (node, pingText) => {
    const t = String((node?.querySelector?.('[data-testid="user-message-content"]') ?? node?.querySelector?.('[data-testid="user-input-step"]'))?.textContent ?? '').trim();
    return Boolean(t) && (t === pingText || t === DEFAULT_PING_TEXT);
  };
  const parseScrollTopArg = (args, cur, rel) => {
    if (!args?.length) return null;
    if (args[0] && typeof args[0] === 'object') { const n = Number(args[0].top); return args[0].top != null && Number.isFinite(n) ? (rel ? cur + n : n) : null; }
    if (args.length >= 2) { const n = Number(args[1]); return Number.isFinite(n) ? (rel ? cur + n : n) : null; }
    return null;
  };
  const findProtoScrollTop = (vp) => {
    for (let p = vp ? Object.getPrototypeOf(vp) : null; p && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
      const d = Object.getOwnPropertyDescriptor(p, 'scrollTop');
      if (d?.get && d?.set) return d;
    }
    return null;
  };

  function createScrollGuard({ nowFn = () => Date.now() } = {}) {
    let currentPingText = DEFAULT_PING_TEXT;
    const guards = new Map();
    const localSends = new Map();
    const viewports = new Map();

    const cidOf = (vp, root) => { try { return (vp?.closest?.(VIEWPORT_ROOT_SEL) ?? root)?.getAttribute?.('data-cascade-id') ?? null; } catch { return root?.getAttribute?.('data-cascade-id') ?? null; } };
    const clearGuard = (cid) => { const g = guards.get(cid); if (g?.settleTimer) clearTimeout(g.settleTimer); guards.delete(cid); };
    const recentLocal = (cid, now = nowFn()) => { const u = localSends.get(cid); if (!u) return false; if (now >= u) { localSends.delete(cid); return false; } return true; };
    const findEntry = (cid) => { for (const [vp, e] of viewports) if (vp.isConnected !== false && cidOf(vp, e.root) === cid) return e; return null; };
    const refreshSteady = (e) => {
      if (isPingTurn(e.vp.querySelector?.('[data-turn-content="latest"]'), currentPingText)) return;
      e.steadyScrollTop = e.rawGet();
      e.steadyMaxScrollTop = Math.max(0, (Number(e.vp.scrollHeight) || 0) - (Number(e.vp.clientHeight) || 0));
      e.steadyFollowing = isFollowingVp(e.vp, findAutoScrollControls(e.vp), e.rawGet);
    };
    const finalizeGuard = (cid, exp) => {
      if (guards.get(cid) !== exp) return;
      clearGuard(cid);
      const e = findEntry(cid);
      if (!e) return;
      try {
        if (exp.captured && !exp.wasFollowing) {
          if (Math.abs(e.rawGet() - exp.lockedScrollTop) > 2) e.rawSet(exp.lockedScrollTop);
          findAutoScrollControls(e.vp)?.stopAutoScroll?.();
        }
        refreshSteady(e);
      } catch { /* ignore */ }
    };
    const endMutation = ({ cascadeId, immediate = false } = {}) => {
      const g = guards.get(cascadeId);
      if (!g) return;
      if (immediate) { clearGuard(cascadeId); return; }
      if (g.settlingUntil > 0) return;
      g.settlingUntil = nowFn() + SCROLL_SETTLE_MS;
      g.settleTimer = setTimeout(() => finalizeGuard(cascadeId, g), SCROLL_SETTLE_MS + 20);
    };

    function resolveActiveGuard(cid, e, now = nowFn()) {
      if (!cid) return null;
      if (recentLocal(cid, now)) { clearGuard(cid); return null; }
      let g = guards.get(cid) ?? null;
      if (g && (now > g.untilMs || (g.settlingUntil > 0 && now > g.settlingUntil))) { finalizeGuard(cid, g); g = null; }
      if (!g && isPingTurn(e.vp.querySelector?.('[data-turn-content="latest"]'), currentPingText)) {
        g = {
          cascadeId: cid, kind: 'ping', untilMs: now + 30000, settlingUntil: 0, settleTimer: null,
          wasFollowing: e.steadyFollowing, lockedScrollTop: e.steadyScrollTop, preMutationMaxScrollTop: e.steadyMaxScrollTop,
          captured: true, mountedMidPing: false, fromState: false,
        };
        guards.set(cid, g);
      }
      if (g && !g.captured) {
        g.lockedScrollTop = e.rawGet();
        g.preMutationMaxScrollTop = Math.max(0, (Number(e.vp.scrollHeight) || 0) - (Number(e.vp.clientHeight) || 0));
        g.wasFollowing = isFollowingVp(e.vp, findAutoScrollControls(e.vp), e.rawGet);
        g.captured = true;
        g.mountedMidPing = true;
      }
      return g;
    }

    function intercept(e, targetTop, pass, viaSetter = false) {
      const now = nowFn();
      const cid = cidOf(e.vp, e.root);
      const g = cid ? resolveActiveGuard(cid, e, now) : null;
      if (!g || targetTop === null) { pass(); if (!g) refreshSteady(e); return; }
      if (g.kind === 'compact' && g.wasFollowing) { pass(); return; }
      if (now - e.lastNavActionAt < NAV_ACTION_BYPASS_MS) {
        pass(); g.lockedScrollTop = e.rawGet(); g.wasFollowing = isFollowingVp(e.vp, findAutoScrollControls(e.vp), e.rawGet); return;
      }
      if (viaSetter && g.mountedMidPing) {
        const maxNow = Math.max(0, (Number(e.vp.scrollHeight) || 0) - (Number(e.vp.clientHeight) || 0));
        if (targetTop < maxNow - SCROLL_FOLLOW_PX) { pass(); g.lockedScrollTop = e.rawGet(); g.wasFollowing = false; g.mountedMidPing = false; return; }
      }
      if (!g.wasFollowing) {
        if (!e.restoreQueued) {
          e.restoreQueued = true;
          deferMicrotask(() => {
            e.restoreQueued = false;
            try { if (Math.abs(e.rawGet() - g.lockedScrollTop) > 1) e.rawSet(g.lockedScrollTop); findAutoScrollControls(e.vp)?.stopAutoScroll?.(); } catch { /* ignore */ }
          });
        }
        return;
      }
      const clamped = Math.max(0, Math.min(targetTop, Math.max(0, g.preMutationMaxScrollTop)));
      if (Math.abs(e.rawGet() - clamped) > 1) e.rawSet(clamped);
    }

    function instrumentViewport(vp, root = null) {
      if (!vp || typeof vp !== 'object') return null;
      const ex = viewports.get(vp);
      if (ex) { if (root) ex.root = root; return ex; }
      const protoDesc = findProtoScrollTop(vp);
      const ownDesc = !protoDesc ? Object.getOwnPropertyDescriptor(vp, 'scrollTop') : null;
      let backingTop = !protoDesc ? (Number(vp.scrollTop) || 0) : 0;
      const rawGet = protoDesc ? () => Number(protoDesc.get.call(vp)) || 0 : () => backingTop;
      const rawSet = protoDesc ? (v) => protoDesc.set.call(vp, Math.max(0, Number(v) || 0)) : (v) => { backingTop = Math.max(0, Number(v) || 0); };
      const hadOwn = { to: Object.prototype.hasOwnProperty.call(vp, 'scrollTo'), sc: Object.prototype.hasOwnProperty.call(vp, 'scroll'), by: Object.prototype.hasOwnProperty.call(vp, 'scrollBy') };
      const orig = { to: typeof vp.scrollTo === 'function' ? vp.scrollTo : null, sc: typeof vp.scroll === 'function' ? vp.scroll : null, by: typeof vp.scrollBy === 'function' ? vp.scrollBy : null };
      const e = {
        vp, root: root ?? vp.closest?.(VIEWPORT_ROOT_SEL) ?? null, rawGet, rawSet,
        steadyScrollTop: rawGet(), steadyMaxScrollTop: Math.max(0, (Number(vp.scrollHeight) || 0) - (Number(vp.clientHeight) || 0)),
        steadyFollowing: isFollowingVp(vp, findAutoScrollControls(vp), rawGet),
        lastUserInputAt: 0, lastNavActionAt: 0, pointerScrolling: false, restoreQueued: false, cleanup: null,
      };
      const callRaw = (fn, a, fb) => { if (typeof fn === 'function') fn.apply(vp, a); else if (Number.isFinite(fb)) rawSet(fb); };
      vp.scrollTo = (...a) => { const t = parseScrollTopArg(a, rawGet(), false); intercept(e, t, () => callRaw(orig.to, a, t)); };
      vp.scroll = (...a) => { const t = parseScrollTopArg(a, rawGet(), false); intercept(e, t, () => callRaw(orig.sc ?? orig.to, a, t)); };
      vp.scrollBy = (...a) => { const t = parseScrollTopArg(a, rawGet(), true); intercept(e, t, () => callRaw(orig.by, a, t)); };
      try {
        Object.defineProperty(vp, 'scrollTop', {
          configurable: true, enumerable: ownDesc ? ownDesc.enumerable !== false : true, get: rawGet,
          set(v) { const n = Number(v); if (Number.isFinite(n)) intercept(e, n, () => rawSet(n), true); },
        });
      } catch { /* mock */ }

      const onInput = () => { e.lastUserInputAt = nowFn(); };
      const onPDown = (ev) => { if (ev?.pointerType === 'touch' || (ev?.target === vp && ((Number(vp.offsetWidth) || 0) - (Number(vp.clientWidth) || 0)) > 0)) { e.pointerScrolling = true; e.lastUserInputAt = nowFn(); } };
      const onPEnd = () => { e.pointerScrolling = false; };
      const onKey = (ev) => { if (SCROLL_KEYS.has(ev?.key) && !['INPUT', 'TEXTAREA'].includes(String(ev?.target?.tagName ?? '').toUpperCase()) && !ev?.target?.isContentEditable) e.lastUserInputAt = nowFn(); };
      const onNav = (ev) => { const b = ev?.target?.closest?.('button, [role="button"]'); if (b && (b.getAttribute?.('data-testid') === 'load-older-messages-button' || (typeof vp.contains === 'function' && !vp.contains(b)))) e.lastNavActionAt = nowFn(); };
      const onScroll = () => {
        const now = nowFn(); const cur = rawGet(); const cid = cidOf(vp, e.root);
        const g = cid ? resolveActiveGuard(cid, e, now) : null;
        if (!g) { refreshSteady(e); return; }
        if (e.pointerScrolling || now - e.lastUserInputAt < USER_SCROLL_INTENT_MS || now - e.lastNavActionAt < NAV_ACTION_BYPASS_MS) {
          g.lockedScrollTop = cur; g.mountedMidPing = false;
          if (cur < g.preMutationMaxScrollTop - SCROLL_FOLLOW_PX) g.wasFollowing = false;
          else if (cur >= g.preMutationMaxScrollTop - 10) g.wasFollowing = true;
          return;
        }
        if (!g.wasFollowing && Math.abs(cur - g.lockedScrollTop) > 2) { rawSet(g.lockedScrollTop); findAutoScrollControls(vp)?.stopAutoScroll?.(); }
        else if (g.wasFollowing && g.kind === 'ping' && cur > g.preMutationMaxScrollTop + 2) rawSet(g.preMutationMaxScrollTop);
      };
      const navScope = e.root ?? vp.parentElement ?? null;
      const evs = [[vp, 'wheel', onInput, { passive: true }], [vp, 'touchstart', onInput, { passive: true }], [vp, 'pointerdown', onPDown, { passive: true }], [globalThis, 'pointerup', onPEnd, { passive: true, capture: true }], [document, 'keydown', onKey, { passive: true, capture: true }], [vp, 'scroll', onScroll, { passive: true }], [navScope, 'click', onNav, { passive: true, capture: true }]];
      for (const [t, k, fn, opt] of evs) try { t?.addEventListener?.(k, fn, opt); } catch { /* ignore */ }
      e.cleanup = () => {
        for (const [t, k, fn, opt] of evs) try { t?.removeEventListener?.(k, fn, Boolean(opt?.capture)); } catch { /* ignore */ }
        if (hadOwn.to) vp.scrollTo = orig.to; else delete vp.scrollTo;
        if (hadOwn.sc) vp.scroll = orig.sc; else delete vp.scroll;
        if (hadOwn.by) vp.scrollBy = orig.by; else delete vp.scrollBy;
        try { const f = rawGet(); if (protoDesc) delete vp.scrollTop; else if (ownDesc) Object.defineProperty(vp, 'scrollTop', { ...ownDesc, value: f }); } catch { /* ignore */ }
      };
      viewports.set(vp, e);
      return e;
    }

    function scanViewports() {
      try {
        for (const [vp, e] of [...viewports]) if (vp.isConnected === false) { e.cleanup?.(); viewports.delete(vp); }
        if (typeof document?.querySelectorAll !== 'function') return [];
        const out = [];
        for (const root of document.querySelectorAll(VIEWPORT_ROOT_SEL)) {
          const vp = root.querySelector?.('[data-testid="autoscroll-viewport"]');
          if (vp) { const e = instrumentViewport(vp, root); if (e) out.push(e); }
        }
        return out;
      } catch { return []; }
    }

    function beginMutation({ cascadeId, kind = 'ping', pingText, untilMs, fromState = false } = {}) {
      if (!cascadeId) return null;
      if (pingText && typeof pingText === 'string' && pingText.trim()) currentPingText = pingText.trim();
      const now = nowFn();
      if (recentLocal(cascadeId, now)) return null;
      scanViewports();
      const deadline = Number.isFinite(untilMs) && untilMs > now ? untilMs : now + 45000;
      const ex = guards.get(cascadeId);
      if (ex && now <= ex.untilMs) {
        if (ex.settleTimer) { clearTimeout(ex.settleTimer); ex.settleTimer = null; }
        ex.settlingUntil = 0; ex.untilMs = Math.max(ex.untilMs, deadline); if (fromState) ex.fromState = true;
        return ex;
      }
      if (ex) clearGuard(cascadeId);
      const e = findEntry(cascadeId);
      const g = e
        ? { cascadeId, kind, untilMs: deadline, settlingUntil: 0, settleTimer: null, wasFollowing: isFollowingVp(e.vp, findAutoScrollControls(e.vp), e.rawGet), lockedScrollTop: e.rawGet(), preMutationMaxScrollTop: Math.max(0, (Number(e.vp.scrollHeight) || 0) - (Number(e.vp.clientHeight) || 0)), captured: true, mountedMidPing: false, fromState: Boolean(fromState) }
        : { cascadeId, kind, untilMs: deadline, settlingUntil: 0, settleTimer: null, wasFollowing: false, lockedScrollTop: 0, preMutationMaxScrollTop: 0, captured: false, mountedMidPing: false, fromState: Boolean(fromState) };
      guards.set(cascadeId, g);
      return g;
    }

    return {
      beginMutation, endMutation,
      syncMutations: (list, pt) => {
        if (pt) currentPingText = String(pt).trim() || currentPingText;
        if (!Array.isArray(list)) return;
        const seen = new Set();
        for (const it of list) if (it?.cascadeId) { seen.add(it.cascadeId); beginMutation({ cascadeId: it.cascadeId, kind: it.kind === 'compact' ? 'compact' : 'ping', untilMs: it.untilMs, fromState: true }); }
        for (const [id, g] of [...guards]) if (g.fromState && !seen.has(id) && g.settlingUntil === 0) endMutation({ cascadeId: id });
      },
      noteLocalSend: (cid) => { if (cid) { localSends.set(cid, nowFn() + LOCAL_SEND_BYPASS_MS); clearGuard(cid); } },
      setPingText: (t) => { if (typeof t === 'string' && t.trim()) currentPingText = t.trim(); },
      scanViewports, instrumentViewport, getGuard: (cid) => guards.get(cid) ?? null,
      dispose: () => { for (const [id] of [...guards]) clearGuard(id); localSends.clear(); for (const [, e] of [...viewports]) try { e.cleanup?.(); } catch { /* ignore */ } viewports.clear(); },
    };
  }
  const scrollGuard = createScrollGuard();

  // --- Ultra-Thin Passive Fetch Observer (~200ns URL suffix check, ZERO response cloning) ---
  function bodyToText(b) {
    try {
      if (typeof b === 'string') return b;
      if (b instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(b));
      if (ArrayBuffer.isView(b)) return new TextDecoder().decode(b);
    } catch { /* ignore */ }
    return null;
  }
  function captureFromText(text, hint) {
    const st = globalThis.__emberFetchStats;
    if (typeof text !== 'string' || text.length > 2000000) { if (st) st.skipped = 'size'; return; }
    let body; try { body = JSON.parse(text); } catch { if (st) st.skipped = 'json'; return; }
    const cascadeId = body?.cascadeId || hint || null;
    if (!cascadeId) return;
    scrollGuard.noteLocalSend(cascadeId);
    const slash = (Array.isArray(body.items) ? body.items : []).find((i) => i?.item?.slashCommand?.info?.name)?.item?.slashCommand?.info?.name;
    if (slash) {
      if (slash === 'compact') setTimeout(() => { try { bridge('action', { action: 'manual-compact', cascadeId }); } catch { /* ignore */ } }, 0);
      if (st) st.skipped = 'slash';
      return;
    }
    const template = {};
    for (const k of ['cascadeConfig', 'metadata', 'clientType']) if (body[k] !== undefined) template[k] = body[k];
    if (!template.cascadeConfig) { if (st) st.skipped = 'no-config'; return; }
    if (st) { st.captured += 1; st.skipped = null; }
    setTimeout(() => { try { bridge('template', { cascadeId, template }); } catch { /* ignore */ } }, 0);
  }
  function watchFetch() {
    const orig = globalThis.fetch;
    if (typeof orig !== 'function') return () => {};
    let active = true;
    const patched = function patchedFetch(input, init) {
      if (active) {
        try {
          const rawUrl = typeof input === 'string' ? input : (input?.url ?? '');
          const q = rawUrl.indexOf('?');
          const pathUrl = q >= 0 ? rawUrl.slice(0, q) : rawUrl;
          if (pathUrl.endsWith('SendUserCascadeMessage')) {
            const t = bodyToText(init?.body);
            if (t !== null) captureFromText(t, null);
            else if (init?.body === undefined && typeof input?.clone === 'function') input.clone().text().then((s) => { if (active) captureFromText(s, null); }).catch(() => {});
          }
        } catch { /* ignore */ }
      }
      return orig.apply(this, arguments);
    };
    globalThis.fetch = patched;
    globalThis.__emberFetchHooked = true;
    return () => { active = false; if (globalThis.fetch === patched) globalThis.fetch = orig; };
  }

  // --- Controls ---
  const makeNumControl = (key, opts = {}) => {
    const i = document.createElement('input');
    i.type = 'number'; i.setAttribute('data-cfg', key);
    for (const k of ['min', 'max', 'step']) if (opts[k] !== undefined) i[k] = String(opts[k]);
    return i;
  };
  const makeSwitch = (key, aria) => {
    const i = document.createElement('input');
    i.type = 'checkbox'; i.className = 'sw'; i.setAttribute('data-cfg', key);
    if (aria) i.setAttribute('aria-label', aria);
    return i;
  };
  const makeLine = (label, ...nodes) => { const d = el('div', 'line'); const c = el('span', 'ctl'); c.append(...nodes); d.append(el('span', 'lbl', label), c); return d; };
  const coerceCfg = (k, inp) => {
    if (inp.type === 'checkbox') return inp.checked;
    const v = Number(inp.value);
    if (!Number.isFinite(v)) return 0;
    if (['warmMinTokens', 'hotCompactMinTokens', 'heavyCompactMinTokens'].includes(k)) return Math.round(v * 1000);
    if (k === 'costPerPingThreshold' || k === 'hitRateThreshold') return v / 100;
    return v;
  };

  // --- Capsule Controller ---
  const savedUi = readLocal(UI_STORE_KEY, {}) || {};
  const capsule = {
    version: VERSION, build: null, host: null, shadow: null, state: null, refs: null, localPanes: [],
    open: savedUi.open === true, min: savedUi.min === true, expanded: savedUi.expanded === true,
    tab: ['overview', 'tombstones', 'goal', 'memory'].includes(savedUi.tab) ? savedUi.tab : 'overview',
    view: savedUi.view === 'settings' ? 'settings' : 'main', pos: savedUi.pos ?? null,
    editingTitle: false, poolDrawerOpen: false, mountFormOpen: null, historyQuery: '',
    compactConfirmUntil: 0, compactConfirmTimer: null, clockTimer: null, clockIntervalMs: 0, cleanups: [],

    saveUiLocal() { writeLocal(UI_STORE_KEY, { open: this.open, min: this.min, expanded: this.expanded, tab: this.tab, view: this.view, pos: this.pos }); },

    boot(initial) {
      try {
        this.mount();
        if (initial) this.apply({ type: 'state', state: initial });
        this.watchFocusAndPanes();
        const onVis = () => { this.syncClock(); if (document.visibilityState === 'visible') this.tickClockNodes(); };
        try { document.addEventListener('visibilitychange', onVis); this.cleanups.push(() => document.removeEventListener('visibilitychange', onVis)); } catch { /* ignore */ }
        this.cleanups.push(watchFetch());
        bridge('state', { open: this.open, tab: this.tab });
        this.syncClock();
      } catch { /* never break host page */ }
    },

    dispose() {
      this.stopClock();
      if (this.compactConfirmTimer) clearTimeout(this.compactConfirmTimer);
      for (const fn of this.cleanups) try { fn(); } catch { /* ignore */ }
      this.cleanups = [];
      scrollGuard.dispose();
      try { this.host?.remove(); } catch { /* ignore */ }
    },

    stopClock() { if (this.clockTimer) { clearInterval(this.clockTimer); this.clockTimer = null; } this.clockIntervalMs = 0; },

    syncClock() {
      const visible = typeof document === 'undefined' || document.visibilityState !== 'hidden';
      const v = this.state?.view; const cap = this.state?.capsule;
      const live = Boolean((v?.warming && Number.isFinite(v.windowEndsAtMs)) || (v?.physicallyHot && Number.isFinite(v.cacheExpiresAtMs)) || (cap?.kind === 'warm' && Number.isFinite(cap.windowEndsAtMs)) || (cap?.kind === 'hot' && Number.isFinite(cap.cacheExpiresAtMs)));
      if (!visible || !live) { this.stopClock(); return; }
      const ms = this.open ? 1000 : 60000;
      if (this.clockTimer && this.clockIntervalMs === ms) return;
      this.stopClock();
      this.clockIntervalMs = ms;
      this.clockTimer = setInterval(() => { try { this.tickClockNodes(); } catch { /* ignore */ } }, ms);
    },

    tickClockNodes() {
      if (!this.refs || !this.state) return;
      const now = Date.now();
      if (this.state.capsule) this.refs.pillText.textContent = this.formatLivePillText(this.state.capsule, now);
      if (!this.open || !this.state.view) return;
      const v = this.state.view;
      if (v.warming && Number.isFinite(v.windowEndsAtMs)) this.refs.mRemaining.textContent = countdown(Math.max(0, v.windowEndsAtMs - now));
      if (v.physicallyHot) {
        if (v.warming && Number.isFinite(v.nextPingAtMs)) {
          const l = Math.max(0, v.nextPingAtMs - now);
          this.refs.mCacheSub.textContent = l > 0 ? `${countdown(l)} 后续命` : '即将续命';
        } else if (Number.isFinite(v.cacheExpiresAtMs)) {
          const l = Math.max(0, v.cacheExpiresAtMs - now);
          this.refs.mCacheSub.textContent = l > 0 ? `${countdown(l)} 后过期` : '已冷却';
        }
      }
    },

    formatLivePillText(cap, now = Date.now()) {
      if (!cap) return 'Ember';
      if (cap.kind === 'warm' && Number.isFinite(cap.windowEndsAtMs)) {
        const rem = cap.windowEndsAtMs - now;
        if (rem <= 0) return `${cap.contextText ?? '—'} · 已到期`;
        return `保温 ${Math.max(1, Math.round(rem / 60000))}分 · ${cap.contextText ?? '—'} · ${cap.hitText ?? '—'}`;
      }
      if (cap.kind === 'hot' && Number.isFinite(cap.cacheExpiresAtMs)) {
        const l = Math.max(0, cap.cacheExpiresAtMs - now);
        return l <= 0 ? `${cap.contextText ?? '—'} · 免保` : `${cap.contextText ?? '—'} · 余温 ${Math.max(1, Math.ceil(l / 60000))}分`;
      }
      return cap.text || 'Ember';
    },

    watchFocusAndPanes() {
      let lastSig = ''; let booted = false; let debounceTimer = null;
      const knownSides = new Set();
      const announce = (id, panes, { sticky = false, manual = false } = {}) => {
        const list = Array.isArray(panes) ? panes : detectPanes();
        this.localPanes = list; this.lastPaneId = id;
        if (manual) this.manualPaneId = id;
        if (sticky || manual) this.paneStick = { id, at: Date.now() };
        const sig = `${id}|${list.map((p) => `${p.cascadeId}:${p.kind}:${p.title}`).join(',')}`;
        if (sig === lastSig) return;
        lastSig = sig;
        bridge('view', { cascadeId: id, panes: list.map((p) => ({ cascadeId: p.cascadeId, title: p.title, kind: p.kind })) });
      };
      this.selectPane = (id) => { if (id) announce(id, detectPanes(), { sticky: true, manual: true }); };

      const fire = () => {
        debounceTimer = null;
        const panes = detectPanes();
        this.localPanes = panes;
        let newSide = null;
        for (const p of panes) if (p.kind === 'side_question' && !knownSides.has(p.cascadeId)) { knownSides.add(p.cascadeId); if (booted) newSide = p; }
        for (const id of [...knownSides]) if (!panes.some((p) => p.cascadeId === id)) knownSides.delete(id);
        booted = true;
        if (newSide) { this.manualPaneId = null; announce(newSide.cascadeId, panes, { sticky: true }); return; }
        if (this.manualPaneId) { if (panes.some((p) => p.cascadeId === this.manualPaneId)) { announce(this.manualPaneId, panes); return; } this.manualPaneId = null; }
        if (this.paneStick && panes.some((p) => p.cascadeId === this.paneStick.id)) {
          if (focusedPaneOf(panes, this.lastPaneId)?.cascadeId === this.paneStick.id || Date.now() - this.paneStick.at < 2500) { announce(this.paneStick.id, panes); return; }
          this.paneStick = null;
        }
        const urlFocused = windowCascadeId();
        const id = (urlFocused && panes.some((p) => p.cascadeId === urlFocused) ? urlFocused : null)
          ?? focusedPaneOf(panes, this.lastPaneId)?.cascadeId ?? urlFocused;
        if (id) announce(id, panes);
      };
      const scheduleFire = (delayMs = 120) => {
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(fire, delayMs);
      };
      this.cleanups.push(() => { if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; } });
      const fromHost = (ev) => { try { const p = typeof ev?.composedPath === 'function' ? ev.composedPath() : []; return Boolean(this.host) && (p.includes(this.host) || this.host.contains(ev?.target)); } catch { return false; } };
      const onInteract = (ev) => { if (fromHost(ev)) return; const id = paneIdFromEvent(ev); if (id) { this.manualPaneId = null; announce(id, detectPanes(), { sticky: true }); return; } scheduleFire(120); };

      try {
        document.addEventListener('focusin', onInteract, { capture: true, passive: true });
        document.addEventListener('pointerdown', onInteract, { capture: true, passive: true });
        this.cleanups.push(() => { document.removeEventListener('focusin', onInteract, true); document.removeEventListener('pointerdown', onInteract, true); });
      } catch { /* ignore */ }
      try {
        for (const name of ['pushState', 'replaceState']) {
          const orig = globalThis.history?.[name];
          if (typeof orig !== 'function') continue;
          const wrapped = function (...a) { const r = orig.apply(this, a); scheduleFire(16); return r; };
          globalThis.history[name] = wrapped;
          this.cleanups.push(() => { if (globalThis.history?.[name] === wrapped) globalThis.history[name] = orig; });
        }
        const onUrlNav = () => scheduleFire(16);
        globalThis.addEventListener?.('popstate', onUrlNav);
        globalThis.addEventListener?.('hashchange', onUrlNav);
        this.cleanups.push(() => { globalThis.removeEventListener?.('popstate', onUrlNav); globalThis.removeEventListener?.('hashchange', onUrlNav); });
      } catch { /* ignore */ }
      fire();
    },

    mount() {
      try { document.getElementById(HOST_ID)?.remove(); } catch { /* ignore */ }
      const host = document.createElement('div');
      host.id = HOST_ID; host.setAttribute('data-ember', VERSION); host.dataset.theme = detectTheme();
      const shadow = host.attachShadow({ mode: 'open' });
      const style = document.createElement('style'); style.textContent = CSS; shadow.append(style);

      const wrap = el('div', `wrap${this.min ? ' min' : ''}`);
      const cap = el('div', 'cap'); cap.setAttribute('role', 'button'); cap.setAttribute('tabindex', '0');
      const dot = el('span', 'dot t-idle');
      const flame = svgEl('svg', { class: 'flame', viewBox: '0 0 12 14', fill: 'currentColor' });
      flame.append(svgEl('path', { d: 'M6 1c2.4 2.4 4.5 4.8 4.5 7.5a4.5 4.5 0 1 1-9 0C1.5 6.8 2.4 5.2 3.6 3.8c.2 1.2.9 1.9 1.6 2.1C4.8 4.3 5.2 2.5 6 1z' }));
      const pillText = el('span', 'text', 'Ember');
      const pillBadge = el('span', 'badge'); pillBadge.hidden = true;
      const pillSep = el('span', 'cap-sep'); pillSep.hidden = true;
      const pillAnchor = el('span', 'cap-anchor'); pillAnchor.hidden = true;
      cap.append(dot, flame, pillText, pillBadge, pillSep, pillAnchor); wrap.append(cap);

      const backdrop = el('div', 'backdrop'); backdrop.hidden = true;
      const panel = el('div', 'panel'); panel.hidden = true;
      const hd = el('div', 'hd'); const hdInfo = el('div', 'hd-info');
      const hdTitle = el('span', 'hd-title', 'Ember 总控台');
      const hdTitleInput = el('input', 'inp'); hdTitleInput.hidden = true;
      const hdSub = el('div', 'hd-sub', ''); hdInfo.append(hdTitle, hdTitleInput, hdSub);
      const hdActs = el('div', 'hd-acts');
      const btnRename = el('button', 'ibtn', '✎'); btnRename.title = '重命名会话标题';
      const btnWide = el('button', 'ibtn', '⤢'); btnWide.title = '切换紧凑 / 宽屏双栏';
      const btnSettings = el('button', 'ibtn', '⚙'); btnSettings.title = '设置';
      const btnClose = el('button', 'ibtn', '×'); btnClose.title = '关闭';
      hdActs.append(btnRename, btnWide, btnSettings, btnClose); hd.append(hdInfo, hdActs);

      const paneBar = el('div', 'pane-bar'); paneBar.hidden = true;
      const body = el('div', 'body'); const emberBox = el('section', 'ember-box'); const instTop = el('div', 'inst-top');
      const gauge = el('div', 'gauge'); const gSvg = svgEl('svg', { viewBox: '0 0 54 54' });
      gSvg.append(svgEl('circle', { cx: 27, cy: 27, r: 22, fill: 'none', stroke: 'var(--line-s)', 'stroke-width': 4 }));
      const gArc = svgEl('circle', { cx: 27, cy: 27, r: 22, fill: 'none', stroke: 'var(--accent)', 'stroke-width': 4, 'stroke-linecap': 'round', 'stroke-dasharray': '138.23', 'stroke-dashoffset': '138.23' });
      gSvg.append(gArc);
      const gVal = el('div', 'gauge-val'); const gNum = el('span', '', '—'); gVal.append(gNum, el('span', 'gauge-cap', '/300K')); gauge.append(gSvg, gVal);

      const instMeta = el('div', 'inst-meta');
      const mRemaining = el('span', 'inst-num warm', '—'); const mCache = el('span', 'inst-num', '—');
      const mCacheSub = el('span', 'inst-lbl', ''); const mRelayBadge = el('span', 'inst-lbl', '');
      const r1 = el('div', 'inst-row'); r1.append(el('span', 'inst-lbl', '保活剩余'), mRemaining);
      const r2 = el('div', 'inst-row'); r2.append(el('span', 'inst-lbl', '缓存状态'), mCache);
      const r3 = el('div', 'inst-row'); r3.append(mCacheSub, mRelayBadge);
      instMeta.append(r1, r2, r3); instTop.append(gauge, instMeta);

      const noticeBox = el('div', 'notice'); noticeBox.hidden = true;
      const blockerStrip = el('div', 'notice alert'); blockerStrip.hidden = true;
      const ctaRow = el('div', 'cta-row');
      const btnToggleArm = el('button', 'btn pri', '开启保活'); const btnCompact = el('button', 'btn warn', '趁热压缩'); const btnForceWarm = el('button', 'btn', '强制保活');
      ctaRow.append(btnToggleArm, btnCompact, btnForceWarm);

      const poolToggle = el('button', 'details-toggle', '▸ 正在保活的会话');
      const pool = el('div', ''); pool.hidden = true; pool.style.cssText = 'display:flex;flex-direction:column;gap:5px;';
      emberBox.append(instTop, noticeBox, blockerStrip, ctaRow, poolToggle, pool);

      const mainCol = el('div', 'main-col'); const tabsBar = el('div', 'tabs'); const tabBtns = {};
      for (const [id, label] of [['overview', '总览'], ['tombstones', '墓碑'], ['goal', '目标'], ['memory', '记忆']]) {
        const b = el('button', 'tab'); b.dataset.tab = id;
        const cnt = el('span', 'tab-cnt', ''); cnt.hidden = true;
        b.append(el('span', '', label), cnt);
        b.addEventListener('click', () => this.setTab(id));
        tabsBar.append(b);
        tabBtns[id] = { btn: b, cnt };
      }
      const contentPane = el('div', 'pane'); contentPane.setAttribute('data-tab-panel', 'overview');
      const settingsPane = el('div', 'pane'); settingsPane.hidden = true;
      this.buildSettingsDom(settingsPane);
      mainCol.append(tabsBar, contentPane, settingsPane);
      body.append(emberBox, mainCol);

      const errBar = el('div', 'err-bar'); errBar.hidden = true;
      const ft = el('div', 'ft');
      const ftLeft = el('span', '', `agy-ember v${VERSION}`);
      const ftRight = el('span', '', '零空闲 I/O');
      ft.append(ftLeft, ftRight);

      panel.append(hd, paneBar, body, errBar, ft);
      shadow.append(wrap, backdrop, panel);
      (document.body || document.documentElement).append(host);

      this.host = host; this.shadow = shadow;
      this.refs = {
        shadow, wrap, cap, dot, pillText, pillBadge, pillSep, pillAnchor, backdrop, panel,
        hdTitle, hdTitleInput, hdSub, btnRename, btnWide, btnSettings, btnClose, paneBar,
        gArc, gNum, mRemaining, mCache, mCacheSub, mRelayBadge, noticeBox, blockerStrip,
        btnToggleArm, btnCompact, btnForceWarm, poolToggle, pool, tabsBar, tabBtns,
        contentPane, settingsPane, errBar, ftLeft, ftRight,
      };
      this.wireEvents();
      this.applySavedPosition();
      if (this.open) { this.setOpen(true, { silent: true }); bridge('ui-mode', { open: true, tab: this.tab }); }
    },

    buildSettingsDom(container) {
      const card = el('div', 'card');
      card.append(
        makeLine('启用 Ember 保活总开关', makeSwitch('enabled', '启用保活')),
        makeLine('长任务自动续跑 (Mode B)', makeSwitch('autoRelayEnabled', '自动续跑')),
        makeLine('到期趁热压缩', makeSwitch('hotCompactEnabled', '热压缩')),
        makeLine('默认保活时长（分钟）', makeNumControl('targetWarmMinutes', { min: 1, max: 1440 })),
        makeLine('起保上下文门槛（K）', makeNumControl('warmMinTokens', { min: 20, max: 300 })),
        makeLine('到期热压 / 阶段交棒起点（K）', makeNumControl('hotCompactMinTokens', { min: 60, max: 270 })),
        makeLine('Mode B 强提醒接力线（K）', makeNumControl('heavyCompactMinTokens', { min: 140, max: 275 })),
        makeLine('同时保活上限（0 = 不限）', makeNumControl('maxConcurrentSessions', { min: 0, max: 20 })),
        makeLine('最低额度底线（%）', makeNumControl('minQuotaPercent', { min: 0, max: 95 })),
        makeLine('单次续命占比阈值（%）', makeNumControl('costPerPingThreshold', { min: 0, max: 50, step: 0.5 })),
        makeLine('最低命中率阈值（%）', makeNumControl('hitRateThreshold', { min: 10, max: 99 })),
        makeLine('显示右下角浮窗胶囊', makeSwitch('showCapsule', '显示胶囊')),
      );
      card.addEventListener('change', (ev) => {
        const key = ev.target?.getAttribute?.('data-cfg');
        if (key) bridge('config', { patch: { [key]: coerceCfg(key, ev.target) } });
      });
      const row = el('div', 'cta-row');
      const b1 = el('button', 'btn', '重置熔断'); b1.addEventListener('click', () => bridge('action', { action: 'clear-trip' }));
      const b2 = el('button', 'btn', '重置浮窗位置'); b2.addEventListener('click', () => { this.pos = null; this.saveUiLocal(); this.applySavedPosition(); });
      row.append(b1, b2);
      container.append(card, row);
    },

    wireEvents() {
      const r = this.refs;
      let drag = null;
      let suppressClick = false;
      const onMove = (ev) => {
        if (!drag) return;
        const dx = ev.clientX - drag.sx; const dy = ev.clientY - drag.sy;
        if (!drag.moved && Math.hypot(dx, dy) < 5) return;
        drag.moved = true;
        const l = Math.round(clamp(drag.left + dx, VIEW_MARGIN, Math.max(VIEW_MARGIN, (window.innerWidth || 1280) - drag.w - VIEW_MARGIN)));
        const t = Math.round(clamp(drag.top + dy, VIEW_MARGIN, Math.max(VIEW_MARGIN, (window.innerHeight || 720) - drag.h - VIEW_MARGIN)));
        Object.assign(this.host.style, { left: `${l}px`, top: `${t}px`, right: 'auto', bottom: 'auto' });
      };
      const onUp = (ev) => {
        if (!drag) return;
        const cur = drag; drag = null;
        try { r.cap.releasePointerCapture?.(cur.pointerId); } catch { /* ignore */ }
        if (!cur.moved) { suppressClick = true; this.setOpen(!this.open); setTimeout(() => { suppressClick = false; }, 120); return; }
        const rect = this.host.getBoundingClientRect();
        const norm = normalizeAnchor({ left: rect.left, top: rect.top }, rect, { width: window.innerWidth, height: window.innerHeight });
        if (norm) { this.pos = norm.anchor; this.saveUiLocal(); this.applySavedPosition(); }
        if (this.open && !this.expanded) this.positionPopover();
      };
      r.cap.addEventListener('pointerdown', (ev) => {
        if (ev.button !== 0) return;
        const rect = this.host.getBoundingClientRect();
        drag = { sx: ev.clientX, sy: ev.clientY, left: rect.left, top: rect.top, w: rect.width, h: rect.height, moved: false, pointerId: ev.pointerId };
        try { r.cap.setPointerCapture?.(ev.pointerId); } catch { /* ignore */ }
      });
      r.cap.addEventListener('click', () => { if (!suppressClick && !drag) this.setOpen(!this.open); });
      r.cap.addEventListener('dblclick', (ev) => { ev.stopPropagation(); this.min = !this.min; r.wrap.classList.toggle('min', this.min); this.saveUiLocal(); });
      try {
        globalThis.addEventListener('pointermove', onMove, true);
        globalThis.addEventListener('pointerup', onUp, true);
        globalThis.addEventListener('pointercancel', onUp, true);
        this.cleanups.push(() => { globalThis.removeEventListener('pointermove', onMove, true); globalThis.removeEventListener('pointerup', onUp, true); globalThis.removeEventListener('pointercancel', onUp, true); });
      } catch { /* ignore */ }

      r.backdrop.addEventListener('click', () => this.setOpen(false));
      r.btnClose.addEventListener('click', () => this.setOpen(false));
      r.btnWide.addEventListener('click', () => this.setExpanded(!this.expanded));
      r.btnSettings.addEventListener('click', () => { this.view = this.view === 'settings' ? 'main' : 'settings'; this.saveUiLocal(); this.paint(); });
      r.blockerStrip.addEventListener('click', () => { this.view = 'main'; this.setTab('goal'); });

      r.btnRename.addEventListener('click', () => {
        if (this.state?.anchor?.readOnly) return;
        this.editingTitle = !this.editingTitle;
        r.hdTitle.hidden = this.editingTitle; r.hdTitleInput.hidden = !this.editingTitle;
        if (this.editingTitle) { r.hdTitleInput.value = this.state?.anchor?.title || this.state?.view?.title || ''; r.hdTitleInput.focus(); r.hdTitleInput.select(); }
      });
      const commitRename = () => {
        if (!this.editingTitle) return;
        const val = r.hdTitleInput.value.trim();
        this.editingTitle = false; r.hdTitle.hidden = false; r.hdTitleInput.hidden = true;
        if (val) bridge('action', { action: 'anchor-rename-title', title: val });
      };
      r.hdTitleInput.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') commitRename(); if (ev.key === 'Escape') { this.editingTitle = false; r.hdTitle.hidden = false; r.hdTitleInput.hidden = true; } });
      r.hdTitleInput.addEventListener('blur', commitRename);

      r.btnToggleArm.addEventListener('click', () => bridge('action', { action: (this.state?.armed && this.state?.enabled) ? 'off' : 'arm' }));
      r.btnForceWarm.addEventListener('click', () => {
        const v = this.state?.view;
        if (v) bridge('action', { action: v.paused ? 'resume-conversation' : (v.warming ? 'pause-conversation' : 'warm-conversation'), cascadeId: v.cascadeId });
      });
      r.btnCompact.addEventListener('click', () => {
        const v = this.state?.view;
        if (!v?.canHotCompact) return;
        const now = Date.now();
        if (now < this.compactConfirmUntil) {
          this.compactConfirmUntil = 0; if (this.compactConfirmTimer) clearTimeout(this.compactConfirmTimer);
          r.btnCompact.textContent = '压缩中…'; r.btnCompact.classList.remove('danger');
          bridge('action', { action: 'compact-now', cascadeId: v.cascadeId });
          return;
        }
        this.compactConfirmUntil = now + 3000;
        r.btnCompact.textContent = '再次点击确认压缩'; r.btnCompact.classList.add('danger');
        if (this.compactConfirmTimer) clearTimeout(this.compactConfirmTimer);
        this.compactConfirmTimer = setTimeout(() => { this.compactConfirmUntil = 0; r.btnCompact.textContent = '趁热压缩'; r.btnCompact.classList.remove('danger'); }, 3000);
      });
      r.poolToggle.addEventListener('click', () => { this.poolDrawerOpen = !this.poolDrawerOpen; this.paintPoolDrawer(); });

      const onResize = () => { this.applySavedPosition(); if (this.open && !this.expanded) this.positionPopover(); };
      try { globalThis.addEventListener?.('resize', onResize, { passive: true }); this.cleanups.push(() => globalThis.removeEventListener?.('resize', onResize)); } catch { /* ignore */ }
    },

    applySavedPosition() {
      if (!this.host) return;
      if (!this.pos) { Object.assign(this.host.style, { left: 'auto', top: 'auto', right: '16px', bottom: '18px' }); return; }
      const rect = this.host.getBoundingClientRect();
      const norm = normalizeAnchor(this.pos, { width: rect.width || 160, height: rect.height || 32 }, { width: window.innerWidth, height: window.innerHeight });
      if (norm) Object.assign(this.host.style, { left: `${norm.left}px`, top: `${norm.top}px`, right: 'auto', bottom: 'auto' });
    },

    positionPopover() {
      if (!this.refs || this.expanded) return;
      const l = solvePopoverLayout(this.host.getBoundingClientRect(), { width: 388, intrinsicHeight: this.refs.panel.offsetHeight || 420 }, { width: window.innerWidth, height: window.innerHeight });
      Object.assign(this.refs.panel.style, l.placement === 'top'
        ? { left: `${l.left}px`, top: 'auto', bottom: `${l.bottom}px`, maxHeight: `${l.maxHeight}px` }
        : { left: `${l.left}px`, top: `${l.top}px`, bottom: 'auto', maxHeight: `${l.maxHeight}px` });
    },

    setOpen(flag, { silent = false } = {}) {
      this.open = Boolean(flag); if (!this.refs) return;
      this.refs.panel.hidden = !this.open; this.refs.backdrop.hidden = !(this.open && this.expanded);
      this.refs.panel.classList.toggle('wide', this.expanded);
      if (this.open && !this.expanded) this.positionPopover();
      if (!silent) { this.saveUiLocal(); bridge('ui-mode', { open: this.open, tab: this.tab }); }
      this.syncClock(); if (this.open) this.paint();
    },

    setExpanded(flag) {
      this.expanded = Boolean(flag); if (!this.refs) return;
      this.refs.panel.classList.toggle('wide', this.expanded); this.refs.backdrop.hidden = !(this.open && this.expanded); this.refs.btnWide.classList.toggle('on', this.expanded);
      if (this.expanded) Object.assign(this.refs.panel.style, { left: '', top: '', bottom: '', maxHeight: '' });
      else if (this.open) this.positionPopover();
      this.saveUiLocal();
    },

    setTab(tab) {
      if (!['overview', 'tombstones', 'goal', 'memory'].includes(tab)) return;
      this.tab = tab; this.view = 'main'; this.saveUiLocal();
      bridge('ui-mode', { open: this.open, tab: this.tab }); this.paint();
    },

    apply(msg) {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'mutation') { if (msg.phase === 'start') scrollGuard.beginMutation(msg); else if (msg.phase === 'end') scrollGuard.endMutation(msg); return; }
      if (msg.type === 'error' && this.refs) { this.refs.errBar.textContent = String(msg.error || '操作失败'); this.refs.errBar.hidden = false; setTimeout(() => { if (this.refs) this.refs.errBar.hidden = true; }, 4500); return; }
      if (msg.type === 'state' && msg.state) {
        this.state = msg.state;
        if (this.host) this.host.hidden = msg.state.config?.showCapsule === false;
        if (Array.isArray(msg.state.mutations)) scrollGuard.syncMutations(msg.state.mutations, msg.state.config?.pingText);
        if (this.open && msg.state.mode === 'pill' && Date.now() - (this.lastFullReqAt || 0) >= 800) {
          this.lastFullReqAt = Date.now();
          const cid = windowCascadeId();
          if (cid && msg.state.view?.cascadeId !== cid) bridge('view', { cascadeId: cid, panes: detectPanes().map((p) => ({ cascadeId: p.cascadeId, title: p.title, kind: p.kind })) });
          bridge('ui-mode', { open: true, tab: this.tab });
        }
        this.paintPill(); if (this.open) this.paint(); this.syncClock();
      }
    },

    paintPill() {
      const r = this.refs; const s = this.state;
      if (!r || !s) return;
      const cap = s.capsule || {};
      this.host.setAttribute('data-status', s.status || 'IDLE');
      r.dot.className = `dot ${cap.kind === 'relay' ? 't-relay' : `t-${cap.tone || 'idle'}`}`;
      r.pillText.textContent = this.formatLivePillText(cap);
      r.pillBadge.hidden = !cap.badge; if (cap.badge) r.pillBadge.textContent = cap.badge;
      const a = s.anchor || s.anchorSummary;
      if (a) {
        const ep = `E${a.epoch || 1}`;
        const hasBlk = Boolean(a.sections?.hasBlockers ?? a.hasBlockers);
        r.pillSep.hidden = false; r.pillAnchor.hidden = false;
        r.pillAnchor.textContent = a.inheritedFromParent ? `${ep}·支线` : (hasBlk ? `${ep}·阻塞` : ep);
        r.pillAnchor.className = `cap-anchor${hasBlk ? ' alert' : ''}`;
      } else { r.pillSep.hidden = true; r.pillAnchor.hidden = true; }
    },

    paint() {
      const r = this.refs; const s = this.state;
      if (!r || !s || !this.open) return;
      const v = s.view; const a = s.anchor;
      r.btnWide.classList.toggle('on', this.expanded);
      r.btnSettings.classList.toggle('on', this.view === 'settings');
      r.btnRename.hidden = Boolean(a?.readOnly);
      if (!this.editingTitle) r.hdTitle.textContent = (a?.title || v?.title || '未命名会话').slice(0, 48);
      r.hdSub.textContent = v ? `${v.modelText || v.modelShort || ''}${a?.workspaceName ? ` · ${a.workspaceName}` : ''}` : '等待活动会话';

      const panes = Array.isArray(s.panes) && s.panes.length > 1 ? s.panes : [];
      r.paneBar.hidden = panes.length <= 1;
      if (panes.length > 1) {
        r.paneBar.replaceChildren(...panes.map((p) => {
          const c = el('button', `pane-chip${p.focused ? ' on' : ''}`, `${p.side} · ${p.contextText || '—'}`);
          c.setAttribute('data-pane', p.cascadeId);
          c.addEventListener('click', () => this.selectPane?.(p.cascadeId));
          return c;
        }));
      }

      const tokens = Number(v?.contextTokens) || 0;
      r.gArc.setAttribute('stroke-dashoffset', (138.23 * (1 - Math.min(1, tokens / 300000))).toFixed(1));
      r.gArc.setAttribute('stroke', tokens >= 230000 ? 'var(--alert)' : (tokens >= 180000 ? 'var(--ember)' : 'var(--accent)'));
      r.gNum.textContent = v?.contextText || '—';

      r.mRemaining.textContent = v?.warming && Number.isFinite(v.windowEndsAtMs)
        ? countdown(Math.max(0, v.windowEndsAtMs - Date.now()))
        : (v?.running ? '对话中' : (v?.paused ? '已暂停' : (v?.hibernatedAboveGate ? v.hibernateLabel : (v ? '免保' : '—'))));
      r.mRemaining.className = `inst-num ${v?.warming ? 'warm' : (v?.state === 'TRIPPED' ? 'alert' : 'cold')}`;
      r.mCache.textContent = v?.physicallyHot ? (v.hitText !== '—' ? `${v.hitText} 命中` : '实时热') : (v ? '已冷却' : '—');
      r.mCache.className = `inst-num ${v?.physicallyHot ? 'hot' : 'cold'}`;
      this.tickClockNodes();

      r.mRelayBadge.textContent = v?.relayStatus === 'compacting' ? '⚡ 接力压缩中'
        : v?.relayStatus === 'resuming' ? `⚡ 已续跑 ${v.autoResumeCount}/${v.maxAutoResumes}`
          : (v?.autoResumeCount > 0 ? `已接力 ${v.autoResumeCount}/${v.maxAutoResumes}` : (s.config?.autoRelayEnabled !== false ? '自动续跑 开' : '自动续跑 关'));

      r.noticeBox.hidden = !v?.notice?.text; if (v?.notice?.text) r.noticeBox.textContent = v.notice.text;
      const blk0 = a?.sections?.hasBlockers ? a.sections.blockerItems?.[0] : null;
      r.blockerStrip.hidden = !blk0; if (blk0) r.blockerStrip.textContent = `待解阻塞：${blk0.replace(/^[-*+]\s+/, '').slice(0, 72)}`;

      const armed = Boolean(s.armed && s.enabled);
      r.btnToggleArm.textContent = armed ? '暂停保活' : '开启保活';
      r.btnToggleArm.className = `btn ${armed ? '' : 'pri'}`;
      r.btnCompact.disabled = !v?.canHotCompact;
      r.btnForceWarm.disabled = !v;
      r.btnForceWarm.textContent = v?.paused ? '恢复保活' : (v?.warming ? '暂停本窗' : '强制保活');
      this.paintPoolDrawer();

      const isSet = this.view === 'settings';
      r.tabsBar.hidden = isSet; r.contentPane.hidden = isSet; r.settingsPane.hidden = !isSet;
      if (isSet) {
        const cfg = s.config || {};
        for (const inp of r.settingsPane.querySelectorAll('[data-cfg]')) {
          const k = inp.getAttribute('data-cfg');
          if (inp.type === 'checkbox') inp.checked = k === 'enabled' ? Boolean(cfg.enabled ?? (s.armed && s.enabled)) : Boolean(cfg[k]);
          else if (['warmMinTokens', 'hotCompactMinTokens', 'heavyCompactMinTokens'].includes(k)) inp.value = String(Math.round((Number(cfg[k]) || 0) / 1000));
          else if (k === 'costPerPingThreshold' || k === 'hitRateThreshold') inp.value = String(Math.round((Number(cfg[k]) || 0) * 1000) / 10);
          else if (cfg[k] != null) inp.value = String(cfg[k]);
        }
      } else {
        const counts = { overview: 0, tombstones: a?.sections?.tombstoneItems?.length || 0, goal: a?.sections?.blockerItems?.length || 0, memory: (a?.borrowList?.length || 0) + (a?.relayList?.length || 0) };
        for (const [id, ent] of Object.entries(r.tabBtns)) { ent.btn.classList.toggle('on', this.tab === id); ent.cnt.hidden = !counts[id]; if (counts[id]) ent.cnt.textContent = String(counts[id]); }
        this.paintActiveTab(a, s);
      }
      r.ftLeft.textContent = `v${s.pluginVersion || VERSION}${a ? ` · 锚点 ${fmtKb(a.bytes)}/2.5 KB` : ''}`;
      r.ftRight.textContent = s.networkOffline ? '上游离线' : (s.armed ? '就绪' : '未启用');
    },

    paintPoolDrawer() {
      const r = this.refs; const s = this.state;
      if (!r || !s) return;
      const pool = Array.isArray(s.pool) ? s.pool : [];
      const learners = Array.isArray(s.learners) ? s.learners : [];
      const lim = Number(s.config?.maxConcurrentSessions) || 0;
      r.poolToggle.textContent = `${this.poolDrawerOpen ? '▾' : '▸'} 正在保活的会话 (${lim > 0 ? `${pool.length}/${lim}` : pool.length})`;
      r.pool.hidden = !this.poolDrawerOpen;
      if (!this.poolDrawerOpen) return;
      r.pool.replaceChildren();
      if (!pool.length) r.pool.append(el('div', 'card-sub', '当前无后台保活会话'));
      else for (const row of pool.slice(0, 6)) {
        const item = el('div', 'row-item'); const m = el('div', 'row-main');
        m.append(el('div', 'row-title', row.title || row.cascadeId.slice(0, 8)), el('div', 'row-sub', `${row.contextText} · ${row.hitText}`));
        item.append(m, el('span', 'chip', row.running ? '运行中' : (Number.isFinite(row.windowEndsAtMs) ? countdown(Math.max(0, row.windowEndsAtMs - Date.now())) : row.state)));
        r.pool.append(item);
      }
      if (learners.length) r.pool.append(el('div', 'card-sub', `TTL: ${learners.map((l) => `${l.label} ${l.ttlText}`).join(' · ')}`));
    },

    paintActiveTab(a, s) {
      const pane = this.refs.contentPane;
      pane.setAttribute('data-tab-panel', this.tab);
      pane.replaceChildren();
      if (!a) { pane.append(el('div', 'muted', '正在加载记忆视图…')); return; }

      if (this.tab === 'overview') {
        const sec = a.sections || {};
        const goals = sec.goalItems || []; const tombs = sec.tombstoneItems || [];
        const decs = sec.decisionItems || []; const blks = sec.blockerItems || []; const nexts = sec.boundaryItems || [];
        const chips = el('div', 'chips');
        chips.append(el('span', 'chip blue', `Epoch E${a.epoch || 1}`));
        for (const m of a.modes || []) chips.append(el('span', `chip ${m.tone || ''}`, m.badge));
        const countsTxt = [goals.length && `目标 ${goals.length}`, tombs.length && `红线 ${tombs.length}`, decs.length && `决策 ${decs.length}`, nexts.length && `待办 ${nexts.length}`].filter(Boolean).join(' · ');
        if (countsTxt) chips.append(el('span', 'chip', `已记 ${countsTxt}`));
        if (a.staleCount > 0) chips.append(el('span', 'chip alert', `${a.staleCount} 处指纹变动`));
        pane.append(chips);
        if (a.inheritedFromParent) pane.append(el('div', 'notice info', '当前为 /btw 支线会话：只读继承主线记忆锚点，绝不回写污染主线。'));

        const addCard = (title, jumpTab, jumpLabel, alertBorder = false) => {
          const c = el('div', 'card'); if (alertBorder) c.style.borderColor = 'var(--alert-bd)';
          const h = el('div', 'card-h'); h.append(el('div', 'card-t', title));
          if (jumpTab && jumpLabel) { const lk = el('button', 'card-link', jumpLabel); lk.addEventListener('click', () => this.setTab(jumpTab)); h.append(lk); }
          c.append(h); return c;
        };
        const addDigest = (card, tag, cls, text) => { const row = el('div', 'digest-row'); row.append(el('span', `digest-k ${cls}`, tag), el('span', '', text)); card.append(row); };

        if (blks.length) {
          const bCard = addCard(`待解阻塞 (${blks.length})`, 'goal', '查看详情 ›', true);
          for (const b of blks.slice(0, 2)) addDigest(bCard, '阻塞', 'warn', plainDigest(b, 86));
          pane.append(bCard);
        }

        const mCard = addCard('记忆摘要（AI 已记住的重点）', (goals.length + decs.length + nexts.length) ? 'goal' : null, '展开全文 ›');
        if (goals.length) for (const g of goals.slice(0, 2)) addDigest(mCard, '目标', 'blue', plainDigest(g, 88));
        if (decs.length) for (const d of decs.slice(0, 2)) addDigest(mCard, '决策', 'green', plainDigest(d, 88));
        if (nexts.length) for (const n of nexts.slice(0, 2)) addDigest(mCard, '待办', '', plainDigest(n, 88));
        if (!goals.length && !decs.length && !nexts.length && !tombs.length) mCard.append(el('div', 'card-sub', '尚未记录记忆锚点（推进复杂任务或拍板方案时自动沉淀）'));
        pane.append(mCard);

        if (tombs.length) {
          const tCard = addCard(`已牢记红线 / 墓碑 (${tombs.length})`, 'tombstones', tombs.length > 2 ? `全部 ${tombs.length} 条 ›` : '墓碑 ›', true);
          for (const it of tombs.slice(0, 2)) addDigest(tCard, '禁回退', 'warn', plainDigest(it.isDiff ? `${it.oldText} → ${it.newText}` : it.raw, 86));
          pane.append(tCard);
        }

        const audit = Array.isArray(s.audit) ? s.audit : [];
        if (audit.length) {
          const aCard = addCard('最近续命 / 压缩记录');
          for (const e of audit.slice(-3).reverse()) { const row = el('div', 'audit-row'); row.append(el('span', 'audit-clk', e.clock || ''), el('span', '', `[${e.label}] ${e.summary}`)); aCard.append(row); }
          pane.append(aCard);
        }
        return;
      }

      if (this.tab === 'tombstones') {
        const items = a.sections?.tombstoneItems || [];
        if (!items.length) { pane.append(el('div', 'muted', '暂无已否决路径（墓碑）')); return; }
        for (const it of items) {
          const box = el('div', 'tomb-item');
          if (it.isDiff) {
            box.append(el('div', 'tomb-old', `${it.epoch ? `[${it.epoch}] ` : ''}${it.oldText}`), el('div', 'tomb-new', `→ ${it.newText}`));
            if (it.reason) box.append(el('div', 'tomb-why', `∵ ${it.reason}`));
          } else box.append(el('div', 'tomb-new', it.raw));
          pane.append(box);
        }
        return;
      }

      if (this.tab === 'goal') {
        for (const [title, items, alert] of [
          ['待解阻塞与报错现场', a.sections?.blockerItems || [], true],
          ['目标与冻结范围', a.sections?.goalItems || [], false],
          ['活跃决策', a.sections?.decisionItems || [], false],
          ['多 AI 分工与下一步', a.sections?.boundaryItems || [], false],
        ]) {
          if (!items.length && alert) continue;
          const card = el('div', 'card'); if (alert) card.style.borderColor = 'var(--alert-bd)';
          card.append(el('div', 'card-t', title));
          if (items.length) for (const l of items) card.append(el('div', 'bullet', l.replace(/^[-*+]\s+/, '')));
          else card.append(el('div', 'card-sub', '暂无内容'));
          pane.append(card);
        }
        return;
      }

      if (a.readOnly) { pane.append(el('div', 'notice info', '/btw 支线仅支持只读查看主线记忆，请切回主窗口管理记忆槽。')); return; }
      const actRow = el('div', 'cta-row');
      for (const [k, l] of [['track', '+ 挂载槽'], ['borrow', '+ 借用会话'], ['promote', '升格为槽']]) {
        const b = el('button', `btn sm${this.mountFormOpen === k ? ' pri' : ''}`, l);
        b.addEventListener('click', () => { this.mountFormOpen = this.mountFormOpen === k ? null : k; this.paint(); });
        actRow.append(b);
      }
      pane.append(actRow);

      if (this.mountFormOpen === 'track') {
        const f = el('div', 'card'); const inp = el('input', 'inp'); inp.placeholder = '输入记忆槽名 (如 agy-ember)';
        const row = el('div', 'cta-row');
        const bRw = el('button', 'btn sm pri', '读写接力 (rw)'); const bRo = el('button', 'btn sm', '只读借鉴 (:ro)');
        bRw.addEventListener('click', () => { if (inp.value.trim()) { bridge('action', { action: 'anchor-mount-track', name: inp.value.trim(), mode: 'rw' }); this.mountFormOpen = null; } });
        bRo.addEventListener('click', () => { if (inp.value.trim()) { bridge('action', { action: 'anchor-mount-track', name: inp.value.trim(), mode: 'ro' }); this.mountFormOpen = null; } });
        row.append(bRw, bRo); f.append(inp, row);
        if (a.catalogTracks?.length) {
          const dd = el('div', 'dropdown');
          for (const t of a.catalogTracks) { const opt = el('button', 'dd-opt'); opt.append(el('span', '', `#${t.name}`), el('span', 'card-sub', `E${t.epoch} · ${t.gotchaCount}条`)); opt.addEventListener('click', () => { inp.value = t.name; }); dd.append(opt); }
          f.append(dd);
        }
        pane.append(f);
      } else if (this.mountFormOpen === 'borrow') {
        const f = el('div', 'card'); const inp = el('input', 'inp'); inp.placeholder = '过滤历史会话标题或 ID…'; inp.value = this.historyQuery;
        const dd = el('div', 'dropdown');
        const render = () => {
          dd.replaceChildren();
          const q = inp.value.trim().toLowerCase();
          const list = (a.sessions || []).filter((it) => it.cid !== a.activeCid && (!q || `${it.title} ${it.goalHeadline} ${it.cid}`.toLowerCase().includes(q))).slice(0, 12);
          if (!list.length) { dd.append(el('div', 'card-sub', '无匹配历史会话')); return; }
          for (const it of list) { const opt = el('button', 'dd-opt'); opt.append(el('span', '', (it.title || it.goalHeadline || it.cid).slice(0, 34)), el('span', 'card-sub', it.cid.slice(0, 8))); opt.addEventListener('click', () => { bridge('action', { action: 'anchor-mount-borrow', borrowCid: it.cid }); this.mountFormOpen = null; }); dd.append(opt); }
        };
        inp.addEventListener('input', () => { this.historyQuery = inp.value; render(); });
        render(); f.append(inp, dd); pane.append(f);
      } else if (this.mountFormOpen === 'promote') {
        const f = el('div', 'card'); const inp = el('input', 'inp'); inp.placeholder = '新记忆槽名 (a-z0-9_-)';
        const desc = el('input', 'inp'); desc.placeholder = '简短说明（可选）';
        const btn = el('button', 'btn sm pri', '确认升格并挂载');
        btn.addEventListener('click', () => { if (inp.value.trim()) { bridge('action', { action: 'anchor-promote-track', name: inp.value.trim(), description: desc.value.trim() }); this.mountFormOpen = null; } });
        f.append(inp, desc, btn); pane.append(f);
      }

      const mounted = [...(a.relayList || []), ...(a.borrowList || [])];
      if (!mounted.length) pane.append(el('div', 'muted', '当前为独立隔离模式'));
      else for (const it of mounted) {
        const row = el('div', 'row-item'); const m = el('div', 'row-main');
        m.append(el('div', 'row-title', it.label), el('div', 'row-sub', it.title || ''));
        row.append(m);
        if (it.kind === 'track') {
          const tog = el('button', 'btn sm', it.label.endsWith(':ro') ? '切读写' : '切只读');
          tog.addEventListener('click', () => bridge('action', { action: 'anchor-toggle-track-mode', name: it.id }));
          const rm = el('button', 'btn sm', '解绑');
          rm.addEventListener('click', () => bridge('action', { action: 'anchor-unmount-track', name: it.id }));
          row.append(tog, rm);
        } else {
          const rm = el('button', 'btn sm', '解绑');
          rm.addEventListener('click', () => bridge('action', { action: 'anchor-unmount-borrow', borrowCid: it.id }));
          row.append(rm);
        }
        pane.append(row);
      }

      if (a.catalogTracks?.length) {
        const cat = el('div', 'card'); cat.append(el('div', 'card-t', `全部记忆槽 (${a.catalogTracks.length})`));
        for (const t of a.catalogTracks) {
          const row = el('div', 'row-item'); const m = el('div', 'row-main');
          m.append(el('div', 'row-title', `#${t.name}`), el('div', 'row-sub', `E${t.epoch} · ${t.gotchaCount} 条 · ${fmtKb(t.bytes)}/6 KB`));
          const arch = el('button', 'btn sm', '归档');
          arch.addEventListener('click', () => bridge('action', { action: 'anchor-archive-track', name: t.name }));
          row.append(m, arch); cat.append(row);
        }
        pane.append(cat);
      }
    },

    geometry: { normalizeAnchor, solvePopoverLayout },
    dom: { detectPanes, focusedPaneOf, paneIdAt, paneIdFromEvent, sideLabel, cleanSideTitle, parseUrlCascadeIds },
    normalizeAnchor, solvePopoverLayout, createScrollGuard, scrollGuard, detectPanes, focusedPaneOf, sideLabel, paneIdAt, paneIdFromEvent, parseUrlCascadeIds,
  };

  globalThis.__emberCapsule = capsule;
  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading' && typeof document.addEventListener === 'function') {
      document.addEventListener('DOMContentLoaded', () => capsule.boot(), { once: true });
    } else {
      capsule.boot();
    }
  }
})();
