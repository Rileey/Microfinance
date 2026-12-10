// https://docs.expo.dev/guides/using-eslint/
const { defineConfig } = require('eslint/config');
const expoConfig = require('eslint-config-expo/flat');

/**
 * MOBILE M-3.3. The theme file (M-3.1) is only worth having if nothing can go
 * round it, and token discipline rots within a sprint when the only thing
 * holding it up is review. So a hard-coded colour anywhere outside
 * `src/theme/` fails the build, not the reviewer's patience.
 */
const colourLiteral = {
  selector: 'Literal[value=/^#(?:[0-9a-fA-F]{3,4}){1,2}$/]',
  message:
    'No hard-coded colours (M-3.3). Add the value to src/theme/theme.ts and use the token.',
};

const colourFunction = {
  selector: 'Literal[value=/^(?:rgb|rgba|hsl|hsla)\\(/]',
  message:
    'No hard-coded colours (M-3.3). Add the value to src/theme/theme.ts and use the token.',
};

module.exports = defineConfig([
  expoConfig,
  {
    ignores: ['dist/*', '.expo/*'],
  },
  {
    files: ['**/*.{js,jsx,ts,tsx}'],
    // The one file allowed to name a colour, and the app config, which the
    // native build reads for the splash and adaptive icon before any JS runs.
    ignores: ['src/theme/**', 'app.json'],
    rules: {
      'no-restricted-syntax': ['error', colourLiteral, colourFunction],
    },
  },
]);
