import { type CheerioAPI, load } from 'cheerio';
import type { AgentProposalInput } from './agent-proposal-input.ts';
import { promotionCalendar } from './sale-window.ts';
import { sha256 } from './util.ts';

const compact = (s: string) => s.replace(/\s+/gu, ' ').trim();
const HEADINGS = 'h1,h2,h3,h4,h5,h6';
const UNITS = `${HEADINGS},p,li,th,td,dt,dd,span,b,strong,em,del,s,code,small,a,time,button,label`;
const BOUNDARIES = `br,hr,article,section,aside,nav,form,table,tr,ul,ol,dl,p,div,${HEADINGS}`;
const UNSUPPORTED = 'unsupported_structure';
const STRUCTURE_VERSION = 4;

type Quotes = AgentProposalInput['evidence'];
type Unit = { tag: string; text: string; block: number | null; section?: number };

/** Describe where a literal was found, never what it means or whether the merchant is trusted. */
export function inspectBlocks(html: string, sku: string | null, quotes: Quotes) {
  return locateBlocks(readBlocks(html), sku, quotes);
}

// Keep a boundary: removing an invisible node between numbers must not join them.
export function removeHiddenContent($: CheerioAPI) {
  $(
    'script,style,noscript,template,svg,canvas,iframe,[hidden],[inert],[aria-hidden="true" i],input,textarea,select',
  ).replaceWith('<br>');
  $('[style]')
    .filter((_, el) =>
      /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse))\s*(?:!important\s*)?(?:;|$)/i.test(
        $(el).attr('style') ?? '',
      ),
    )
    .replaceWith('<br>');
}

