import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const preHook = path.join(import.meta.dirname, '..', 'hooks', 'pre-invocation.mjs');
const stopHook = path.join(import.meta.dirname, '..', 'hooks', 'stop.mjs');

function makeDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'ember-hook-v5-')); }

function writeMailboxFile(dir, cid, envelope) {
  const mdir = path.join(dir, 'mailbox');
  fs.mkdirSync(mdir, { recursive: true });
  fs.writeFileSync(path.join(mdir, `${cid}.json`), JSON.stringify(envelope), 'utf8');
}

function runPre(dataDir, payload) {
  const res = spawnSync(process.execPath, [preHook], {
    input: JSON.stringify(payload),
    env: { ...process.env, EMBER_DATA_DIR: dataDir, EMBER_LOG_LEVEL: 'silent' },
    encoding: 'utf8',
  });
  return { stdout: res.stdout.trim(), stderr: res.stderr.trim(), status: res.status };
}

test('the first invocation atomically consumes mailbox/<cid>.json once, second is silent {}', () => {
  const dir = makeDir();
  writeMailboxFile(dir, 'cid-1', {
    kind: 'recovery',
    systemMessage: '[ember] handoff 12-08 15:40 (pre-compaction)\nedit: src/scheduler.mjs (whole)',
    userMarkdown: '**[ember]** restored 3 file anchors from 2026-12-08T07:40:00.000Z',
  });

  const first = runPre(dir, { conversationId: 'cid-1', initialNumSteps: 42, hookEventName: 'PreInvocation', invocationNum: 0 });
  assert.equal(first.status, 0);
  const payload = JSON.parse(first.stdout);
  assert.equal(payload.injectSteps.length, 1);
  assert.match(payload.injectSteps[0].systemMessage.systemMessage, /^\[ember\] handoff/);
  assert.match(payload.injectSteps[0].systemMessage.metadata.user_markdown, /restored 3 file anchors/);
  assert.equal(fs.existsSync(path.join(dir, 'mailbox', 'cid-1.json')), false, 'mailbox consumed atomically');

  const second = runPre(dir, { conversationId: 'cid-1', initialNumSteps: 43, invocationNum: 1 });
  assert.equal(second.status, 0);
  assert.equal(second.stdout, '{}');
});

test('unknown conversation, missing mailbox, garbage/empty stdin, or corrupt mailbox never break agent loop', () => {
  const dir = makeDir();
  assert.equal(runPre(dir, { conversationId: 'cid-other', initialNumSteps: 1 }).stdout, '{}');

  const garbage = spawnSync(process.execPath, [preHook], { input: 'not json', env: { ...process.env, EMBER_DATA_DIR: dir }, encoding: 'utf8' });
  assert.equal(garbage.status, 0);
  assert.equal(garbage.stdout.trim(), '{}');

  const empty = spawnSync(process.execPath, [preHook], { input: '', env: { ...process.env, EMBER_DATA_DIR: dir }, encoding: 'utf8' });
  assert.equal(empty.status, 0);
  assert.equal(empty.stdout.trim(), '{}');

  fs.mkdirSync(path.join(dir, 'mailbox'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'mailbox', 'cid-corrupt.json'), '{ broken');
  const corrupt = runPre(dir, { conversationId: 'cid-corrupt', initialNumSteps: 1 });
  assert.equal(corrupt.status, 0);
  assert.equal(corrupt.stdout, '{}');
});

test('both hook files stay tiny and have zero static ../src imports', () => {
  for (const file of [preHook, stopHook]) {
    const src = fs.readFileSync(file, 'utf8');
    assert.ok(Buffer.byteLength(src, 'utf8') < 6000, `${path.basename(file)} exceeds 6 KB`);
    assert.equal(/from\s+['"]\.\.\/src\//.test(src), false, `${path.basename(file)} must not statically import ../src/`);
  }
});

test('hooks.json declares PreInvocation and Stop handlers with <=10s timeout and existing scripts', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'hooks.json'), 'utf8'));
  const rootKey = Object.keys(manifest)[0];
  const pre = manifest[rootKey].PreInvocation;
  const stop = manifest[rootKey].Stop;
  assert.equal(pre.length, 1);
  assert.equal(stop.length, 1);
  assert.match(pre[0].command, /hooks[\\/]pre-invocation\.mjs$/);
  assert.match(stop[0].command, /hooks[\\/]stop\.mjs$/);
  assert.ok(pre[0].timeout <= 10 && stop[0].timeout <= 10);
  for (const h of [pre[0], stop[0]]) {
    const declared = path.join(import.meta.dirname, '..', h.command.replace(/^node\s+/, '').replace(/^\.\//, ''));
    assert.ok(fs.existsSync(declared), `missing hook script: ${declared}`);
  }
});

