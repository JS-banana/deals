import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { bump, type Stats } from './util.ts';

// OpenAI Standard, USD per million short-context tokens. The Worker requests the default
// 30-minute cache lifetime. https://developers.openai.com/api/docs/pricing
export const models = {
  small: 'gpt-6-luna',
  extract: 'gpt-6.1-terra',
  review: 'gpt-6.2-sol',
} as const;
const rates = new Map<string, [number, number, number, number]>([
  // input, cached read, cache write, output (includes reasoning)
  [models.small, [0.1, 0.01, 0.125, 0.5]],
  [models.extract, [1, 0.05, 1.25, 5]],
  [models.review, [2, 0.1, 2.5, 10]],
]);

export interface Usage {
  total_tokens?: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
  completion_tokens_details?: { reasoning_tokens?: number };
}

export function recordUsage(
  stats: Stats,
  model: string,
  usage: Usage | undefined,
  standard: boolean,
) {
  bump(stats, 'llmCalls');
  bump(stats, 'tokens', usage?.total_tokens ?? 0);
  const prefix = `llm:${model}:`;
  bump(stats, `${prefix}calls`);
  const input = usage?.prompt_tokens;
  const output = usage?.completion_tokens;
  const cached = usage?.prompt_tokens_details?.cached_tokens ?? 0;
  const written = usage?.prompt_tokens_details?.cache_write_tokens ?? 0;
  if (
    input === undefined ||
    output === undefined ||
    cached + written > input ||
    ![input, output, cached, written].every((n) => Number.isSafeInteger(n) && n >= 0)
  ) {
    bump(stats, 'unpricedCalls');
    return;
  }
  bump(stats, `${prefix}input`, input);
  bump(stats, `${prefix}cached`, cached);
  bump(stats, `${prefix}cacheWrite`, written);
  bump(stats, `${prefix}output`, output);
  bump(stats, `${prefix}reasoning`, usage?.completion_tokens_details?.reasoning_tokens ?? 0);
  const rate = rates.get(model);
  if (!standard || !rate || input > 272000) {
    bump(stats, 'unpricedCalls');
    return;
  }
  const dollars =
    ((input - cached - written) * rate[0] +
      cached * rate[1] +
      written * rate[2] +
      output * rate[3]) /
    1_000_000;
  const key = `${prefix}estimatedUSD`;
  stats[key] = Number(((stats[key] ?? 0) + dollars).toFixed(9));
  return { input, cached, written, output, usd: Number(dollars.toFixed(9)) };
}

export interface Meter {
  dir: string;
  job: string;
  dryRun: boolean;
}

export const usageDir = (env: NodeJS.ProcessEnv) =>
  env.LLM_METER_DIR?.trim() || resolve(import.meta.dirname, '../../../.data/llm');

// Only append after a response. Neither storage nor pricing is a prerequisite for a call.
export function logUsage(
  meter: Meter,
  stats: Stats,
  model: string,
  cost: ReturnType<typeof recordUsage>,
  now = new Date(),
) {
  try {
    const { dir, job, dryRun } = meter;
    const at = now.toISOString();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const line = JSON.stringify({ at, job, dryRun, model, ...cost });
    appendFileSync(join(dir, `${at.slice(0, 7)}.jsonl`), `${line}\n`, { mode: 0o600 });
  } catch {
    bump(stats, 'usageLogErrors');
  }
}

export function usageReport(dir: string, now = new Date()) {
  const day = now.toISOString().slice(0, 10);
  let rows = '';
  try {
    rows = readFileSync(join(dir, `${day.slice(0, 7)}.jsonl`), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const totals = { dayUSD: 0, monthUSD: 0, previewMonthUSD: 0, unpriced: 0, invalid: 0 };
  const groups = new Map<
    string,
    { model: string; job: string; dryRun: boolean; calls: number; usd: number }
  >();
  for (const line of rows.split('\n')) {
    if (!line) continue;
    try {
      const { job, model, dryRun, at, usd } = JSON.parse(line);
      if (
        typeof job !== 'string' ||
        typeof model !== 'string' ||
        typeof dryRun !== 'boolean' ||
        typeof at !== 'string'
      ) {
        totals.invalid++;
        continue;
      }
      const key = JSON.stringify([job, model, dryRun]);
      const g = groups.get(key) ?? { job, model, dryRun, calls: 0, usd: 0 };
      groups.set(key, g);
      g.calls++;
      if (!Number.isFinite(usd) || usd < 0) {
        totals.unpriced++;
        continue;
      }
      g.usd += usd;
      totals.monthUSD += usd;
      if (dryRun) totals.previewMonthUSD += usd;
      if (at.startsWith(day)) totals.dayUSD += usd;
    } catch {
      totals.invalid++;
    }
  }
  const round = (value: number) => Number(value.toFixed(9));
  return {
    dayUSD: round(totals.dayUSD),
    monthUSD: round(totals.monthUSD),
    previewMonthUSD: round(totals.previewMonthUSD),
    unpriced: totals.unpriced,
    invalid: totals.invalid,
    usage: [...groups.values()].map((group) => ({ ...group, usd: round(group.usd) })),
  };
}
