#!/usr/bin/env node
/** Zero-Static-Import PreInvocation Hook for agy-ember v5.2 (0-write ping/compact shield + dual-slot mailbox). */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_PING_TEXT = 'Reply OK only. Do not call any tools.';
const SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const INLINE_MOUNT_RE = /(?:^|\s)#(?:track|borrow):[^\s#,;]+/i;
const BTW_CMD_RE = /^\/btw(?:\s|$)/i;
const COMPACT_CMD_RE = /^\/compact(?:\s|$)/i;

const emit = (obj) => process.stdout.write(JSON.stringify(obj));
const existsFast = (f) => { try { fs.statSync(f); return true; } catch { return false; } };
const resolveDataDir = () => process.env.EMBER_DATA_DIR || process.env.PLUGIN_DATA
  || path.join(process.env.EMBER_HOME || process.env.ANCHOR_HOME || os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-ember');
const extractText = (raw) => (typeof raw === 'string' ? raw.trim()
  : Array.isArray(raw) ? raw.map((x) => (typeof x === 'string' ? x : (x?.text ?? ''))).join('').trim() : '');
const isSubagentText = (t) => Boolean(t) && (t.includes('<subagent_reminder>')
  || (t.includes('<SYSTEM_MESSAGE>') && /\[Message\]\s+timestamp=\S+\s+[\s\S]*?\bsender=[0-9a-fA-F-]{8,}/.test(t)));

async function main() {
  let raw = '';
  try { raw = fs.readFileSync(0, 'utf8'); } catch { return emit({}); }
  if (!raw.trim()) return emit({});

  let payload;
  try { payload = JSON.parse(raw); } catch { return emit({}); }
  const cid = typeof payload?.conversationId === 'string' ? payload.conversationId.trim() : '';
  if (!cid || !SESSION_ID_RE.test(cid)) return emit({});

  const invocationNum = typeof payload.invocationNum === 'number' ? payload.invocationNum : 0;
  const rawInputText = extractText(payload.lastUserInput);
  const slashName = payload?.slashCommand?.name ?? payload?.slashCommand?.info?.name ?? '';
  const hasCompactItem = Array.isArray(payload.lastUserInput) && payload.lastUserInput.some((x) => (x?.slashCommand?.info?.name ?? x?.item?.slashCommand?.info?.name) === 'compact');
  if (rawInputText === DEFAULT_PING_TEXT || COMPACT_CMD_RE.test(rawInputText) || slashName === 'compact' || hasCompactItem) return emit({});

  const isSubagent = Boolean(payload.isSubagent || payload.subagentType || payload.parentConversationId || isSubagentText(rawInputText));
  const isBtw = !isSubagent && Boolean(payload.isSideQuestion || payload.isBtw || BTW_CMD_RE.test(rawInputText));
  const scope = isSubagent ? 'subagent' : (isBtw ? 'side_question' : 'main');
  const hasInlineMount = invocationNum === 0 && scope === 'main' && INLINE_MOUNT_RE.test(rawInputText);

  const mdir = path.join(resolveDataDir(), 'mailbox');
  const hasRecovery = existsFast(path.join(mdir, `${cid}.recovery.json`));
  const hasNotice = scope === 'main' && existsFast(path.join(mdir, `${cid}.notice.json`));
  const hasLegacy = existsFast(path.join(mdir, `${cid}.json`));
  const hasRetry = existsFast(path.join(mdir, `${cid}.json.retry`));
  if (!hasRecovery && !hasNotice && !hasLegacy && !hasRetry && !hasInlineMount) return emit({});

  const mailbox = await import('../src/mailbox.mjs');
  const sysParts = []; const mdParts = [];

  if (hasRecovery || hasNotice || hasLegacy || hasRetry) {
    for (const env of mailbox.consumeMailboxListAtomic(cid, { allowNotice: scope === 'main', scope, rawInputText })) {
      if (env.kind === 'relay_warn' && scope === 'main') {
        mailbox.armRelayListening(cid, {
          armedAtMs: Date.now(), artifactDir: payload.artifactDirectoryPath || null,
          cycle: env.cycle ?? 0, checkpoint: env.checkpoint ?? env.cycle ?? 0,
          userTurnId: env.userTurnId ?? null, thresholdTokens: env.thresholdTokens ?? 230000, ttlMs: env.ttlMs ?? 180000,
        });
      }
      if (typeof env.systemMessage === 'string' && env.systemMessage.trim()) sysParts.push(env.systemMessage.trim());
      if (typeof env.userMarkdown === 'string' && env.userMarkdown.trim()) mdParts.push(env.userMarkdown.trim());
    }
  }

  if (hasInlineMount) {
    const workspaceDir = (typeof payload.cwd === 'string' && payload.cwd.trim())
      || (Array.isArray(payload.workspacePaths) && typeof payload.workspacePaths[0] === 'string' ? payload.workspacePaths[0] : '')
      || process.cwd();
    const res = mailbox.handleInlineMountDirectives({ cid, artifactDir: payload.artifactDirectoryPath || null, workspaceDir, lastUserInput: rawInputText });
    if (res?.systemMessage) sysParts.push(res.systemMessage);
    if (res?.userMarkdown) mdParts.push(res.userMarkdown);
  }

  if (!sysParts.length) return emit({});
  const combinedMd = mdParts.join(' · ');
  return emit({
    injectSteps: [{ systemMessage: { systemMessage: sysParts.join('\n\n===\n\n'), metadata: combinedMd ? { user_markdown: combinedMd } : {} } }],
  });
}

main().catch(() => emit({})).finally(() => { process.exitCode = 0; });