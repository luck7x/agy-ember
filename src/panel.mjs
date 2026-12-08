/**
 * The native Aux Pane panel: one self-contained HTML document, no external requests, no build
 * step, no framework. It is served by the sidecar SDK at `/` and talks to the same `createApi`
 * routes the capsule uses (through the SDK's token check).
 *
 * This is the no-CDP fallback: when the renderer cannot be attached (remote session, hardened
 * build, DevTools disabled), the panel still shows live telemetry and still edits the config.
 * Layout rules match the capsule: 360 px wide, `overflow-x: hidden`, and every flex/grid child
 * gets `min-width: 0` so nothing can ever push a horizontal scrollbar.
 */

export const PANEL_TITLE = 'Ember 缓存保温';

const STYLE = `
  :root {
    color-scheme: dark light;
    --bg: #14110d; --bg2: #241d14; --fg: #f6e7c8; --muted: rgba(246,231,200,.6);
    --line: rgba(255,193,94,.22); --accent: #ffb454; --accent2: #ff7a29;
    --ok: #4ade80; --warn: #ff7a29; --bad: #ef4444; --cold: #7dd3fc; --off: #9ca3af;
  }
  @media (prefers-color-scheme: light) {
    :root { --bg: #fffdf8; --bg2: #f6eee1; --fg: #3a2c18; --muted: rgba(58,44,24,.6);
      --line: rgba(160,110,30,.22); --accent: #a4641a; --accent2: #c2691a; }
  }
  * { box-sizing: border-box; min-width: 0; }
  html, body { margin: 0; padding: 0; }
  body {
    font: 12.5px/1.45 ui-sans-serif, system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
    color: var(--fg);
    background: radial-gradient(120% 90% at 100% 0%, var(--bg2), var(--bg) 60%);
    padding: 12px;
    width: 360px; max-width: 100%;
    margin: 0 auto;
    overflow-x: hidden; overflow-y: auto;
    scrollbar-width: thin; scrollbar-color: rgba(255,193,94,.4) transparent;
  }
  body::-webkit-scrollbar { width: 6px; }
  body::-webkit-scrollbar-track { background: transparent; }
  body::-webkit-scrollbar-thumb { background: rgba(255,193,94,.4); border-radius: 999px; }

  .head { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; }
  .brand { display: flex; align-items: center; gap: 6px; flex: 1 1 auto; min-width: 0; }
  .brand-badge {
    width: 20px; height: 20px; flex: none; display: inline-flex; align-items: center; justify-content: center;
    border-radius: 7px; font-size: 12px;
    background: radial-gradient(circle at 35% 30%, rgba(255,193,94,.35), rgba(255,122,41,.12));
    border: 1px solid rgba(255,193,94,.35);
  }
  .brand-text { font-size: 13px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .chip { flex: none; font-size: 10.5px; padding: 3px 8px; border-radius: 999px; border: 1px solid currentColor; white-space: nowrap; }
  .chip[data-s="WARM"] { color: var(--accent); }
  .chip[data-s="ACTIVE"] { color: var(--ok); }
  .chip[data-s="PREHEAT_COMPACT"] { color: var(--warn); }
  .chip[data-s="HIBERNATING"] { color: var(--cold); }
  .chip[data-s="TRIPPED"] { color: var(--bad); }
  .chip[data-s="OFF"], .chip[data-s="IDLE"] { color: var(--off); }

  .guard { border: 1px solid var(--line); border-radius: 11px; padding: 8px 10px; margin-bottom: 10px; background: rgba(255,255,255,.035); }
  .guard-top { display: flex; align-items: center; gap: 6px; margin-bottom: 3px; }
  .guard-k { font-size: 9.5px; letter-spacing: .08em; color: var(--muted); flex: 1 1 auto; }
  .focus-btn {
    flex: none; font: inherit; font-size: 10px; padding: 2px 7px; border-radius: 999px; cursor: pointer;
    color: var(--accent); background: rgba(255,193,94,.14); border: 1px solid rgba(255,193,94,.45);
  }
  .focus-btn:hover { background: rgba(255,193,94,.28); }
  .focus-btn[hidden] { display: none; }
  .guard-title { font-size: 12px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .guard-model { font-size: 10.5px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .guard-hint { font-size: 10.5px; color: var(--muted); margin-top: 2px; }
  .notice { color: var(--accent); }
  .notice[hidden] { display: none; }

  .trip {
    display: flex; align-items: center; gap: 6px; cursor: pointer; font-size: 10.5px;
    padding: 6px 9px; margin-bottom: 10px; border-radius: 9px;
    color: #ffd7d7; background: rgba(239,68,68,.14); border: 1px solid rgba(239,68,68,.45);
  }
  .trip:hover { background: rgba(239,68,68,.24); }
  .trip[hidden] { display: none; }

  .grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 6px; }
  .tile { border: 1px solid var(--line); border-radius: 10px; padding: 6px 7px; background: rgba(255,255,255,.035); overflow: hidden; }
  .tile .k { font-size: 9.5px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .tile .v { font-size: 14px; font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .bar { height: 4px; border-radius: 999px; background: rgba(255,255,255,.09); overflow: hidden; margin: 8px 0 10px; }
  .bar > i { display: block; height: 100%; width: 0; background: linear-gradient(90deg, var(--accent), var(--accent2)); transition: width .4s ease; }

  .row { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; margin-bottom: 12px; }
  button { font: inherit; font-size: 11px; color: inherit; cursor: pointer; border-radius: 9px; padding: 7px 6px;
    background: rgba(255,255,255,.05); border: 1px solid var(--line); width: 100%;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  button:hover { background: rgba(255,193,94,.16); border-color: rgba(255,193,94,.45); }
  button.on { background: rgba(74,222,128,.18); border-color: rgba(74,222,128,.5); }

  section { border-top: 1px solid var(--line); padding-top: 10px; margin-top: 2px; }
  .line { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
  .line > .lbl { flex: 1 1 auto; font-size: 11.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .line > .ctl { flex: none; display: flex; align-items: center; gap: 4px; }
  .unit { font-size: 10.5px; color: var(--muted); }
  input[type="number"] { width: 62px; padding: 4px 6px; border-radius: 7px; font: inherit; font-size: 11.5px;
    text-align: right; color: inherit; background: rgba(255,255,255,.06); border: 1px solid var(--line); }
  input[type="number"]:focus { outline: none; border-color: rgba(255,193,94,.6); }
  input[type="range"] { flex: 1 1 auto; min-width: 0; accent-color: var(--accent); }

  .presets { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 5px; margin-bottom: 10px; }
  .presets button { padding: 5px 2px; font-size: 10.5px; }
  .presets button.on { background: rgba(255,193,94,.24); border-color: rgba(255,193,94,.55); }

  .sw {
    appearance: none; -webkit-appearance: none; flex: none; width: 34px; height: 18px; border-radius: 999px;
    position: relative; cursor: pointer; background: rgba(255,255,255,.14); border: 1px solid rgba(255,255,255,.16);
    transition: background .18s ease, border-color .18s ease; padding: 0;
  }
  .sw::after {
    content: ""; position: absolute; top: 1px; left: 1px; width: 14px; height: 14px; border-radius: 50%;
    background: #f4e3c4; transition: transform .18s ease, background .18s ease;
  }
  .sw:checked { background: linear-gradient(135deg, var(--accent), var(--accent2)); border-color: rgba(255,193,94,.7); }
  .sw:checked::after { transform: translateX(16px); background: #2a1c0c; }

  details > summary { cursor: pointer; list-style: none; font-size: 10.5px; color: var(--muted); margin-bottom: 8px; }
  details > summary::-webkit-details-marker { display: none; }
  details > summary::before { content: "▸ "; }
  details[open] > summary::before { content: "▾ "; }

  .foot { border-top: 1px solid var(--line); margin-top: 10px; padding-top: 8px; }
  .foot h5 { margin: 0 0 6px; font-size: 9.5px; letter-spacing: .08em; color: var(--muted); font-weight: 600; }
  .handoff { font-size: 10.5px; color: var(--muted); margin-bottom: 6px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .audit { display: flex; flex-direction: column; gap: 3px; max-height: 110px; overflow-y: auto; overflow-x: hidden; scrollbar-width: thin; }
  .audit::-webkit-scrollbar { width: 5px; }
  .audit::-webkit-scrollbar-thumb { background: rgba(255,193,94,.3); border-radius: 999px; }
  .audit .e { display: flex; gap: 6px; font-size: 10.5px; color: var(--muted); align-items: baseline; }
  .audit .e b { flex: none; color: var(--fg); font-weight: 600; }
  .audit .e span { flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .audit .e i { flex: none; opacity: .6; font-style: normal; }
  .note { font-size: 10px; color: var(--muted); min-height: 0; }
`;

