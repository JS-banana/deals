import { type RawSignal, sql } from '@deals/db';
import type { Job } from './runtime.ts';
import { secondLooks, triage } from './triage.ts';
import { bump } from './util.ts';

// Older signals do not have result IDs. Only pair exact singleton matches with their
// original extraction input. A rejected proposal can still be a valid lead for triage.
export const triageEval: Job = async (ctx) => {
  const rows = await ctx.db.execute<{
    id: number;
    signal: RawSignal;
    day: string;
    status: string;
    edited: boolean;
  }>(sql`
    with matched as (
      select r.id,r.signal,p.payload->'deal'->>'checkedOn' as day,p.status,p.review_edited as edited,
        count(*) over(partition by r.id) as signals, count(*) over(partition by p.id) as drafts
      from raw_signals r join proposals p on p.source_ref=r.signal->>'sourceUrl'
        and p.audit_inputs->>'upstreamText'=concat(r.signal->>'title',chr(10),r.signal->>'rawText')
      where r.source_id='agent-collected' and p.kind='create' and p.reviewed_by='human'
        and p.status in ('approved','rejected') and p.reason like '%（agent:%'
    ) select id,signal,day,status,edited from matched where signals=1 and drafts=1 and day is not null
      order by day desc,id desc limit ${ctx.sample ?? 15}`);
  const { stats } = ctx;
  stats.sampled = rows.length;
  for (const day of new Set(rows.map((r) => r.day))) {
    const group = rows.filter((r) => r.day === day);
    for (let i = 0; i < group.length; i += 18) {
      ctx.signal.throwIfAborted();
      const batch = group.slice(i, i + 18);
      const signals = batch.map((r) => r.signal);
      const decisions = await triage(ctx, signals, false, day);
      const reviews = await secondLooks(ctx, signals, decisions, day);
      for (const [index, r] of batch.entries()) {
        let decision = decisions[index];
        if (!decision) throw new Error('incomplete evaluation');
        const approved = r.status === 'approved';
        bump(stats, approved ? 'approved' : 'rejected');
        if (approved && r.edited) bump(stats, 'edited');
        if (approved && decision.isDeal && decision.merchantUrl) bump(stats, 'approvedFirst');
        const check = reviews.get(index);
        if (check instanceof Error) throw check;
        if (check) {
          bump(stats, 'secondLook');
          decision = check;
        }
        if (decision.isDeal && decision.merchantUrl)
          bump(stats, approved ? 'approvedFinal' : 'rejectedRouted');
        else if (approved)
          ctx.log(
            `#${r.id}: ${decision.isDeal ? 'no-merchant-url' : (decision.reason ?? 'other')}`,
          );
      }
    }
  }
  ctx.log(
    `历史人工通过稿有商家入口：初筛 ${stats.approvedFirst ?? 0}/${stats.approved ?? 0}，复核后 ${stats.approvedFinal ?? 0}/${stats.approved ?? 0}。仅包含曾建稿线索，不能计算全量召回率。`,
  );
};
