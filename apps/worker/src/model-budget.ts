import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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
  return { input, cached, written, output, nanos: Math.round(dollars * 1e9) };
}

export class ModelBudgetError extends Error {}
export function budgetConfig(env: NodeJS.ProcessEnv) {
  function limit(name: string, fallback: string) {
    const raw = env[name]?.trim() || fallback;
    if (!/^\d{1,5}(\.\d{1,6})?$/.test(raw)) throw new Error(`Invalid ${name}`);
    return Math.round(Number(raw) * 1e9);
  }
  return {
    dir: env.LLM_METER_DIR?.trim() || resolve(import.meta.dirname, '../../../.data/llm'),
    daily: limit('LLM_DAILY_BUDGET_USD', '1'),
    monthly: limit('LLM_MONTHLY_BUDGET_USD', '25'),
  };
}
type Budget = ReturnType<typeof budgetConfig>;
export interface Meter {
  budget: Budget;
  job: string;
  dryRun: boolean;
}

// One file per Worker installation. Short local transactions leave the application DB
// read-only during evaluations. Never store page content, prompts, client IDs or keys.
function withLedger<T>(budget: Budget, fn: (db: DatabaseSync) => T): T {
  mkdirSync(budget.dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(budget.dir, 'usage.sqlite'));
  try {
    db.exec(`PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS calls (
        id INTEGER PRIMARY KEY, at TEXT NOT NULL, job TEXT NOT NULL, dry_run INTEGER NOT NULL,
        model TEXT NOT NULL, nanos INTEGER NOT NULL, state TEXT NOT NULL,
        input INTEGER, cached INTEGER, written INTEGER, output INTEGER
      ) STRICT;
      CREATE INDEX IF NOT EXISTS calls_at ON calls(at);`);
    return fn(db);
  } finally {
    db.close();
  }
}

export function budgetReport(budget: Budget, now = new Date()) {
  const day = now.toISOString().slice(0, 10);
  const usage = withLedger(budget, (db) =>
    db
      .prepare(`
    SELECT model,job,dry_run,state,count(*) AS calls,
      sum(nanos)/1e9 AS monthUSD, sum(CASE WHEN at >= ? THEN nanos ELSE 0 END)/1e9 AS dayUSD,
      sum(input) AS inputTokens, sum(cached) AS cachedTokens, sum(written) AS cacheWriteTokens, sum(output) AS outputTokens
    FROM calls WHERE at >= ? GROUP BY model,job,dry_run,state ORDER BY monthUSD DESC
  `)
      .all(day, day.slice(0, 7)),
  );
  const sum = (field: string, filter = (_row: (typeof usage)[number]) => true) =>
    Number(
      usage
        .filter(filter)
        .reduce((v, row) => v + Number(row[field]), 0)
        .toFixed(9),
    );
  const dayUSD = sum('dayUSD');
  const monthUSD = sum('monthUSD');
  return {
    dayUSD,
    monthUSD,
    previewMonthUSD: sum('monthUSD', (row) => row.dry_run === 1),
    reservedMonthUSD: sum('monthUSD', (row) => row.state === 'reserved'),
    warning: dayUSD >= (budget.daily / 1e9) * 0.8 || monthUSD >= (budget.monthly / 1e9) * 0.8,
    usage,
  };
}

export function reserve(
  meter: Meter,
  model: string,
  bytes: number,
  maxOutput: number,
  now = new Date(),
) {
  const { budget, job, dryRun } = meter;
  const rate = rates.get(model);
  // Text-only requests. Allow for message framing and price every input byte as a
  // cache-write token. Reconcile with actual usage before any JSON repair/retry.
  const input = bytes + 256;
  if (
    !rate ||
    input > 272000 ||
    !Number.isSafeInteger(maxOutput) ||
    maxOutput <= 0 ||
    maxOutput > 16_000
  )
    throw new ModelBudgetError('Unpriced model or request outside budget bounds');
  const hold = Math.ceil((input * rate[2] + maxOutput * rate[3]) * 1000);
  const at = now.toISOString();
  // The limit check and reservation are one SQLite write, including across processes.
  const row = withLedger(budget, (db) =>
    db
      .prepare(`
    INSERT INTO calls(at,job,dry_run,model,nanos,state)
    SELECT ?,?,?,?,?,'reserved'
    WHERE (SELECT coalesce(sum(nanos),0) FROM calls WHERE at>=?) + ? <= ?
      AND (SELECT coalesce(sum(nanos),0) FROM calls WHERE at>=?) + ? <= ?
  `)
      .run(
        at,
        job,
        Number(dryRun),
        model,
        hold,
        at.slice(0, 10),
        hold,
        budget.daily,
        at.slice(0, 7),
        hold,
        budget.monthly,
      ),
  );
  if (!row.changes)
    throw new ModelBudgetError('OpenAI daily or monthly budget insufficient for this request');

  // On timeouts, crashes, or missing usage keep the reservation instead of assuming zero.
  return (result: NonNullable<ReturnType<typeof recordUsage>> | 'rejected') => {
    const usage = result === 'rejected' ? null : result;
    try {
      withLedger(budget, (db) =>
        db
          .prepare(`
      UPDATE calls SET state=?,nanos=?,input=?,cached=?,written=?,output=? WHERE id=? AND state='reserved'
    `)
          .run(
            usage ? 'settled' : 'rejected',
            usage?.nanos ?? 0,
            usage?.input ?? null,
            usage?.cached ?? null,
            usage?.written ?? null,
            usage?.output ?? null,
            row.lastInsertRowid,
          ),
      );
    } catch {
      throw new ModelBudgetError('OpenAI budget settlement failed, reservation retained');
    }
  };
}
