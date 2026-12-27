// ESLint flat config (ESLint 10 + typescript-eslint 8).
// Scope: src/ TypeScript (matches `npm run lint`: `eslint src/`).
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    linterOptions: {
      // Legacy `eslint-disable-next-line no-console` comments predate this
      // config; ESLint 10 reports unused directives by default.
      reportUnusedDisableDirectives: 'off',
    },
  },
  {
    ignores: [
      'dist/**',
      'dist.bak*/**',
      'node_modules/**',
      'packages/**',
      'sdks/**',
      'eval/**',
      'scripts/**',
      'benchmarks/**',
      'test/**',
      'tests/**',
      'test-council/**',
    ],
  },
  ...tseslint.configs.recommended,
  {
    files: ['src/**/*.ts'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'script',
    },
    rules: {
      // The codebase intentionally uses `any` at a few dynamic provider
      // boundaries; keep the rule off rather than churning unrelated code.
      '@typescript-eslint/no-explicit-any': 'off',
      // CommonJS `require()` is the project's runtime module system.
      '@typescript-eslint/no-require-imports': 'off',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' },
      ],
      // `src/providers/registry.js` and a few helpers intentionally use
      // `@ts-ignore`/empty catch blocks; those are explicit and tested.
      'no-empty': ['error', { allowEmptyCatch: true }],
    },
  },
  {
    // Declaration files describe ambient shapes; unused type names and
    // class/interface declaration merging are intentional there.
    files: ['**/*.d.ts'],
    rules: {
      '@typescript-eslint/no-unused-vars': 'off',
      '@typescript-eslint/no-unsafe-declaration-merging': 'off',
    },
  }
);
