import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { extractIndex, renderMarkdown, renderSystemMessage, renderUserMarkdown } from '../src/handoff.mjs';

const fixture = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'trajectory.json'), 'utf8'));

test('extractIndex reads file anchors and commands out of the trajectory', () => {
  const index = extractIndex(fixture.trajectory, { cwd: 'd:\\repo' });
  const paths = index.files.map((file) => file.path);

  assert.ok(paths.includes('.ai-state/INDEX.md'), 'read file becomes repo-relative');
  assert.ok(paths.includes('src/scheduler.mjs'), 'edited file is present');
  assert.ok(paths.includes('docs/PROTOCOL.md'));

  const edited = index.files.find((file) => file.path === 'src/scheduler.mjs');
  assert.equal(edited.op, 'edit');

  const read = index.files.find((file) => file.path === '.ai-state/INDEX.md');
  assert.equal(read.op, 'read');
  assert.deepEqual(read.ranges[0], { start: 1, end: 48 });

  assert.equal(index.commands.length, 2);
  assert.equal(index.commands[0].commandLine, 'git status --porcelain');
  assert.equal(index.commands[1].exitCode, 1);
});

test('extractIndex handles an empty or malformed trajectory', () => {
  assert.deepEqual(extractIndex({}).files, []);
  assert.deepEqual(extractIndex({ steps: [{ type: 'CORTEX_STEP_TYPE_RUN_COMMAND' }] }).commands, []);
});

test('the injected system message stays inside the character budget', () => {
  const index = extractIndex(fixture.trajectory, { cwd: 'd:\\repo' });
  const message = renderSystemMessage(index, { budget: 300, now: Date.UTC(2026, 11, 8, 15, 40) });
  assert.ok(message.length <= 300, `message was ${message.length} chars`);
  assert.match(message, /^\[ember\] handoff 12-08/);
  assert.match(message, /edit: /);
});

test('a tight budget drops reads before edits', () => {
  const index = extractIndex(fixture.trajectory, { cwd: 'd:\\repo' });
  const tight = renderSystemMessage(index, { budget: 90, now: Date.UTC(2026, 11, 8, 15, 40) });
  assert.ok(tight.length <= 90, `message was ${tight.length} chars`);
  assert.match(tight, /^\[ember\]/);
});

test('renderUserMarkdown is a one-liner for the human', () => {
  const index = extractIndex(fixture.trajectory, { cwd: 'd:\\repo' });
  assert.match(renderUserMarkdown(index, { now: Date.UTC(2026, 11, 8, 15, 40) }), /restored 3 file anchors/);
  assert.equal(renderUserMarkdown({ files: [] }), '');
});

test('renderMarkdown produces the full artifact', () => {
  const index = extractIndex(fixture.trajectory, { cwd: 'd:\\repo' });
  const markdown = renderMarkdown(index, { cascadeId: 'cid-fixture', now: Date.UTC(2026, 11, 8, 15, 40) });
  assert.match(markdown, /^# Ember handoff/);
  assert.match(markdown, /cid-fixture/);
  assert.match(markdown, /## Commands/);
  assert.match(markdown, /node --test/);
});
