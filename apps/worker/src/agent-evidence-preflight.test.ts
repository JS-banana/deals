import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { inspectAgentEvidence, parsePreflight } from './agent-evidence-preflight.ts';
import { parseAgentProposal } from './agent-proposal-input.ts';
import { inspectBlocks } from './evidence-blocks.ts';
import { createFetcher, type RawResponse } from './fetcher.ts';

const field = (quote: string) => ({ field: 'priceAmount' as const, quote });
const literal = (s: string, label = 'New York Annual') => inspectBlocks(s, label, [field('$68')]);
const card = (label: string, detail: string) => `<article><h3>${label}</h3>${detail}</article>`;
const price = '<strong>$68</strong>';
const proposal = {
  version: 1,
  source: 'manual',
  sourceUrl: 'https://publisher.example/list',
  merchantUrl: 'https://vendor.example/plan',
  merchantPlan: 'New York Annual',
  product: { name: 'Hosting', category: 'developer', summary: 'Hosting.' },
  deal: { offerType: 'discount', plan: 'New York Annual', billing: 'year', terms: 'Annual VPS.' },
  evidence: [field('$68')],
};
const campaign = {
  url: 'https://vendor.example/promotion',
  evidence: [{ field: 'code', quote: 'WINTER' }],
};
const valid = (req: unknown) => parsePreflight(JSON.stringify(req));
const signal = new AbortController().signal;
const res = (url: string, html: string): RawResponse => ({
  url,
  status: 200,
  contentType: 'text/html; charset=utf-8',
  body: Buffer.from(html),
  truncated: false,
});
const example = `${card(proposal.merchantPlan, price)} ${card('Tokyo Annual', '<strong>$76</strong>')}`;

it('binds only the exact SKU card, retaining markup role without claiming price semantics', () => {
  const result = inspectBlocks(example, proposal.merchantPlan, [
    field('$68'),
    field('$76'),
    field('$6'),
    field('68'),
  ]);
  expect(result.fields.map((x) => x.location)).toEqual([
    'sku_block',
    'other_block',
    'not_located',
    'not_located',
  ]);
  expect(result.fields[0]).toMatchObject({
    block: { kind: 'article', index: 0, label: proposal.merchantPlan },
    element: 'strong',
  });
  expect(literal(example.replace(price, '<del>$68</del>')).structureHash).not.toBe(
    result.structureHash,
  );
});

it('does not manufacture prices or SKU names across markup boundaries', () => {
  for (const fragment of [
    '$6<br>8 seats',
    '<strong>$6</strong><del>8</del> seats',
    '<span>$6</span><span>8 seats</span>',
    '$6<span hidden>0</span>8 seats',
    '$6<span style="display:none">0</span>8 seats',
  ]) {
    const report = inspectBlocks(card('Pro', `<p>${fragment}</p>`), 'Pro', [field('$68 seats')]);
    expect(report.fields[0]?.location, fragment).toBe('not_located');
  }
  expect(literal(card('New York An<br>nual', price)).fields[0]?.location).not.toBe('sku_block');
  const report = inspectBlocks(card('Pro', '<p><strong>$6</strong><del>$8</del></p>'), 'Pro', [
    field('$6'),
    field('$8'),
  ]);
  expect(report.fields.map((f) => f.element)).toEqual(['strong', 'del']);
  const prose = inspectBlocks(
    card('Pro', '<p>Standard <del>$96</del> · Renews at $96/yr</p>'),
    'Pro',
    [{ field: 'renewal', quote: 'Standard $96 · Renews at $96/yr' }],
  );
  expect(prose.fields[0]?.location).toBe('sku_block');
});

it('records whether the whole card is available for unique citation recovery', () => {
  const body = '<p>now USD 19</p>';
  const flat = literal(card('New York Annual', body));
  const partial = literal(card('New York Annual', `${body}<div>now USD 29</div>`));
  expect(flat.structureVersion).toBe(4);
  expect(partial.structureHash).not.toBe(flat.structureHash);
});

it('distinguishes identical flattened words when a price moves outside the SKU card', () => {
  const scoped = card(proposal.merchantPlan, price);
  const unscoped = card(proposal.merchantPlan, '') + price;
  expect(scoped.replace(/<[^>]*>/g, '')).toBe(unscoped.replace(/<[^>]*>/g, ''));
  expect(literal(unscoped).structureHash).not.toBe(literal(scoped).structureHash);
  expect(literal(unscoped).fields[0]?.location).toBe('page_only');
});
it('never resolves duplicate labels, multiple headings, hidden branches or prefix labels', () => {
  expect(literal(example + card(proposal.merchantPlan, price)).fields[0]?.location).toBe(
    'ambiguous_sku',
  );
  expect(literal(card('New York Annual Plus', price)).fields[0]?.location).toBe('other_block');
  expect(literal(card(proposal.merchantPlan, `<h4>Other</h4>${price}`)).fields[0]?.location).toBe(
    'page_only',
  );
  expect(
    literal(
      card(
        proposal.merchantPlan,
        '<div hidden>' +
          price +
          '</div><template>' +
          price +
          '</template><span aria-hidden="true">$68</span><span style="display: none;">$68</span>',
      ),
    ).fields[0]?.location,
  ).toBe('not_located');
  expect(
    literal(card(proposal.merchantPlan, '<span>$</span><span>68</span>')).fields[0]?.location,
  ).toBe('not_located');
});
it('recognizes explicit row headers only; merged or nested tables cannot establish scope', () => {
  const row = '<tr><th scope="row">New York Annual</th><td>$68</td></tr>';
  const table = `<table>${row}<tr><th scope="row">Osaka</th><td>$42</td></tr></table>`;
  expect(literal(table).fields[0]).toMatchObject({
    location: 'sku_block',
    block: { kind: 'table_row', index: 0 },
  });
  for (const weak of [
    table.replace('scope="row"', ''),
    table.replace('<td>', '<td rowspan="2">'),
  ]) {
    expect(literal(weak).fields[0]?.location).toBe('page_only');
  }
});

