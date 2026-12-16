#!/usr/bin/env node
/**
 * PreInvocation hook — the whole of it.
 *
 * Contract (agy-customizations/docs/hooks.md §4): read the payload on stdin, print
 * `{injectSteps:[{systemMessage:{systemMessage, metadata}}]}` on stdout.
 *
 * Two rules make this safe:
 *   1. `systemMessage` persists in the trajectory across turns, so it is injected
 *      EXACTLY ONCE per handoff cycle. A second injection would rewrite the prefix and
 *      destroy the cache the plugin exists to protect.
 *   2. Hooks block the model call, so this reads one small JSON file and prints. It never
 *      talks to the language server and never throws: any problem → `{}`.
 *
 * `metadata.user_markdown` renders a one-line confirmation in the chat that the model
 * never reads, so the human sees "restored 6 file anchors" without paying for it.
 */

import fs from 'node:fs';

import { mergeConfig } from '../src/config.mjs';
import { loadState, recordInjection, saveState } from '../src/state.mjs';

function emit(payload) {
  process.stdout.write(JSON.stringify(payload));
}

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function main() {
  const raw = readStdin();
  if (!raw.trim()) return emit({});

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return emit({});
  }

  const cascadeId = payload?.conversationId;
  if (!cascadeId) return emit({});

  const state = loadState(undefined, Date.now(), { strict: true });
  const config = mergeConfig(state.config, {});
  const record = state.conversations?.[cascadeId];
  if (!record) return emit({});

  // Exactly once per handoff cycle.
  if (record.injectedAtStepIndex !== null && record.injectedAtStepIndex !== undefined) return emit({});

  const message = typeof record.handoffMessage === 'string' ? record.handoffMessage.trim() : '';
  if (!message) return emit({});
  if (message.length > config.handoffBudget + 80) return emit({});

  const injected = recordInjection(state, cascadeId, payload.initialNumSteps ?? 0);
  if (!injected) return emit({});
  saveState(state);

  const userMarkdown = record.handoffFiles
    ? `**[ember]** restored ${record.handoffFiles} file anchor${record.handoffFiles === 1 ? '' : 's'} from ${record.handoffAt ?? 'the last handoff'}`
    : '';

  return emit({
    injectSteps: [
      {
        systemMessage: {
          systemMessage: message,
          metadata: userMarkdown ? { user_markdown: userMarkdown } : {},
        },
      },
    ],
  });
}

try {
  main();
} catch {
  emit({});
}
process.exitCode = 0;
