import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

// Three serial CLI invocations have individual process timeouts. Allow their combined budget.
it('main CLI is read-only by default and does not accept an apply mode', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'deal-agent-cli-'));
  try {
    const file = join(dir, 'input.jsonl');
    await writeFile(file, '{"version":2}\n');
    const entry = fileURLToPath(new URL('./main.ts', import.meta.url));
    const run = (flags: string[]) =>
      spawnSync(process.execPath, [entry, 'review-agent-proposals', '--file', file, ...flags], {
        env: {
          ...process.env,
          DATABASE_URL: 'postgres://test:test@127.0.0.1:1/test',
          AUTO_APPROVE_CREATE: 'true',
          AUTO_APPROVE_UPDATE: 'true',
          AUTO_REJECT_ENABLED: 'true',
        },
        encoding: 'utf8',
        timeout: 5000,
      });
    // This intentionally has no reachable DB, so even inserting pipeline_runs would fail.
    const ordinary = run([]);
    const explicit = run(['--dry-run']);
    for (const run of [ordinary, explicit]) {
      expect(run.error).toBeUndefined();
      expect(run.status, run.stderr).toBe(1);
    }
    expect(ordinary.stdout).toBe(explicit.stdout);
    expect(
      ordinary.stdout
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
    ).toEqual([
      { version: 1, line: 1, status: 'invalid_input', reason: 'version: invalid_value' },
      { version: 1, type: 'summary', dryRun: true, stats: { invalid_input: 1 } },
    ]);
    const apply = run(['--apply']);
    expect(apply.error).toBeUndefined();
    expect(apply.status).toBe(1);
    expect(apply.stderr).toContain('unknown argument "--apply"');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 16_000);