export function readBlocks(html: string) {
  const $ = load(html);
  const calendar = promotionCalendar($);
  $('head').remove();
  removeHiddenContent($);
  const elements = $('body *');
  if (elements.length > 12000) throw new Error(UNSUPPORTED);
  // Prevent pathological recursive text extraction and expensive traversal on hostile markup.
  for (const el of elements.toArray()) {
    let depth = 0;
    for (let p = el.parent; p; p = p.parent) if (++depth > 80) throw new Error(UNSUPPORTED);
  }

  // Text extraction must not turn "$6<br>8 seats" or adjacent price elements into "$68".
  // Keep prose with inline markup only where the merchant supplied the word boundaries.
  const unitText = (el: (typeof elements)[number]) => {
    if ($(el).find(BOUNDARIES).length) return '';
    const stack = [...el.children].reverse();
    const pieces: string[] = [];
    while (stack.length) {
      const part = stack.pop();
      if (part?.type === 'text') {
        if (/\S$/u.test(pieces.at(-1) ?? '') && /^\S/u.test(part.data)) return '';
        pieces.push(part.data);
      } else if (part && 'children' in part) {
        for (const child of [...part.children].reverse()) stack.push(child);
      }
    }
    return compact(pieces.join(''));
  };

  const blocks: { kind: string; label: string; flat: boolean }[] = [];
  const owners = new Map<unknown, number>();
  // Compute row ambiguity once per table, not once per row of a large price list.
  const unsafeTables = new Set<unknown>();
  for (const el of $('table [rowspan],table [colspan],table table').toArray()) {
    for (const table of $(el).parents('table').toArray()) unsafeTables.add(table);
    if (el.name === 'table') unsafeTables.add(el);
  }
  for (const el of $('body article,body tr').toArray()) {
    const row = el.name === 'tr';
    const node = $(el);
    if (node.find('article,table,tr,section,aside,nav,form').length) continue;
    const titles = row ? node.children('th[scope="row" i]') : node.find(HEADINGS);
    if (titles.length !== 1) continue;
    if (
      row &&
      (node.children('th').length !== 1 ||
        !node.children('td').length ||
        unsafeTables.has(node.closest('table')[0]))
    )
      continue;
    const label = titles[0] && unitText(titles[0]);
    if (!label || label.length > 160) continue;
    owners.set(el, blocks.length);
    // A locator can tolerate partial markup. Inferring a unique missing citation
    // requires every visible line to be represented by a single parsed unit.
    const flat = el.children.every(
      (child) =>
        child.type === 'comment' ||
        (child.type === 'text' && !child.data.trim()) ||
        (child.type === 'tag' &&
          $(child).is(UNITS) &&
          !$(child).children().length &&
          compact($(child).text()).length <= 2000),
    );
    blocks.push({ kind: row ? 'table_row' : 'article', label, flat });
  }

  const units: Unit[] = [];
  const sections = new Map<unknown, number>(
    $('body section')
      .toArray()
      .map((node, i) => [node, i]),
  );
  for (const el of $(UNITS).toArray()) {
    const node = $(el);
    const text = unitText(el);
    if (!text || text.length > 2000) continue;
    const struck = node.closest('del,s').get(0);
    const section = node.closest('section').get(0);
    units.push({
      tag: struck && 'name' in struck ? struck.name : el.name,
      text,
      block: owners.get(node.closest('article,tr')[0]) ?? null,
      ...(section ? { section: sections.get(section) } : {}),
    });
  }
  // Commercial lines in adjacent cards must not inherit the preceding heading.
  // Keep the smallest section with one heading (or a compact three-line rate
  // list). Never join adjacent character data to manufacture a monetary token.
  const priceSections: { label: string; text: string; struck: string[] }[] = [];
  const visited = new Set<unknown>();
  for (const el of $(`${HEADINGS},p`).toArray()) {
    if (el.type !== 'tag') continue;
    const label = unitText(el);
    if (!label || label.length > 160 || /[$€£]/.test(label)) continue;
    for (const parent of $(el).parents('div,article,section,li').slice(0, 3).toArray()) {
      if (visited.has(parent)) break;
      if (el.name === 'p' && parent.children.length > 12) break;
      const root = $(parent);
      if (el.name === 'p' && (root.children().length !== 3 || root.children()[0] !== el)) break;
      if (root.find(HEADINGS).length !== (el.name === 'p' ? 0 : 1)) break;
      visited.add(parent);
      const pieces: string[] = [];
      const stack = [...parent.children].reverse();
      while (stack.length) {
        const part = stack.pop();
        if (part?.type === 'text') pieces.push(part.data);
        else if (part && 'children' in part)
          for (const child of [...part.children].reverse()) stack.push(child);
      }
      const text = compact(pieces.join(' '));
      if (!/[$€£]\s*\d/.test(text)) continue;
      if (text.length <= 3500 && priceSections.length < 128)
        priceSections.push({
          label,
          text,
          struck: root
            .find('del,s')
            .toArray()
            .map((n) => compact($(n).text())),
        });
      break;
    }
  }
  const structureHash = sha256(
    JSON.stringify({ version: STRUCTURE_VERSION, blocks, units, priceSections, calendar }),
  );
  return { blocks, units, priceSections, calendar, structureHash };
}

export function locateBlocks(
  structure: ReturnType<typeof readBlocks>,
  sku: string | null,
  quotes: { field: string; quote: string }[],
) {
  const { blocks, units, structureHash } = structure;
  const matching = blocks.flatMap((b, i) => (b.label === sku ? [i] : []));
  return {
    structureVersion: STRUCTURE_VERSION,
    structureHash,
    fields: quotes.map(({ field, quote }) => {
      const literal = compact(quote);
      const hits = units.filter((u) => u.text === literal);
      const inTarget = hits.find((u) => u.block !== null && matching.includes(u.block));
      const other = hits.find((u) => u.block !== null && !matching.includes(u.block));
      // No inference of global applicability. A repeated label cannot identify one SKU.
      const location = !hits.length
        ? 'not_located'
        : !sku
          ? 'page_only'
          : matching.length > 1
            ? 'ambiguous_sku'
            : inTarget
              ? 'sku_block'
              : other
                ? 'other_block'
                : 'page_only';
      const hit =
        location === 'sku_block' ? inTarget : location === 'other_block' ? other : undefined;
      return {
        field,
        quote,
        location,
        // Counts are location counts, not independent corroborating observations.
        matchedBlocks: new Set(hits.map((u) => u.block).filter((id) => id !== null)).size,
        alsoUnscoped: hits.some((u) => u.block === null),
        ...(hit && hit.block !== null
          ? { block: { index: hit.block, ...blocks[hit.block] }, element: hit.tag }
          : {}),
      };
    }),
  };
}
