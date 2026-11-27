import houseStyle from '@aegis-framework/eslint-config';
import eslint from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default [
  {
    ignores: [
      'dist/**',
      'docs/**',
      'cypress/screenshots/**',
      'cypress/videos/**',
    ],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  ...houseStyle,
  {
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-inferrable-types': 'off',
      '@typescript-eslint/no-unused-vars': 'off',
      'no-useless-escape': 'off',
    },
  },
  {
    // The demo page loads the browser bundle, which defines `Pandora`.
    files: ['test/**/*.js'],
    languageOptions: {
      globals: {
        ...globals.browser,
        Pandora: 'readonly',
      },
    },
  },
  {
    // Chai assertions (`expect(value).to.be.true`) read as unused
    // expressions, and Cypress commands are typed by extending its namespace.
    files: ['cypress/**'],
    rules: {
      '@typescript-eslint/no-namespace': ['error', { allowDeclarations: true }],
      '@typescript-eslint/no-unused-expressions': 'off',
    },
  },
  {
    files: ['scripts/**', '*.config.*'],
    languageOptions: {
      globals: globals.node,
    },
  },
];
