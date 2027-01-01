import { defineConfig } from 'vitest/config';

// These tests start Nexus copies, and Docker may have little memory: one file at a time, after all others.
const usesDocker = ['apps/controller/test/copies.test.ts', 'tests/**/*.test.ts'];

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: ['packages/*/test/**/*.test.ts', 'apps/*/test/**/*.test.ts', 'tools/test/**/*.test.ts'],
          exclude: ['**/node_modules/**', ...usesDocker],
        },
      },
      {
        test: {
          name: 'docker',
          include: usesDocker,
          globalSetup: ['tests/build-images.ts'],
          fileParallelism: false,
          sequence: { groupOrder: 1 },
          testTimeout: 60_000, // shorter than MAX_SECONDS in tests/e2e/isolation/probe.py
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
