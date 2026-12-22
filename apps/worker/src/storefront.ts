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

export function lizhiProduct(
  $: CheerioAPI,
  url: URL,
): { id?: string; deadline?: string; limit?: number } {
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
  // Alpine's inventory warnings are initially hidden for every SKU, including
  // in-stock ones. Never remove an unconditional sold-out notice.
  $('div[x-show]').each((_, el) => {
    const node = $(el);
    if (node.text().trim() !== '已售罄' || !/^display:\s*none;?$/.test(node.attr('style') ?? ''))
      return;
    if (
      [
        'isSoldOut',
        'isSoldOut && !skuPopVisible',
        '!isShowJoinVip && isSoldOut && skuPopVisible',
      ].includes(node.attr('x-show') ?? '')
    )
      node.text('库存提示模板（仅在 isSoldOut 时显示）');
  });
  // This dialog is present even for in-stock products. Keep visible warnings.
  $('#noStoreNumTips.d-none').remove();
  const tips = $('.stepper-popup-txt[x-show="addTipsShow"]').toArray();
  const scripts = $('script:not([src])').text();
  const limits = [...scripts.matchAll(/\bmaxGoodsNum:\s*([1-9]\d*)\s*,/g)];
  const limit = Number(limits[0]?.[1]);
  const consistent =
    limits.length === 1 &&
    /let order_page = "1";/.test(scripts) &&
    tips.length >= 2 &&
    tips.every(
      (el) => $(el).text().replace(/\s/g, '') === `本商品促销期间限购${limit}件，超量按原价结算。`,
    ) &&
    $('[pro_limit_buy]')
      .toArray()
      .every((el) => ['0', String(limit)].includes($(el).attr('pro_limit_buy') ?? ''));
  // Only the hidden, overwritten placeholder is unrelated to this product.
  const popup = $('#proAlert.d-none #pro_count');
  if (consistent && popup.length === 1 && scripts.includes("$('#pro_count').text(pro_limit_buy)"))
    popup.text('动态值');
  if (!end) return { id };
  return {
    id,
    ...(consistent ? { limit } : {}),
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

// Granular shows $ on both tabs. Only the corresponding JSON-LD offer
// supplies the currency and a machine-readable last day.
export function granularLifetime($: CheerioAPI, url: URL) {
  if (url.href !== 'https://granular.build/deal/') return;
  const prices: string[] = [];
  for (const script of $('script[type="application/ld+json"]').toArray()) {
    try {
      const data = JSON.parse($(script).text());
      if (
        data?.['@type'] !== 'Product' ||
        data.name !== 'Granular Pro' ||
        !Array.isArray(data.offers)
      )
        continue;
      for (const o of data.offers) {
        if (
          o?.['@type'] !== 'Offer' ||
          o.url !== url.href ||
          !/^Pro Lifetime \(\d+% off\)$/.test(o.name)
        )
          continue;
        if (
          o.priceCurrency !== 'USD' ||
          typeof o.price !== 'string' ||
          !/^\d+\.\d{2}$/.test(o.price) ||
          !z.iso.date().safeParse(o.priceValidUntil).success
        )
          return;
        prices.push(
          `Granular Pro | Pro Lifetime | USD ${o.price} | priceValidUntil=${o.priceValidUntil}`,
        );
      }
    } catch {
      // Malformed structured data cannot establish the sale terms.
      return;
    }
  }
  if (prices.length === 1) return prices[0];
}

// xCloud renders multiple regions and three billing periods in one table cell.
// Keep the default region and Singapore separate; the crossed-out monthly rate
// is not an original price for the whole term.
export function xcloudTerm($: CheerioAPI, url: URL) {
  if (url.href !== 'https://xcloud.host/vps-hosting/') return;
  const selected = $('[data-city][aria-selected="true"]');
  if (
    $('[data-region-label]').text().trim() !== 'Washington DC' ||
    selected.length !== 1 ||
    selected.attr('data-city') !== 'Washington DC' ||
    !$('[data-city="Singapore"][data-flag="sg"]').length
  )
    return;
  const row = $('tr').filter(
    (_, el) =>
      $(el).text().trim().startsWith('6 GB') &&
      $(el).text().includes('Get started: Premium NVMe 6 GB'),
  );
  if (row.length !== 1 || row.closest('[hidden],template,noscript').length) return;
  const terms = row.find('.srv__price[data-t="24"]');
  if (terms.length !== 2) return;
  const quotes: string[] = [];
  for (const region of ['def', 'sg']) {
    const term = terms.filter((_, el) => $(el).attr('data-reg') === region);
    if (term.length !== 1) return;
    const pair = /^\$[\d.]+\$(\d+\.\d{2})\/mo\$(\d+\.\d{2}) per 24 mo$/.exec(term.text().trim());
    if (!pair || Math.round(Number(pair[1]) * 100) * 24 !== Math.round(Number(pair[2]) * 100))
      return;
    quotes.push(`data-reg=${region} $${pair[1]}/mo $${pair[2]} per 24 mo`);
  }
  return `Premium NVMe 6 GB | data-t=24 | ${quotes.join(' | ')}`;
}
