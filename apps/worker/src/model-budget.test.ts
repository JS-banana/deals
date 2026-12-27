import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { shouldExecute } from './audit.ts';
import { createLlm, LlmQuotaError } from './llm.ts';
import {
  budgetConfig,
  budgetReport,
  ModelBudgetError,
  models,
  recordUsage,
  reserve,
} from './model-budget.ts';
import { loadConfig, type Runtime, runJob } from './runtime.ts';
import { triage } from './triage.ts';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'worker-meter-'));
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});
const env = {
  LLM_BASE_URL: 'https://api.openai.com/v1',
  LLM_API_KEY: 'production',
  LLM_MODEL: 'gpt-6.1-terra',
  REVIEW_BASE_URL: 'https://api.openai.com/v1',
  REVIEW_API_KEY: 'production',
  REVIEW_MODEL: 'gpt-6.3-astra',
  AUTO_APPROVE_UPDATE: 'true',
  AUTO_APPROVE_CREATE: 'true',
  AUTO_REJECT_ENABLED: 'true',
};
const request = { system: 'rules', user: 'test', parse: (v: unknown) => v };
const usage = {
  prompt_tokens: 1000,
  completion_tokens: 100,
  total_tokens: 1100,
  prompt_tokens_details: { cached_tokens: 400, cache_write_tokens: 500 },
  completion_tokens_details: { reasoning_tokens: 60 },
};
const success = () =>
  Response.json({ usage, choices: [{ message: { content: '{"results":[]}' } }] });
function config(extra: NodeJS.ProcessEnv = {}) {
  return loadConfig({ ...env, LLM_METER_DIR: dir, ...extra });
}

it('prices writes separately from reads and regular input, including reasoning just once', () => {
  const stats = {};
  // 100 ordinary inputs, 400 cached reads, 500 writes, 100 output tokens.
  expect(recordUsage(stats, models.review, usage, true)?.nanos).toBe(2490000);
  expect(stats).toMatchObject({
    'llm:gpt-6.2-sol:cacheWrite': 500,
    'llm:gpt-6.2-sol:estimatedUSD': 0.00249,
  });
  expect(recordUsage({}, models.extract, usage, true)?.nanos).toBe(1245000);
  expect(recordUsage({}, models.small, usage, true)?.nanos).toBe(126500);
  expect(recordUsage(stats, models.review, { ...usage, prompt_tokens: 899 }, true)).toBeUndefined();
  expect(
    recordUsage(stats, models.review, { ...usage, prompt_tokens: 272001 }, true),
  ).toBeUndefined();
  expect(stats).toMatchObject({ unpricedCalls: 2 });
});

it('uses Luna, Terra and Sol in their own roles and holds execution until validation', async () => {
  const cfg = config({ OPENAI_EVAL_API_KEY: 'preview' });
  const decision = { action: 'auto_approve' as const, score: 100, summary: 'ok', issues: [] };
  const validated = config({ SOL_REVIEW_VALIDATED: 'true', AUTO_APPROVE_UPDATE: 'false' });
  expect(shouldExecute('create', decision, cfg.auto)).toBe(false);
  expect(shouldExecute('update', { ...decision, action: 'auto_reject' }, cfg.auto)).toBe(false);
  expect(shouldExecute('create', decision, validated.auto)).toBe(true);
  expect(shouldExecute('update', decision, validated.auto)).toBe(false);
  const seen: string[] = [];
  const fetch = vi.fn(async (_url: string, opts: RequestInit) => {
    const r = JSON.parse(String(opts.body));
    seen.push(r.model);
    expect(new Headers(opts.headers).get('authorization')).toBe('Bearer preview');
    return success();
  });
  vi.stubGlobal('fetch', fetch);
  const rt = { config: cfg, signal: new AbortController().signal } as Runtime;
  const res = await runJob(rt, 'test', { dryRun: true }, async (ctx) => {
    await triage(ctx, []);
    await triage(ctx, [], true);
    await ctx.extractLlm.json(request);
    await ctx.reviewLlm.json(request);
    await ctx.translateLlm.json(request);
  });
  expect(res.ok).toBe(true);
  expect(seen).toEqual([models.small, models.extract, models.extract, models.review, models.small]);
  const report = budgetReport(cfg.budget);
  expect(report.monthUSD).toBe(0.005233);
  expect(report.previewMonthUSD).toBe(report.monthUSD);
  expect(report.reservedMonthUSD).toBe(0);
  expect(JSON.stringify(report)).not.toMatch(/production|rules|Bearer/);
});

