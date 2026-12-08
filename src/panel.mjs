/**
 * The native Aux Pane panel: one self-contained HTML document, no external requests, no build
 * step, no framework. It is served by the sidecar SDK at `/` and talks to the same `createApi`
 * routes the capsule uses (through the SDK's token check).
 *
 * This is the no-CDP fallback: when the renderer cannot be attached (remote session, hardened
 * build, DevTools disabled), the panel still shows live telemetry and still edits the config.
 */

export const PANEL_TITLE = 'Ember';

const STYLE = `
  :root {
    color-scheme: dark light;
    --bg: #14110d; --bg2: #241d14; --fg: #f6e7c8; --muted: rgba(246,231,200,.62);
    --line: rgba(255,193,94,.22); --accent: #ffb454; --accent2: #ff7a29;
    --ok: #4ade80; --warn: #ff7a29; --bad: #ef4444; --cold: #7dd3fc; --off: #6b7280;
  }
  @media (prefers-color-scheme: light) {
    :root { --bg: #fffdf8; --bg2: #f6eee1; --fg: #3a2c18; --muted: rgba(58,44,24,.6);
      --line: rgba(160,110,30,.22); --accent: #a4641a; --accent2: #c2691a; }
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; }
  body {
    font: 12.5px/1.4 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
    color: var(--fg);
    background: radial-gradient(120% 90% at 100% 0%, var(--bg2), var(--bg) 60%);
    padding: 12px; overflow: auto;
  }
  h1 { font-size: 12px; letter-spacing: .1em; text-transform: uppercase; margin: 0 0 2px; opacity: .62; font-weight: 600; }
  .head { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; }
  .head .grow { flex: 1; min-width: 0; }
  .title { font-size: 13px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .sub { font-size: 11px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .chip { font-size: 10px; letter-spacing: .07em; text-transform: uppercase; padding: 3px 8px; border-radius: 999px; border: 1px solid currentColor; }
  .chip[data-s="WARM"] { color: var(--accent); }
  .chip[data-s="ACTIVE"] { color: var(--ok); }
  .chip[data-s="PREHEAT_COMPACT"] { color: var(--warn); }
  .chip[data-s="HIBERNATING"] { color: var(--cold); }
  .chip[data-s="TRIPPED"] { color: var(--bad); }
  .chip[data-s="OFF"], .chip[data-s="IDLE"] { color: var(--off); }

  .grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; }
  .tile { border: 1px solid var(--line); border-radius: 10px; padding: 6px 8px; background: rgba(255,255,255,.03); }
  .tile .k { font-size: 9.5px; letter-spacing: .07em; text-transform: uppercase; color: var(--muted); }
  .tile .v { font-size: 15px; font-weight: 600; font-variant-numeric: tabular-nums; }
  .bar { height: 4px; border-radius: 999px; background: rgba(255,255,255,.09); overflow: hidden; margin: 8px 0 12px; }
  .bar > i { display: block; height: 100%; width: 0; background: linear-gradient(90deg, var(--accent), var(--accent2)); transition: width .4s ease; }

  .row { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 12px; }
  button { font: inherit; font-size: 11px; color: inherit; cursor: pointer; border-radius: 9px; padding: 6px 9px;
    background: rgba(255,255,255,.05); border: 1px solid var(--line); }
  button:hover { background: rgba(255,193,94,.16); border-color: rgba(255,193,94,.45); }
  button.on { background: rgba(74,222,128,.18); border-color: rgba(74,222,128,.5); }
  button.danger:hover { background: rgba(239,68,68,.18); border-color: rgba(239,68,68,.5); }

  section { border-top: 1px solid var(--line); padding-top: 10px; margin-top: 4px; }
  h2 { font-size: 10px; letter-spacing: .09em; text-transform: uppercase; color: var(--muted); margin: 0 0 8px; font-weight: 600; }
  .field { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
  .field label { font-size: 11.5px; }
  input[type="number"] { width: 68px; padding: 4px 6px; border-radius: 7px; font: inherit; font-size: 11.5px;
    color: inherit; background: rgba(255,255,255,.06); border: 1px solid var(--line); }
  input[type="range"] { width: 100px; accent-color: var(--accent); }
  .presets { display: inline-flex; gap: 4px; }
  .presets button { padding: 3px 6px; font-size: 10.5px; }
  .presets button.on { background: rgba(255,193,94,.24); border-color: rgba(255,193,94,.5); }
  .audit { display: flex; flex-direction: column; gap: 2px; font-size: 10.5px; color: var(--muted); }
  .audit .e { display: flex; gap: 6px; }
  .audit .e b { color: var(--fg); font-weight: 600; }
  .audit .e span { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .note { font-size: 10px; color: var(--muted); min-height: 13px; }
`;

