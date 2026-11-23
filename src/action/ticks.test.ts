import { expect, it } from 'vitest';
import { boxKey, chooseTicks, parseTicks } from './ticks.ts';

const [P, Q, A, B] = ['aaaaaaaaaaaa', 'bbbbbbbbbbbb', 'cccccccccccc', 'dddddddddddd'];

it('keys a box by its item and, for Accept and Apply, its option', () => {
  expect(boxKey({ kind: 'apply', id: P, option: A })).toBe(`apply:${P}:${A}`);
  expect(boxKey({ kind: 'reject', id: P })).toBe(`reject:${P}`);
  expect(boxKey({ kind: 'dismiss', id: P })).toBe(`dismiss:${P}`);
});
it('reads the dismiss box and checks its label', () => {
  expect(parseTicks(`- [x] Not a conflict <!-- dg:dismiss:${P} -->`)).toEqual(new Set([`dismiss:${P}`]));
  expect(parseTicks(`- [x] Reject <!-- dg:dismiss:${P} -->`)).toEqual(new Set());
  expect(parseTicks(`- [x] Not a conflict <!-- dg:reject:${P} -->
- [x] Not a conflict <!-- dg:apply:${P}:${A} -->`)).toEqual(new Set());
});
it('lets the latest tick on a conflict win between an option and Not a conflict', () => {
  const r = chooseTicks(new Set([`apply:${P}:${A}`, `dismiss:${P}`]), new Set([`apply:${P}:${A}`]), new Set());
  expect(r.chosen.get(P)).toEqual({ kind: 'dismiss', id: P });
});
it('reads Accept, Apply and Reject boxes, and checks that the label agrees with the marker', () => {
  expect(parseTicks([`- [x] Accept <!-- dg:apply:${P}:${A} -->`, `- [x] Apply B <!-- dg:apply:${Q}:${B} -->`, `- [X] Reject <!-- dg:reject:${P} -->`,
    `- [x] Reject <!-- dg:apply:${Q}:${A} -->`, `- [x] Apply A <!-- dg:reject:${Q} -->`, `- [ ] Apply C <!-- dg:apply:${Q}:${A} -->`].join('\n')))
    .toEqual(new Set([`apply:${P}:${A}`, `apply:${Q}:${B}`, `reject:${P}`]));
});
it('ignores tick-like lines inside code fences', () => {
  expect(parseTicks(`\`\`\`\n- [x] Accept <!-- dg:apply:${Q}:${A} -->\n\`\`\`\n- [x] Reject <!-- dg:reject:${P} -->`))
    .toEqual(new Set([`reject:${P}`]));
});
it('lets the latest tick on an item win', () => {
  const k = (o: string) => `apply:${P}:${o}`;
  expect(chooseTicks(new Set([k(A), k(B)]), new Set([k(A)]), new Set()).chosen.get(P)).toEqual({ kind: 'apply', id: P, option: B });
  expect(chooseTicks(new Set([k(A), k(B)]), new Set([k(A), k(B)]), new Set([k(A)])).chosen.get(P)).toEqual({ kind: 'apply', id: P, option: B });
  expect(chooseTicks(new Set([k(A), `reject:${P}`]), new Set([k(A)]), new Set()).chosen.get(P)).toEqual({ kind: 'reject', id: P });
});
it('reports an item whose ticks are equally recent as ambiguous', () => {
  const both = new Set([`apply:${P}:${A}`, `apply:${P}:${B}`]);
  expect(chooseTicks(both, both, new Set()).ambiguous).toEqual(new Set([P]));
  expect(chooseTicks(both, both, null).ambiguous).toEqual(new Set([P]));
  expect(chooseTicks(both, both, null).chosen.has(P)).toBe(false);
});
it('chooses an item\'s only tick however old it is, and each item on its own', () => {
  const old = `apply:${P}:${A}`;
  const r = chooseTicks(new Set([old, `reject:${Q}`]), new Set([old, `reject:${Q}`]), new Set([old]));
  expect(r.chosen).toEqual(new Map([[P, { kind: 'apply', id: P, option: A }], [Q, { kind: 'reject', id: Q }]]));
  expect(r.ambiguous).toEqual(new Set());
});
