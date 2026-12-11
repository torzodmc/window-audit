import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const resolvePath = (path: string) => fileURLToPath(new URL(path, import.meta.url));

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
    include: ['packages/*/test/**/*.test.ts'],
    exclude: ['**/node_modules/**', 'packages/*/test/integration/**'],
    environment: 'node',
    testTimeout: 20_000,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      include: ['packages/*/src/**/*.ts'],
      exclude: ['packages/testkit/**', '**/index.ts', '**/*.d.ts'],
    },
  },
});
