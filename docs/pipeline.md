# 数据管线与翻译流水线

[返回 README](../README.md)

人工或 Agent 采集先读 [选品与采集指南](collection.md)。Worker 负责从已启用的来源收集线索，再向商家页核验报价、调用大模型提取与翻译内容、定期复查已发布优惠，并将变更通知搜索引擎。

## 任务列表

在仓库根目录运行 `pnpm worker <job>`（例如 `pnpm worker translate --dry-run`）：

| 任务                     | 作用                                                                                                                         |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `sync-upstream`          | 直接从精选 GitHub 黑五清单抽取、翻译并提交提案                                                                               |
| `recheck`                | 复查商家页、记录价格和结束观测，并跟进未结束季节活动中的精选产品续期                                                         |
| `review-pending`         | 按 ID 升序重审待审新增及更新提案，更新拟判，并按自动审批开关执行（支持 `--limit N`、`--dry-run`）                            |
| `refresh-bundles`        | 仅为指定 ID 的 Humble Bundle 待审新增提案重抓入门档商家证据，独立复审，不改原稿                                              |
| `revise-pending`         | 按指定 ID 补证教育、创业计划、数码荔枝规格，或重建入门档清单及试用权益                                                       |
| `refresh-deadlines`      | 同一活动内，按 ID 补证买断延期或核对 xCloud 地区预付价和新截止日                                                             |
| `refresh-renewals`       | 从已结束专题的更新提案重新提取当前专题的商家优惠，不覆盖旧报价                                                               |
| `audit-eval`             | 对有人工结论的原始提案及其商家快照只读回放，输出拟发布错单率、拟拒绝误杀率和可回放数（`--sample N`，默认 15）                |
| `translate`              | 为缺英文或中文已变化的字段生成英文（支持 `--limit N`、`--refresh`、`--dry-run`）                                             |
| `translate-eval`         | 抽样评估翻译质量，不写库（支持 `--sample N`，默认 15）                                                                       |
| `logos`                  | 下载产品图标到 `MEDIA_DIR`                                                                                                   |
| `indexnow`               | 将公开优惠和活动的变化通知 Bing 等支持 IndexNow 的搜索引擎（`--dry-run` 可预览待推送网址）                                   |
| `sync-slow`              | GitHub、官方与社区 RSS、Brave 查询。原 `sync-upstream` 命令只运行主 GitHub 清单                                              |
| `sync-fast`              | Reddit、HN、X/RSSHub 和站内爆料                                                                                              |
| `import-signals`         | 导入 JSONL（`--file <path>`、`--dry-run`），`sync-fast` 需设置 `SOURCE_AGENT_COLLECTED_ENABLED=true`                         |
| `review-agent-proposals` | 按 [V1 结构化提案协议](agent-proposals.md) 独立抓取、核验并审校，输出逐条 JSONL 反馈；默认且始终只读，无入库、发布或队列更新 |
| `prune`                  | 清理超过 30 天的历史正文，保留每个 URL 的最新快照与提案证据                                                                  |
| `preview-updates`        | 只读扫描同一报价的多份待审更新，区分整稿等价、仅字段相同、互斥数值与过期候选；不写运行记录                                   |
| `close-stale`            | 仅按指定 ID 关闭明确过期或已被相同新告警覆盖的提案，必须先试跑，不在定时任务中执行                                           |
| `digest`                 | 记录过去 24 小时运营指标，通过可选的 `NOTIFY_WEBHOOK_URL` 发送待审原因和任务异常                                             |
| `notify-offers`          | 将分数至少 90 或属于精选活动的 AI 新发布报价发到已配置的群                                                                   |
| `daily`                  | 依次运行翻译、图标、慢源同步、复查、清理和异常摘要                                                                           |
| `schedule`               | 北京时间 06:10 执行 daily，14:10 和 22:10 复查，每两小时 :20 运行快源，每小时 :40 翻译、:55 通知索引，每十分钟检查群通知     |

## 运行与放量

新旧报价的唯一约束不同，部署时一并升级 Worker、Web 和数据库。每个来源使用独立的 `SOURCE_<ID>_ENABLED` 开关，ID 转大写并将连字符换为下划线。默认外部来源只有原 GitHub 清单。其余 RSS、社区与搜索源逐个启用；Reddit 需要已获准的应用凭据或有效令牌，X 使用已配置上游的 RSSHub，Brave 使用 `SEARCH_API_KEY`。Fetcher 所在环境需能解析、直连公网目标；保留地址或混合 DNS 答案会被拒绝。清单及单源默认配额见 [registry.json](../apps/worker/src/sources/registry.json)。

