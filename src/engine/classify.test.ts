import { expect, it } from 'vitest';
import { classifyFile, isAgentFile } from './classify.ts';
import { DEFAULT_CONFIG, loadConfig } from './config.ts';

const doc = (access: string, key = false, format = 'markdown') => ({ role: 'context', access, format, key });
it.each([
  ['README.md', doc('living', true)], ['docs/guide.md', doc('living')], ['docs/adr/0004-x.md', doc('plan')],
  ['docs/research/a.md', doc('read-only')], ['docs/plan/archived/old.md', doc('read-only')], ['CHANGELOG.md', doc('read-only')],
  ['.env.example', doc('living', false, 'env')], ['.cursorrules', doc('living', false, 'text')],
  ['src/a.ts', { role: 'code', lang: 'typescript' }], ['web/App.jsx', { role: 'code', lang: 'javascript' }],
  ['.github/workflows/ci.yml', { role: 'other' }], ['package.json', { role: 'other' }],
  ['package-lock.json', { role: 'excluded' }], ['node_modules/x/README.md', { role: 'excluded' }], ['dist/index.js', { role: 'excluded' }],
])('classifies %s', (path, expected) => expect(classifyFile(path, DEFAULT_CONFIG)).toEqual(expected));

it('lets config add read-only paths, exclusions, key docs and includes', () => {
  const { config } = loadConfig('context:\n  read-only: ["**/sprints/**"]\n  exclude: ["vendor/**"]\n  key-docs: ["AGENTS.md"]\n  include: ["prompts/**/*.txt", "docs/research/status.md"]');
  expect(classifyFile('docs/plan/w/sprints/s1/T-1.md', config)).toEqual(doc('read-only'));
  expect(classifyFile('vendor/lib/README.md', config)).toEqual({ role: 'excluded' });
  expect(classifyFile('AGENTS.md', config)).toEqual(doc('living', true));
  expect(classifyFile('README.md', config)).toEqual(doc('living'));
  expect(classifyFile('prompts/a/b.txt', config)).toEqual(doc('living', false, 'text'));
  expect(classifyFile('docs/research/status.md', config)).toEqual(doc('living'));
});
it('treats code as other when its language is switched off', () => {
  expect(classifyFile('src/a.ts', loadConfig('comments:\n  languages: [javascript]').config)).toEqual({ role: 'other' });
});
it('recognises agent files', () => {
  expect(['AGENTS.md', 'web/CLAUDE.md', '.cursor/rules/x.mdc', 'docs/a.md'].map(isAgentFile)).toEqual([true, true, true, false]);
});
