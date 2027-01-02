import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { listInstallFiles } from '../src/install.mjs';
import { capsuleSource, capsuleVersion } from '../src/capsule.mjs';
import { buildAnchorUiState, hasMeaningfulContent, parseTombstoneItem, runAnchorAction } from '../src/anchor-view.mjs';
import { buildRecoveryEnvelope, writeMailbox } from '../src/mailbox.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const HOOK = path.join(ROOT, 'hooks', 'pre-invocation.mjs');

function makeSandbox() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ember-v5-anchor-'));
  const emberData = path.join(base, 'ember-data');
  const anchorData = path.join(emberData, 'anchor');
  const brain = path.join(base, 'brain');
  const workspace = path.join(base, 'ws');
  for (const d of [emberData, anchorData, brain, workspace]) fs.mkdirSync(d, { recursive: true });
  return { base, emberData, anchorData, brain, workspace };
}

function runHook(env, payload) {
  const res = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify(payload),
    env: { ...process.env, EMBER_LOG_LEVEL: 'silent', ...env },
    encoding: 'utf8',
  });
  return { status: res.status, stdout: res.stdout.trim(), stderr: res.stderr.trim() };
}

test('v5.0 sidecar removes Aux Pane, ships rules <=50 lines, skills, mailbox, and dual hooks', () => {
  const sidecar = JSON.parse(fs.readFileSync(path.join(ROOT, 'sidecars', 'ember', 'sidecar.json'), 'utf8'));
  assert.equal(sidecar.has_web_ui, false);
  assert.equal(sidecar.ui_config, undefined);
  assert.equal(sidecar.env.NODE_USE_ENV_PROXY, '0');
  assert.equal(sidecar.env.NO_PROXY, '127.0.0.1,localhost');

  const rulesText = fs.readFileSync(path.join(ROOT, 'rules', 'AGENTS.md'), 'utf8');
  const lineCount = rulesText.replace(/\r\n/g, '\n').trimEnd().split('\n').length;
  assert.ok(lineCount <= 50, `rules/AGENTS.md has ${lineCount} lines (> 50)`);
  assert.match(rulesText, /所有子代理/);
  assert.match(rulesText, /\/btw/);
  assert.match(rulesText, /next_action:\s*relay/);

  const files = listInstallFiles(ROOT);
  for (const expected of ['rules/AGENTS.md', 'skills/anchor-pivot/SKILL.md', 'skills/anchor-review/SKILL.md', 'hooks/pre-invocation.mjs', 'hooks/stop.mjs', 'src/ipc.mjs', 'src/memory.mjs', 'src/anchor-view.mjs', 'src/mailbox.mjs', 'src/actions.mjs']) {
    assert.ok(files.includes(expected), `missing install file: ${expected}`);
  }
});

