import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    globalSetup: ['test/global-setup.ts'],
    // All DB tests share one SQLite file: run files one after another.
    fileParallelism: false,
    env: { DATABASE_URL: 'file:./test.db?connection_limit=1' },
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});
