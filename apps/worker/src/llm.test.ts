import { afterEach, describe, expect, it, vi } from 'vitest';
import { shouldExecute } from './audit.ts';
import { createLlm, isOpenAi, LlmQuotaError, recordUsage, requestBody } from './llm.ts';
import { forEvaluation, loadConfig, type Runtime, runJob } from './runtime.ts';
import { triage } from './triage.ts';

const messages = [{ role: 'user' as const, content: 'hi' }];

describe('model quota and rate limits', () => {
  const config = {
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'test',
    model: 'm',
    extraBody: {},
  };
  const request = { system: 'test', user: 'test', parse: (raw: unknown) => raw };
  const success = () => Response.json({ choices: [{ message: { content: '{"ok":true}' } }] });
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    { type: 'insufficient_quota' },
    { code: 'insufficient_quota' },
    { code: 'credit_balance_exhausted' },
  ])('stops queued calls on explicit quota exhaustion %j', async (error) => {
    const send = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json(
          { error: { ...error, message: 'sensitive account details' } },
          { status: 429 },
        ),
      );
    vi.stubGlobal('fetch', send);
    const stats = {};
    const llm = createLlm(config, stats, new AbortController().signal, 1);
    const results = await Promise.allSettled([llm.json(request), llm.json(request)]);
    for (const result of results) {
      expect(result.status).toBe('rejected');
      if (result.status === 'rejected') {
        expect(result.reason).toBeInstanceOf(LlmQuotaError);
        expect(result.reason.message).not.toContain('sensitive');
      }
    }
    expect(send).toHaveBeenCalledTimes(1);
    expect(stats).toEqual({ llmQuotaExhausted: 1, llmQuotaSkipped: 1 });
  });

  it.each(['not JSON', '{"error":{"code":"rate_limit_exceeded","message":"insufficient_quota"}}'])(
    'keeps retrying temporary or unclassified 429 responses (%s)',
    async (body) => {
      const send = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(body, { status: 429, headers: { 'retry-after': '0.001' } }),
        )
        .mockResolvedValueOnce(success());
      vi.stubGlobal('fetch', send);
      const stats = {};
      const llm = createLlm(config, stats, new AbortController().signal);
      await expect(llm.json(request)).resolves.toEqual({ ok: true });
      expect(send).toHaveBeenCalledTimes(2);
      expect(stats).not.toHaveProperty('llmQuotaExhausted');
    },
  );
});

it('prices cached inputs separately, without billing reasoning twice or pricing unsupported calls', () => {
  const stats: Record<string, number> = {};
  const usage = {
    prompt_tokens: 1000,
    completion_tokens: 200,
    total_tokens: 1200,
    prompt_tokens_details: { cached_tokens: 400 },
    completion_tokens_details: { reasoning_tokens: 100 },
  };
  recordUsage(stats, 'gpt-6.1-terra', usage, true);
  recordUsage(stats, 'gpt-6-luna', usage, true);
  recordUsage(stats, 'gpt-6.1-terra', usage, false);
  recordUsage(stats, 'gpt-6.3-astra', undefined, true);
  recordUsage(stats, 'other', usage, true);
  expect(stats).toMatchObject({
    llmCalls: 5,
    tokens: 4800,
    unpricedCalls: 3,
    'llm:gpt-6.1-terra:input': 2000,
    'llm:gpt-6.1-terra:reasoning': 200,
    'llm:gpt-6.1-terra:estimatedUSD': 0.00162,
    'llm:gpt-6-luna:estimatedUSD': 0.000164,
  });
});

describe('requestBody (provider param mapping)', () => {
  const openai = { baseUrl: 'https://api.openai.com/v1', extraBody: {} };
  const glm = {
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    extraBody: { thinking: { type: 'disabled' } },
  };

  it('detects OpenAI by host only', () => {
    expect(isOpenAi('https://api.openai.com/v1')).toBe(true);
    expect(isOpenAi('https://example.com/api.openai.com')).toBe(false);
    expect(isOpenAi('not a url')).toBe(false);
  });

  it('sends max_completion_tokens and reasoning_effort, never temperature or max_tokens, to OpenAI', () => {
    const body = requestBody(openai, 'gpt-5.5', messages, {
      maxTokens: 4000,
      reasoningEffort: 'medium',
      temperature: 0.5,
    });
    expect(body).toMatchObject({
      model: 'gpt-5.5',
      max_completion_tokens: 4000,
      reasoning_effort: 'medium',
      response_format: { type: 'json_object' },
    });
    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('max_tokens');
  });

  it('honors a per-task effort over an environment default, preserving other settings', () => {
    const cfg = { ...openai, extraBody: { reasoning_effort: 'high', service_tier: 'default' } };
    expect(requestBody(cfg, 'gpt-6.1-terra', messages, { reasoningEffort: 'low' })).toMatchObject({
      reasoning_effort: 'low',
      service_tier: 'default',
    });
    expect(requestBody(cfg, 'gpt-6.1-terra', messages).reasoning_effort).toBe('high');
  });

  it('omits reasoning_effort for OpenAI when not requested', () => {
    expect(requestBody(openai, 'gpt-5.5', messages)).not.toHaveProperty('reasoning_effort');
  });

  it('sends max_tokens and temperature, and no reasoning_effort, to other providers', () => {
    const body = requestBody(glm, 'glm-5.3-flash', messages, { reasoningEffort: 'low' });
    expect(body).toMatchObject({
      max_tokens: 8192,
      temperature: 0.1,
      thinking: { type: 'disabled' },
    });
    expect(body).not.toHaveProperty('max_completion_tokens');
    expect(body).not.toHaveProperty('reasoning_effort');
    expect(requestBody(glm, 'm', messages, { temperature: 0.3, maxTokens: 100 })).toMatchObject({
      temperature: 0.3,
      max_tokens: 100,
    });
  });
});

