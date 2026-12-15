import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import globals from 'globals';

export default tseslint.config(
  { ignores: ['**/node_modules/**', '**/lib/**', '**/dist/**', '**/*.history.json', 'infra/.terraform/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
  {
    // The dashboard page is plain browser JavaScript, served as-is.
    files: ['dashboard/public/**/*.js'],
    languageOptions: { sourceType: 'script', globals: globals.browser },
  },
);
