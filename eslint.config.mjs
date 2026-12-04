import config from '@book000/eslint-config'

export default [
  ...config,
  {
    files: ['test/**/*.ts', 'vitest.config.mts'],
    languageOptions: {
      parserOptions: {
        project: ['tsconfig.test.json'],
      },
    },
  },
]
