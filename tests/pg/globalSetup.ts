import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestProject } from 'vitest/node';

/**
 * Disposable PostgreSQL for the CallScheduler real-database harness (`npm run test:pg`).
 *
 * Uses `PG_TEST_URL` ONLY when it points at a local/disposable host (e.g. a CI service
 * container); otherwise starts a throwaway PostgreSQL 17 (`embedded-postgres`) on
 * 127.0.0.1 in an OS temp dir outside the repo. Then applies the REAL migration
 * sequence with `prisma migrate deploy`, exactly as a production deploy would — so a
 * broken/unsafe migration fails here, not in production.
 */

const SAFE_HOSTS = new Set(['localhost', '127.0.0.1', '::1', 'postgres', 'pgbouncer']);

function assertDisposable(url: string): void {
  const u = new URL(url);
  if (!SAFE_HOSTS.has(u.hostname) || /neon\.tech|render\.com|amazonaws\.com|pooler/i.test(url)) {
    throw new Error(`PG_TEST_URL is not a local/disposable database; refusing to run destructive tests`);
  }
}

type Server = { stop(): Promise<void> };
let server: Server | undefined;
let dataDir: string | undefined;

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  let url = process.env['PG_TEST_URL'];
  if (url) {
    assertDisposable(url);
  } else {
    const { default: EmbeddedPostgres } = await import('embedded-postgres');
    dataDir = mkdtempSync(join(tmpdir(), 'callscheduler-pgtest-'));
    const port = 50_000 + Math.floor(Math.random() * 5_000);
    const pg = new EmbeddedPostgres({
      databaseDir: join(dataDir, 'data'),
      user: 'postgres',
      password: 'local-test-only',
      port,
      persistent: false,
      onLog: () => {},
      onError: () => {},
    });
    await pg.initialise();
    await pg.start();
    await pg.createDatabase('callscheduler_test');
    server = pg;
    url = `postgresql://postgres:local-test-only@127.0.0.1:${String(port)}/callscheduler_test?schema=public`;
  }

  // The real deployment step: apply every Prisma migration, in order, to an empty DB.
  execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], {
    env: { ...process.env, DATABASE_URL: url },
    stdio: 'pipe',
  });

  project.provide('pgUrl', url);
  return async () => {
    await server?.stop();
    if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  };
}

declare module 'vitest' {
  export interface ProvidedContext {
    pgUrl: string;
  }
}
