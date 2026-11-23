import { expect, it } from 'vitest';
import { extractRefs } from './refs.ts';

it('extracts commands, env vars and paths from code spans', () => {
  expect(extractRefs('Run `npm run seed` then set `CLOB_MAX_RETRIES` and edit `src/app.ts`.', 6)).toEqual([
    { kind: 'command', value: 'npm run seed', line: 6 }, { kind: 'env', value: 'CLOB_MAX_RETRIES', line: 6 },
    { kind: 'path', value: 'src/app.ts', line: 6 },
  ]);
});
it('extracts relative link targets only', () => {
  expect(extractRefs('See [the ADR](docs/adr/0004-x.md#why) and [site](https://x.dev).', 1)).toEqual([
    { kind: 'link', value: 'docs/adr/0004-x.md', line: 1 },
  ]);
});
it('skips lines over 4,000 characters, where the path pattern backtracks for seconds', () => {
  expect(extractRefs(`${'x'.repeat(3990)} src/a.ts`, 1)).toEqual([{ kind: 'path', value: 'src/a.ts', line: 1 }]);
  expect(extractRefs(`${'x'.repeat(4000)} src/a.ts`, 1)).toEqual([]);
});
it('extracts code names, prose paths and prose env names in order, with their line', () => {
  expect(extractRefs('Intro.\nUses `judgeBucket()` from apps/bot/src/decide.ts with LOG_LEVEL.', 3)).toEqual([
    { kind: 'code', value: 'judgeBucket', line: 4 }, { kind: 'path', value: 'apps/bot/src/decide.ts', line: 4 },
    { kind: 'env', value: 'LOG_LEVEL', line: 4 },
  ]);
});
