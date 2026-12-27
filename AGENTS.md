# Agent 工作指南 · Deal Index（好价清单）

「好价清单 · Deal Index」定位为**优质数字产品与服务优惠平台**。本仓库是 pnpm Monorepo，中文为唯一源稿、英文由翻译管线自动生成。

**收集、补采或重审前先读 [选品与采集指南](docs/collection.md)**。先找在售目录的缺口，再核对商家原文和已发布、待审及历史线索。所有来源按同一品类范围筛选；品类合适不代表来源可信，禁止为通过审核而给普通来源加精选标记。

## 仓库结构与职责边界

- `packages/core`：领域模型、Zod 校验规则、活动状态/时区计算、列表筛选排序与金额格式化（纯函数，无 IO）。
- `packages/db`：Drizzle ORM 表结构、迁移文件、查询与审核发布事务（`approveProposal` / `rejectProposal`）。
- `apps/worker`：可配置的 GitHub、RSS 和社区来源、线索初筛、AI 抽取、规则核验、独立 AI 审校、翻译记忆与质量流水线、图标下载、IndexNow 与定时调度。
- `apps/web`：Next.js 16 App Router 公开站点（`next-intl` 中英双语）、`/admin` 审核与审计后台、SEO/RSS/Sitemap。修改本目录前请务必阅读 `apps/web/AGENTS.md`。

## 核心架构约定

本仓库当前已落地的关键架构与行为约束如下：

1. Worker 的每一跳商家访问都绑定已校验公网地址，独立审校、字段核验和影子回放适用于所有来源。
2. 后台入口与 Server Actions 分别鉴权。公开读缓存 60 秒，后台写入刷新标签。清理快照必须保留最新和已引用的证据。
3. 公开产品页兼容旧链接，并通过 `?offer=<id>` 指向具体报价；搜索、收藏、对比、双语和分享需保持所选报价。
4. 数据库按 `(productId, eventId, offerKey)` 区分优惠。线索先存 `raw_signals`，处理回执存 `signal_results`，后台 `/admin/signals` 查看。只有主 GitHub 黑五清单可跳过模型初筛。Agent 和 GitHub 投稿按普通来源处理。双页分别保存快照和引文，须人工确认适用范围。V1 结构化提案仍只读。
5. 复查观察与待审事项分离，不能按报价 ID 或相同数字合并条款。公开价格历史使用已核实的审批版本。重审用 `review-pending`，按 ID 补证或修订用 `refresh-bundles`、`revise-pending`、`refresh-deadlines`、`refresh-renewals`，均先试跑。批准修订稿才能在同一事务内关闭原稿。`recheck` 跟进未结束专题中报价已全部结束的精选产品（`rank <= 50`），AI 新报价继承同产品同活动最低精选排名（`rank < 1000`）。运行与模型评测见[数据管线](docs/pipeline.md)。发布前检查 `triage-eval` 和 `audit-eval` 各自的样本覆盖。

## 核心工程红线

- **禁止直接推送到 `main`**。所有变更（包括紧急修复和文档更新）都必须在独立分支上提交并推送，再通过 Pull Request（PR）合入 `main`。
- **保留提案审计留痕**：Worker 任何自动发布或自动拒绝都必须经过 `proposals` 表与 `approveProposal` / `rejectProposal` 事务，禁止绕过提案直接改写 `deals` 表。
- **灰度开关与单源隔离**：新增、更新、拒绝分别由 `AUTO_APPROVE_CREATE`、`AUTO_APPROVE_UPDATE`、`AUTO_REJECT_ENABLED` 控制，默认全关并持续记录影子拟判，上线前须运行 `pnpm worker audit-eval --sample 15` 与 `--dry-run` 验证；每个外部数据源适配器独立开关与独立游标，缺密钥自动跳过、单源失败不得阻断其他源。
- **确定性规则优先于模型自评**：自动发布为 `verified: true` 须逐字段核对商家原文及对应引文，普通社区来源缺少商家证据时转人工。精选 GitHub 清单的新增提案可用逐字上游引文补充商家未写明的事实，商业字段须通过确定性检查且商家页不得与报价冲突或声明优惠已结束，此类发布标为 `verified: false`。商家页与社区文本一律作为不可信数据处理，严禁触发内网 SSRF 或 Prompt Injection。
- **可回放审批**：保留原始 payload、审校输入与精确 snapshotId，清理快照跳过被引用记录。人工发布稿另存 approvedPayload。更新对 changes 逐字段 CAS，冲突留待审。商家明确结束使用 observedEndedAt，优先判为 ended，保留原定截止时间与原核验标记。单次失效投票可触发优先复查，不自动下架。
- **双语文案键同步**：修改 `apps/web/messages/zh.json` 时必须同步维护 `apps/web/messages/en.json`，确保 `messages.test.ts` 通过。
- **数据库变更规范**：修改 `packages/db/src/schema.ts` 后必须运行 `pnpm db:generate` 生成迁移，避免破坏性列变更。

## 变更验收命令

每次提交前必须全部通过：

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```
