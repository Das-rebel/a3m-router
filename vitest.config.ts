import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // Subprocess-heavy integration tests (git worktrees, CLI spawns) can take
    // longer than the 5s default when several test files run in parallel.
    testTimeout: 30000,
    hookTimeout: 30000,
    // Canonical test runner for the repo. TypeScript tests import
    // extensionless src paths (vite resolution), so vitest is the runner.
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      // Stale generated backups (e.g. dist.bak-YYYY-MM-DD/) are compiled copies
      // of old sources; collecting them runs outdated tests against old code.
      '**/dist.bak*/**',
      'proxy/**', // standalone a3m-proxy package: own package.json + deps (express)
      '**/cypress/**',
      '**/.{idea,git,cache,output,temp}/**',
    ],
  },
})
