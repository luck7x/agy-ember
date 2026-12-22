/**
 * The native Aux Pane panel (v2): same view model as the capsule, same two views, 352 px wide,
 * `overflow-x: hidden`, `min-width: 0` everywhere. Served by the sidecar SDK at `/`.
 *
 * This is the no-CDP fallback: when the renderer cannot be attached, the panel still shows the
 * current conversation, the pool and every setting.
 */

export const PANEL_TITLE = 'Ember';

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
    color: var(--fg); background: radial-gradient(120% 90% at 100% 0%, var(--bg2), var(--bg) 60%);
    padding: 12px; width: 352px; max-width: 100%; margin: 0 auto;
    overflow-x: hidden; overflow-y: auto; scrollbar-width: thin; scrollbar-color: rgba(255,193,94,.4) transparent;
  }
  body::-webkit-scrollbar { width: 6px; }
  body::-webkit-scrollbar-thumb { background: rgba(255,193,94,.4); border-radius: 999px; }

  .head { display: flex; align-items: center; gap: 6px; margin-bottom: 10px; }
  .brand { display: flex; align-items: center; gap: 6px; flex: 1 1 auto; min-width: 0; }
  .brand-badge { width: 20px; height: 20px; flex: none; display: inline-flex; align-items: center; justify-content: center;
    border-radius: 7px; font-size: 12px; background: radial-gradient(circle at 35% 30%, rgba(255,193,94,.35), rgba(255,122,41,.12));
    border: 1px solid rgba(255,193,94,.35); }
  .brand-text { font-size: 13px; font-weight: 600; }
  .pillbtn { flex: none; font: inherit; font-size: 10.5px; padding: 3px 8px; border-radius: 999px; cursor: pointer;
    color: var(--accent); background: rgba(255,193,94,.14); border: 1px solid rgba(255,193,94,.4); white-space: nowrap; }
  .pillbtn.on { color: var(--ok); background: rgba(74,222,128,.18); border-color: rgba(74,222,128,.5); }
  .icon { flex: none; border: 0; background: transparent; color: inherit; opacity: .6; cursor: pointer; font-size: 14px; padding: 2px 4px; }
  .icon:hover { opacity: 1; }

  .card { border: 1px solid var(--line); border-radius: 12px; padding: 9px 10px; margin-bottom: 10px; background: rgba(255,255,255,.035); }
  .card-title { font-size: 12.5px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .card-sub { font-size: 10.5px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .notice { font-size: 10.5px; color: var(--accent); margin-top: 3px; }
  .notice[hidden] { display: none; }
  .upd { display: flex; align-items: center; gap: 6px; padding: 6px 8px; border-radius: 10px; margin-bottom: 8px;
    background: rgba(74,222,128,.1); border: 1px solid rgba(74,222,128,.35); font-size: 10.5px; }
  .upd[hidden] { display: none; }
  .upd-msg { flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

  .metrics { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; margin: 9px 0 8px; }
  .metric { border: 1px solid var(--line); border-radius: 10px; padding: 7px 8px; background: rgba(255,255,255,.035); overflow: hidden; }
  .metric .k { font-size: 9.5px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .metric .v { font-size: 17px; font-weight: 700; font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .metric .v.hot { color: var(--accent); }
  .metric .v.cold { color: var(--off); }
  .metric .s { font-size: 9.5px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

  .panes { display: flex; gap: 4px; margin-bottom: 8px; overflow-x: auto; scrollbar-width: none; }
  .panes::-webkit-scrollbar { display: none; }
  .panes[hidden] { display: none; }
  .pane { flex: 1 1 0; min-width: 0; font: inherit; font-size: 10px; padding: 3px 7px; border-radius: 999px;
    cursor: pointer; color: inherit; opacity: .6; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    background: rgba(255,255,255,.04); border: 1px solid var(--line); }
  .pane.on { opacity: 1; color: var(--accent); background: rgba(255,193,94,.18); border-color: rgba(255,193,94,.5); }
  .pane .dotmark { display: inline-block; width: 5px; height: 5px; border-radius: 50%; background: var(--ok); margin-left: 4px; vertical-align: middle; }
  .bar { height: 3px; border-radius: 999px; background: rgba(255,255,255,.09); overflow: hidden; margin-bottom: 9px; }
  .bar > i { display: block; height: 100%; width: 0; background: linear-gradient(90deg, var(--accent), var(--accent2)); transition: width .4s ease; }

  .row { display: grid; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); gap: 6px; margin-bottom: 10px; }
  button { font: inherit; font-size: 11px; color: inherit; cursor: pointer; border-radius: 9px; padding: 7px 6px;
    background: rgba(255,255,255,.05); border: 1px solid var(--line);
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .row > button, .presets > button { width: 100%; }
  button:hover { background: rgba(255,193,94,.16); border-color: rgba(255,193,94,.45); }
  button.danger { color: #ffb4b4; border-color: rgba(239,68,68,.4); }
  button.danger:hover { background: rgba(239,68,68,.2); }

  section { border-top: 1px solid var(--line); padding-top: 9px; margin-top: 2px; }
  h5 { margin: 0 0 7px; font-size: 9.5px; letter-spacing: .08em; color: var(--muted); font-weight: 600; }
  .pool { display: flex; flex-direction: column; gap: 5px; }
  .pool .row-item { display: flex; align-items: center; gap: 6px; font-size: 10.5px; }
  .pool .t { flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .pool .n { flex: none; color: var(--muted); font-variant-numeric: tabular-nums; }
  .pool .stop { flex: none; width: auto; font-size: 9.5px; padding: 1px 6px; border-radius: 999px; }
  .pool .stop:hover { background: rgba(239,68,68,.22); border-color: rgba(239,68,68,.5); }
  .pool .here { color: var(--accent); }
  .empty { font-size: 10.5px; color: var(--muted); }
  .hint { font-size: 10px; color: var(--muted); margin: -4px 0 8px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

  .line { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
  .line > .lbl { flex: 1 1 auto; font-size: 11.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .line > .ctl { flex: none; display: flex; align-items: center; gap: 4px; }
  .unit { font-size: 10.5px; color: var(--muted); }
  input[type="number"] { width: 60px; padding: 4px 6px; border-radius: 7px; font: inherit; font-size: 11.5px;
    text-align: right; color: inherit; background: rgba(255,255,255,.06); border: 1px solid var(--line); }
  input[type="number"]:focus { outline: none; border-color: rgba(255,193,94,.6); }
  input[type="range"] { flex: 1 1 auto; min-width: 0; accent-color: var(--accent); }
  .presets { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 5px; margin-bottom: 9px; }
  .presets button { padding: 5px 2px; font-size: 10.5px; }
  .presets button.on { background: rgba(255,193,94,.24); border-color: rgba(255,193,94,.55); }
  .win-warm { display: flex; flex-direction: column; gap: 5px; margin-top: 2px; }
  .win-warm-head { display: flex; align-items: center; justify-content: space-between; font-size: 10px; color: var(--muted); }
  .win-presets { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 4px; }
  .win-presets button { width: 100%; padding: 3px 1px; border-radius: 6px; font-size: 10px; }
  .win-presets button.on { background: rgba(255,193,94,.24); border-color: rgba(255,193,94,.55); color: var(--accent); }

  .sw { appearance: none; -webkit-appearance: none; flex: none; width: 34px; height: 18px; border-radius: 999px;
    position: relative; cursor: pointer; background: rgba(255,255,255,.14); border: 1px solid rgba(255,255,255,.16);
    transition: background .18s ease, border-color .18s ease; padding: 0; }
  .sw::after { content: ""; position: absolute; top: 1px; left: 1px; width: 14px; height: 14px; border-radius: 50%;
    background: #f4e3c4; transition: transform .18s ease, background .18s ease; }
  .sw:checked { background: linear-gradient(135deg, var(--accent), var(--accent2)); border-color: rgba(255,193,94,.7); }
  .sw:checked::after { transform: translateX(16px); background: #2a1c0c; }

  details > summary { cursor: pointer; list-style: none; font-size: 10.5px; color: var(--muted); margin-bottom: 8px; }
  details > summary::-webkit-details-marker { display: none; }
  details > summary::before { content: "▸ "; }
  details[open] > summary::before { content: "▾ "; }

  .audit { display: flex; flex-direction: column; gap: 3px; max-height: 100px; overflow-y: auto; overflow-x: hidden; }
  .audit .e { display: flex; gap: 6px; font-size: 10.5px; color: var(--muted); align-items: baseline; }
  .audit .e b { flex: none; color: var(--fg); font-weight: 600; }
  .audit .e span { flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .audit .e i { flex: none; opacity: .6; font-style: normal; }
  .note { font-size: 10px; color: var(--muted); min-height: 0; }
  [hidden] { display: none !important; }
`;

const SCRIPT = `
  const token = new URLSearchParams(location.search).get('token') || '';
  const ownCascadeId = new URLSearchParams(location.search).get('conversationId') || null;
  const $ = (sel) => document.querySelector(sel);
  let state = null;
  let view = 'main';

  async function call(path, body) {
    const init = { headers: {} };
    if (token) init.headers['x-sidecar-token'] = token;
    if (body) { init.method = 'POST'; init.headers['content-type'] = 'application/json'; init.body = JSON.stringify(body); }
    const res = await fetch(path, init);
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.ok === false) throw new Error(json.error || ('请求失败 ' + res.status));
    return json;
  }

  function showView(next) {
    view = next === 'settings' ? 'settings' : 'main';
    $('[data-view="main"]').hidden = view !== 'main';
    $('[data-view="settings"]').hidden = view !== 'settings';
  }

  function paint(s) {
    state = s;
    const v = s.view || {};
    $('#arm').textContent = s.armed ? '保活开启' : '保活已关';
    $('#arm').classList.toggle('on', Boolean(s.armed));
    const upd = s.update || {};
    const updBox = $('#upd');
    if (updBox) {
      const showUpd = Boolean(upd.hasUpdate && upd.latestVersion);
      updBox.hidden = !showUpd;
      if (showUpd) {
        $('#upd-msg').textContent = '发现新版本 v' + upd.latestVersion;
        $('#upd-msg').title = upd.notes
          ? ('当前 v' + (upd.currentVersion || '') + ' -> v' + upd.latestVersion + '\n' + upd.notes)
          : ('当前 v' + (upd.currentVersion || '') + ' -> v' + upd.latestVersion);
      }
      $('#upd-go').disabled = upd.status === 'updating';
      $('#upd-go').textContent = upd.status === 'updating' ? '更新中…' : '立即更新';
    }
    const updCheck = $('#upd-check');
    if (updCheck) {
      updCheck.disabled = false;
      updCheck.textContent = upd.hasUpdate ? '立即更新' : '检查更新';
      updCheck.dataset.updAction = upd.hasUpdate ? 'apply-update' : 'check-update';
    }
    const verEl = $('#ver');
    if (verEl) {
      const cur = upd.currentVersion || s.pluginVersion || '3.6.1';
      const suffix = upd.hasUpdate
        ? (' · 有新版 v' + upd.latestVersion)
        : upd.status === 'error' && upd.error
          ? ' · 检查失败'
          : upd.checkedAt
            ? ' · 已是最新'
            : '';
      verEl.textContent = '版本 v' + cur + suffix;
    }

    $('#title').textContent = v.title || '暂无会话';
    $('#sub').textContent = v.modelText || '未接入任何对话';
    const notice = $('#notice');
    notice.textContent = v.notice ? v.notice.text : '';
    notice.hidden = !v.notice;

    const paneList = s.panes || [];
    const paneBar = $('#panes');
    paneBar.hidden = paneList.length < 2;
    if (paneBar.hidden) {
      paneBar.textContent = '';
      paneBar.dataset.sig = '';
    } else {
      const paneSig = JSON.stringify(paneList.map((p) => [p.cascadeId, p.focused, p.contextText, p.statusText]));
      if (paneBar.dataset.sig !== paneSig) {
        paneBar.dataset.sig = paneSig;
        paneBar.textContent = '';
        for (const pane of paneList) {
          const tab = document.createElement('button');
          tab.className = 'pane' + (pane.focused ? ' on' : '');
          tab.dataset.pane = pane.cascadeId;
          tab.title = pane.title + ' · ' + pane.statusText;
          tab.textContent = pane.side + ' · ' + pane.contextText;
          if (pane.focused) tab.insertAdjacentHTML('beforeend', '<span class="dotmark"></span>');
          paneBar.append(tab);
        }
      }
    }

    $('#m-context').textContent = v.contextText || '—';
    $('#s-context').textContent = v.contextLabel || '';
    $('#m-cache').textContent = v.cacheText || '—';
    $('#m-cache').className = 'v ' + (v.cacheTone === 'hot' ? 'hot' : 'cold');
    $('#s-cache').textContent = v.cacheSub || '';
    $('#m-remaining').textContent = v.warming ? (v.remainingText || '--:--') : (v.remainingValue || '免保');
    $('#s-remaining').textContent = v.warmText || '';
    $('#bar').style.width = Math.round((v.progress || 0) * 100) + '%';
    const winWarm = $('#win-warm');
    if (winWarm) winWarm.hidden = !v.cascadeId;
    const defMin = (s.config && s.config.targetWarmMinutes) || 45;
    if ($('#win-warm-lbl') && v.cascadeId) {
      $('#win-warm-lbl').textContent = v.customWarmMinutes != null
        ? '本窗保活时长 · 独立 ' + v.customWarmMinutes + '分'
        : '本窗保活时长 · 跟随默认 (' + defMin + '分)';
    }
    document.querySelectorAll('[data-win-preset]').forEach((btn) => {
      const val = Number(btn.dataset.winPreset);
      const active = v.customWarmMinutes == null ? val === 0 : val === Number(v.customWarmMinutes);
      btn.classList.toggle('on', active);
    });
    const winRow = $('#win-row');
    if (winRow) winRow.hidden = !v.cascadeId;
    const winInput = $('#win-input');
    if (winInput && document.activeElement !== winInput) {
      winInput.value = v.customWarmMinutes != null ? String(v.customWarmMinutes) : '';
      winInput.placeholder = String(defMin);
    }

    const actions = $('#actions');
    const signature = JSON.stringify([v.cascadeId, v.warming, v.paused, s.status, v.contextTokens, v.canHotCompact]);
    if (actions.dataset.sig !== signature) {
      actions.dataset.sig = signature;
      actions.textContent = '';
      const add = (label, act, cls) => {
        const b = document.createElement('button');
        b.textContent = label;
        b.dataset.act = act;
        if (cls) b.className = cls;
        actions.append(b);
      };
      if (s.status === 'TRIPPED') add('⚡ 解除暂停恢复保活', 'clear-trip');
      else if (v.paused) add('恢复此会话保活', 'resume-conversation');
      else if (v.warming) {
        if (v.canHotCompact) add('立即趁热压缩休眠', 'compact-now');
        else add('立即休眠存断点', 'hibernate');
        add('暂停此会话', 'pause-conversation', 'danger');
      }
      else if ((v.contextTokens || 0) > 20000) add('强制保活此会话', 'warm-conversation');
    }

    $('#pool-title').textContent = (s.poolLimit || 0) > 0
      ? '正在保活的会话 (' + (s.pool || []).length + '/' + s.poolLimit + ')'
      : '正在保活的会话 (' + (s.pool || []).length + ')';
    const limit = (s.config && s.config.maxConcurrentSessions) || 0;
    $('#pool-hint').textContent = limit > 0 ? '最多同时守护 ' + limit + ' 个' : '0 = 不限，默认全部守护';
    const pool = $('#pool');
    const poolSig = JSON.stringify(s.pool || []);
    if (pool.dataset.sig !== poolSig) {
      pool.dataset.sig = poolSig;
      pool.textContent = '';
      if (!(s.pool || []).length) {
        const empty = document.createElement('div');
        empty.className = 'empty';
        empty.textContent = '暂无后台保活会话';
        pool.append(empty);
      }
      for (const item of s.pool || []) {
        const row = document.createElement('div');
        row.className = 'row-item';
        const t = document.createElement('span');
        t.className = 't' + (item.isView ? ' here' : '');
        t.textContent = (item.isView ? '本窗 · ' : '') + item.title;
        const n = document.createElement('span');
        n.className = 'n';
        n.textContent = item.contextText + ' · ' + (item.running ? '运行中' : item.remainingText) + ' · ' + item.hitText;
        const stop = document.createElement('button');
        stop.className = 'stop';
        stop.textContent = item.hibernated ? '删除' : '停止';
        stop.dataset.stop = item.cascadeId;
        row.append(t, n, stop);
        pool.append(row);
      }
    }

    for (const input of document.querySelectorAll('[data-cfg]')) {
      const key = input.dataset.cfg;
      const value = s.config ? s.config[key] : undefined;
      if (value === undefined) continue;
      if (input.type === 'checkbox') input.checked = Boolean(value);
      else if (document.activeElement !== input) {
        input.value = ['warmMinTokens', 'hotCompactMinTokens', 'heavyCompactMinTokens'].includes(key)
          ? String(Math.round(Number(value) / 1000))
          : (key === 'costPerPingThreshold' || key === 'hitRateThreshold')
            ? String(Number((Number(value) * 100).toFixed(2)))
            : String(value);
      }
    }
    document.querySelectorAll('[data-preset]').forEach((btn) => {
      btn.classList.toggle('on', Number(btn.dataset.preset) === Number(s.config && s.config.targetWarmMinutes));
    });

    const audit = $('#audit');
    const auditSig = JSON.stringify(s.audit || []);
    if (audit.dataset.sig !== auditSig) {
      audit.dataset.sig = auditSig;
      audit.textContent = '';
      if (!(s.audit || []).length) {
        const empty = document.createElement('div');
        empty.className = 'empty';
        empty.textContent = '暂无续命或压缩记录';
        audit.append(empty);
      }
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
  }

  async function refresh() {
    try {
      const data = await call('/api/state');
      if (ownCascadeId && !data.state.viewCascadeId) await call('/api/action', { action: 'view', cascadeId: ownCascadeId });
      paint(data.state);
      $('#note').textContent = '';
    } catch (e) { $('#note').textContent = String(e.message || e); }
  }

  function coerce(key, input) {
    if (input.type === 'checkbox') return input.checked;
    const n = Number(input.value);
    if (!Number.isFinite(n)) return 0;
    if (['warmMinTokens', 'hotCompactMinTokens', 'heavyCompactMinTokens'].includes(key)) return Math.round(n * 1000);
    if (key === 'costPerPingThreshold' || key === 'hitRateThreshold') return n / 100;
    return n;
  }

  document.addEventListener('click', async (event) => {
    if (event.target.closest('#gear')) { showView('settings'); return; }
    if (event.target.closest('#back')) { showView('main'); return; }
    if (event.target.closest('#arm')) {
      const next = state && state.armed ? 'off' : 'arm';
      try { paint((await call('/api/action', { action: next })).state); }
      catch (e) { $('#note').textContent = String(e.message || e); }
      return;
    }
    if (event.target.closest('#upd-go') || event.target.closest('#upd-check')) {
      const btn = event.target.closest('#upd-go') || event.target.closest('#upd-check');
      const action = btn.id === 'upd-go' ? 'apply-update' : (btn.dataset.updAction || 'check-update');
      btn.disabled = true;
      btn.textContent = action === 'apply-update' ? '更新中…' : '检查中…';
      try {
        const res = await call('/api/action', { action });
        paint(res.state);
        if (action === 'apply-update' && res.result && res.result.updated) {
          $('#note').textContent = '已更新至 v' + res.result.version + '，正在重启服务…';
        } else if (action === 'check-update') {
          $('#note').textContent = (res.state && res.state.update && res.state.update.hasUpdate)
            ? ('发现新版本 v' + res.state.update.latestVersion)
            : '当前已是最新版本';
        }
      } catch (e) {
        btn.disabled = false;
        btn.textContent = action === 'apply-update' ? '立即更新' : '检查更新';
        $('#note').textContent = String(e.message || e);
      }
      return;
    }
    if (event.target.closest('#upd-no')) {
      try { paint((await call('/api/action', { action: 'dismiss-update', version: state && state.update ? state.update.latestVersion : null })).state); }
      catch (e) { $('#note').textContent = String(e.message || e); }
      return;
    }
    const stop = event.target.closest('[data-stop]');
    if (stop) {
      try { paint((await call('/api/action', { action: 'pause-conversation', cascadeId: stop.dataset.stop })).state); }
      catch (e) { $('#note').textContent = String(e.message || e); }
      return;
    }
    const pane = event.target.closest('[data-pane]');
    if (pane) {
      try { paint((await call('/api/action', { action: 'view', cascadeId: pane.dataset.pane })).state); }
      catch (e) { $('#note').textContent = String(e.message || e); }
      return;
    }
    const action = event.target.closest('[data-act]');
    if (action) {
      const cascadeId = state && state.view ? state.view.cascadeId : null;
      try { paint((await call('/api/action', { action: action.dataset.act, cascadeId })).state); }
      catch (e) { $('#note').textContent = String(e.message || e); }
      return;
    }
    const winPreset = event.target.closest('[data-win-preset]');
    if (winPreset) {
      const cascadeId = state && state.view ? state.view.cascadeId : null;
      if (!cascadeId) return;
      const minutes = Number(winPreset.dataset.winPreset) > 0 ? Number(winPreset.dataset.winPreset) : null;
      try { paint((await call('/api/action', { action: 'set-warm-minutes', cascadeId, minutes })).state); }
      catch (e) { $('#note').textContent = String(e.message || e); }
      return;
    }
    if (event.target.closest('#win-reset')) {
      const cascadeId = state && state.view ? state.view.cascadeId : null;
      if (!cascadeId) return;
      try { paint((await call('/api/action', { action: 'set-warm-minutes', cascadeId, minutes: null })).state); }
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
    if (event.target.id === 'win-input') {
      const cascadeId = state && state.view ? state.view.cascadeId : null;
      if (!cascadeId) return;
      const raw = String(event.target.value || '').trim();
      const minutes = raw === '' || Number(raw) <= 0 ? null : Math.round(Number(raw));
      try {
        const r = await call('/api/action', { action: 'set-warm-minutes', cascadeId, minutes });
        paint(r.state);
        $('#note').textContent = '已保存';
        setTimeout(() => { if ($('#note').textContent === '已保存') $('#note').textContent = ''; }, 2000);
      } catch (e) { $('#note').textContent = String(e.message || e); }
      return;
    }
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
    <div class="brand"><span class="brand-badge">🔥</span><span class="brand-text">Ember</span></div>
    <button class="pillbtn" id="arm">保活开启</button>
    <button class="icon" id="gear" title="设置" aria-label="设置">⚙</button>
  </div>

  <div data-view="main">
    <div class="upd" id="upd" hidden>
      <span class="upd-msg" id="upd-msg">发现新版本</span>
      <button class="pillbtn on" id="upd-go">立即更新</button>
      <button class="icon" id="upd-no" title="忽略此版本" aria-label="忽略此版本">×</button>
    </div>
    <div class="panes" id="panes" hidden></div>
    <div class="card">
      <div class="card-title" id="title">暂无会话</div>
      <div class="card-sub" id="sub">未接入任何对话</div>
      <div class="notice" id="notice" hidden></div>
      <div class="metrics">
        <div class="metric"><div class="k">当前上下文</div><div class="v" id="m-context">—</div><div class="s" id="s-context"></div></div>
        <div class="metric"><div class="k">缓存状态</div><div class="v" id="m-cache">—</div><div class="s" id="s-cache"></div></div>
        <div class="metric"><div class="k">保活剩余</div><div class="v" id="m-remaining">—</div><div class="s" id="s-remaining"></div></div>
      </div>
      <div class="bar"><i id="bar"></i></div>
      <div class="win-warm" id="win-warm" hidden>
        <div class="win-warm-head"><span id="win-warm-lbl">本窗保活时长</span></div>
        <div class="win-presets">
          <button data-win-preset="0">默认</button><button data-win-preset="15">15分</button>
          <button data-win-preset="30">30分</button><button data-win-preset="45">45分</button>
          <button data-win-preset="60">60分</button><button data-win-preset="90">90分</button>
        </div>
      </div>
    </div>

    <div class="row" id="actions"></div>

    <section>
      <h5 id="pool-title">正在保活的会话 (0/3)</h5>
      <div class="pool" id="pool"></div>
    </section>
  </div>

  <div data-view="settings" hidden>
    <div class="line" style="margin-bottom:10px">
      <span class="lbl" style="font-weight:600">设置</span>
      <button class="pillbtn" id="back">← 返回</button>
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
    <div class="line" id="win-row" hidden>
      <span class="lbl">本窗独立时长</span>
      <span class="ctl">
        <input type="number" min="1" max="1440" step="1" id="win-input" placeholder="默认" aria-label="本窗独立保活时长">
        <span class="unit">分</span>
        <button class="pillbtn" id="win-reset">默认</button>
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
    <div class="hint" id="pool-hint">0 = 不限，默认全部守护</div>
    <div class="line">
      <span class="lbl">到期趁热压缩</span>
      <span class="ctl">
        <input type="number" min="0" step="10" data-cfg="hotCompactMinTokens" title="压缩门槛（K）"><span class="unit">K</span>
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
        <input type="number" min="0" max="100" step="1" data-cfg="minQuotaPercent" aria-label="最低额度底线（百分比）"><span class="unit">%</span>
      </span>
    </div>

    <section>
      <details>
        <summary>高级阈值</summary>
        <div class="line"><span class="lbl">单次最大扣费比</span><span class="ctl"><input type="number" min="0" max="100" step="0.1" data-cfg="costPerPingThreshold"><span class="unit">%</span></span></div>
        <div class="line"><span class="lbl">最低缓存命中率</span><span class="ctl"><input type="number" min="0" max="100" step="1" data-cfg="hitRateThreshold"><span class="unit">%</span></span></div>
        <div class="line"><span class="lbl">显示窗口悬浮胶囊</span><span class="ctl"><input type="checkbox" class="sw" data-cfg="showCapsule" aria-label="显示窗口悬浮胶囊"></span></div>
        <div class="line"><span class="lbl">自动检查更新</span><span class="ctl"><input type="checkbox" class="sw" data-cfg="autoUpdateCheck" aria-label="自动检查更新"></span></div>
      </details>
    </section>

    <section>
      <h5>最近续命 / 压缩记录</h5>
      <div class="audit" id="audit"></div>
    </section>
    <div class="line" style="margin-top:8px;margin-bottom:2px">
      <span class="lbl" id="ver">版本 v3.6.1</span>
      <span class="ctl"><button class="pillbtn" id="upd-check">检查更新</button></span>
    </div>
    <div class="note" id="note"></div>
  </div>

  <script>${SCRIPT}</script>
</body>
</html>`;
}
