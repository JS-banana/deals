import { calendarDay } from '@deals/core';
import { createDb, type Db, eq, pageSnapshots, pipelineRuns } from '@deals/db';
import { createFetcher, type Fetcher, type Page } from './fetcher.ts';
import { createLlm, isOpenAi, type Llm, type LlmConfig, LlmQuotaError } from './llm.ts';
import { budgetConfig, models } from './model-budget.ts';
import { errorMessage, type Stats } from './util.ts';

export interface Config {
  databaseUrl: string | undefined;
  mediaDir: string | undefined;
  githubToken: string | undefined;
  /** Public origin, for IndexNow submissions. */
  siteUrl: string | undefined;
  indexNowKey: string | undefined;
  /** Extraction and recheck. */
  llm: LlmConfig;
  budget: ReturnType<typeof budgetConfig>;
  evalKey: string | undefined;
  triageModel?: string;
  /** Translation: TRANSLATE_* when all three are set, otherwise the same provider as `llm`. */
  translate: LlmConfig;
  translateReview: boolean;
  review: LlmConfig;
  auto: {
    shadowOnly?: boolean;
    create: boolean;
    update: boolean;
    reject: boolean;
    minScore: number;
    rejectBelow: number;
  };
}

// Reasoning models can think for minutes before answering a batch.
const TRANSLATE_TIMEOUT_MS = 240_000;

const defaultExtraBody = (baseUrl: string | undefined): Record<string, unknown> =>
  baseUrl?.includes('open.bigmodel.cn') ? { thinking: { type: 'disabled' } } : {};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  let extraBody: Record<string, unknown> = defaultExtraBody(env.LLM_BASE_URL);
  if (env.LLM_EXTRA_BODY) extraBody = JSON.parse(env.LLM_EXTRA_BODY);
  const llm: LlmConfig = {
    baseUrl: env.LLM_BASE_URL,
    apiKey: env.LLM_API_KEY,
    model: env.LLM_MODEL,
    ...(env.LLM_MODEL?.startsWith('gpt-6') ? { timeoutMs: 240000 } : {}),
    extraBody,
  };
  // All three or nothing: never pair one provider's URL with another's key.
  const own = Boolean(env.TRANSLATE_BASE_URL && env.TRANSLATE_API_KEY && env.TRANSLATE_MODEL);
  const translate: LlmConfig = own
    ? {
        baseUrl: env.TRANSLATE_BASE_URL,
        apiKey: env.TRANSLATE_API_KEY,
        model: env.TRANSLATE_MODEL,
        extraBody: env.TRANSLATE_EXTRA_BODY
          ? JSON.parse(env.TRANSLATE_EXTRA_BODY)
          : defaultExtraBody(env.TRANSLATE_BASE_URL),
        timeoutMs: TRANSLATE_TIMEOUT_MS,
      }
    : { ...llm, timeoutMs: TRANSLATE_TIMEOUT_MS };
  const review: LlmConfig =
    env.REVIEW_BASE_URL && env.REVIEW_API_KEY && env.REVIEW_MODEL
      ? {
          baseUrl: env.REVIEW_BASE_URL,
          apiKey: env.REVIEW_API_KEY,
          model: env.REVIEW_MODEL,
          extraBody: env.REVIEW_EXTRA_BODY
            ? JSON.parse(env.REVIEW_EXTRA_BODY)
            : defaultExtraBody(env.REVIEW_BASE_URL),
          timeoutMs: TRANSLATE_TIMEOUT_MS,
        }
      : translate;
  // Pin OpenAI roles even on hosts still configured with the old Astra reviewer.
  // Keep other providers' endpoints, credentials and model names independent.
  const openAI = isOpenAi(llm.baseUrl ?? '');
  if (openAI) {
    llm.model = models.extract;
    llm.timeoutMs = 240_000;
  }
  if (isOpenAi(translate.baseUrl ?? '')) translate.model = models.small;
  const sol = isOpenAi(review.baseUrl ?? '');
  const reviewer = sol ? { ...review, model: models.review } : review;
  const triageModel = openAI ? models.small : env.TRIAGE_MODEL?.trim();
  const evalKey = env.OPENAI_EVAL_API_KEY?.trim();
  const threshold = (key: string, fallback: number, min: number, max: number) => {
    const value = env[key]?.trim() ? Number(env[key]) : fallback;
    if (!Number.isFinite(value) || value < min || value > max)
      throw new Error(`${key} must be between ${min} and ${max}`);
    return value;
  };
  return {
    review: reviewer,
    budget: budgetConfig(env),
    evalKey: [llm, translate, reviewer].some((c) => c.apiKey?.trim() === evalKey)
      ? undefined
      : evalKey,
    ...(triageModel ? { triageModel } : {}),
    auto: {
      shadowOnly: sol && env.SOL_REVIEW_VALIDATED !== 'true',
      create: env.AUTO_APPROVE_CREATE === 'true',
      update: env.AUTO_APPROVE_UPDATE === 'true',
      reject: env.AUTO_REJECT_ENABLED === 'true',
      minScore: threshold('AUTO_APPROVE_MIN_SCORE', 85, 70, 100),
      rejectBelow: threshold('AUTO_REJECT_BELOW', 60, 0, 70),
    },
    databaseUrl: env.DATABASE_URL,
    mediaDir: env.MEDIA_DIR,
    githubToken: env.GITHUB_TOKEN || undefined,
    siteUrl: env.SITE_URL || undefined,
    indexNowKey: env.INDEXNOW_KEY || undefined,
    llm,
    translate,
    translateReview: env.TRANSLATE_LLM_REVIEW === 'true',
  };
}

