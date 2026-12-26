import { createDb, eq, rawSignals } from '@deals/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { digest, postWebhook, webhookBody } from './notify.ts';
import { loadConfig, runJob } from './runtime.ts';

afterEach(() => vi.unstubAllGlobals());
const url = process.env.REVIEW_TEST_DATABASE_URL;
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
