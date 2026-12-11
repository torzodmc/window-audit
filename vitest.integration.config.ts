import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const resolvePath = (path: string) => fileURLToPath(new URL(path, import.meta.url));

// Live-server tests are opt-in: start the Paper stack with
// `docker compose -f docker-compose.test.yml up -d --wait` and set
// WINDOW_AUDIT_INTEGRATION=1 before running `pnpm test:integration`.
export default defineConfig({
  resolve: {
    alias: {
      '@window-audit/protocol': resolvePath('./packages/protocol/src/index.ts'),
      '@window-audit/journal': resolvePath('./packages/journal/src/index.ts'),
      '@window-audit/core': resolvePath('./packages/core/src/index.ts'),
      '@window-audit/mutator': resolvePath('./packages/mutator/src/index.ts'),
      '@window-audit/proxy': resolvePath('./packages/proxy/src/index.ts'),
      '@window-audit/testkit': resolvePath('./packages/testkit/src/index.ts'),
    },
  },
  test: {
    include: ['packages/*/test/integration/**/*.test.ts'],
    environment: 'node',
    testTimeout: 120_000,
    hookTimeout: 120_000,
    fileParallelism: false,
    passWithNoTests: true,
  },
});
