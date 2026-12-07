import { resolve } from 'node:path'
import { defineConfig } from 'tsup'
import { baseConfig } from '../../tsup.config.base'

export default defineConfig([
  {
    ...baseConfig,
    clean: ['!greenfield.*', '!runner.*'],
    entry: ['src/index.ts'],
  },
  {
    ...baseConfig,
    clean: ['!index.*'],
    entry: ['src/greenfield.ts', 'src/runner.ts'],
    // Keep source-linked ownership, captures and Mongo hint checks in one module graph.
    noExternal: [/^@redemeine\/projection-runtime-core$/],
    esbuildOptions(options) {
      options.alias = { '@redemeine/projection-runtime-core': resolve('../projection-runtime-core/src/index.ts') }
    },
  },
])