it('rejects missing and reused evaluation keys before fetch', async () => {
  const send = vi.fn();
  vi.stubGlobal('fetch', send);
  for (const key of ['', env.LLM_API_KEY]) {
    const rt = {
      config: config({ OPENAI_EVAL_API_KEY: key }),
      signal: new AbortController().signal,
    } as Runtime;
    const result = await runJob(rt, 'audit-eval', { dryRun: true }, async (ctx) => {
      await ctx.reviewLlm.json(request);
    });
    expect(result).toMatchObject({ ok: false, stats: { llmBudgetBlocked: 1 } });
  }
  expect(send).not.toHaveBeenCalled();
});

it('shares atomic reservations across tasks and keeps unresolved spend until rollover', () => {
  const budget = budgetConfig({
    LLM_METER_DIR: dir,
    LLM_DAILY_BUDGET_USD: '0.1',
    LLM_MONTHLY_BUDGET_USD: '0.15',
  });
  const prod = { budget, job: 'recheck', dryRun: false };
  const test = { budget: { ...budget }, job: 'audit-eval', dryRun: true };
  const start = new Date('2026-12-29T23:59:59Z'),
    tomorrow = new Date('2026-12-30T00:00:00Z'),
    nextMonth = new Date('2027-01-01T00:00:00Z');
  const finish = reserve(prod, models.review, 100, 8192, start);
  expect(budgetReport(budget, start).warning).toBe(true);
  expect(() => reserve(test, models.review, 100, 8192, start)).toThrow(ModelBudgetError);
  finish('rejected');
  expect(budgetReport(budget, start).dayUSD).toBe(0);
  reserve(prod, models.review, 100, 8192, start);
  expect(budgetReport(budget, tomorrow).dayUSD).toBe(0);
  expect(() => reserve(test, models.review, 100, 8192, tomorrow)).toThrow(ModelBudgetError);
  reserve(test, models.review, 100, 8192, nextMonth);
  const report = budgetReport(budget, nextMonth);
  expect(report.monthUSD).toBeGreaterThan(0.08);
  expect(report.monthUSD).toBe(report.reservedMonthUSD);
  expect(report.usage).toHaveLength(1);
});

it('charges JSON repair separately, releases rejected calls and keeps missing usage reserved', async () => {
  const cfg = config();
  const meter = { budget: cfg.budget, job: 'recheck', dryRun: false };
  const llm = createLlm(cfg.llm, {}, new AbortController().signal, 1, [], meter);
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(Response.json({ usage, choices: [{ message: { content: 'oops' } }] }))
      .mockResolvedValueOnce(success())
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: '{}' } }] }))
      .mockResolvedValueOnce(
        Response.json({ error: { type: 'insufficient_quota' } }, { status: 429 }),
      ),
  );
  await llm.json(request);
  expect(budgetReport(cfg.budget).monthUSD).toBe(0.00249);
  await llm.json(request);
  const prior = budgetReport(cfg.budget);
  expect(prior.reservedMonthUSD).toBeGreaterThan(0);
  await expect(llm.json(request)).rejects.toThrow(LlmQuotaError);
  expect(budgetReport(cfg.budget).monthUSD).toBe(prior.monthUSD);
});

it('does not send requests when disabled, unpriced, or overridden', async () => {
  const send = vi.fn();
  vi.stubGlobal('fetch', send);
  const cfg = config();
  const meter = { budget: cfg.budget, job: 'recheck', dryRun: false };
  for (const provider of [
    { ...cfg.llm, model: 'other' },
    { ...cfg.llm, extraBody: { model: 'gpt-6.3-astra' } },
    { ...cfg.llm, extraBody: { service_tier: 'fast' } },
    cfg.llm,
  ]) {
    if (provider === cfg.llm) meter.budget.daily = 0;
    const llm = createLlm(provider, {}, new AbortController().signal, 1, [], meter);
    await expect(llm.json(request)).rejects.toThrow(ModelBudgetError);
  }
  expect(send).not.toHaveBeenCalled();
  expect(() => budgetConfig({ LLM_DAILY_BUDGET_USD: '-1' })).toThrow();
});

it('preserves custom deployments and fails closed if the OpenAI meter is unavailable', async () => {
  const custom = loadConfig({
    LLM_BASE_URL: 'https://fixture.invalid/v1',
    LLM_MODEL: 'custom',
    TRIAGE_MODEL: 'small',
  });
  expect(custom.llm.model).toBe('custom');
  expect(custom.triageModel).toBe('small');
  expect(custom.review.model).toBe('custom');
  const send = vi.fn();
  vi.stubGlobal('fetch', send);
  const cfg = config();
  writeFileSync(join(dir, 'usage.sqlite'), 'unreadable ledger');
  const llm = createLlm(cfg.llm, {}, new AbortController().signal, 1, [], {
    job: 'test',
    budget: cfg.budget,
    dryRun: false,
  });
  await expect(llm.json(request)).rejects.toThrow(ModelBudgetError);
  await expect(createLlm(cfg.llm, {}, new AbortController().signal).json(request)).rejects.toThrow(
    ModelBudgetError,
  );
  expect(send).not.toHaveBeenCalled();
});
