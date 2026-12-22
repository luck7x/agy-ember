import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  accountHashOf, budgetPercent, formatQuota, isSettled, marginalRatio, mergeQuotaGroups, modelQuota, parseUserStatus, sampleSettled,
} from '../src/quota.mjs';

const fixture = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'userstatus.json'), 'utf8'));

test('parseUserStatus reads the settled plan credits and every model quota', () => {
  const parsed = parseUserStatus(fixture);
  assert.equal(parsed.planName, 'Pro');
  assert.equal(parsed.availablePromptCredits, 500, 'the legacy plan pair is still parsed, just not trusted');
  assert.equal(parsed.monthlyPromptCredits, 50000);
  assert.equal(parsed.promptPercent, 1);
  assert.equal(parsed.models.length, 3);
  assert.equal(parsed.models[0].model, 'MODEL_PLACEHOLDER_M532');
  assert.equal(parsed.models[0].label, 'Gemini 4 Neon (High)');
  assert.equal(parsed.models[0].remainingFraction, 0.6341683);
  assert.equal(parsed.models[0].resetTime, '2026-12-08T11:54:59Z');
});

test('parseUserStatus tolerates a bare payload and missing fields', () => {
  const parsed = parseUserStatus({});
  assert.equal(parsed.availablePromptCredits, null);
  assert.equal(parsed.promptPercent, null);
  assert.deepEqual(parsed.models, []);
  assert.equal(budgetPercent(parsed), null);
});

test('modelQuota matches by model id, not by label', () => {
  const parsed = parseUserStatus(fixture);
  assert.equal(modelQuota(parsed, 'MODEL_PLACEHOLDER_M427').label, 'Claude Sonnet 4.5 (Thinking)');
  assert.equal(modelQuota(parsed, 'gemini-4-neon-high').model, 'MODEL_PLACEHOLDER_M532');
  assert.equal(modelQuota(parsed, 'MODEL_PLACEHOLDER_NOPE'), null);
  assert.equal(modelQuota(parsed, null), null);
});

test('marginalRatio is (before - after) / before', () => {
  assert.ok(Math.abs(marginalRatio(0.64, 0.63) - 0.015625) < 1e-12);
  assert.equal(marginalRatio(0, 0), null);
  assert.equal(marginalRatio(null, 1), null);
});

test('isSettled needs two agreeing reads', () => {
  assert.equal(isSettled(0.5, 0.5), true);
  assert.equal(isSettled(0.5, 0.5000001), false);
  assert.equal(isSettled(null, 0.5), false);
});

test('sampleSettled waits for a stable value instead of spiking', async () => {
  const readings = [0.64, 0.62, 0.62, 0.62];
  let index = 0;
  const result = await sampleSettled(async () => readings[Math.min(index++, readings.length - 1)], {
    settleMs: 1,
    confirmations: 2,
    sleep: async () => {},
  });
  assert.equal(result.settled, true);
  assert.equal(result.value, 0.62);
  assert.equal(result.reads, 3);
});

test('sampleSettled reports honestly when it never stabilises', async () => {
  let index = 0;
  const result = await sampleSettled(async () => { index += 1; return index / 100; }, {
    settleMs: 1,
    confirmations: 2,
    attempts: 3,
    sleep: async () => {},
  });
  assert.equal(result.settled, false);
  assert.equal(result.reads, 3);
});

test('formatQuota shows the conversation model and its real percentage', () => {
  const parsed = parseUserStatus(fixture);
  assert.equal(formatQuota(parsed, 'MODEL_PLACEHOLDER_M532'), 'quota: 63.4% (Gemini 4 Neon (High))');
  assert.equal(formatQuota(parsed), 'quota: 63.4% (Gemini 4 Neon (High))', 'no model → the most pessimistic one');
  assert.equal(formatQuota(null), 'quota: unavailable');
});