const SCRIPT = `
  const token = new URLSearchParams(location.search).get('token') || '';
  const $ = (sel) => document.querySelector(sel);
  let state = null;

  async function call(path, body) {
    const init = { headers: {} };
    if (token) init.headers['x-sidecar-token'] = token;
    if (body) {
      init.method = 'POST';
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await fetch(path, init);
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.ok === false) throw new Error(json.error || ('HTTP ' + res.status));
    return json;
  }

  function paint(s) {
    state = s;
    const c = s.conversation || {};
    $('#title').textContent = c.title || s.headline || 'no conversation';
    $('#model').textContent = c.modelText || 'no conversation tracked';
    const chip = $('#chip');
    chip.textContent = s.status;
    chip.dataset.s = s.status;
    const tiles = [c.remainingText || '--:--', c.contextText || '—', c.hitText || '—', c.budgetText || '—'];
    document.querySelectorAll('.tile .v').forEach((el, i) => { el.textContent = tiles[i] || '—'; });
    $('#bar').style.width = Math.round((c.progress || 0) * 100) + '%';
    const arm = $('#arm');
    arm.textContent = s.armed ? 'Armed ON' : 'Armed OFF';
    arm.classList.toggle('on', Boolean(s.armed));

    for (const input of document.querySelectorAll('[data-cfg]')) {
      const key = input.dataset.cfg;
      const value = s.config ? s.config[key] : undefined;
      if (value === undefined) continue;
      if (input.type === 'checkbox') input.checked = Boolean(value);
      else if (document.activeElement !== input) {
        input.value = (key === 'warmMinTokens' || key === 'hotCompactMinTokens')
          ? String(Math.round(Number(value) / 1000))
          : (key === 'costPerPingThreshold' || key === 'hitRateThreshold')
            ? String(Number((Number(value) * 100).toFixed(2)))
            : String(value);
      }
    }
    document.querySelectorAll('[data-preset]').forEach((btn) => {
      btn.classList.toggle('on', Number(btn.dataset.preset) === Number(s.config && s.config.targetWarmMinutes));
    });
    $('#handoff').textContent = s.handoff && s.handoff.files
      ? 'handoff ' + s.handoff.clock + ' · ' + s.handoff.files + ' anchors'
      : 'no handoff yet';
    const audit = $('#audit');
    audit.textContent = '';
    for (const event of (s.audit || []).slice().reverse()) {
      const row = document.createElement('div');
      row.className = 'e';
      const b = document.createElement('b'); b.textContent = event.type;
      const span = document.createElement('span'); span.textContent = event.summary;
      const i = document.createElement('i'); i.textContent = event.clock;
      row.append(b, span, i);
      audit.append(row);
    }
  }

  async function refresh() {
    try { paint((await call('/api/state')).state); $('#note').textContent = ''; }
    catch (e) { $('#note').textContent = String(e.message || e); }
  }

  function coerce(key, input) {
    if (input.type === 'checkbox') return input.checked;
    const n = Number(input.value);
    if (!Number.isFinite(n)) return 0;
    if (key === 'warmMinTokens' || key === 'hotCompactMinTokens') return Math.round(n * 1000);
    if (key === 'costPerPingThreshold' || key === 'hitRateThreshold') return n / 100;
    return n;
  }

  document.addEventListener('click', async (event) => {
    const action = event.target.closest('[data-act]');
    if (action) {
      try { const r = await call('/api/action', { action: action.dataset.act }); paint(r.state); }
      catch (e) { $('#note').textContent = String(e.message || e); }
      return;
    }
    const preset = event.target.closest('[data-preset]');
    if (preset) {
      try { const r = await call('/api/config', { patch: { targetWarmMinutes: Number(preset.dataset.preset) } }); paint(r.state); }
      catch (e) { $('#note').textContent = String(e.message || e); }
    }
  });

  document.addEventListener('change', async (event) => {
    const key = event.target.dataset && event.target.dataset.cfg;
    if (!key) return;
    try {
      const r = await call('/api/config', { patch: { [key]: coerce(key, event.target) } });
      paint(r.state);
      $('#note').textContent = 'saved ' + key;
      setTimeout(() => { if ($('#note').textContent === 'saved ' + key) $('#note').textContent = ''; }, 2500);
    } catch (e) { $('#note').textContent = String(e.message || e); }
  });

  refresh();
  setInterval(refresh, 3000);
`;

