import { expect, it } from 'vitest';
import { indexDocument } from './markdown.ts';

const DOC = ['---', 'title: x', '---', '# Guide', '', 'Run `npm run seed` first.', '', '## Setup', '',
  '- Set `CLOB_MAX_RETRIES` in `.env`.', '- See [the ADR](docs/adr/0004-x.md#why).', '',
  '| Key | Value |', '|---|---|', '| `apiUrl` | yes |', '', '```sh', 'node scripts/seed.ts', '```'].join('\n');

it('splits markdown into claims with 1-based lines and sections', () => {
  const idx = indexDocument('README.md', DOC, 'markdown');
  expect(idx.claims.map((c) => [c.kind, c.startLine, c.endLine])).toEqual([
    ['heading', 4, 4], ['paragraph', 6, 6], ['heading', 8, 8], ['list-item', 10, 10], ['list-item', 11, 11],
    ['table-row', 13, 13], ['table-row', 15, 15], ['code-block', 17, 19],
  ]);
  expect(idx.claims[3]).toMatchObject({ section: 'Guide > Setup', text: '- Set `CLOB_MAX_RETRIES` in `.env`.' });
  expect(idx.claims[7]!.refs).toEqual([
    { kind: 'command', value: 'node scripts/seed.ts', line: 18 }, { kind: 'path', value: 'scripts/seed.ts', line: 18 },
  ]);
  expect(idx.sections).toEqual([
    { heading: 'Guide', level: 1, startLine: 4, endLine: 19 }, { heading: 'Setup', level: 2, startLine: 8, endLine: 19 },
  ]);
});
it('indexes .env.example lines with their variable', () => {
  const idx = indexDocument('.env.example', '# CLOB\nCLOB_URL=https://x\n\nLOG_LEVEL=info\n', 'env');
  expect(idx.claims.map((c) => [c.startLine, c.refs.map((r) => r.value)])).toEqual([[1, []], [2, ['CLOB_URL']], [4, ['LOG_LEVEL']]]);
  expect(idx.sections).toEqual([{ heading: '', level: 0, startLine: 1, endLine: 4 }]);
});
it('splits plain text into paragraphs', () => {
  const idx = indexDocument('.cursorrules', 'First para\nline two\n\nSecond para\n', 'text');
  expect(idx.claims.map((c) => [c.kind, c.startLine, c.endLine])).toEqual([['paragraph', 1, 2], ['paragraph', 4, 4]]);
});
it('skips over-long lines in fenced code too', () => {
  const idx = indexDocument('a.md', ['```', `node ${'x'.repeat(4000)}/a.ts`, '```'].join('\n'), 'markdown');
  expect(idx.claims[0]!.refs).toEqual([]);
});
it('reads a chained script run in fenced code, whatever the chain starts with', () => {
  const idx = indexDocument('a.md', ['```bash', 'cd app && npm run seed', 'cd app && ls', '```'].join('\n'), 'markdown');
  expect(idx.claims[0]!.refs).toEqual([{ kind: 'command', value: 'cd app && npm run seed', line: 2 }]);
});
it('adds an untitled section for text before the first heading', () => {
  expect(indexDocument('a.md', 'Intro line\n\n# Title\nBody\n', 'markdown').sections[0]).toEqual({ heading: '', level: 0, startLine: 1, endLine: 2 });
});
