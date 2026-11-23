import type { DiffFacts } from '../diff/facts.ts';
import { isIdentifierShaped, STOPWORDS, tokenize } from '../diff/tokens.ts';
import { extractRefs, proseOf } from '../index/refs.ts';
import { bareName, distinctive } from '../shortlist/shortlist.ts';

/** Anchors of a text (§6.10): `plain` ones (refs and identifier-shaped tokens) and the words of its headings. All lowercased. */
export interface Anchors { plain: Set<string>; heading: Set<string> }

const STOP = new Set([...STOPWORDS].map((w) => w.toLowerCase()));
// A dependency line in package.json: a quoted name and a version-like value. Script lines are already npm scripts (DiffFacts).
const DEPENDENCY = /^\s*"(@?[A-Za-z0-9][\w./-]*)"\s*:\s*"(?:[\^~<>=]*\s*\d|workspace:|npm:|file:|link:|git|https?:|\*|latest)[^"]*"/;
const IMPORT = /\bfrom\s+['"]([^'"]+)['"]|\brequire\(\s*['"]([^'"]+)['"]\s*\)|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)|^\s*import\s+['"]([^'"]+)['"]/g;
const HEADING = /^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$/;
const WORD = /[A-Za-z]{4,}/g;

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const basename = (p: string) => p.slice(p.lastIndexOf('/') + 1);
/** A name's parts of four or more characters, split on anything but letters, digits, `_` and `$`, without stopwords. */
const partsOf = (name: string) => name.split(/[^A-Za-z0-9_$]+/).filter((p) => p.length >= 4 && !STOP.has(p.toLowerCase()));

/**
 * What the PR's code change is about, keyed by lowercased anchor: its original spelling and the changed files it comes from. The
 * names of additions, added or removed dependencies and imported packages (with their parts), changed tokens, and distinctive
 * basenames of touched files; a bare file name only when it is identifier-shaped, so `order.ts` doesn't make "order" an anchor.
 */
export function anchorSources(facts: DiffFacts): Map<string, { term: string; files: Set<string> }> {
  const out = new Map<string, { term: string; files: Set<string> }>();
  const add = (term: string, file: string) => {
    const k = term.toLowerCase();
    let a = out.get(k);
    if (!a) out.set(k, (a = { term, files: new Set() }));
    a.files.add(file);
  };
  const addName = (name: string, file: string) => {
    add(name, file);
    for (const p of partsOf(name)) add(p, file);
  };
  for (const a of facts.additions) addName(a.name, a.file);
  for (const { diff, cls } of facts.files) {
    if (cls.role !== 'code' && cls.role !== 'other') continue;
    const manifest = basename(diff.path) === 'package.json';
    for (const h of diff.hunks) {
      for (const l of h.lines) {
        if (l.type === ' ') continue;
        const dep = manifest ? DEPENDENCY.exec(l.text) : null;
        if (dep) addName(dep[1]!, diff.path);
        if (cls.role !== 'code') continue;
        for (const m of l.text.matchAll(IMPORT)) {
          const spec = m[1] ?? m[2] ?? m[3] ?? m[4];
          if (spec && !spec.startsWith('.') && !spec.startsWith('/')) addName(spec, diff.path);
        }
      }
    }
  }
  for (const t of facts.tokens.values()) for (const f of t.files) add(t.token, f);
  for (const p of facts.touchedPaths) {
    const base = basename(p);
    if (distinctive(base)) add(base, p);
    const bare = bareName(base);
    if (bare !== base && isIdentifierShaped(bare)) add(bare, p);
  }
  return out;
}

/** What the PR's code change is about: every change anchor, lowercased and sorted. */
export function changeAnchors(facts: DiffFacts): string[] {
  return [...anchorSources(facts).keys()].sort(byText);
}

/** A text's anchors. `headings` adds heading titles that aren't in the text, such as a statement's section path. */
export function anchorsOf(text: string, headings: string[] = []): Anchors {
  const plain = new Set<string>();
  const heading = new Set<string>();
  for (const r of extractRefs(text, 1)) {
    plain.add(r.value.toLowerCase());
    if ((r.kind === 'path' || r.kind === 'link') && basename(r.value) !== r.value && basename(r.value) !== '') plain.add(basename(r.value).toLowerCase());
    if (r.kind === 'code' || r.kind === 'command') for (const t of tokenize(r.value)) if (isIdentifierShaped(t)) plain.add(t.toLowerCase());
  }
  for (const t of tokenize(proseOf(text))) if (isIdentifierShaped(t)) plain.add(t.toLowerCase());
  const titles = [...headings, ...text.split('\n').flatMap((l) => HEADING.exec(l)?.[1] ?? [])];
  for (const title of titles) for (const w of title.match(WORD) ?? []) if (!STOP.has(w.toLowerCase())) heading.add(w.toLowerCase());
  return { plain, heading };
}

/** Ref values with their path basenames, identifier-shaped prose tokens, and words of four or more letters from headings. */
export function textAnchors(text: string): string[] {
  const a = anchorsOf(text);
  return [...new Set([...a.plain, ...a.heading])].sort(byText);
}

/** The anchors two texts share, or null when too few: at least one that isn't only a heading word, or at least two heading words. */
export function sharedAnchors(a: Anchors, b: Anchors): string[] | null {
  const inB = new Set([...b.plain, ...b.heading]);
  const hits = [...new Set([...a.plain, ...a.heading])].filter((x) => inB.has(x)).sort(byText);
  return hits.some((x) => a.plain.has(x) || b.plain.has(x)) || hits.length >= 2 ? hits : null;
}
