// ESLint flat config: correctness and repo-invariant rules, no formatting.
//
// The repo ships three kinds of source: TypeScript under packages/*/src (and
// the study/scripts), CommonJS tests under packages/*/test, and committed dist
// bundles. Bundles are generated, so they are ignored; everything else is
// linted, with type-aware rules only where a tsconfig actually covers the
// file.

import js from '@eslint/js';
import n from 'eslint-plugin-n';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/dist-test/**',
      '**/node_modules/**',
      '.yarn/**',
      '.nx/**',
      '.worktrees/**',
      'coverage/**',
      'packages/review-pipeline/study/fixtures/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,

  // TypeScript sources covered by a tsconfig get type-aware checks.
  {
    files: ['packages/*/src/**/*.ts'],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/consistent-type-imports': 'error',
    },
  },

  // CommonJS tests and scripts run on Node.
  {
    files: ['**/*.cjs', '**/*.js', '**/*.mjs'],
    plugins: { n },
    // CI and the action runtime use Node 24 (see action.yml: using: node24).
    settings: { node: { version: '>=24.0.0' } },
    languageOptions: {
      sourceType: 'commonjs',
      globals: { ...globals.node, ...globals.commonjs },
    },
    rules: {
      ...n.configs['flat/recommended-script'].rules,
      'n/no-unpublished-require': 'off',
      'n/no-missing-require': 'off',
      // CommonJS is the point here: tests and scripts are .cjs.
      '@typescript-eslint/no-require-imports': 'off',
    },
  },

  // Everything: rules the repo has actually been bitten by.
  {
    rules: {
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'no-var': 'error',
      'prefer-const': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
      // The adapters and the pipeline are pure: they take their clients and
      // settings as arguments and must never read the environment.
      'no-restricted-properties': [
        'error',
        { object: 'process', property: 'env', message: 'Read configuration through the caller, not process.env (see AGENTS.md).' },
      ],
    },
  },
  {
    // IO layers (run-reviews, root-action, the leaf actions) own env access.
    files: [
      'packages/cli/src/**/*.ts',
      'packages/run-reviews/src/**/*.ts',
      'packages/root-action/src/**/*.ts',
      'packages/post-comment/src/**/*.ts',
      'packages/post-check-run/src/**/*.ts',
      'packages/post-error-comment/src/**/*.ts',
      'packages/previous-reviews/src/**/*.ts',
      'packages/benchmark/src/**/*.ts',
      'packages/benchmark/scripts/**/*.cjs',
      'packages/review-pipeline/study/**/*.ts',
      'packages/*/test/**/*.cjs',
    ],
    rules: { 'no-restricted-properties': 'off' },
  },
);