const SCRIPT = `
  const token = new URLSearchParams(location.search).get('token') || '';
  const windowCascadeId = new URLSearchParams(location.search).get('conversationId') || null;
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
    if (!res.ok || json.ok === false) throw new Error(json.error || ('请求失败 ' + res.status));
    return json;
  }

  function paint(s) {
    state = s;
    const c = s.conversation || {};
    $('#chip').textContent = s.statusText || s.status;
    $('#chip').dataset.s = s.status;
    $('#title').textContent = c.title || s.headline || '暂无守护会话';
    $('#model').textContent = c.modelText || '未接入任何对话';
    $('#gate').textContent = c.gate ? c.gate.hint : '';
    const notice = $('#notice');
    notice.textContent = c.notice ? c.notice.text : '';
    notice.hidden = !c.notice;

    const trip = $('#trip');
    trip.hidden = s.status !== 'TRIPPED';
    $('#tripReason').textContent = c.tripText || '已触发保护';

    const focus = $('#focus');
    focus.hidden = !(windowCascadeId && c.cascadeId && windowCascadeId !== c.cascadeId);

    const tiles = [c.remainingText || '--:--', c.contextText || '—', c.hitText || '—', c.budgetText || '—'];
    document.querySelectorAll('.tile .v').forEach((el, i) => { el.textContent = tiles[i] || '—'; });
    $('#bar').style.width = Math.round((c.progress || 0) * 100) + '%';

    const arm = $('#arm');
    arm.textContent = s.armed ? '已开启保温' : '点击开启保温';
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
    $('#handoff').textContent = s.handoff ? s.handoff.text : '暂无冬眠断点';

    const audit = $('#audit');
    audit.textContent = '';
    for (const event of (s.audit || []).slice().reverse()) {
      const row = document.createElement('div');
      row.className = 'e';
      const b = document.createElement('b'); b.textContent = event.label || '';
      const span = document.createElement('span'); span.textContent = event.summary || '';
      const i = document.createElement('i'); i.textContent = event.clock || '';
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
    if (event.target.closest('#trip')) {
      try { paint((await call('/api/action', { action: 'clear-trip' })).state); }
      catch (e) { $('#note').textContent = String(e.message || e); }
      return;
    }
    if (event.target.closest('#focus')) {
      if (windowCascadeId) {
        try { paint((await call('/api/action', { action: 'focus-conversation', cascadeId: windowCascadeId, pin: true })).state); }
        catch (e) { $('#note').textContent = String(e.message || e); }
      }
      return;
    }
    const action = event.target.closest('[data-act]');
    if (action) {
      const next = action.dataset.act === 'arm'
        ? (state && state.armed ? 'off' : 'arm')
        : action.dataset.act;
      try { paint((await call('/api/action', { action: next })).state); }
      catch (e) { $('#note').textContent = String(e.message || e); }
      return;
    }
    const preset = event.target.closest('[data-preset]');
    if (preset) {
      try { paint((await call('/api/config', { patch: { targetWarmMinutes: Number(preset.dataset.preset) } })).state); }
      catch (e) { $('#note').textContent = String(e.message || e); }
    }
  });

  document.addEventListener('input', (event) => {
    if (event.target.dataset.cfg !== 'minQuotaPercent') return;
    for (const other of document.querySelectorAll('[data-cfg="minQuotaPercent"]')) {
      if (other !== event.target) other.value = event.target.value;
    }
  });

  document.addEventListener('change', async (event) => {
    const key = event.target.dataset && event.target.dataset.cfg;
    if (!key) return;
    try {
      const r = await call('/api/config', { patch: { [key]: coerce(key, event.target) } });
      paint(r.state);
      $('#note').textContent = '已保存';
      setTimeout(() => { if ($('#note').textContent === '已保存') $('#note').textContent = ''; }, 2000);
    } catch (e) { $('#note').textContent = String(e.message || e); }
  });

  refresh();
  setInterval(refresh, 3000);
`;