export function renderPanelHtml() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'">
<title>${PANEL_TITLE}</title>
<style>${STYLE}</style>
</head>
<body>
  <div class="head">
    <div class="grow">
      <h1>agy-ember</h1>
      <div class="title" id="title">—</div>
      <div class="sub" id="model">—</div>
    </div>
    <span class="chip" id="chip" data-s="IDLE">IDLE</span>
  </div>

  <div class="grid">
    <div class="tile"><div class="k">Window</div><div class="v">--:--</div></div>
    <div class="tile"><div class="k">Context</div><div class="v">—</div></div>
    <div class="tile"><div class="k">Hit</div><div class="v">—</div></div>
    <div class="tile"><div class="k">Budget</div><div class="v">—</div></div>
  </div>
  <div class="bar"><i id="bar"></i></div>

  <div class="row">
    <button id="arm" data-act="arm">Armed</button>
    <button data-act="reset-window">Reset window</button>
    <button data-act="hibernate">Hibernate</button>
    <button class="danger" data-act="clear-trip">Clear trip</button>
  </div>

  <section>
    <h2>Warm budget</h2>
    <div class="field">
      <label>targetWarmMinutes</label>
      <div class="presets">
        <input type="number" min="1" max="1440" step="1" data-cfg="targetWarmMinutes">
        <button data-preset="15">15</button><button data-preset="30">30</button>
        <button data-preset="45">45</button><button data-preset="60">60</button>
        <button data-preset="90">90</button>
      </div>
    </div>
    <div class="field"><label>warmMinTokens (K)</label><input type="number" min="0" step="10" data-cfg="warmMinTokens"></div>
    <div class="field"><label>hot compact</label><span><input type="checkbox" data-cfg="hotCompactEnabled">
      <input type="number" min="0" step="10" data-cfg="hotCompactMinTokens" title="hotCompactMinTokens (K)"> K</span></div>
    <div class="field"><label>minQuotaPercent</label><span><input type="range" min="0" max="100" step="1" data-cfg="minQuotaPercent">
      <input type="number" min="0" max="100" step="1" data-mirror="minQuotaPercent"></span></div>
  </section>

  <section>
    <h2>Advanced</h2>
    <div class="field"><label>costPerPingThreshold (%)</label><input type="number" min="0" max="100" step="0.1" data-cfg="costPerPingThreshold"></div>
    <div class="field"><label>hitRateThreshold (%)</label><input type="number" min="0" max="100" step="1" data-cfg="hitRateThreshold"></div>
    <div class="field"><label>show capsule</label><input type="checkbox" data-cfg="showCapsule"></div>
  </section>

  <section>
    <h2>Recent</h2>
    <div id="handoff" class="note">no handoff yet</div>
    <div class="audit" id="audit"></div>
  </section>

  <div class="note" id="note"></div>
  <script>${SCRIPT}</script>
</body>
</html>`;
}
