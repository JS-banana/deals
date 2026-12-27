import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { shouldExecute } from './audit.ts';
import { createLlm, LlmQuotaError } from './llm.ts';
import { logUsage, models, recordUsage, usageReport } from './model-usage.ts';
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
  expect(recordUsage(stats, models.review, usage, true)?.usd).toBe(0.00249);
  expect(stats).toMatchObject({
    'llm:gpt-6.2-sol:cacheWrite': 500,
    'llm:gpt-6.2-sol:estimatedUSD': 0.00249,
  });
  expect(recordUsage({}, models.extract, usage, true)?.usd).toBe(0.001245);
  expect(recordUsage({}, models.small, usage, true)?.usd).toBe(0.0001265);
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
  const report = usageReport(cfg.meterDir);
  expect(report.monthUSD).toBeCloseTo(0.005233, 9);
  expect(report.previewMonthUSD).toBe(report.monthUSD);

  expect(JSON.stringify(report)).not.toMatch(/production|rules|Bearer/);
});

it('does not silently bill a production key for a paid preview', async () => {
  const send = vi.fn();
  vi.stubGlobal('fetch', send);
  for (const key of ['', env.LLM_API_KEY]) {
    const rt = {
      config: config({ OPENAI_EVAL_API_KEY: key }),
      signal: new AbortController().signal,
    } as Runtime;
    const result = await runJob(rt, 'triage-eval', { dryRun: true }, async (ctx) => {
      await triage(ctx, []);
    });
    expect(result.ok).toBe(false);
  }
  expect(send).not.toHaveBeenCalled();
});

it('does not gate requests on previous spend, log availability, or missing usage', async () => {
  const cfg = config({ LLM_DAILY_BUDGET_USD: '0', LLM_MONTHLY_BUDGET_USD: '0' });
  const stats = {};
  const meter = { dir, job: 'recheck', dryRun: false };
  logUsage(meter, stats, models.review, { input: 1000, cached: 0, written: 0, output: 1, usd: 50 });
  const send = vi
    .fn()
    .mockResolvedValueOnce(success())
    .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: '{}' } }] }))
    .mockResolvedValueOnce(success());
  vi.stubGlobal('fetch', send);
  const llm = createLlm(cfg.review, stats, new AbortController().signal, 1, [], meter);
  await llm.json(request);
  await llm.json(request);
  expect(usageReport(dir)).toMatchObject({ dayUSD: 50.00249, monthUSD: 50.00249, unpriced: 1 });
  const path = join(dir, 'not-a-directory');
  writeFileSync(path, 'x');
  const unavailable = createLlm(cfg.review, stats, new AbortController().signal, 1, [], {
    ...meter,
    dir: path,
  });
  await expect(unavailable.json(request)).resolves.toEqual({ results: [] });
  expect(stats).toMatchObject({ llmCalls: 3, unpricedCalls: 1, usageLogErrors: 1 });
  expect(send).toHaveBeenCalledTimes(3);
});

it('records both attempts of JSON repair and respects a real provider rejection', async () => {
  const stats = {};
  const llm = createLlm(config().llm, stats, new AbortController().signal, 1, [], {
    dir,
    job: 'test',
    dryRun: false,
  });
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(Response.json({ usage, choices: [{ message: { content: 'oops' } }] }))
      .mockResolvedValueOnce(success())
      .mockResolvedValueOnce(
        Response.json({ error: { type: 'insufficient_quota' } }, { status: 429 }),
      ),
  );
  await llm.json(request);
  await expect(llm.json(request)).rejects.toThrow(LlmQuotaError);
  expect(usageReport(dir)).toMatchObject({ monthUSD: 0.00249, usage: [{ calls: 2 }] });
});
