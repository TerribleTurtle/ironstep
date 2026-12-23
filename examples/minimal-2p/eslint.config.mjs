import { createDeterminismConfig } from '@terribleturtles/eslint-config-determinism';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist/**'] },
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      parserOptions: {
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  createDeterminismConfig({
    name: 'minimal-2p/sim-determinism',
    files: ['src/sim/**/*.ts'],
  }),
);
