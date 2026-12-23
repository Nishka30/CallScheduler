import { defineConfig } from 'vitest/config';

/**
 * Real-PostgreSQL harness (`npm run test:pg`): migration-sequence, concurrency and
 * locking tests that mocked Prisma cannot prove. DISPOSABLE database only — see
 * tests/pg/globalSetup.ts. Never production.
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/pg/**/*.pg.test.ts'],
    globalSetup: ['tests/pg/globalSetup.ts'],
    setupFiles: ['tests/pg/setup.ts'],
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 240_000,
  },
});