describe('model configuration and previews', () => {
  const env = {
    LLM_BASE_URL: 'https://api.openai.com/v1',
    LLM_API_KEY: 'live',
    LLM_MODEL: 'extract-custom',
    TRIAGE_MODEL: 'triage-custom',
    TRANSLATE_MODEL: 'translate-custom',
    REVIEW_MODEL: 'review-custom',
    LLM_EXTRA_BODY: '{"model":"stale-override"}',
  };
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ['', 'live'],
    ['preview', 'preview'],
  ])('honours all four model names with optional evaluation key %s', async (key, expectedKey) => {
    const config = loadConfig({ ...env, OPENAI_EVAL_API_KEY: key });
    const calls: Array<[string, string | null]> = [];
    vi.stubGlobal('fetch', async (_url: string, opts: RequestInit) => {
      calls.push([
        JSON.parse(String(opts.body)).model,
        new Headers(opts.headers).get('authorization'),
      ]);
      return Response.json({
        usage: { total_tokens: 12, prompt_tokens: 10, completion_tokens: 2 },
        choices: [{ message: { content: '{"results":[]}' } }],
      });
    });
    const rt = { config, signal: new AbortController().signal } as Runtime;
    const request = { system: 'mock', user: 'test', parse: (x: unknown) => x };
    const result = await runJob(rt, 'fixture', { dryRun: true }, async (ctx) => {
      await triage(ctx, []);
      await triage(ctx, [], true);
      await ctx.extractLlm.json(request);
      await ctx.reviewLlm.json(request);
      await ctx.translateLlm.json(request);
    });
    expect(result).toMatchObject({
      ok: true,
      stats: { llmCalls: 5, unpricedCalls: 5, tokens: 60 },
    });
    expect(calls).toEqual(
      [
        'triage-custom',
        'extract-custom',
        'extract-custom',
        'review-custom',
        'translate-custom',
      ].map((m) => [m, `Bearer ${expectedKey}`]),
    );
    expect(config.llm.apiKey).toBe('live');
  });

  it('keeps provider credentials paired and never routes an OpenAI evaluation key to another host', () => {
    const other = {
      ...env,
      TRANSLATE_BASE_URL: 'https://provider.invalid/v1',
      TRANSLATE_API_KEY: 'other',
    };
    const cfg = loadConfig(other);
    expect(cfg.translate).toMatchObject({
      model: 'translate-custom',
      apiKey: 'other',
      baseUrl: other.TRANSLATE_BASE_URL,
    });
    expect(forEvaluation(cfg.translate, 'preview')).toBe(cfg.translate);
    expect(cfg.review).toMatchObject({
      model: 'review-custom',
      apiKey: 'live',
      baseUrl: env.LLM_BASE_URL,
    });
    expect(loadConfig({ ...other, REVIEW_BASE_URL: 'https://partial.invalid' }).review).toEqual(
      cfg.translate,
    );
    expect(loadConfig({ ...other, REVIEW_API_KEY: 'partial' }).review).toEqual(cfg.translate);
  });

  it('applies Sol validation only when that reviewer is selected', () => {
    const decision = { action: 'auto_approve' as const, score: 100, summary: 'ok', issues: [] };
    const active = { ...env, AUTO_APPROVE_CREATE: 'true' };
    const sol = { ...active, REVIEW_MODEL: 'gpt-6.2-sol' };
    expect(shouldExecute('create', decision, loadConfig(active).auto)).toBe(true);
    expect(shouldExecute('create', decision, loadConfig(sol).auto)).toBe(false);
    const validated = loadConfig({ ...sol, SOL_REVIEW_VALIDATED: 'true' }).auto;
    expect(shouldExecute('create', decision, validated)).toBe(true);
    expect(shouldExecute('update', decision, validated)).toBe(false);
  });
});

it('counts each cache write once and leaves inconsistent token breakdowns unpriced', () => {
  const stats = {};
  const usage = {
    prompt_tokens: 1000,
    completion_tokens: 100,
    prompt_tokens_details: { cached_tokens: 400, cache_write_tokens: 500 },
    completion_tokens_details: { reasoning_tokens: 60 },
  };
  recordUsage(stats, 'gpt-6.2-sol', usage, true);
  recordUsage(stats, 'gpt-6.2-sol', { ...usage, prompt_tokens: 899 }, true);
  expect(stats).toMatchObject({
    'llm:gpt-6.2-sol:cacheWrite': 500,
    'llm:gpt-6.2-sol:estimatedUSD': 0.00249,
    unpricedCalls: 1,
  });
});
