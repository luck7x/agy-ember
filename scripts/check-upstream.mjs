#!/usr/bin/env node
/**
 * Upstream intelligence, not upstream truth.
 *
 * agy-max is a peer, not an authority: the authority is the local language server
 * (`bin/probe-ls.mjs`). This script answers a cheaper question — "did the peer learn
 * something new about the cache, quota or revert paths?" — by comparing normalised
 * file hashes and a handful of signature strings against `scripts/baseline.json`.
 *
 * Two transports, because a bare `fetch` honours neither HTTPS_PROXY nor a corporate
 * interceptor:
 *   1. `fetch` (fast, works everywhere Node can resolve DNS)
 *   2. `gh api` with `Accept: application/vnd.github.raw` (works behind the proxy the
 *      GitHub CLI is already configured for)
 * Hashes are always computed over LF-normalised text, so a CRLF checkout on Windows
 * still compares clean.
 *
 * Exit codes: 0 = identical to baseline, 1 = drifted, 2 = could not check.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const baseline = JSON.parse(fs.readFileSync(path.join(here, 'baseline.json'), 'utf8'));

const repo = baseline.upstream?.repo ?? 'wangbingnan136/agy-max';
const argRef = process.argv[2] && !process.argv[2].startsWith('-') ? process.argv[2] : null;
const ref = argRef ?? baseline.upstream?.ref ?? 'main';

const INTERESTING = [
  'cacheReadTokens', 'remainingFraction', 'revertToIndex', 'revertToCascadeStep',
  'compactConversation', 'SendUserCascadeMessage', 'snapDownToSafeTier',
  'verifyKeepAlivePingResult', 'settled', 'expiring',
];

function normalize(text) {
  return text.replace(/\r\n/g, '\n');
}

function sha256(text) {
  return crypto.createHash('sha256').update(Buffer.from(normalize(text), 'utf8')).digest('hex');
}

async function viaFetch(file) {
  const url = `https://raw.githubusercontent.com/${repo}/${ref}/${file}`;
  const response = await fetch(url, { headers: { 'user-agent': 'agy-ember-check-upstream' } });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}

function viaGh(file) {
  const result = spawnSync('gh', [
    'api',
    '-H', 'Accept: application/vnd.github.raw',
    `repos/${repo}/contents/${file}?ref=${ref}`,
  ], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

  if (result.error) throw new Error(`gh unavailable: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`gh exited ${result.status}: ${(result.stderr ?? '').trim().split('\n')[0]}`);
  return result.stdout;
}

async function fetchText(file) {
  try {
    return { text: await viaFetch(file), transport: 'fetch' };
  } catch (first) {
    try {
      return { text: viaGh(file), transport: 'gh' };
    } catch (second) {
      throw new Error(`${first.message}; gh fallback: ${second.message}`);
    }
  }
}

async function main() {
  process.stdout.write(`check-upstream · ${repo}@${ref} · baseline ${baseline.generatedAt}\n\n`);
  let drifted = 0;
  let failed = 0;

  for (const entry of baseline.files) {
    try {
      const { text, transport } = await fetchText(entry.path);
      const digest = sha256(text);
      const same = digest === entry.sha256;
      const signatures = entry.signatures ?? [];
      const missing = signatures.filter((signature) => !text.includes(signature));
      const known = new Set([...(entry.keywords ?? []), ...signatures]);
      const newKeywords = INTERESTING.filter((keyword) => text.includes(keyword) && !known.has(keyword));

      process.stdout.write(`${same ? 'same' : 'DIFF'}  ${entry.path.padEnd(20)} ${(same ? '' : `${digest.slice(0, 12)} vs ${entry.sha256.slice(0, 12)}`).padEnd(30)} [${transport}]\n`);
      if (!same) drifted += 1;
      if (missing.length) {
        process.stdout.write(`      lost signatures: ${missing.join(', ')}\n`);
        drifted += 1;
      }
      if (newKeywords.length) process.stdout.write(`      new keywords: ${newKeywords.join(', ')}\n`);
    } catch (error) {
      failed += 1;
      process.stdout.write(`ERR   ${entry.path.padEnd(20)} ${error?.message}\n`);
    }
  }

  process.stdout.write('\n');
  if (failed === baseline.files.length) {
    process.stdout.write('nothing could be fetched — no network path to GitHub (checked fetch and gh)\n');
    return 2;
  }
  if (drifted) {
    process.stdout.write(`${drifted} change(s) since baseline. Read the diff before copying anything, and run bin/probe-ls.mjs for the real contract.\n`);
    return 1;
  }
  process.stdout.write('upstream matches the baseline\n');
  return 0;
}

main().then((code) => { process.exitCode = code; }).catch((error) => {
  process.stderr.write(`check-upstream crashed: ${error?.message}\n`);
  process.exitCode = 2;
});
