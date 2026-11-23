// Bundles the Action into dist/index.js (ESM, node24). esbuild's API, not a CLI string, so quoting works on every OS.
import { build } from 'esbuild';

await build({
  entryPoints: ['src/action/entry.ts'],
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  outfile: 'dist/index.js',
  // Bundled CommonJS dependencies call require(); without this the bundle fails with `Dynamic require of "…" is not supported`.
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  legalComments: 'eof',
});
