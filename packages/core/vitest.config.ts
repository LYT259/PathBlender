import { defineConfig } from 'vitest/config';

function resolveMaxWorkers(): number | undefined {
  const raw = process.env.PB_TEST_WORKERS;
  if (raw) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return process.env.CI ? undefined : 4;
}

export default defineConfig({
  test: {
    environment: 'node',
    maxWorkers: resolveMaxWorkers(),
  },
});