export interface JobOptions {
  limit?: number | undefined;
  dryRun: boolean;
  /** Explicit pending proposal IDs for targeted maintenance. */
  ids?: number[];
  /** translate: also redo English that was not produced by the translation memory. */
  refresh?: boolean | undefined;
  /** translate-eval: sample size. */
  sample?: number | undefined;
  /** import-signals: path to the input JSONL file. */
  file?: string | undefined;
}

/** Everything a job needs; one per job run so stats and rate limits do not leak across jobs. */
export interface Ctx extends JobOptions {
  job: string;
  db: Db;
  config: Config;
  signal: AbortSignal;
  stats: Stats;
  extractLlm: Llm;
  triageLlm?: Llm;
  secondLookLlm?: Llm;
  translateLlm: Llm;
  reviewLlm: Llm;
  fetcher: Fetcher;
  log: (message: string) => void;
}

export type Job = (ctx: Ctx) => Promise<void>;

export interface Runtime {
  db: Db;
  config: Config;
  signal: AbortSignal;
}

export const today = () => calendarDay(new Date());

export function log(job: string, message: string) {
  console.log(`${new Date().toISOString()} [${job}] ${message}`);
}

export function createRuntime(signal: AbortSignal): Runtime {
  const config = loadConfig();
  return { db: createDb(config.databaseUrl), config, signal };
}

export function jobModels(rt: Runtime, job: string, dryRun: boolean, stats: Stats) {
  const exhausted: Pick<LlmConfig, 'baseUrl' | 'apiKey'>[] = [];
  return (config: LlmConfig, concurrency = 2) => {
    const openAI = isOpenAi(config.baseUrl ?? '');
    const selected = openAI && dryRun ? { ...config, apiKey: rt.config.evalKey } : config;
    return createLlm(
      selected,
      stats,
      rt.signal,
      concurrency,
      exhausted,
      openAI ? { job, dryRun, budget: rt.config.budget } : undefined,
    );
  };
}

/**
 * Run a job inside a `pipeline_runs` row. Never throws: a failure is recorded and returned so
 * callers (`daily`, `schedule`) can carry on with the next job. Dry runs are not recorded.
 */
export async function runJob(
  rt: Runtime,
  name: string,
  options: JobOptions,
  job: Job,
): Promise<{ ok: boolean; stats: Stats }> {
  const stats: Stats = {};
  const client = jobModels(rt, name, options.dryRun, stats);
  const extractLlm = client(rt.config.llm);
  const write = (message: string) => log(name, message);
  const ctx: Ctx = {
    ...options,
    job: name,
    db: rt.db,
    config: rt.config,
    signal: rt.signal,
    stats,
    ...(rt.config.triageModel && rt.config.triageModel !== rt.config.llm.model
      ? {
          triageLlm: client({ ...rt.config.llm, model: rt.config.triageModel }),
        }
      : {}),
    extractLlm,
    ...(isOpenAi(rt.config.llm.baseUrl ?? '') ? { secondLookLlm: extractLlm } : {}),
    translateLlm: client(rt.config.translate, 3),
    reviewLlm: client(rt.config.review),
    fetcher: createFetcher(rt.signal),
    log: write,
  };
  let runId: number | null = null;
  if (!options.dryRun) {
    const [row] = await rt.db
      .insert(pipelineRuns)
      .values({ job: name })
      .returning({ id: pipelineRuns.id });
    runId = row?.id ?? null;
  }
  write(`start${options.dryRun ? ' (dry run)' : ''}`);
  let error: string | null = null;
  try {
    await job(ctx);
    if (rt.signal.aborted) error = 'aborted';
  } catch (e) {
    error = errorMessage(e);
    write(`failed: ${error}`);
  }
  // A reviewer or translator may have caught the error and used its normal safe fallback.
  if (!error && stats.llmBudgetBlocked) error = 'OpenAI budget or evaluation access blocked';
  if (!error && stats.llmQuotaExhausted) error = new LlmQuotaError().message;
  // Partial failure must be visible even when an adapter deliberately isolated the error.
  if (!error && (stats.errors || stats.failedJobs || stats.notifyFailed || stats.exhausted))
    error = 'partial failure: see run statistics';
  const ok = error === null;
  write(`${ok ? 'done' : 'stopped'} ${JSON.stringify(stats)}`);
  if (runId !== null) {
    await rt.db
      .update(pipelineRuns)
      .set({ finishedAt: new Date(), ok, stats, error })
      .where(eq(pipelineRuns.id, runId))
      .catch((e) => write(`could not record run: ${errorMessage(e)}`));
  }
  return { ok, stats };
}

/** Store a fetch result under the URL we asked for. Returns the snapshot id (null on a dry run). */
export async function saveSnapshot(
  ctx: { dryRun: boolean; db: Pick<Db, 'insert'> },
  url: string,
  page: Page,
  keepText = true,
): Promise<number | null> {
  if (ctx.dryRun) return null;
  const [row] = await ctx.db
    .insert(pageSnapshots)
    .values({
      url,
      httpStatus: page.status,
      finalUrl: page.url,
      structureHash: page.structure?.structureHash,
      contentHash: page.hash,
      title: page.title,
      text: keepText && page.text ? page.text : null,
      error: page.error,
    })
    .returning({ id: pageSnapshots.id });
  return row?.id ?? null;
}
