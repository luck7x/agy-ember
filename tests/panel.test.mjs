import assert from 'node:assert/strict';
import test from 'node:test';

import { PANEL_TITLE, renderPanelHtml } from '../src/panel.mjs';

const html = renderPanelHtml();

test('the panel is one self-contained document', () => {
  assert.match(html, /^<!doctype html>/i);
  assert.match(html, new RegExp(`<title>${PANEL_TITLE}</title>`));
  assert.match(html, /<style>/);
  assert.match(html, /<script>/);
  assert.equal(/<script[^>]+src=/.test(html), false, 'no external scripts');
  assert.equal(/<link[^>]+href=/.test(html), false, 'no external stylesheets');
});

test('the panel declares a restrictive CSP for itself', () => {
  assert.match(html, /http-equiv="Content-Security-Policy"/);
  assert.match(html, /default-src 'none'/);
  assert.match(html, /connect-src 'self'/);
});

test('the panel is 352 px wide and cannot scroll sideways', () => {
  assert.match(html, /width: 352px; max-width: 100%/);
  assert.match(html, /overflow-x: hidden; overflow-y: auto/);
  assert.match(html, /\* \{ box-sizing: border-box; min-width: 0; \}/);
  assert.match(html, /grid-template-columns: repeat\(5, minmax\(0, 1fr\)\)/);
  assert.equal(html.includes('MODEL_PLACEHOLDER_'), false);
});

test('the panel has the two views, with the form only in settings', () => {
  assert.match(html, /data-view="main"/);
  assert.match(html, /data-view="settings" hidden/);
  const main = /<div data-view="main">([\s\S]*?)<div data-view="settings"/.exec(html);
  assert.ok(main, 'main view exists');
  assert.equal(/<input/.test(main[1]), false, 'no inputs on the first screen');
  assert.match(html, /id="gear"/);
  assert.match(html, /id="back"/);
});

test('the panel shows the three core metrics and the pool', () => {
  for (const label of ['当前上下文', '缓存状态', '保活剩余', '正在保活的会话']) {
    assert.ok(html.includes(label), `missing label: ${label}`);
  }
  assert.match(html, /id="pool"/);
  assert.match(html, /id="actions"/);
});

test('the panel drops the pool cap when the limit is 0', () => {
  assert.match(html, /0 = 不限，默认全部守护/);
  assert.match(html, /min="0" max="10" step="1" data-cfg="maxConcurrentSessions"/);
  assert.match(html, /\(s\.poolLimit \|\| 0\) > 0/);
});

test('the panel shows the split-pane bar and can switch panes', () => {
  assert.match(html, /id="panes"/);
  assert.match(html, /const paneList = s\.panes \|\| \[\]/);
  assert.match(html, /paneBar\.hidden = paneList\.length < 2/);
  assert.match(html, /tab\.dataset\.pane = pane\.cascadeId/);
  assert.match(html, /closest\('\[data-pane\]'\)/);
});

test('the panel exposes every config field', () => {
  for (const key of [
    'targetWarmMinutes', 'warmMinTokens', 'maxConcurrentSessions', 'hotCompactEnabled', 'hotCompactMinTokens',
    'minQuotaPercent', 'costPerPingThreshold', 'hitRateThreshold', 'showCapsule', 'autoUpdateCheck',
  ]) {
    assert.match(html, new RegExp(`data-cfg="${key}"`), key);
  }
  for (const preset of ['15', '30', '45', '60', '90']) {
    assert.match(html, new RegExp(`data-preset="${preset}"`), preset);
  }
});

test('both quota inputs exist so the number box is never blank', () => {
  const inputs = html.match(/<input[^>]*data-cfg="minQuotaPercent"/g) ?? [];
  assert.equal(inputs.length, 2, 'slider + number box, both driven by the same state');
});

test('the panel drives the same actions as the capsule', () => {
  for (const action of ['clear-trip', 'resume-conversation', 'hibernate', 'pause-conversation', 'warm-conversation']) {
    assert.ok(html.includes(action), `missing action: ${action}`);
  }
});

test('the panel talks only to its own API routes', () => {
  assert.match(html, /call\('\/api\/state'\)/);
  assert.match(html, /'\/api\/config'/);
  assert.match(html, /'\/api\/action'/);
  assert.equal(/https?:\/\/(?!www\.w3\.org)/.test(html), false, 'no absolute URLs at all');
});

test('the panel reads the sidecar token from the query string', () => {
  assert.match(html, /URLSearchParams\(location\.search\)/);
  assert.match(html, /x-sidecar-token/);
  assert.match(html, /conversationId/);
});
