import { createDb, eq, pipelineRuns, rawSignals } from '@deals/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { digest, postWebhook, webhookBody } from './notify.ts';
import { loadConfig, runJob } from './runtime.ts';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
const url = process.env.REVIEW_TEST_DATABASE_URL;
it.skipIf(!url)(
  'reports quota outages and retries the same credentials on the next run',
  async () => {
    const db = createDb(url);
    const config = loadConfig({
      LLM_BASE_URL: 'https://fixture.invalid/v1',
      LLM_API_KEY: 'first',
      LLM_MODEL: 'extract',
      REVIEW_BASE_URL: 'https://fixture.invalid/v1/',
      REVIEW_API_KEY: 'first',
      REVIEW_MODEL: 'review',
      TRANSLATE_BASE_URL: 'https://fixture.invalid/v1',
      TRANSLATE_API_KEY: 'second',
      TRANSLATE_MODEL: 'translate',
    });
    const rt = { db, config, signal: new AbortController().signal };
    const request = { system: 'test', user: 'test', parse: (raw: unknown) => raw };
    const send = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ error: { type: 'insufficient_quota' } }, { status: 429 }),
      )
      .mockImplementation(async () => Response.json({ choices: [{ message: { content: '{}' } }] }));
    vi.stubGlobal('fetch', send);
    vi.stubEnv('NOTIFY_WEBHOOK_URL', 'https://fixture.invalid/notify');
    const name = `quota-${crypto.randomUUID()}`;
    try {
      const result = await runJob(rt, name, { dryRun: false }, async (ctx) => {
        await ctx.extractLlm.json(request).catch(() => null);
        await ctx.reviewLlm.json(request).catch(() => null);
        await ctx.translateLlm.json(request);
      });
      expect(result).toMatchObject({
        ok: false,
        stats: { llmQuotaExhausted: 1, llmQuotaSkipped: 1, llmCalls: 1 },
      });
      const [run] = await db.select().from(pipelineRuns).where(eq(pipelineRuns.job, name));
      expect(run?.error).toContain('insufficient_quota');
      const log = vi.fn();
      await runJob(rt, 'digest', { dryRun: true }, (ctx) => digest({ ...ctx, log }));
      expect(log).toHaveBeenCalledWith(expect.stringContaining(`${name} · 模型 API 额度已耗尽`));
      const next = await runJob(rt, name, { dryRun: true }, async (ctx) => {
        await ctx.extractLlm.json(request);
      });
      expect(next.ok).toBe(true);
      expect(send).toHaveBeenCalledTimes(3);
    } finally {
      await db.delete(pipelineRuns).where(eq(pipelineRuns.job, name));
      await db.$client.end();
    }
  },
);

it.skipIf(!url)(
  'reports exhausted backlog without failing the digest, but fails a newly exhausted sync',
  async () => {
    const db = createDb(url);
    const rt = { db, config: loadConfig({}), signal: new AbortController().signal };
    const sourceId = `test-digest-${crypto.randomUUID()}`;
    try {
      await db.insert(rawSignals).values({
        sourceId,
        signalKey: 'x',
        fingerprint: 'x',
        attempts: 3,
        signal: {
          signalKey: 'x',
          sourceType: 'user_tip',
          sourceName: 'fixture',
          sourceUrl: 'https://example.com/',
          candidateUrls: [],
          title: 'fixture',
          rawText: 'fixture',
          publishedAt: null,
        },
      });
      const options = { dryRun: true };
      const result = await runJob(rt, 'digest', options, digest);
      expect(result.ok).toBe(true);
      expect(result.stats.backlogExhausted).toBeGreaterThanOrEqual(1);
      const sync = await runJob(rt, 'sync-fast', options, async (ctx) => {
        ctx.stats.exhausted = 1;
      });
      expect(sync.ok).toBe(false);
    } finally {
      await db.delete(rawSignals).where(eq(rawSignals.sourceId, sourceId));
      await db.$client.end();
    }
  },
);

describe('notification formats', () => {
  it('formats all supported channels and disables Discord mass mentions', () => {
    expect(webhookBody('feishu', 'text')).toEqual({ msg_type: 'text', content: { text: 'text' } });
    for (const kind of ['wecom', 'dingtalk'] as const)
      expect(webhookBody(kind, 'text')).toEqual({ msgtype: 'text', text: { content: 'text' } });
    expect(webhookBody('slack', 'text')).toEqual({ text: 'text' });
    expect(webhookBody('discord', '@everyone')).toEqual({
      content: '@everyone',
      allowed_mentions: { parse: [] },
    });
  });
  it('recognizes provider failures at HTTP 200 and honours transport failures', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ errcode: 93000 }))
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(Response.json({ code: 0 }));
    vi.stubGlobal('fetch', send);
    const signal = new AbortController().signal;
    await expect(postWebhook('https://fixture.invalid', 'wecom', 'test', signal)).rejects.toThrow(
      'rejected',
    );
    await expect(postWebhook('https://fixture.invalid', 'discord', 'test', signal)).rejects.toThrow(
      '429',
    );
    await expect(
      postWebhook('https://fixture.invalid', 'feishu', 'test', signal),
    ).resolves.toBeUndefined();
    expect(send.mock.calls[0]?.[1]).toMatchObject({ method: 'POST', redirect: 'error' });
  });
});