```sh
pnpm db:migrate
SOURCE_JETBRAINS_ENABLED=true pnpm worker sync-slow --dry-run --limit 5
SOURCE_JETBRAINS_ENABLED=true pnpm worker sync-slow --limit 5
pnpm worker sync-fast --dry-run --limit 5
pnpm worker review-pending --dry-run --limit 5
pnpm worker audit-eval --sample 15
pnpm worker prune --dry-run
```

在同步命令中，`--limit` 覆盖每个来源的单次处理配额。原始线索会先保存，超过配额的留给下次。模型批次出错会留待重试，单条提取连续失败三次后停止尝试。运营人员可在 `raw_signals` 核查来源、内容及尝试次数，修复根因后将相应行的 `attempts` 归零。三个自动执行开关默认关闭，正常同步即可积累影子判定。线上质量以有人工结论的回放样本为准。

所有来源按同一范围收录数字产品与服务，初筛、提取和审校共用 `apps/worker/src/prompts.ts` 的 `DEAL_SCOPE`。日志按来源和线索 ID 区分初筛排除（`noise`）和提取跳过（`llm-skip`），括号内为原因码，均不等同于提案被拒绝。主 GitHub 黑五清单 `github-bfcm` 配置为 `curated: true`，默认配额 50，跳过模型初筛。商家页证据齐全的自动发布写入 `verified: true`。新增提案也可使用精选清单逐字引文补充商家页遗漏的报价，遇到 403、429 或 JavaScript 空页也可提案，审核和确定性核验通过后发布为 `verified: false`。商家页明确结束或与清单事实矛盾时须拦下。普通社区来源仍要求商家证据才能自动发布。

来源可用 `event` 绑定活动 slug，`github-bfcm` 固定归入 `bfcm-2026`，即使该活动已结束。未绑定来源或绑定活动不存在时，按处理时的美西日历优先取尚未结束的主推活动，否则取最近开始且仍在进行的季节活动，报价仍须符合活动日期和来源规则。

### 待审维护与运营指标

