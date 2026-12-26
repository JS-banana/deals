import { z } from 'zod';
import { parseReadme } from '../upstream.ts';
import { sha256 } from '../util.ts';
import { httpsLink, type RawSignal, readSource, type SourceAdapter } from './types.ts';

export const githubReadme: SourceAdapter = async (ctx, source, cursor) => {
  const repo = source.target;
  const base = `https://github.com/${repo}`;
  let sha: string;
  try {
    sha = (
      await readSource(
        ctx,
        `https://api.github.com/repos/${repo}/commits/HEAD`,
        'application/vnd.github.sha',
        ctx.config.githubToken ? { authorization: `Bearer ${ctx.config.githubToken}` } : undefined,
      )
    ).trim();
    if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error('invalid GitHub revision');
  } catch {
    const feed = await readSource(ctx, `${base}/commits/HEAD.atom`, 'application/atom+xml');
    const match = /Grit::Commit\/([a-f0-9]{40})/.exec(feed)?.[1];
    if (!match) throw new Error('no GitHub revision');
    sha = match;
  }
  if (cursor === sha) return { cursor, signals: [] };
  const readme = await readSource(
    ctx,
    `https://raw.githubusercontent.com/${repo}/${sha}/README.md`,
    'text/plain',
  );
  const entries = parseReadme(readme, true).filter((entry) => entry.offer || entry.description);
  if (!entries.length) throw new Error('README format unrecognized (no offer rows)');
  return {
    cursor: sha,
    signals: entries.map((e) => ({
      signalKey: sha256(e.key),
      sourceType: 'github',
      sourceName: repo,
      sourceUrl: `${base}/blob/${sha}/README.md#L${e.line}`,
      title: e.name,
      rawText: e.raw.slice(0, 10000),
      candidateUrls: [e.url],
      publishedAt: null,
    })),
  };
};

const issues = z.array(
  z.object({
    number: z.number().int().positive(),
    title: z.string(),
    body: z.string().nullable(),
    created_at: z.iso.datetime(),
    updated_at: z.iso.datetime(),
    pull_request: z.unknown().optional(),
  }),
);

/** Maker submissions are ordinary untrusted leads, even when filed on our own repository. */
export const githubIssues: SourceAdapter = async (ctx, source, cursor) => {
  if (!/^[\w.-]+\/[\w.-]+$/.test(source.target)) throw new Error('invalid issues repository');
  const url = new URL(`https://api.github.com/repos/${source.target}/issues`);
  url.search = new URLSearchParams({
    state: 'open',
    sort: 'updated',
    direction: 'asc',
    per_page: '100',
  }).toString();
  if (cursor) url.searchParams.set('since', new Date(Date.parse(cursor) - 1000).toISOString());
  const signals: RawSignal[] = [];
  let next = cursor;
  for (let page = 1; page <= 5; page++) {
    url.searchParams.set('page', String(page));
    const rows = issues.parse(
      JSON.parse(
        await readSource(
          ctx,
          url.href,
          'application/vnd.github+json',
          ctx.config.githubToken
            ? { authorization: `Bearer ${ctx.config.githubToken}` }
            : undefined,
        ),
      ),
    );
    for (const row of rows) {
      if (!next || Date.parse(row.updated_at) > Date.parse(next)) next = row.updated_at;
      if (
        row.pull_request ||
        !row.body ||
        !/(?:^add\s|\bdeal\b|优惠投稿|提交优惠)/i.test(row.title)
      )
        continue;
      const links = (row.body.match(/https:\/\/[^\s<>"'()`\]]+/gi) ?? [])
        .map((link) => httpsLink(link.replace(/[.,;。；]+$/, '')))
        .filter(
          (link): link is string =>
            !!link && !/(^|\.)(github\.com|githubusercontent\.com)$/.test(new URL(link).hostname),
        );
      if (!links.length) continue;
      signals.push({
        signalKey: String(row.number),
        sourceName: source.id,
        sourceType: 'github_issue',
        sourceUrl: `https://github.com/${source.target}/issues/${row.number}`,
        title: row.title.slice(0, 500),
        rawText: row.body.slice(0, 10000),
        candidateUrls: [...new Set(links)].slice(0, 8),
        publishedAt: row.created_at,
      });
    }
    if (rows.length < 100) break;
  }
  return { signals, cursor: next };
};