test('the legacy 1% plan pair is never the budget when a model reports a fraction', () => {
  const parsed = parseUserStatus(fixture);
  assert.equal(parsed.promptPercent, 1, 'this is the placeholder that used to trip the guard');
  assert.ok(Math.abs(budgetPercent(parsed, 'MODEL_PLACEHOLDER_M532') - 63.41683) < 1e-9);
  assert.ok(Math.abs(budgetPercent(parsed, 'MODEL_PLACEHOLDER_M427') - 98.12345) < 1e-9);
  assert.ok(Math.abs(budgetPercent(parsed) - 63.41683) < 1e-9, 'without a model, the worst model wins');
});

test('budgetPercent falls back to the plan pair only when no model has a fraction', () => {
  const legacyOnly = parseUserStatus({
    userStatus: {
      planStatus: { planInfo: { monthlyPromptCredits: 50000 }, availablePromptCredits: 20000 },
      cascadeModelConfigData: { clientModelConfigs: [{ label: 'Gemini 4 Neon (High)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' } }] },
    },
  });
  assert.equal(budgetPercent(legacyOnly, 'MODEL_PLACEHOLDER_M532'), 40);
});

test('parseUserStatus derives a short, irreversible account fingerprint', () => {
  const parsed = parseUserStatus(fixture);
  assert.match(parsed.accountHash, /^[0-9a-f]{12}$/);
  assert.equal(JSON.stringify(parsed).includes('fixture@example.invalid'), false, 'the email is never kept');

  const other = parseUserStatus({ userStatus: { email: 'someone-else@example.invalid' } });
  assert.notEqual(other.accountHash, parsed.accountHash);
  assert.equal(accountHashOf({}), null);
  assert.equal(accountHashOf({ email: 'A@B.c' }), accountHashOf({ email: 'a@b.c' }), 'case-insensitive');
});

test('an exhausted model reports 0%, which must trip the guard', () => {
  const empty = parseUserStatus({
    userStatus: {
      cascadeModelConfigData: {
        clientModelConfigs: [{ label: 'Gemini 4 Neon (High)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' }, quotaInfo: { remainingFraction: 0 } }],
      },
    },
  });
  assert.equal(budgetPercent(empty, 'MODEL_PLACEHOLDER_M532'), 0);
});

test('Workspace Team accounts with empty quotaInfo and admin-managed quota summaries never fall back to the 1% Codeium stub', () => {
  const teamStatus = {
    userStatus: {
      email: 'member@example.org',
      userTier: {
        id: 'ws-gemini-teams-standard-tier',
        name: 'Gemini Teams Standard',
        description: 'Gemini Teams Standard',
      },
      planStatus: {
        planInfo: {
          planName: 'Pro',
          teamsTier: 'TEAMS_TIER_PRO',
          monthlyPromptCredits: 50000,
          monthlyFlowCredits: 150000,
        },
        availablePromptCredits: 500,
        availableFlowCredits: 100,
      },
      cascadeModelConfigData: {
        clientModelConfigs: [
          { label: 'Gemini Helium (XHigh)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M559' }, modelId: 'gemini-helium-xhigh', quotaInfo: {} },
        ],
      },
    },
  };
  const teamGroups = [
    { displayName: 'Gemini Models', description: 'Your Gemini usage draws from your quota, with optional pay-as-you-go overages managed by your administrator.', buckets: [] },
    { displayName: 'Third-Party Models', description: 'Not included in base quota. Usage is billed pay-as-you-go. Contact your administrator for access.', buckets: [] },
  ];

  const parsed = parseUserStatus(teamStatus);
  assert.equal(parsed.isTeamTier, true);
  assert.equal(parsed.quotaMode, 'admin_managed');
  assert.equal(budgetPercent(parsed, 'MODEL_PLACEHOLDER_M559'), null);

  const merged = mergeQuotaGroups(parsed, teamGroups);
  assert.equal(merged.quotaMode, 'admin_managed');
  assert.equal(budgetPercent(merged, 'MODEL_PLACEHOLDER_M559'), null);
  assert.equal(formatQuota(merged, 'MODEL_PLACEHOLDER_M559'), 'quota: team-managed');

  // Even a non-team account with modern quotaInfo: {} + 500/50000 stub must return null, never 1%.
  const missingFractions = parseUserStatus({
    userStatus: {
      planStatus: { planInfo: { monthlyPromptCredits: 50000 }, availablePromptCredits: 500 },
      cascadeModelConfigData: {
        clientModelConfigs: [{ label: 'Gemini Neon (High)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' }, quotaInfo: {} }],
      },
    },
  });
  assert.equal(missingFractions.quotaMode, 'unavailable');
  assert.equal(budgetPercent(missingFractions, 'MODEL_PLACEHOLDER_M532'), null);
});

