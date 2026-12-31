import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

const CORE_ALIAS = fileURLToPath(new URL('../core/src/index.ts', import.meta.url));

/**
 * Pure `.test.ts` files run in the lightweight `node` environment without
 * spinning up JSDOM or React Testing Library setup, cutting CI & local CPU/RAM
 * usage significantly. Keep only `.test.ts` files that directly exercise DOM,
 * canvas, window, or browser storage globals in the `jsdom` project below.
 */
const JSDOM_TS_TESTS = [
  'test/autosave.test.ts',
  'test/bumper-appearance.test.ts',
  'test/callout-overlap.test.ts',
  'test/download.test.ts',
  'test/example-loader.test.ts',
  'test/focus-modality.test.ts',
  'test/i18n.test.ts',
  'test/legacy-storage.test.ts',
  'test/pwa.test.ts',
  'test/site-icon.test.ts',
  'test/viewcube-bottom.test.ts',
  'test/zoom.test.ts',
];

function resolveMaxWorkers(): number | undefined {
  const raw = process.env.PB_TEST_WORKERS;
  if (raw) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return process.env.CI ? undefined : 4;
}

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@pathblender/core': CORE_ALIAS,
    },
  },
  test: {
    // Generation-heavy tests + slow jsdom startup under parallel workspace runs.
    testTimeout: 30000,
    maxWorkers: resolveMaxWorkers(),
    projects: [
      {
        extends: true,
        test: {
          name: 'node',
          environment: 'node',
          include: ['test/**/*.test.ts'],
          exclude: JSDOM_TS_TESTS,
        },
      },
      {
        extends: true,
        test: {
          name: 'jsdom',
          environment: 'jsdom',
          setupFiles: ['./src/test/setup.ts'],
          include: ['test/**/*.test.tsx', ...JSDOM_TS_TESTS],
        },
      },
    ],
  },
});
