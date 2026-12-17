import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
    // No network, no real timers: every clock and client is injected.
    clearMocks: true,
  },
});
