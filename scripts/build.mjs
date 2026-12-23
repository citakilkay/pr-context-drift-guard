// Bundles the Action into dist/index.js (ESM, node24). esbuild's API, not a CLI string, so quoting works on every OS.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { build } from 'esbuild';

const { metafile } = await build({
  entryPoints: ['src/action/entry.ts'],
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  outfile: 'dist/index.js',
  // Bundled CommonJS dependencies call require(); without this the bundle fails with `Dynamic require of "…" is not supported`.
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  legalComments: 'eof',
  metafile: true,
});

// dist/licenses.txt: the bundle copies these packages' code, and their licenses ask for their text to go with every copy.
const packageDirs = new Set(Object.entries(metafile.outputs['dist/index.js'].inputs)
  .filter(([, input]) => input.bytesInOutput > 0)
  .map(([path]) => path.match(/^.*node_modules\/(?:@[^/]+\/)?[^/]+(?=\/)/)?.[0])
  .filter(Boolean));
const notices = [...packageDirs].map((dir) => {
  const { name, version, license, author } = JSON.parse(readFileSync(`${dir}/package.json`, 'utf8'));
  const texts = readdirSync(dir).filter((file) => /^(licen[cs]e|notice)/i.test(file)).sort()
    .map((file) => readFileSync(`${dir}/${file}`, 'utf8').replaceAll('\r\n', '\n').trim());
  if (texts.length === 0) texts.push(`The package ships no license file. Its package.json states: ${license}, by ${author?.name ?? author}.`);
  return `${name}@${version} (${license})\n\n${texts.join('\n\n')}\n`;
});
// Sorted by code unit and written with LF, so every OS builds the same file.
writeFileSync('dist/licenses.txt', `Packages bundled into dist/index.js, with their licenses.\n\n${[...new Set(notices)].sort().join(`\n${'-'.repeat(80)}\n\n`)}`);
