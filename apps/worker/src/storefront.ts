import type { CheerioAPI } from 'cheerio';
import { z } from 'zod';
import type { Fetcher } from './fetcher.ts';

const sale = z.object({ slug: z.string(), startDate: z.iso.datetime(), endDate: z.iso.datetime() });

export interface BundleTier {
  title: string;
  amount: number;
  items: string[];
  startDate: string;
  endDate: string;
}

const tierSchema = z.object({
  price: z.object({ amount: z.number().positive(), currencyCode: z.literal('USD') }),
  bundleItems: z.array(z.unknown()).min(1).max(500),
});
const itemTitle = z.object({
  title: z
    .string()
    .trim()
    .min(1)
    .max(250)
    .regex(/^[^\r\n]+$/),
});

/** Only resolve references to items inside this same bundle, never arbitrary Flight paths. */
function entryTier(data: unknown, record: string): BundleTier | undefined {
  const parsed = sale
    .extend({ title: z.string().trim().min(1).max(250), tiers: z.array(tierSchema).min(1).max(20) })
    .safeParse(data);
  if (!parsed.success) return;
  const { title, tiers, startDate, endDate } = parsed.data;
  const amount = Math.min(...tiers.map((t) => t.price.amount));
  const matches = tiers.filter((t) => t.price.amount === amount);
  const tier = matches[0];
  if (!tier || matches.length !== 1) return;
  const items: string[] = [];
  for (let item of tier.bundleItems) {
    if (typeof item === 'string') {
      const ref =
        /^\$([a-f0-9]+):props:children:1:0:props:children:props:bundlePage:tiers:(\d+):bundleItems:(\d+)$/.exec(
          item,
        );
      if (!ref || ref[1] !== record) return;
      item = tiers[Number(ref[2])]?.bundleItems[Number(ref[3])];
    }
    const result = itemTitle.safeParse(item);
    if (!result.success) return;
    items.push(result.data.title);
  }
  return { title, amount, items, startDate, endDate };
}

export function tierQuote(tier: BundleTier) {
  return `Humble Bundle | Sale price: USD ${tier.amount} | ${tier.items.length} items: ${JSON.stringify(tier.items)}`;
}

/** Humble renders a zero countdown before hydration. Read only the matching product's sale window. */
export function humbleWindow($: CheerioAPI, url: URL) {
  if (url.origin !== 'https://www.humblebundle.com') return;
  const slug = /^\/(?:books|software)\/([\w-]+)\/?$/.exec(url.pathname)?.[1];
  if (!slug) return;
  const prefix = 'self.__next_f.push(';
  for (const script of $('script:not([src])').toArray()) {
    const source = $(script).text().trim();
    if (!source.startsWith(prefix) || !source.endsWith(')') || !source.includes('bundlePage'))
      continue;
    try {
      // Flight contains newline-delimited records, sometimes preceded by a length-prefixed text block.
      const chunk = JSON.parse(source.slice(prefix.length, -1));
      if (chunk?.[0] !== 1 || typeof chunk[1] !== 'string') continue;
      for (const line of chunk[1].split('\n')) {
        if (!line.includes('"bundlePage":{')) continue;
        const start = line.indexOf(':["$","$L');
        if (start < 0) continue;
        const root = JSON.parse(line.slice(start + 1));
        const props = root?.[3]?.children?.[1]?.[0]?.[3]?.children?.[3];
        const result = sale.safeParse(props?.bundlePage);
        if (!result.success || result.data.slug !== slug) continue;
        const { startDate, endDate } = result.data;
        if (Date.parse(startDate) >= Date.parse(endDate)) continue;
        const record = line.slice(0, start).match(/[a-f0-9]+$/)?.[0];
        const tier = record ? entryTier(props.bundlePage, record) : undefined;
        return { window: `bundlePage: startDate=${startDate} endDate=${endDate}`, tier };
      }
    } catch {
      // Unexpected or split Flight records are not evidence. Never execute the script.
    }
  }
}

export function lizhiProduct($: CheerioAPI, url: URL): { id?: string; deadline?: string } {
  if (url.origin !== 'https://lizhi.shop' || !/^\/products\/[\w-]+\/?$/.test(url.pathname))
    return {};
  const goods = $('input#goods_id[type="hidden"]');
  const id = goods.attr('value');
  if (goods.length !== 1 || !id || !/^\d{1,12}$/.test(id)) return {};
  const banner = $('.pbn-r[x-data]').filter(
    (_, el) => !$(el).closest('[hidden], template, noscript').length,
  );
  const end =
    banner.length === 1
      ? /^alpine_countdown\((\d{10}),/.exec(banner.attr('x-data') ?? '')?.[1]
      : undefined;
  if (!end) return { id };
  return {
    id,
    deadline: `活动倒计时截止：${new Date(Number(end) * 1000).toISOString()} (Unix ${end})`,
  };
}

const amount = z.union([z.number().nonnegative(), z.string().regex(/^\d+(?:\.\d{1,2})?$/)]);
const spec = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[^\r\n]+$/);
const sku = z.object({
  id: z.string().regex(/^\d+$/),
  spec_array: z
    .array(z.object({ value: spec }))
    .min(1)
    .max(10),
  is_start: z.boolean(),
  is_selling: z.boolean(),
  sku_store_num: z.string().regex(/^(?:-1|\d+)$/),
  sell_price: amount,
  original_price: amount,
});

/** Only the product ID comes from HTML. The endpoint is fixed and uses the normal pinned transport. */
export async function lizhiPrices(raw: Fetcher['raw'], goodsId: string, signal: AbortSignal) {
  const url = `https://lizhi.shop/site/goods_skus?goods_id=${encodeURIComponent(goodsId)}`;
  try {
    const response = await raw(url, { accept: 'application/json', maxBytes: 128 * 1024 });
    if (response.status !== 200 || response.truncated || response.url !== url) return;
    // This endpoint serves JSON as text/html. Never parse it as markup.
    const data = JSON.parse(new TextDecoder().decode(response.body));
    if (data?.code !== 0 || !Array.isArray(data.data) || data.data.length > 100) return;
    const rows = [];
    for (const item of data.data) {
      const result = sku.safeParse(item);
      if (!result.success) continue;
      const s = result.data;
      const name = s.spec_array.map((part) => part.value).join(' / ');
      if (!s.is_start) continue;
      const available = s.is_selling && Number(s.sku_store_num) !== 0;
      const price = available ? `售价 CNY ${s.sell_price}，原价 CNY ${s.original_price}` : '不可售';
      rows.push(
        `SKU ${s.id} ${name}：${price} (is_selling=${s.is_selling}, sku_store_num=${s.sku_store_num})`,
      );
    }
    if (rows.length) return [url, ...rows].join('\n');
  } catch {
    signal.throwIfAborted();
    // A missing secondary response must not discard a usable product page.
  }
}
