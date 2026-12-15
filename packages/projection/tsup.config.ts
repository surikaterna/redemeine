import { defineConfig } from 'tsup';
import { baseConfig } from '../../tsup.config.base';

export default defineConfig({
  ...baseConfig,
  format: ['esm', 'cjs'],
  entry: ['src/index.ts', 'src/seed-contract.ts'],
  splitting: true
});
