#!/usr/bin/env node
/**
 * Contract self-check. Run this first after every Antigravity upgrade.
 *
 * It only reads, and it only reads cheap things: no trajectory dump, no writes.
 * `--write` additionally exercises the ping/revert path on a conversation you name
 * explicitly — that path spends real quota, so it never happens by default.
 */

import { discoverEndpoint, describeEndpoint } from '../src/discovery.mjs';
import { classifyError, connect } from '../src/ls.mjs';
import { parseUserStatus, modelQuota } from '../src/quota.mjs';
import { compactItems, findCompactCommand } from '../src/compact.mjs';
import { listSummaries } from '../src/trajectory.mjs';
import { pingRequest, revertRequest } from '../src/ping.mjs';
import { normalizeConfig } from '../src/config.mjs';

const checks = [];
const args = process.argv.slice(2);
const flag = (name) => {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? null : (args[index + 1] && !args[index + 1].startsWith('--') ? args[index + 1] : true);
};

function record(name, ok, detail = '') {
  checks.push({ name, ok, detail });
  const mark = ok === true ? 'PASS' : ok === false ? 'FAIL' : 'SKIP';
  process.stdout.write(`${mark}  ${name.padEnd(34)} ${detail}\n`);
}

async function main() {
  process.stdout.write('agy-ember · language server contract probe\n\n');

  let endpoint = null;
  try {
    endpoint = discoverEndpoint();
    record('discovery', true, describeEndpoint(endpoint));
  } catch (error) {
    record('discovery', false, error?.message ?? String(error));
    return finish();
  }

  const ls = connect();

  // 1. identity + quota
  let status = null;
  try {
    status = await ls.getUserStatus();
    const parsed = parseUserStatus(status);
    const firstModel = parsed.models[0];
    record('GetUserStatus', parsed.models.length > 0, `${parsed.models.length} models · plan ${parsed.planName || '?'}`);
    record('quota.availablePromptCredits', parsed.availablePromptCredits !== null, `${parsed.availablePromptCredits ?? 'missing'} of ${parsed.monthlyPromptCredits ?? '?'}`);
    record('quota.remainingFraction', Boolean(firstModel), firstModel ? `${firstModel.label || firstModel.model} = ${firstModel.remainingFraction}` : 'missing');
  } catch (error) {
    record('GetUserStatus', false, `${classifyError(error)}: ${error?.message}`);
  }

  try {
    const summary = await ls.getUserQuotaSummary();
    const groups = summary?.response?.groups ?? summary?.data?.groups ?? summary?.groups;
    const short = groups?.some((g) => g.buckets?.some((b) => /5h/i.test(b.bucketId)));
    const weekly = groups?.some((g) => g.buckets?.some((b) => b.window === 'weekly' || /weekly|week|7d/i.test(b.bucketId)));
    record('RetrieveUserQuotaSummary', Boolean(short && weekly), `${groups?.length ?? 0} groups · 5h=${Boolean(short)} · weekly=${Boolean(weekly)}`);
  } catch (error) {
    record('RetrieveUserQuotaSummary', null, `unavailable (${classifyError(error)}); renderer fallback`);
  }

  // 2. cheap listing
  let summaries = [];
  try {
    const all = await ls.getAllCascadeTrajectories();
    summaries = listSummaries(all);
    const shaped = summaries.every((summary) => typeof summary.stepCount === 'number');
    record('GetAllCascadeTrajectories', shaped && summaries.length > 0, `${summaries.length} conversations, fields ok=${shaped}`);
  } catch (error) {
    record('GetAllCascadeTrajectories', false, `${classifyError(error)}: ${error?.message}`);
  }

  // 3. tail reads on the most recently used conversation (read-only)
  const target = [...summaries].sort((a, b) => Date.parse(b.lastUserInputTime ?? 0) - Date.parse(a.lastUserInputTime ?? 0))[0];
  if (target) {
    try {
      const offset = Math.max(0, target.stepCount - 20);
      const tail = await ls.getTrajectorySteps(target.cascadeId, offset);
      const steps = tail?.steps ?? [];
      record('GetCascadeTrajectorySteps', steps.length > 0, `offset ${offset} → ${steps.length} step(s)`);
      const withUsage = steps.filter((step) => step?.metadata?.modelUsage).length;
      record('steps[].metadata.modelUsage', withUsage > 0, `${withUsage} step(s) carry usage`);
      const sample = steps.findLast((step) => step?.metadata?.modelUsage)?.metadata.modelUsage;
      if (sample) {
        record('usage.cacheReadTokens', true, sample.cacheReadTokens ? `${sample.cacheReadTokens} cached / ${sample.inputTokens} new` : 'omitted when cold (0 cached)');
      }
    } catch (error) {
      record('GetCascadeTrajectorySteps', false, `${classifyError(error)}: ${error?.message}`);
    }

    try {
      const empty = await ls.getGeneratorMetadata(target.cascadeId, target.stepCount + 1000);
      record('GetCascadeTrajectoryGeneratorMetadata', true, `past-end offset → ${JSON.stringify(empty)}`);
    } catch (error) {
      record('GetCascadeTrajectoryGeneratorMetadata', false, `${classifyError(error)}: ${error?.message}`);
    }
  } else {
    record('GetCascadeTrajectorySteps', null, 'no conversations to read');
  }

  // 4. slash commands (no cascadeConfig needed — verified)
  if (target) {
    try {
      const commands = await ls.getSlashCommands(target.cascadeId);
      const compact = findCompactCommand(commands);
      record('GetSlashCommands', true, `${(commands?.commands ?? []).length} commands`);
      record('slash command "compact"', Boolean(compact), compact ? compact.info.type : 'missing — hot compaction unavailable');
    } catch (error) {
      record('GetSlashCommands', false, `${classifyError(error)}: ${error?.message}`);
    }
  }

  // 5. request shapes we depend on (pure, no traffic)
  try {
    const config = normalizeConfig({});
    const ping = pingRequest({ cascadeId: 'probe', config, cascadeConfig: { plannerConfig: { planModel: 'M' } } });
    const revert = revertRequest({ cascadeId: 'probe', targetStepIndex: 3, cascadeConfig: { plannerConfig: { planModel: 'M' } } });
    const ok = ping.items[0].text.length > 0 && revert.overrideConfig.plannerConfig.planModel === 'M' && revert.conversationOnly === true;
    record('request shapes', ok, 'ping carries cascadeConfig, revert carries overrideConfig');
    const items = compactItems();
    record('compact item shape', items[0].item.slashCommand.info.name === 'compact', JSON.stringify(items[0].item.slashCommand.info));
  } catch (error) {
    record('request shapes', false, error?.message);
  }

  // 6. optional write probe on an explicitly named conversation
  const writeTarget = flag('write');
  if (writeTarget && typeof writeTarget === 'string') {
    process.stdout.write(`\n--write ${writeTarget}: sending one real ping and reverting it\n`);
    try {
      const config = normalizeConfig({});
      const trajectory = (await ls.getCascadeTrajectory(writeTarget)).trajectory;
      const model = trajectory?.generatorMetadata?.at(-1)?.chatModel?.model;
      if (!model) throw new Error('could not resolve the conversation model');
      const before = (await ls.getAllCascadeTrajectories())?.trajectorySummaries?.[writeTarget]?.stepCount ?? 0;
      await ls.sendUserCascadeMessage(pingRequest({ cascadeId: writeTarget, config, cascadeConfig: { plannerConfig: { planModel: model } } }));
      await new Promise((resolve) => { setTimeout(resolve, 8000); });
      const tail = await ls.getTrajectorySteps(writeTarget, before);
      const usage = tail?.steps?.find((step) => step?.metadata?.modelUsage)?.metadata?.modelUsage ?? null;
      record('write: SendUserCascadeMessage', Boolean(usage), usage ? `${usage.inputTokens} in / ${usage.cacheReadTokens ?? 0} cached` : 'no usage appeared');
      await ls.revertToCascadeStep(revertRequest({ cascadeId: writeTarget, targetStepIndex: before - 1, cascadeConfig: { plannerConfig: { planModel: model } } }));
      await new Promise((resolve) => { setTimeout(resolve, 2000); });
      const after = (await ls.getAllCascadeTrajectories())?.trajectorySummaries?.[writeTarget]?.stepCount ?? null;
      record('write: RevertToCascadeStep', after !== null && after <= before, `${before} → ${after}`);
    } catch (error) {
      record('write probe', false, `${classifyError(error)}: ${error?.message}`);
    }
  } else {
    record('write probe', null, 'skipped (pass --write <conversationId> to test, it spends quota)');
  }

  return finish();
}

function finish() {
  const failed = checks.filter((check) => check.ok === false).length;
  const skipped = checks.filter((check) => check.ok === null).length;
  process.stdout.write(`\n${checks.length - failed - skipped} passed · ${failed} failed · ${skipped} skipped\n`);
  return failed === 0 ? 0 : 1;
}

main().then((code) => { process.exitCode = code; }).catch((error) => {
  process.stderr.write(`probe crashed: ${error?.stack ?? error}\n`);
  process.exitCode = 1;
});
