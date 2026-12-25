import { dealSchema, productSchema } from '@deals/core';
import { z } from 'zod';
import { httpsLink } from './sources/types.ts';
import { cleanMerchantUrl } from './upstream.ts';
import { sha256 } from './util.ts';

/** No caller-supplied event, identity, flags, timestamps, offer key or model score. */
export const MAX_AGENT_ROWS = 50;
export const MAX_AGENT_LINE_BYTES = 64 * 1024;
export const MAX_AGENT_FILE_BYTES = 2 * 1024 * 1024;

const text = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((s) => !s.includes('\0') && !/[\uD800-\uDFFF]/u.test(s), 'invalid text');
const url = z
  .string()
  .max(2048)
  .transform((v, ctx) => {
    const link = httpsLink(v);
    if (!link || new URL(link).port) {
      ctx.addIssue({ code: 'custom', message: 'expected public HTTPS URL on the default port' });
      return z.NEVER;
    }
    return link;
  });
const shape = dealSchema.shape;
const nullableText = text(2000).nullable().default(null);
const fields = [
  'name',
  'category',
  'summary',
  'plan',
  'merchantPlan',
  'offerType',
  'benefitSummary',
  'estimatedValue',
  'howToClaim',
  'priceAmount',
  'originalAmount',
  'currency',
  'billing',
  'discountPercent',
  'discountAmount',
  'code',
  'noCode',
  'startsOn',
  'endsOn',
  'startsAt',
  'endsAt',
  'dateZone',
  'oneTime',
  'existingUsers',
  'terms',
  'renewal',
  'eligibility',
  'cardNote',
] as const;

export const agentQuote = z.strictObject({ field: z.enum(fields), quote: text(1500) });
export const merchantLocator = url;

export const agentProposalSchema = z.strictObject({
  version: z.literal(1),
  submissionId: text(100).optional(),
  source: z.string().regex(/^[a-z0-9-]{1,40}$/),
  sourceUrl: url,
  product: z.strictObject({
    name: text(160).refine((s) => /[\p{L}\p{N}]/u.test(s), 'missing product name'),
    category: productSchema.shape.category,
    summary: text(60),
  }),
  merchantUrl: merchantLocator.transform(cleanMerchantUrl),
  /** Exact short tier/SKU, not a translated or promotional description. */
  merchantPlan: text(120).nullable().default(null),
  deal: z.strictObject({
    offerType: shape.offerType,
    plan: text(160),
    benefitSummary: nullableText,
    estimatedValue: shape.estimatedValue,
    howToClaim: nullableText,
    priceAmount: shape.priceAmount.default(null),
    originalAmount: shape.originalAmount.default(null),
    currency: shape.currency.default(null),
    billing: shape.billing,
    discountPercent: shape.discountPercent.default(null),
    discountAmount: shape.discountAmount.default(null),
    code: text(120).nullable().default(null),
    noCode: z.boolean().default(false),
    startsOn: shape.startsOn.default(null),
    endsOn: shape.endsOn.default(null),
    startsAt: shape.startsAt.default(null),
    endsAt: shape.endsAt.default(null),
    dateZone: shape.dateZone.default(null),
    oneTime: z.boolean().default(false),
    existingUsers: z.boolean().default(false),
    terms: text(2000),
    renewal: nullableText,
    eligibility: nullableText,
    cardNote: nullableText,
  }),
  /** Quotes are only from merchantUrl; discovery and identity pages are not pricing evidence. */
  evidence: z.array(agentQuote).min(1).max(40),
  /** Locators only. The verifier decides if the authority is recognized for this product. */
  identity: z
    .array(z.strictObject({ authorityUrl: url, linkUrl: url }))
    .max(2)
    .default([]),
  /** Optional exact pending ID; never authorizes modifying that record. */
  revisionOf: z.number().int().positive().max(2147483647).optional(),
});
export type AgentProposalInput = z.infer<typeof agentProposalSchema>;

export function parseAgentProposal(line: string): AgentProposalInput {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new Error('invalid JSON');
  }
  const result = agentProposalSchema.safeParse(value);
  if (!result.success) {
    // Return only the location and issue code, never echo untrusted input.
    const issue = result.error.issues[0];
    throw new Error(issue ? `${issue.path.join('.') || 'input'}: ${issue.code}` : 'invalid input');
  }
  return result.data;
}

/** A replay ID for the normalized submitted body, not a server offer key or authorization. */
export function submissionFingerprint(row: AgentProposalInput): string {
  const { submissionId: _, ...body } = row;
  return sha256(JSON.stringify(body));
}