test('Mode B relay_warn mailbox delivers during multi-step tool loop (invocationNum > 0) for main only', () => {
  const dir = makeDir();
  writeMailboxFile(dir, 'cid-relay', {
    kind: 'relay_warn',
    systemMessage: '[EMBER AUTO-RELAY READY: 235K >= 230K] flush anchor.md with next_action: relay',
    userMarkdown: '',
  });
  // Subagent ignores relay_warn and leaves mailbox intact for main
  const sub = runPre(dir, { conversationId: 'cid-relay', isSubagent: true, invocationNum: 3 });
  assert.equal(sub.stdout, '{}');
  assert.equal(fs.existsSync(path.join(dir, 'mailbox', 'cid-relay.json')), true);

  // Main consumes on tool round invocationNum=4
  const main = runPre(dir, { conversationId: 'cid-relay', invocationNum: 4 });
  const parsed = JSON.parse(main.stdout);
  assert.equal(parsed.injectSteps.length, 1);
  assert.match(parsed.injectSteps[0].systemMessage.systemMessage, /EMBER AUTO-RELAY READY/);
  assert.equal(fs.existsSync(path.join(dir, 'mailbox', 'cid-relay.json')), false);
});

test('E01, E03 & E07: pingText, /compact, and <SYSTEM_MESSAGE>...sender= subagents never steal dual-slot mailboxes', () => {
  const dir = makeDir();
  const mdir = path.join(dir, 'mailbox');
  fs.mkdirSync(mdir, { recursive: true });
  const recFile = path.join(mdir, 'cid-dual.recovery.json');
  const noteFile = path.join(mdir, 'cid-dual.notice.json');

  fs.writeFileSync(recFile, JSON.stringify({
    kind: 'recovery',
    scope: 'main',
    hasMechanicalHandoff: false,
    pingText: 'Custom keep-warm ping',
    systemMessage: '[ANCHOR COMPACTION RECOVERY · anchor.md | epoch: E2]\n- Keep ship clean',
    userMarkdown: '**[anchor]** restored E2',
  }), 'utf8');
  fs.writeFileSync(noteFile, JSON.stringify({
    kind: 'mount_sync',
    pingText: 'Custom keep-warm ping',
    systemMessage: '[MOUNTED TRACK: agy-ember]',
    userMarkdown: '**[anchor]** mounted #agy-ember',
  }), 'utf8');

  // 1. Default pingText, custom pingText, and /compact all emit {} without consuming either slot!
  assert.equal(runPre(dir, { conversationId: 'cid-dual', invocationNum: 0, lastUserInput: 'Reply OK only. Do not call any tools.' }).stdout, '{}');
  assert.equal(runPre(dir, { conversationId: 'cid-dual', invocationNum: 0, lastUserInput: 'Custom keep-warm ping' }).stdout, '{}');
  assert.equal(runPre(dir, { conversationId: 'cid-dual', invocationNum: 0, lastUserInput: '/compact' }).stdout, '{}');
  assert.equal(fs.existsSync(recFile), true);
  assert.equal(fs.existsSync(noteFile), true);

  // 2. Real Antigravity subagent (<SYSTEM_MESSAGE> ... [Message] timestamp=... sender=<uuid>) across invocationNum=0 and invocationNum=3
  const subPrompt = 'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-30T00:00:00Z sender=dadb31a3-eae3-4de7-af9b-8e51099d84a9 content=review only\n</SYSTEM_MESSAGE>';
  assert.equal(runPre(dir, { conversationId: 'cid-dual', invocationNum: 0, lastUserInput: subPrompt }).stdout, '{}');
  assert.equal(runPre(dir, { conversationId: 'cid-dual', invocationNum: 3, lastUserInput: subPrompt }).stdout, '{}');
  assert.equal(fs.existsSync(recFile), true, 'subagent must NOT steal main Anchor-only recovery');
  assert.equal(fs.existsSync(noteFile), true, 'subagent must NEVER touch notice slot');

  // 3. Real main user turn consumes BOTH recovery + notice slots together without overwriting!
  const realMain = runPre(dir, { conversationId: 'cid-dual', invocationNum: 0, lastUserInput: '请继续执行下一步' });
  const out = JSON.parse(realMain.stdout);
  assert.match(out.injectSteps[0].systemMessage.systemMessage, /ANCHOR COMPACTION RECOVERY/);
  assert.match(out.injectSteps[0].systemMessage.systemMessage, /MOUNTED TRACK: agy-ember/);
  assert.equal(fs.existsSync(recFile), false);
  assert.equal(fs.existsSync(noteFile), false);
});