- 先执行 `pnpm worker close-stale --dry-run`，人工核对输出 ID。仅处理有明确报价截止时间且已过期至少 24 小时的新增和告警、当前报价与提案均明确过期至少 24 小时且与当前记录逐字段一致的更新（核对变更前后值及未修改字段），以及已有同一报价、来源、原因和证据的更新待审告警所覆盖的旧告警。更新即使要改日期，也要分别核验现有和拟议的日期、精确时刻，所有已提供的截止依据都须过期。提前结束观测不能代替截止日。保留有审核备注、拟自动通过、日期不明、仍可能有效或原稿冲突的提案。复查时相同未决告警不再按日重复提交。同一报价和商家页的待核实结束提醒按原因合并，独立的明确结束证据仍走更新提案。
- 授权后，单次使用 `AUTO_REJECT_ENABLED=true pnpm worker close-stale --ids 12,13`（替换为实际 ID，每批最多 50 条）。仅本次命令打开拒绝开关，不改常驻配置。锁定提案并复核当前报价，再经 `rejectProposal` 留痕关闭，原拟判存于 `shadowDecision.previousDecision`。不删记录、不改变公开报价。
- `pnpm worker digest --dry-run` 只读查看滚动 24 小时指标。每日任务在运行记录中保留新增提案数、当期通过的新增报价数、已审新增数（排除过期维护）、通过率、通过中自动发布占比、当前待审总数。没有分母不显示比例。不是同批线索转化率。
- 各任务按模型记录输入、缓存、输出、推理 Token 和估算美元费用。按 [OpenAI 标准短上下文价格](https://developers.openai.com/api/docs/pricing/) 估算，推理包含在输出内。不支持的模型或层级、缺少明细的旧调用计入 `unpricedCalls`；此时估算仅覆盖已计价调用，不是账单。仅在全部可计价且有新增发布时给出 24 小时总模型费用除以新增发布量（含复查和翻译开销）。试跑也会消耗模型额度，不写入统计。

### 报价补证与复查

近 30 天内晚于上次检查的失效反馈会触发优先复查。一票即可触发，投票本身不改变公开状态。若旧码仍未出现，生成待审提醒。下架须单独核实；定时复查不自动隐藏。通过审批事务隐藏时要求完整旧稿、匹配商家链接的快照和唯一的公开转隐藏变更，任一报价字段已变则暂停。

Humble Bundle 的销售页若只剩明确的起止日期和结束声明，且销售窗口结束已超过一天、无购买入口或活动倒计时，可单独审核结束观测与核查日。保留原价、原截止时间与原有核验标记，其他字段变更仍按完整商家证据审核。

动态报价取证：数码荔枝商品页由 Worker 通过同一公网校验链路读取对应规格接口，按规格保留可售价格、原价和商品页倒计时截止时间；Humble Bundle 仅解析与当前商品 slug 一致的销售窗口和唯一最低美元档的完整内容，不执行页面脚本，不把兑换期限当活动截止。补充信息和页面正文一同参与快照与变更检测，接口异常或格式不匹配时不猜测价格或时间。新逻辑只影响新抓取，不改写旧提案引用的历史快照。

`review-pending` 优先复用原商家快照正文，缺失时取 URL 最新的非空正文。旧的主 GitHub 清单新增提案会补齐精选标记，并撤销旧的商家域名确认扣分。`--dry-run` 只输出拟判。

补证与普通重审不同。先用 `pnpm worker refresh-bundles --ids 12,13 --dry-run`（替换为实际提案 ID，一次最多 50 条）检查拟判。只处理来源、最终链接与商品标识一致、唯一核验备注为域名未确认的官方 Humble Bundle 入门档。核对页面购买按钮和结构化档位、全量内容、售价、销售起止、有效状态及原有逐字段证据。消除已证明的域名扣分，不授予精选来源权限。缺项、变化、过期、冲突或审校未通过均不发布。去掉 `--dry-run` 且 `AUTO_APPROVE_CREATE=true` 时才允许事务发布。成功时在 `shadowDecision.supplement` 留存新快照 ID、复核输入、证据、置信度与原拟判，原快照及原稿保持不变，清理跳过两份快照。

核对教育与创业计划、修订试用权益或入门档清单时，先运行 `pnpm worker revise-pending --ids 12,13 --dry-run`（最多 50 条）。只处理普通来源待审新增，要求来源、商家和最终链接一致、没有审核备注或引文丢失、仅域名待确认（数码荔枝还允许补证原来未识别的规格）。核对试跑中的报价、领取限制与拟判后，单次运行 `AUTO_APPROVE_CREATE=true AUTO_REJECT_ENABLED=true pnpm worker revise-pending --ids 12,13`，仅传入已核对的 ID。两个开关缺一不可，不更改常驻配置。

- 数码荔枝核对商品标题、原始规格、在售库存、同一规格的两个金额和倒计时。数量控件的多处限购文案、页面上限和购买按钮须一致。仅识别带条件且隐藏的售罄模板、会被实际限购数覆盖的隐藏弹窗占位值。无条件售罄、库存不足、限购不一致、同名多条或共享账号风险保留待审。旧提案把数码荔枝商城首页当成产品官网时，新稿留空，已有产品元数据不覆盖。
- Humble Bundle 仅在原线索完整清单与当前唯一入门档逐项一致时重建中文摘要，原价档、销售窗口和产品必须相符。明确起止时间优先，去掉多余的观测日。
- Master.dev、GitKraken 学生试用及 Notion 创业计划仅识别已核实的官方领取页。权益时长、原档位和已有账户资格必须有对应原文。注册入口或地区可用性不能代替活动生效声明。
- Azure for Students 的学生额度、Tower 和 Raycast 的学生计划、GitLab 和 GitHub 的创业计划分别核对官方领取页、产品名、适用资格和逐字段引文。按计划核对免费期限、折扣排除项、融资阶段与席位，或平台额度和有效期。页面结构变化、金额不符、引文对不上时保留待审。具体匹配规则见 [programs.ts](../apps/worker/src/programs.ts)。
- 每次重新抓取并独立审校，保留原稿、证据、旧快照与原拟判。原稿未变时，补证留在原提案中，直接按原稿走审批。确实修订了内容才在同一事务内锁定原稿，保存新快照，提交并批准修订提案，再通过拒绝事务关闭被替代的旧稿。冲突则回滚，未通过者保持待审。随后执行 `pnpm worker translate` 并核对公开页面。

买断延期先运行 `pnpm worker refresh-deadlines --ids 12,13 --dry-run`。仅处理同一商家页面、无核验备注或引文丢失、只延长日期且没有精确截止时刻的待审更新。仅核对未来 90 天内的延期，避免将缺少年份的旧日期误推至远期。现价与删除线原价必须来自同一组一次性美元价格，多个位置须一致。Yado 的设备上限与退款条款另取官方帮助页，标明出处并保存在补证快照中。金额、截止日必须由销售页独立证明。核对结果后仅对通过的 ID 运行 `AUTO_APPROVE_UPDATE=true pnpm worker refresh-deadlines --ids 12`。沿用更新审批事务和逐字段冲突检查，保留原稿核查日及实际补证时间，不启用新增和拒绝。

xCloud 的 Premium NVMe 6 GB 方案同样先用 `refresh-deadlines --ids 12 --dry-run`。按默认选中地区和新加坡分别核对 24 个月预付总价与月均价。仅在默认价未变、截止日进一步延长时，另提更新稿补充地区条款。正式执行同时设置 `AUTO_APPROVE_UPDATE=true AUTO_REJECT_ENABLED=true`，不启用新增。更新稿审批成功才关闭旧稿。

跨专题续期先运行 `pnpm worker refresh-renewals --ids 12,13 --dry-run`。旧提案用于定位原产品、档位和计费方式，不作为现行优惠依据。仅处理旧专题和公开报价都已结束、拟议截止日仍有效、当前没有同产品或同链接在售报价的记录。按官网重新提取并核对档位、代码、实付金额、截止日和资格。明确新活动和旧历史记录的区别后，仅对试跑通过的 ID 执行 `AUTO_APPROVE_CREATE=true AUTO_REJECT_ENABLED=true pnpm worker refresh-renewals --ids 12,13`。正式执行重新抓取和审校，在当前专题新建报价并关闭选定旧提案，保留旧专题的原价和原截止日。每批结束后运行 `pnpm worker translate` 并验证中英文详情。

`recheck` 先复查常规报价，再用 `--limit` 的剩余额度跟进未结束季节活动中已发布报价全部结束的精选产品（`rank <= 50`）。复查最近结束的一笔对应的官方页，续期以原活动的新增提案提交。AI 新报价沿用同产品同活动中小于 1000 的最低排名。统计见 `renewalChecked` 和 `renewalProposals`。

投票与爆料需要配置随机的 `COMMUNITY_HASH_SECRET`，并由可信反向代理覆盖 `X-Real-IP`。同一身份每小时可提交五条新线索。异常摘要的格式由 `NOTIFY_WEBHOOK_KIND` 指定；用户群通过 `GROUP_WEBHOOK_{SLACK,DISCORD,FEISHU,WECOM,DINGTALK}_URL` 独立配置。首次发送选取过去一天的合格发布，后续从上次成功的发布位置恢复。发送成功但进程在记录进度前退出时，接收方可能看到重复通知。

## 模型配置

Worker 通过兼容 OpenAI 的 `/chat/completions` 接口调用模型（支持智谱 GLM、DeepSeek 等）：

- **提取与复查**：使用 `LLM_BASE_URL`、`LLM_API_KEY`、`LLM_MODEL`（可选 `LLM_EXTRA_BODY`）。
- **英文翻译**：可选配置 `TRANSLATE_BASE_URL`、`TRANSLATE_API_KEY`、`TRANSLATE_MODEL`（可选 `TRANSLATE_EXTRA_BODY`）。三项同时设置才生效，否则回退到 `LLM_*`。
- **OpenAI 接口适配**：检测到 `api.openai.com` 时，会自动使用 `max_completion_tokens` 和 `reasoning_effort`，不发送 `temperature`。

- **独立审校与自动审批**：可通过 `REVIEW_BASE_URL`、`REVIEW_API_KEY`、`REVIEW_MODEL`（可选 `REVIEW_EXTRA_BODY`）配置独立审校模型，缺省时复用翻译模型配置；自动新增、自动更新、自动拒绝分别由 `AUTO_APPROVE_CREATE`、`AUTO_APPROVE_UPDATE`、`AUTO_REJECT_ENABLED` 控制（默认均为 `false`，仅记录影子拟判）。

## 翻译机制

中文是唯一的源稿，英文仅由翻译流程生成：提取和复查阶段只写中文（`en` 留空），其余交给翻译流程处理。

### 翻译记忆与重译规则

- **只译一次**：翻译结果存入 `translations` 表（翻译记忆），键为规范化中文（去首尾空白、合并空白、NFC）的 SHA-256。同一句中文（如“Pro 买断”）只译一次，所有字段复用。
- **何时重译**：当字段 `en` 为空，或 `en` 恰好是为旧版中文生成的译文（中文内容已修改）时触发重译。`en` 等于当前中文对应的记忆译文则视为最新，跳过处理。其他非空 `en`（如人工编写或记忆表引入前的数据）默认保留，仅在传入 `--refresh` 时覆盖。命中记忆（分数 ≥ 70）时直接写入，不调用模型。
- **提案阶段即完成翻译**：`sync-upstream` 与 `recheck` 在提交提案前会用同一流程翻译 payload，审批即可双语发布；若翻译失败则 `en` 留空，审批后由每小时的 `translate` 补齐。

### 质量流水线

多条文本会按条数和字数限制合并为单次请求，依次经过三个阶段：

1. **翻译**（`reasoning` low）：系统提示包含英文风格指南和当前批次命中的术语表。
2. **审校**（`reasoning` medium）：按忠实、术语、自然度、简洁、格式打分，并叠加确定性检查（数字、优惠码、残留中文、术语表）。
3. **重写与复审**：低于 85 分或确定性检查未通过的条目会重写并复审，最多两轮。最终无确定性失败且分数 ≥ 70 才发布并写入记忆；否则保持原样（前台回退显示中文）并计入 `failed`。

### 术语表与评估

- **术语表**：位于 [apps/worker/src/glossary.json](../apps/worker/src/glossary.json)（含 `version` 字段），每条格式为 `{ zh, en: [允许的译法], note? }`，第一项为规范译法。系统仅将当前批次出现的术语注入提示；译文缺少术语只记录问题，不拦截发布。
- **质量评估**：运行 `pnpm worker translate-eval --sample 15` 对确定性样本执行完整流水线（不写字段和记忆），输出逐条中文、旧译文、新译文、分数和问题，以及平均分、≥85 占比、确定性失败数、术语缺失数和 token 消耗。建议在更换模型或修改提示词前先运行评估。
- **修改提示词或术语表后**：更新 `apps/worker/src/prompts.ts` 的翻译提示词时需同步更新 `PROMPT_VERSION`。已有翻译记忆不会自动失效；如需全量重译，清空 `translations` 表后运行 `pnpm worker translate --refresh`。

### 复查观察与待审决策 (#40)

`recheck` 的一般更新先按原流程取证、翻译、独立审校；只有还需人工判断且整份审核等价时，才为既有待审稿追加观察，而不是新建待审。自动通过/拒绝、无有效审校、结束观测、告警、新增与续期均沿用原有幂等键及审批路径。查看 `/admin/proposals/<id>` 的复查记录（最近 20 条）。原稿及审批依据不被新快照替换，更早记录可按 `update_observations.proposal_id` 查询。快照清理保留已关联正文。

- 必须同一报价、活动、产品、完整已发布基线、变更字段、来源、引文和引文上下文、审核输入、置信度、评分、结论、风险项。除观测日期的“新值”外不省略基线。原文找不到、引文出现多次、状态/档位变更、抓取失败、已有审批冲突或补证时不作整稿等价处理。
- 仅对有直接商家证据、双语均完整命中已知句式的“订阅可选择月/年续订”识别同义。其他字段按值精确比较；新金额、否定词、资格与附加条款不由数字或模型相似度推断。相关页面变更仍独立审校，不承诺节省调用。
- `pnpm worker preview-updates` 始终只读；输出中 `equivalent` 表示整稿等价；`matchingFieldFacts` 仅变更字段相同，绝不单以此关闭旧稿；`conflictingFields` 仅指同基线同字段的不同数值/布尔拟议值，并非已判定哪份正确；`expired` 复用保守过期条件。这些分类可能重叠，未分类不代表相同。没有批量关闭入口。
- 观测指标：`checked` / `observations` 是复查和价格观测；`shadow:manual_review` 是独立审校次数；`repeatUpdateObservations` 是与现存待审事项匹配的观测（亦计入 `duplicates`），不是新审批。评估实际效果要结合运行频率、队列中新增待审及人工处理，不可把队列减少等同于通过率改善。