test('v5.x capsule enforces zero innerHTML, zero blur, zero native select, zero scrollbar-width, and dual-mode layout', () => {
  const src = capsuleSource(ROOT);
  assert.match(capsuleVersion(ROOT), /^5\.[012]\.\d+$/);
  assert.equal(/innerHTML|insertAdjacentHTML/i.test(src), false);
  assert.equal(/<select\b|<datalist\b/i.test(src), false);
  assert.equal(/scrollbar-width|scrollbar-color/i.test(src), false);
  assert.equal(/backdrop-filter/i.test(src), false);
  assert.match(src, /width:\s*388px/);
  assert.match(src, /width:\s*696px/);
  assert.match(src, /setExpanded\(/);
  assert.match(src, /再次点击确认压缩/);
});

test('v5.0 unified PreInvocation hook combines Anchor semantic recovery + Ember file handoff via atomic mailbox', () => {
  const sb = makeSandbox();
  const prevEnv = { EMBER_DATA_DIR: process.env.EMBER_DATA_DIR, ANCHOR_DATA_DIR: process.env.ANCHOR_DATA_DIR, ANCHOR_BRAIN_DIR: process.env.ANCHOR_BRAIN_DIR };
  process.env.EMBER_DATA_DIR = sb.emberData;
  process.env.ANCHOR_DATA_DIR = sb.anchorData;
  process.env.ANCHOR_BRAIN_DIR = sb.brain;

  try {
    const cid = 'conv-combined-01';
    const artDir = path.join(sb.brain, cid);
    fs.mkdirSync(path.join(artDir, 'scratch'), { recursive: true });
    fs.writeFileSync(path.join(artDir, 'scratch', 'anchor.md'), [
      '---', 'title: Combined Test', 'epoch: 6', 'tracks: []', 'borrow_sessions: []', '---', '',
      '## 1. Goal & Frozen Scope', '- Ship v5.0 unified floating console', '',
      '## 2. 🚫 Tombstones & Rejected Paths (DO NOT REVERT)',
      '- [E6] ~~Right Aux Pane~~ → Unified Floating Console `∵` better UX',
    ].join('\n'), 'utf8');

    const envPayload = buildRecoveryEnvelope({
      cid, scope: 'main', workspaceDir: sb.workspace,
      emberHandoffMsg: '[ember] handoff 12-29 20:00 (pre-compact)\nedit: assets/capsule.js (whole)',
      emberHandoffFiles: 4, emberHandoffAt: '2026-12-29T12:00:00.000Z',
    });
    writeMailbox(cid, envPayload);

    const env = { EMBER_DATA_DIR: sb.emberData, ANCHOR_DATA_DIR: sb.anchorData, ANCHOR_BRAIN_DIR: sb.brain };
    const first = runHook(env, { conversationId: cid, artifactDirectoryPath: artDir, cwd: sb.workspace, initialNumSteps: 22, invocationNum: 0 });
    assert.equal(first.status, 0);
    const parsed = JSON.parse(first.stdout);
    assert.equal(parsed.injectSteps.length, 1);
    const msg = parsed.injectSteps[0].systemMessage.systemMessage;
    const md = parsed.injectSteps[0].systemMessage.metadata.user_markdown;
    assert.match(msg, /ANCHOR COMPACTION RECOVERY/);
    assert.match(msg, /\[ember\] handoff/);
    assert.match(md, /\[anchor\]/);
    assert.match(md, /\[ember\]/);

    // Immediate next turn is 0-byte silent
    const second = runHook(env, { conversationId: cid, artifactDirectoryPath: artDir, cwd: sb.workspace, initialNumSteps: 24, invocationNum: 0 });
    assert.equal(second.stdout, '{}');
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test('Anchor view-model & actions support rename, track mount/toggle/unmount, promote, borrow, and /btw RO inheritance', () => {
  const sb = makeSandbox();
  const prevEnv = { EMBER_DATA_DIR: process.env.EMBER_DATA_DIR, ANCHOR_DATA_DIR: process.env.ANCHOR_DATA_DIR, ANCHOR_BRAIN_DIR: process.env.ANCHOR_BRAIN_DIR };
  process.env.EMBER_DATA_DIR = sb.emberData;
  process.env.ANCHOR_DATA_DIR = sb.anchorData;
  process.env.ANCHOR_BRAIN_DIR = sb.brain;

  try {
    const cidA = 'conv-vm-a';
    const cidB = 'conv-vm-b';
    const cidBtw = 'conv-vm-btw';
    fs.mkdirSync(path.join(sb.brain, cidA, 'scratch'), { recursive: true });
    fs.mkdirSync(path.join(sb.brain, cidB, 'scratch'), { recursive: true });
    fs.writeFileSync(path.join(sb.brain, cidA, 'scratch', 'anchor.md'), [
      '---', 'title: Session A', 'epoch: 3', 'tracks: []', 'borrow_sessions: []', '---', '',
      '## 1. Goal & Frozen Scope', '- Build unified console', '',
      '## 2. 🚫 Tombstones & Rejected Paths (DO NOT REVERT)',
      '- [E3] ~~Old Panel~~ → Floating Console `∵` cleaner', '',
      '## 4. Live Blockers & Verbatim Errors', '- 无。',
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(sb.brain, cidB, 'scratch', 'anchor.md'), '---\ntitle: Session B\nepoch: 1\ntracks: []\nborrow_sessions: []\n---\n\n## 1. Goal & Frozen Scope\n- Reference notes\n', 'utf8');

    assert.equal(hasMeaningfulContent('- 无。'), false);
    assert.equal(hasMeaningfulContent('- real error'), true);
    const parsedT = parseTombstoneItem('- [E3] ~~Old Panel~~ → Floating Console `∵` cleaner');
    assert.equal(parsedT.isDiff, true);
    assert.equal(parsedT.epoch, 'E3');
    assert.equal(parsedT.oldText, 'Old Panel');
    assert.equal(parsedT.newText, 'Floating Console');
    assert.equal(parsedT.reason, 'cleaner');

    const emberState = {
      viewCascadeId: cidA,
      conversations: {
        [cidA]: { scope: 'main', contextTokens: 145000 },
        [cidBtw]: { scope: 'side_question', isSideQuestion: true, parentCascadeId: cidA, title: '支线提问', contextTokens: 42000 },
        'conv-vm-sub': { scope: 'subagent', title: '子代理', contextTokens: 90000 },
      },
    };

    assert.equal(runAnchorAction('anchor-rename-title', { cid: cidA, title: 'Renamed A' }, { emberState }).ok, true);
    assert.equal(runAnchorAction('anchor-mount-track', { cid: cidA, name: 'design-sys', mode: 'rw' }, { emberState }).ok, true);
    assert.equal(runAnchorAction('anchor-toggle-track-mode', { cid: cidA, name: 'design-sys' }, { emberState }).ok, true);
    assert.equal(runAnchorAction('anchor-mount-borrow', { cid: cidA, borrowCid: cidB }, { emberState }).ok, true);

    const vm = buildAnchorUiState({ cid: cidA, emberState });
    assert.equal(vm.title, 'Renamed A');
    assert.equal(vm.epoch, 3);
    assert.equal(vm.sections.hasBlockers, false);
    assert.equal(vm.sections.tombstoneItems.length, 1);
    assert.equal(vm.borrowList.length, 2);

    // `/btw` read-only parent inheritance
    const btwVm = buildAnchorUiState({ cid: cidBtw, emberState });
    assert.equal(btwVm.readOnly, true);
    assert.equal(btwVm.inheritedFromParent, true);
    assert.equal(btwVm.epoch, 3);
    assert.equal(btwVm.sections.tombstoneItems.length, 1);
    assert.match(btwVm.modes[0].badge, /支线 · 只读继承 E3/);
    assert.equal(runAnchorAction('anchor-rename-title', { cid: cidBtw, title: 'Hack' }, { emberState }).ok, false);
    assert.equal(runAnchorAction('anchor-rename-title', { cid: 'conv-vm-sub', title: 'Hack' }, { emberState }).ok, false);
    assert.equal(runAnchorAction('anchor-mount-track', { cid: 'conv-vm-sub', name: 'design-sys' }, { emberState }).ok, false);

    assert.equal(runAnchorAction('anchor-promote-track', { cid: cidA, name: 'promoted-track' }, { emberState }).ok, true);
    assert.equal(runAnchorAction('anchor-unmount-track', { cid: cidA, name: 'design-sys' }, { emberState }).ok, true);
    assert.equal(runAnchorAction('anchor-unmount-borrow', { cid: cidA, borrowCid: cidB }, { emberState }).ok, true);

    const vm2 = buildAnchorUiState({ cid: cidA, emberState });
    assert.equal(vm2.relayList.length, 1);
    assert.equal(vm2.relayList[0].id, 'promoted-track');
    assert.equal(vm2.borrowList.length, 0);
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test('Anchor view-model parses both H1 (# 1.) and H2 (## 1.) section headings while ignoring # comments in code fences', () => {
  const sb = makeSandbox();
  const prevEnv = { EMBER_DATA_DIR: process.env.EMBER_DATA_DIR, ANCHOR_DATA_DIR: process.env.ANCHOR_DATA_DIR, ANCHOR_BRAIN_DIR: process.env.ANCHOR_BRAIN_DIR };
  process.env.EMBER_DATA_DIR = sb.emberData;
  process.env.ANCHOR_DATA_DIR = sb.anchorData;
  process.env.ANCHOR_BRAIN_DIR = sb.brain;
  try {
    const cid = 'conv-h1-anchor';
    const artDir = path.join(sb.brain, cid);
    fs.mkdirSync(path.join(artDir, 'scratch'), { recursive: true });
    fs.writeFileSync(path.join(artDir, 'scratch', 'anchor.md'), [
      '---',
      'title: H1 标题测试',
      'epoch: 2',
      '---',
      '# 1. Goal & Frozen Scope',
      '- 升级输入框彩色圆环与实时配额',
      '```bash',
      '# 2. fake heading inside fence',
      'echo ok',
      '```',
      '',
      '# 2. 🚫 Tombstones & Rejected Paths',
      '- [E2] ~~灰字波浪线~~ → 彩色语义圆环 ∵ 直观精准',
      '',
      '# 3. Active Decisions',
      '- [E2] 走官方宿主配额通道',
      '',
      '# 4. Live Blockers',
      '- 无。',
      '',
      '# 5. Multi-AI Boundary & Next Step',
      '- 恢复后继续改造 composer-hud.js',
    ].join('\n'), 'utf8');

    const emberState = { activeCascadeId: cid, viewCascadeId: cid, conversations: { [cid]: { cascadeId: cid, scope: 'main', contextTokens: 19000 } } };
    const vm = buildAnchorUiState({ cid, emberState });
    assert.equal(vm.sections.goalItems.length >= 1, true);
    assert.match(vm.sections.goalItems[0], /升级输入框彩色圆环/);
    assert.equal(vm.sections.tombstoneItems.length, 1);
    assert.equal(vm.sections.tombstoneItems[0].isDiff, true);
    assert.equal(vm.sections.decisionItems.length, 1);
    assert.equal(vm.sections.hasBlockers, false);
    assert.equal(vm.sections.boundaryItems.length, 1);
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(sb.base, { recursive: true, force: true });
  }
});
