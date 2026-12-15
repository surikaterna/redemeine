import { resolve } from 'node:path';
import { defineConfig } from 'tsup';
import { baseConfig } from '../../tsup.config.base';

// Both JS builds and DTS workers share dist. Only the package build command cleans it.
const transportConfig = { ...baseConfig, clean: false };

export default defineConfig([
  {
    ...transportConfig,
    entry: ['src/index.ts']
  },
  {
    ...transportConfig,
    entry: ['src/greenfield.ts', 'src/runner.ts'],
    // Keep source-linked ownership, captures and Mongo hint checks in one module graph.
    noExternal: [/^@redemeine\/projection-runtime-core$/],
    // Reader authenticity belongs to the installed worker that binds application readers.
    esbuildPlugins: [
      {
        name: 'external-join-seed-readers',
        setup(build) {
          build.onResolve({ filter: /^\.\/joinSeedReaders$/ }, () => ({ path: '@redemeine/projection-worker-core', external: true }));
        }
      }
    ],
    esbuildOptions(options) {
      options.alias = { '@redemeine/projection-runtime-core': resolve('../projection-runtime-core/src/index.ts') };
    }
  }
]);