test('Team accounts with 5h + weekly Gemini buckets read numeric windows while keeping PAYG 3P unmetered', () => {
  const parsed = parseUserStatus({
    userStatus: {
      email: 'member@example.org',
      userTier: { id: 'ws-gemini-teams-standard-tier', name: 'Gemini Teams Standard' },
      planStatus: { planInfo: { planName: 'Pro', teamsTier: 'TEAMS_TIER_PRO', monthlyPromptCredits: 50000 }, availablePromptCredits: 500 },
      cascadeModelConfigData: {
        clientModelConfigs: [
          { label: 'Gemini Neon (High)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' }, modelId: 'gemini-4-neon-high', quotaInfo: {} },
          { label: 'Claude Sonnet 4.5 (Thinking)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M427' }, modelId: 'claude-sonnet', quotaInfo: {} },
        ],
      },
    },
  });
  const merged = mergeQuotaGroups(parsed, [
    {
      displayName: 'Gemini Models',
      buckets: [
        { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.8841107, resetTime: '2026-12-29T05:06:34Z' },
        { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.5438891, resetTime: '2026-12-22T10:06:34Z' },
      ],
    },
    {
      displayName: 'Third-Party Models',
      description: 'Not included in base quota. Usage is billed pay-as-you-go. Contact your administrator for access.',
    },
  ]);

  assert.equal(merged.quotaMode, 'buckets');
  assert.ok(Math.abs(budgetPercent(merged, 'MODEL_PLACEHOLDER_M532') - 54.38891) < 1e-9);
  assert.equal(modelQuota(merged, 'MODEL_PLACEHOLDER_M532').limitingWindow, '5h');
  assert.equal(budgetPercent(merged, 'MODEL_PLACEHOLDER_M427'), null, 'PAYG 3P must not borrow Gemini 5h quota');
  assert.equal(formatQuota(merged, 'MODEL_PLACEHOLDER_M427'), 'quota: team-managed');

  // Exhausted 5h bucket with proto3-omitted remainingFraction (0) + active resetTime must read as 0%.
  const exhausted5h = mergeQuotaGroups(parsed, [
    {
      displayName: 'Gemini Models',
      buckets: [
        { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.88, resetTime: '2026-12-29T05:06:34Z' },
        { bucketId: 'gemini-5h', window: '5h', resetTime: '2026-12-22T10:06:34Z' },
      ],
    },
  ]);
  assert.equal(budgetPercent(exhausted5h, 'MODEL_PLACEHOLDER_M532'), 0);
  assert.equal(modelQuota(exhausted5h, 'MODEL_PLACEHOLDER_M532').fiveHourPercent, 0);

  // Explicit "Third-Party Models" label with numeric buckets is mapped to 3p instead of dropped.
  const numeric3p = mergeQuotaGroups(parsed, [
    { displayName: 'Third-Party Models', buckets: [{ bucketId: 'third-party-5h', window: '5h', remainingFraction: 0.42 }] },
  ]);
  assert.ok(Math.abs(budgetPercent(numeric3p, 'MODEL_PLACEHOLDER_M427') - 42) < 1e-9);
});
