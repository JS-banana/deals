import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLlm, isOpenAi, LlmQuotaError, recordUsage, requestBody } from './llm.ts';

const messages = [{ role: 'user' as const, content: 'hi' }];

describe('model quota and rate limits', () => {
  const config = {
    baseUrl: 'https://fixture.invalid/v1',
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