it('rejects unrelated origins, discovery impersonation, fragments of one page, injected claims and version drift', () => {
  const req = { proposal, campaign };
  expect(parseAgentProposal(JSON.stringify(proposal))).toMatchObject({
    merchantPlan: proposal.merchantPlan,
  });
  expect(() => parseAgentProposal(JSON.stringify(req))).toThrow();
  for (const c of [
    { ...campaign, url: `${proposal.merchantUrl}#second` },
    { ...campaign, url: `${proposal.merchantUrl}?utm_source=campaign` },
    { ...campaign, url: 'https://store.vendor.example/content' },
    { ...campaign, url: proposal.sourceUrl },
    { ...campaign, url: 'https://vendor.example:8443/content' },
    { ...campaign, trusted: true },
    { ...campaign, evidence: [{ field: 'verified', quote: 'WINTER' }] },
  ])
    expect(() => valid({ proposal, campaign: c })).toThrow();
});
it('only reads declared merchant documents; same text on a campaign cannot fill the primary field', async () => {
  const raw = vi.fn(async (url: string) =>
    res(url, url === proposal.merchantUrl ? example : '<p>WINTER</p>'),
  );
  const report = await inspectAgentEvidence(
    valid({
      proposal: { ...proposal, evidence: [...proposal.evidence, ...campaign.evidence] },
      campaign,
    }),
    { raw },
    signal,
  );
  expect(raw.mock.calls.map((c) => c[0])).toEqual([proposal.merchantUrl, campaign.url]);
  expect(report).toMatchObject({
    decision: 'not_reviewed',
    identity: 'not_checked',
    dryRun: true,
    documents: [
      {
        role: 'product_plan',
        status: 200,
        bodyHash: expect.stringMatching(/^[0-9a-f]{64}$/),
        fields: [{ location: 'sku_block' }, { location: 'not_located' }],
      },
      {
        role: 'campaign',
        status: 200,
        finalUrl: campaign.url,
        fields: [{ location: 'page_only' }],
      },
    ],
  });
});
it('fails closed on missing or redirected evidence without filling from the primary snapshot', async () => {
  const failures: [Partial<RawResponse>, string][] = [
    [{ url: `${proposal.merchantUrl}#same` }, 'duplicate-final-document'],
    [{ url: proposal.sourceUrl }, 'unexpected-origin'],
    [{ status: 404 }, 'not-200'],
    [{ status: 206 }, 'not-200'],
    [{ truncated: true }, 'truncated-html'],
    [{ contentType: 'application/json' }, 'not-html'],
    [{ body: Buffer.from([255]) }, 'unsupported-encoding'],
  ];
  for (const [change, error] of failures) {
    const raw = async (url: string) => ({
      ...res(url, example),
      ...(url === campaign.url ? change : {}),
    });
    const report = await inspectAgentEvidence(valid({ proposal, campaign }), { raw }, signal);
    expect(report.documents[1]).toMatchObject({ error, fields: [{ location: 'unavailable' }] });
  }
});
it('enforces configured origin before network access (including the shared redirect URL checker)', async () => {
  const fetcher = createFetcher(signal, 1, 0, {
    httpsOnly: true,
    onlyOrigin: 'https://vendor.example',
  });
  await expect(
    fetcher.raw('https://example.com/content', { accept: 'text/html', maxBytes: 10 }),
  ).rejects.toThrow('unexpected-origin');
});
// Three serial CLI invocations have individual process timeouts. Allow their combined budget.
it('runs the actual CLI without a DB/model and refuses mutation switches and oversize input before fetching', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'deal-inspect-cli-'));
  try {
    const file = join(dir, 'evidence.json');
    const entry = fileURLToPath(new URL('./main.ts', import.meta.url));
    const run = (flags: string[]) =>
      spawnSync(process.execPath, [entry, 'inspect-agent-evidence', '--file', file, ...flags], {
        env: { PATH: process.env.PATH },
        encoding: 'utf8',
        timeout: 10000,
      });
    await writeFile(
      file,
      JSON.stringify({ proposal, campaign: { ...campaign, url: proposal.sourceUrl } }),
    );
    const bad = run([]);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('distinct document');
    expect(run(['--apply']).stderr).toContain('unknown argument');
    await writeFile(file, ' '.repeat(64 * 1024 + 1));
    expect(run([]).stderr).toContain('65536 bytes');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 31_000);

it('does not treat repeated literals as independent corroboration and preserves referral-dependent locators', async () => {
  const target = 'https://vendor.example/plan?ref=eligible';
  const req = valid({
    proposal: { ...proposal, merchantUrl: target },
    campaign: { ...campaign, url: `${campaign.url}?via=partner` },
  });
  const raw = vi.fn(async (url: string) =>
    res(url, `${example + card('Alternative', price)}<p>$68</p>`),
  );
  const report = await inspectAgentEvidence(req, { raw }, signal);
  expect(raw.mock.calls.map((call) => call[0])).toEqual([target, `${campaign.url}?via=partner`]);
  expect(report.documents[0]?.fields[0]).toMatchObject({
    location: 'sku_block',
    matchedBlocks: 2,
    alsoUnscoped: true,
  });
  const changed = await inspectAgentEvidence(
    valid({ proposal: { ...proposal, merchantUrl: target } }),
    { raw },
    signal,
  );
  expect(report.proposalFingerprint).toBe(changed.proposalFingerprint);
  expect(report.requestFingerprint).not.toBe(changed.requestFingerprint);
});
