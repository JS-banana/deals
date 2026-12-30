import Link from 'next/link';
import { FilterLinks } from '@/components/admin/filter-links';
import { fmtTime } from '@/components/admin/format';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { listSignalResults, PAGE_SIZE, pageNumber, signalFilters } from '../queries';

export const metadata = { title: '采集线索' };
const stageLabels = {
  triage: '初筛',
  fetch: '抓取',
  extract: '抽取',
  verify: '核验',
  match: '去重',
  review: '审校',
};

const reasonLabels: Record<string, string> = {
  'agent-cross-origin': '跨域活动未采信，已暂缓',
  'agent-related-hold': '双页适用范围未确认，已暂缓',
  'agent-evidence-incomplete': '商家证据不足，已暂缓',
  'agent-audit-unavailable': '独立审校服务不可用',
  'agent-scope-unconfirmed': '方案、条款或身份未确认，已暂缓',
  'agent-audit-hold': '未达到自动处理条件，已暂缓',
  'proposal-revision-needed': '已有提案，需核对新证据',
  'existing-offer-change': '已有报价变化，等待商家复查',
  'existing-offer': '已收录相同报价',
  'existing-proposal': '已有同一提案',
  'no-merchant-url': '缺少商家入口',
  'no-verified-evidence': '没有引文通过核对',
  'processing-error': '处理异常，详见运行记录',
  'triage-unavailable': '初筛服务不可用',
  'llm-quota-exhausted': '模型 API 额度已耗尽，保留线索等待重试',
  'no-offer': '未发现优惠',
  'out-of-scope': '超出收录范围',
  unsafe: '来源或交易不安全',
  ended: '优惠已结束',
  'low-confidence': '抽取置信度过低',
  'empty-text': '页面正文不足',
  proposals: '已提交审校',
  duplicates: '重复提案',
};
const routeLabels: Record<string, string> = {
  compared: '两页已抓取',
  'different-origin': '未核对跨域候选',
  incomplete: '核对不完整',
};

export default async function SignalsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { filter: requested, page: rawPage } = await searchParams;
  const filter =
    typeof requested === 'string' && Object.hasOwn(signalFilters, requested)
      ? (requested as keyof typeof signalFilters)
      : 'all';
  const page = pageNumber(rawPage);
  const rows = await listSignalResults(filter, page);
  const href = (key: string, n = 1) => `/admin/signals?filter=${key}&page=${n}`;
  return (
    <div className="space-y-4">
      <h1 className="text-xl font-semibold">采集线索</h1>
      <p className="text-sm text-muted-foreground">
        显示记录功能启用后每条线索最近一次处理结果。已提案的发布状态请查看关联提案。
      </p>
      <FilterLinks
        items={Object.entries(signalFilters).map(([key, label]) => ({
          label,
          href: href(key),
          active: key === filter,
        }))}
      />
      <nav aria-label="线索分页" className="flex gap-4 text-sm">
        {page > 1 && (
          <Link href={href(filter, page - 1)} className="underline">
            上一页
          </Link>
        )}
        <span>第 {page} 页</span>
        {rows.length > PAGE_SIZE && (
          <Link href={href(filter, page + 1)} className="underline">
            下一页
          </Link>
        )}
      </nav>
      <div className="rounded-xl border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>线索 / 来源</TableHead>
              <TableHead>标题</TableHead>
              <TableHead>结果</TableHead>
              <TableHead>原因与核验记录</TableHead>
              <TableHead>提案</TableHead>
              <TableHead>处理时间</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.slice(0, PAGE_SIZE).map((r) => (
              <TableRow key={r.id}>
                <TableCell>
                  #{r.signalId}
                  <div className="text-xs text-muted-foreground">{r.source}</div>
                </TableCell>
                <TableCell className="max-w-xs whitespace-normal break-words">{r.title}</TableCell>
                <TableCell>
                  {signalFilters[r.outcome]}
                  <div className="text-xs text-muted-foreground">{stageLabels[r.stage]}</div>
                </TableCell>
                <TableCell className="max-w-sm space-y-1 whitespace-normal break-words text-xs">
                  <p>
                    {reasonLabels[r.reason] ?? r.reason}
                    {r.details.recovered ? ' · 复核或补证找回' : ''}
                  </p>
                  {r.snapshotId && (
                    <p>
                      快照 #{r.snapshotId}
                      {r.relatedSnapshotId && ` / #${r.relatedSnapshotId}`}
                    </p>
                  )}
                  {r.details.dealId && (
                    <Link className="underline" href={`/admin/deals/${r.details.dealId}`}>
                      关联报价 #{r.details.dealId}
                    </Link>
                  )}
                  {r.details.route && (
                    <p>页面核对 · {routeLabels[r.details.route] ?? r.details.route}</p>
                  )}
                  {!!r.details.gaps?.length && <p>主页面缺证 · {r.details.gaps.join('、')}</p>}
                  {!!r.details.recoveredFields?.length && (
                    <p>同一方案补证 · {r.details.recoveredFields.join('、')}</p>
                  )}
                  {!!r.details.rejectedFields?.length && (
                    <p>引文未命中 · {r.details.rejectedFields.join('、')}</p>
                  )}
                  {!!r.details.productCandidates?.length && (
                    <p>相关产品 · {r.details.productCandidates.join('、')}</p>
                  )}
                </TableCell>
                <TableCell>
                  {r.proposalId ? (
                    <Link href={`/admin/proposals/${r.proposalId}`} className="underline">
                      #{r.proposalId}
                    </Link>
                  ) : (
                    '—'
                  )}
                </TableCell>
                <TableCell>{fmtTime(r.createdAt)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        {!rows.length && <p className="p-8 text-center text-muted-foreground">暂无匹配的线索。</p>}
      </div>
    </div>
  );
}
