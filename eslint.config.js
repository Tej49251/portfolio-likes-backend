export default [
  {
    ignores: ['node_modules/**', 'coverage/**', 'tests/**'],
  },
  {
    files: ['src/**/*.js', 'server.js', 'local-admin-server/server.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
    },
    rules: {
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
      'no-console': 'off',
    },
  },
];
