import { expect, it } from 'vitest';
import { parseUnifiedDiff } from './parse.ts';

const MODIFIED = [
  'diff --git a/src/a.ts b/src/a.ts', 'index 1111111..2222222 100644', '--- a/src/a.ts', '+++ b/src/a.ts',
  '@@ -1,3 +1,3 @@', ' const a = 1;', '-const b = 2;', '+const b = 3;', ' const c = 4;',
  '@@ -10,0 +11,2 @@ function f() {', '+// new', '+f();',
].join('\n');

it('numbers old and new lines in each hunk', () => {
  const [f] = parseUnifiedDiff(MODIFIED);
  expect(f).toMatchObject({ path: 'src/a.ts', oldPath: 'src/a.ts', status: 'modified', binary: false });
  expect(f!.hunks[0]!.lines.slice(1, 3)).toEqual([
    { type: '-', text: 'const b = 2;', oldLine: 2, newLine: null },
    { type: '+', text: 'const b = 3;', oldLine: null, newLine: 2 },
  ]);
  expect(f!.hunks[1]).toMatchObject({ oldStart: 10, oldLines: 0, newStart: 11, newLines: 2 });
  expect(f!.hunks[1]!.lines.map((l) => l.newLine)).toEqual([11, 12]);
});

it('marks added, deleted and renamed files', () => {
  const diffs = parseUnifiedDiff([
    'diff --git a/docs/new.md b/docs/new.md', 'new file mode 100644', 'index 0000000..1111111', '--- /dev/null', '+++ b/docs/new.md', '@@ -0,0 +1 @@', '+hello',
    'diff --git a/old.ts b/old.ts', 'deleted file mode 100644', 'index 1111111..0000000', '--- a/old.ts', '+++ /dev/null', '@@ -1 +0,0 @@', '-bye',
    'diff --git a/docs/a.md b/docs/b.md', 'similarity index 100%', 'rename from docs/a.md', 'rename to docs/b.md',
  ].join('\n'));
  expect(diffs.map((d) => [d.status, d.oldPath, d.path])).toEqual([
    ['added', null, 'docs/new.md'], ['deleted', 'old.ts', 'old.ts'], ['renamed', 'docs/a.md', 'docs/b.md'],
  ]);
});

it('flags binary files and skips the no-newline marker', () => {
  const diffs = parseUnifiedDiff([
    'diff --git a/img.png b/img.png', 'index 1..2 100644', 'Binary files a/img.png and b/img.png differ',
    'diff --git a/x.md b/x.md', 'index 1..2 100644', '--- a/x.md', '+++ b/x.md', '@@ -1 +1 @@',
    '-a', '\\ No newline at end of file', '+b', '\\ No newline at end of file',
  ].join('\n'));
  expect(diffs[0]).toMatchObject({ path: 'img.png', binary: true, hunks: [] });
  expect(diffs[1]!.hunks[0]!.lines.map((l) => l.type + l.text)).toEqual(['-a', '+b']);
});

it('reads hunk lines by count and drops the tab git adds after names with spaces', () => {
  // Real `git diff` output: a removed SQL comment reads "--- old comment", and the markers end in a tab.
  const [f] = parseUnifiedDiff([
    'diff --git a/db/my init.sql b/db/my init.sql', 'index e617967..8da9161 100644', '--- a/db/my init.sql\t', '+++ b/db/my init.sql\t',
    '@@ -1,2 +1,2 @@', '--- old comment', '+-- new comment', ' select 1;',
  ].join('\n'));
  expect(f).toMatchObject({ path: 'db/my init.sql', oldPath: 'db/my init.sql', status: 'modified' });
  expect(f!.hunks[0]!.lines.map((l) => l.type + l.text)).toEqual(['--- old comment', '+-- new comment', ' select 1;']);
});

it('unquotes C-style quoted paths', () => {
  const [f] = parseUnifiedDiff([
    'diff --git "a/docs/\\303\\274.md" "b/docs/\\303\\274.md"', 'index 1..2 100644',
    '--- "a/docs/\\303\\274.md"', '+++ "b/docs/\\303\\274.md"', '@@ -1 +1 @@', '-a', '+b',
  ].join('\n'));
  expect(f!.path).toBe('docs/ü.md');
});
