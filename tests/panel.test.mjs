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

test('the panel exposes the four quick actions', () => {
  for (const action of ['arm', 'reset-window', 'hibernate', 'clear-trip']) {
    assert.match(html, new RegExp(`data-act="${action}"`), action);
  }
  assert.match(html, /切到本窗/);
});

test('the panel exposes every config field the capsule does', () => {
  for (const key of [
    'targetWarmMinutes', 'warmMinTokens', 'hotCompactEnabled', 'hotCompactMinTokens',
    'minQuotaPercent', 'costPerPingThreshold', 'hitRateThreshold', 'showCapsule',
  ]) {
    assert.match(html, new RegExp(`data-cfg="${key}"`), key);
  }
  for (const preset of ['15', '30', '45', '60', '90']) {
    assert.match(html, new RegExp(`data-preset="${preset}"`), preset);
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
});

test('the panel is Chinese, 360 px wide and cannot scroll sideways', () => {
  for (const label of ['Ember 缓存保温', '守护会话', '剩余保温', '上下文', '缓存命中', '剩余额度',
    '保温时长预算', '起跳上下文门槛', '到期前趁热压缩', '最低额度保护线', '高级阈值设置', '断点与最近动态']) {
    assert.ok(html.includes(label), `missing Chinese label: ${label}`);
  }
  assert.match(html, /width: 360px; max-width: 100%/);
  assert.match(html, /overflow-x: hidden; overflow-y: auto/);
  assert.match(html, /\* \{ box-sizing: border-box; min-width: 0; \}/);
  assert.match(html, /grid-template-columns: repeat\(5, minmax\(0, 1fr\)\)/);
  assert.equal(html.includes('MODEL_PLACEHOLDER_'), false);
  assert.equal(/>Window</.test(html), false, 'no English tile labels left');
});

test('both quota inputs exist so the number box is never blank', () => {
  const inputs = html.match(/<input[^>]*data-cfg="minQuotaPercent"/g) ?? [];
  assert.equal(inputs.length, 2, 'slider + number box, both driven by the same state');
  assert.match(html, /<input[^>]*type="range"[^>]*data-cfg="minQuotaPercent"/);
  assert.match(html, /<input[^>]*type="number"[^>]*data-cfg="minQuotaPercent"/);
});