export function renderPanelHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'">
<title>${PANEL_TITLE}</title>
<style>${STYLE}</style>
</head>
<body>
  <div class="head">
    <div class="brand">
      <span class="brand-badge">🔥</span>
      <span class="brand-text">Ember 缓存保温</span>
    </div>
    <span class="chip" id="chip" data-s="IDLE">待命中</span>
  </div>

  <div class="guard">
    <div class="guard-top">
      <span class="guard-k">守护会话</span>
      <button class="focus-btn" id="focus" hidden>切到本窗</button>
    </div>
    <div class="guard-title" id="title">暂无守护会话</div>
    <div class="guard-model" id="model">未接入任何对话</div>
    <div class="guard-hint" id="gate"></div>
    <div class="guard-hint notice" id="notice" hidden></div>
  </div>

  <div class="trip" id="trip" data-act="clear-trip" hidden>
    <span>⚡ 已触发保护熔断（<b id="tripReason">已触发保护</b>）· 点击解除</span>
  </div>

  <div class="grid">
    <div class="tile"><div class="k">剩余保温</div><div class="v">--:--</div></div>
    <div class="tile"><div class="k">上下文</div><div class="v">—</div></div>
    <div class="tile"><div class="k">缓存命中</div><div class="v">—</div></div>
    <div class="tile"><div class="k">剩余额度</div><div class="v">—</div></div>
  </div>
  <div class="bar"><i id="bar"></i></div>

  <div class="row">
    <button id="arm" data-act="arm">点击开启保温</button>
    <button data-act="reset-window">重置计时</button>
    <button data-act="hibernate">立即冬眠</button>
  </div>

  <section>
    <div class="line">
      <span class="lbl">保温时长预算</span>
      <span class="ctl"><input type="number" min="1" max="1440" step="1" data-cfg="targetWarmMinutes"><span class="unit">分钟</span></span>
    </div>
    <div class="presets">
      <button data-preset="15">15分</button><button data-preset="30">30分</button>
      <button data-preset="45">45分</button><button data-preset="60">60分</button>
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
  </section>

  <section>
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
  </section>

  <div class="foot">
    <h5>断点与最近动态</h5>
    <div class="handoff" id="handoff">暂无冬眠断点</div>
    <div class="audit" id="audit"></div>
  </div>

  <div class="note" id="note"></div>
  <script>${SCRIPT}</script>
</body>
</html>`;
}
