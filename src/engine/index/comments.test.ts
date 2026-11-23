import { expect, it } from 'vitest';
import { codeWithoutComments, commentsForChange, extractComments } from './comments.ts';

const SRC = ['/** Adds two numbers. */', 'export function add(a: number, b: number) {', '  // sum them', '  // and return',
  '  return a + b; // trailing', '}', 'const s = "// not a comment";', 'const t = `/* nor this */`;', ''].join('\n');
const ADD = { name: 'add', startLine: 2, endLine: 6 };

it('finds comment blocks and the code they belong to, ignoring strings and templates', () => {
  expect(extractComments('src/m.ts', SRC)).toEqual([
    { startLine: 1, endLine: 1, text: '/** Adds two numbers. */', kind: 'block', attachedTo: ADD },
    { startLine: 3, endLine: 4, text: '  // sum them\n  // and return', kind: 'line', attachedTo: ADD },
    { startLine: 5, endLine: 5, text: '  return a + b; // trailing', kind: 'line', attachedTo: ADD },
  ]);
});
it('attaches a comment to the smallest declaration around it', () => {
  const src = ['class Pricer {', '  /** Edge in basis points. */', '  edge(p: number) {', '    return p;', '  }', '}', ''].join('\n');
  expect(extractComments('a.ts', src)!.map((c) => c.attachedTo)).toEqual([{ name: 'edge', startLine: 3, endLine: 5 }]);
});
it('parses TSX and angle-bracket casts in .ts files; returns null when unparseable', () => {
  expect(extractComments('a.tsx', 'const el = <div>{/* jsx */}</div>;\n')!.map((c) => c.attachedTo?.name)).toEqual(['el']);
  expect(extractComments('a.ts', 'const n = <number>x; // cast\n')!.map((c) => c.startLine)).toEqual([1]);
  expect(extractComments('a.ts', '}}}{{{')).toBeNull();
});
it('selects comments whose own lines or attached code changed', () => {
  const all = extractComments('src/m.ts', SRC)!;
  expect(commentsForChange(all, new Set([5]))).toHaveLength(3);
  expect(commentsForChange(all, new Set([8]))).toEqual([]);
});
it('codeWithoutComments ignores comment edits but sees code edits', () => {
  const base = codeWithoutComments('src/m.ts', SRC);
  expect(codeWithoutComments('src/m.ts', SRC.replace('Adds two numbers', 'Sums two numbers, rounding'))).toBe(base);
  expect(codeWithoutComments('src/m.ts', SRC.replace('a + b', 'a - b'))).not.toBe(base);
  expect(codeWithoutComments('src/m.ts', SRC.replace('/** Adds two numbers. */', '/** Adds */ two; /* */'))).not.toBe(base);
});
