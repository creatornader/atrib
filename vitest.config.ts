import { defineConfig } from 'vitest/config'

// A run from the root uses each package's own config, setup files included.
export default defineConfig({
  test: {
    projects: [
      'apps/*/vitest.config.ts',
      'packages/*/vitest.config.ts',
      'services/*/vitest.config.ts',
    ],
  },
})
