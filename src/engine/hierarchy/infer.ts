import { classifyFile, isAgentFile } from '../classify.ts';
import { DEFAULT_CONFIG } from '../config.ts';
import type { TierEntry } from '../types.ts';
import { hierarchyFromConfig, makeHierarchy, NO_HIERARCHY, type Hierarchy, type PlacedDoc } from './hierarchy.ts';

interface TierWords { name: string; words: Set<string>; folders: Set<string> }

// The names §3.5 lists, with the words that place a doc in each (§9 leaves the list to the builder). `mission` is in none of them:
// the pilot's docs/learning/MISSION.md is a learning log, not the product's mission.
const TABLE: Array<{ words: string[]; folders: string[] }> = [
  { words: ['concept', 'vision', 'principles', 'constitution'], folders: [] },
  { words: ['platform'], folders: [] },
  { words: ['overview', 'prd', 'architecture'], folders: ['adr', 'adrs', 'decisions'] },
  { words: ['mvp', 'phase', 'phases', 'roadmap', 'milestone'], folders: [] },
  { words: ['sprint', 'sprints'], folders: [] },
  { words: ['task', 'tasks'], folders: ['specs', 'plans'] },
];
const COMMON = ['Concept', 'Overview', 'MVP and phases', 'Tasks'];
const NAME_FILLER = new Set(['and', 'or', 'the', 'of', 'a', 'an']);
const MAX_NAME_WORDS = 3;
const MAX_NAME_CHARS = 30;
const PARENT_LINES = 15;
const READ_CONCURRENCY = 8;

const ARROW = /\s*(?:→|->)\s*/;
const EMPHASIS = /[*`"]/g;
const SENTENCE_BREAK = /[.,;:!?()[\]]/;
const PARENT = /^\s*(?:>\s*)?(?:\*\*|__)?(?:parents?|concept root)\s*(?:\*\*|__)?\s*:\s*(?:\*\*|__)?(.*)$/i;
const LINK = /\[[^\]]*\]\(([^()\s]+)(?:\s+"[^"]*")?\)/g;
const STATED_ORDER_DOC = /^(?:docs\/)?(?:readme|index)\.mdx?$/i;

const wordsOf = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
const basename = (p: string) => p.slice(p.lastIndexOf('/') + 1);
const bare = (base: string) => (base.includes('.') ? base.slice(0, base.lastIndexOf('.')) : base);
const capitalised = (w: string) => /^[A-Z0-9]/.test(w);

function normalize(path: string): string | null {
  const out: string[] = [];
  for (const seg of path.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg !== '..') out.push(seg);
    else if (out.pop() === undefined) return null;
  }
  return out.length > 0 ? out.join('/') : null;
}

/** A tier name's word list: the table row it names (most words in common, first on a tie), else its own words. */
function tierWords(name: string): TierWords {
  const own = wordsOf(name).filter((w) => !NAME_FILLER.has(w));
  let best: (typeof TABLE)[number] | null = null;
  let bestHits = 0;
  for (const row of TABLE) {
    const hits = own.filter((w) => row.words.includes(w)).length;
    if (hits > bestHits) [best, bestHits] = [row, hits];
  }
  return { name, words: new Set([...own, ...(best?.words ?? [])]), folders: new Set(best?.folders ?? []) };
}

/** A name next to an arrow at the edge of a chain: up to three capitalised words beside the arrow, or the one word there. */
function edgeName(text: string, side: 'before' | 'after'): string | null {
  const parts = text.split(SENTENCE_BREAK);
  const words = (side === 'before' ? parts[parts.length - 1]! : parts[0]!).trim().split(/\s+/).filter(Boolean);
  if (side === 'before') words.reverse();
  const picked: string[] = [];
  for (const w of words) {
    if (picked.length === MAX_NAME_WORDS || (picked.length > 0 && !capitalised(w))) break;
    picked.push(w);
    if (!capitalised(w)) break;
  }
  if (side === 'before') picked.reverse();
  const name = picked.join(' ');
  return name !== '' && name.length <= MAX_NAME_CHARS ? name : null;
}

/** The chain of names on a line with two or more arrows, or null. Inner names must be one to three words of at most 30 characters. */
function chainOn(line: string): string[] | null {
  const parts = line.replace(EMPHASIS, '').split(ARROW);
  if (parts.length < 3) return null;
  const first = edgeName(parts[0]!, 'before');
  const last = edgeName(parts[parts.length - 1]!, 'after');
  const inner = parts.slice(1, -1).map((p) => p.trim());
  if (first === null || last === null) return null;
  if (inner.some((p) => p === '' || p.length > MAX_NAME_CHARS || p.split(/\s+/).length > MAX_NAME_WORDS || SENTENCE_BREAK.test(p))) return null;
  return [first, ...inner, last];
}

/**
 * The tier of a doc by name: a whole word of its basename, else the nearest folder that is a folder word. Among several basename
 * matches the tier holding more of the basename's words wins, and a tie goes to the higher tier (so PLATFORM-OVERVIEW is Platform).
 */
function placeByName(path: string, tiers: TierWords[]): number {
  const words = wordsOf(bare(basename(path)));
  let best = -1;
  let bestHits = 0;
  tiers.forEach((t, i) => {
    const hits = words.filter((w) => t.words.has(w)).length;
    if (hits > bestHits) [best, bestHits] = [i, hits];
  });
  if (best >= 0) return best;
  const folders = path.split('/').slice(0, -1).reverse().map((f) => f.toLowerCase());
  for (const f of folders) {
    const i = tiers.findIndex((t) => t.folders.has(f));
    if (i >= 0) return i;
  }
  return -1;
}

const placeAll = (files: string[], tiers: TierWords[]) => new Map(files.map((p) => [p, placeByName(p, tiers)] as const).filter(([, i]) => i >= 0));

async function mapLimit<T, R>(items: T[], n: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(n, items.length)) }, worker));
  return out;
}

/** The targets of a doc's parent links ("Parent:", "Parents:", "Concept root:") in its first 15 lines, resolved from its folder. */
function parentLinks(path: string, text: string, files: ReadonlySet<string>): string[] {
  const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
  const out: string[] = [];
  for (const line of text.split(/\r?\n/).slice(0, PARENT_LINES)) {
    const m = PARENT.exec(line);
    if (!m) continue;
    for (const link of m[1]!.matchAll(LINK)) {
      const target = link[1]!.replace(/[#?].*$/, '');
      const resolved = target === '' || /^[a-z][a-z0-9+.-]*:/i.test(target) ? null : normalize(target.startsWith('/') ? target : dir ? `${dir}/${target}` : target);
      if (resolved !== null && files.has(resolved) && resolved !== path && !out.includes(resolved)) out.push(resolved);
    }
  }
  return out;
}

/**
 * A hierarchy inferred from the base branch's docs (§3.5): the order the repository states about its own docs, else common names;
 * parent links place more docs and keep each on its branch. Needs two tiers with docs, and never blocks (§5.4).
 */
export async function inferHierarchy(baseFiles: string[], read: (path: string) => Promise<string | null>, isReadOnly: (path: string) => boolean): Promise<Hierarchy> {
  const markdown = baseFiles.filter((p) => {
    const c = classifyFile(p, DEFAULT_CONFIG);
    return c.role === 'context' && c.format === 'markdown';
  });
  const texts = new Map<string, string>();
  for (const { path, text } of await mapLimit(markdown, READ_CONCURRENCY, async (path) => ({ path, text: await read(path) }))) {
    if (text !== null) texts.set(path, text);
  }

  // 1. A stated order: the first chain whose names place docs in two or more tiers.
  const statedIn = [...markdown.filter(isAgentFile), ...markdown.filter((p) => !isAgentFile(p) && /(^|\/)agents\//.test(p)),
    ...markdown.filter((p) => STATED_ORDER_DOC.test(p))];
  let tiers: TierWords[] | null = null;
  for (const path of [...new Set(statedIn)]) {
    for (const line of (texts.get(path) ?? '').split(/\r?\n/)) {
      const chain = chainOn(line);
      if (chain === null) continue;
      const candidate = chain.map(tierWords);
      if (new Set(placeAll(markdown, candidate).values()).size >= 2) {
        tiers = candidate;
        break;
      }
    }
    if (tiers) break;
  }
  // 2. Otherwise, common names.
  tiers ??= COMMON.map(tierWords);

  // 3. Names, then parent links: a doc not placed by name goes one tier below its first placed parent.
  const placed = placeAll(markdown, tiers);
  const parents = new Map(markdown.map((p) => [p, parentLinks(p, texts.get(p) ?? '', new Set(markdown))]));
  for (let changed = true; changed;) {
    changed = false;
    for (const p of markdown) {
      if (placed.has(p)) continue;
      const parent = parents.get(p)!.find((q) => placed.has(q));
      if (parent === undefined) continue;
      const below = placed.get(parent)! + 1;
      if (below >= tiers.length) continue;
      placed.set(p, below);
      changed = true;
    }
  }

  // 4. Tiers with no docs are dropped; heights follow the tiers that are left.
  const used = [...new Set(placed.values())].sort((a, b) => a - b);
  if (used.length < 2) return NO_HIERARCHY;
  const names = used.map((i) => tiers[i]!.name);
  const docs = new Map<string, PlacedDoc>();
  for (const [path, i] of placed) {
    const height = used.indexOf(i);
    docs.set(path, { path, tier: tiers[i]!.name, height, entry: height, readOnly: isReadOnly(path), block: false, draftPlanChanges: height > 0,
      parents: parents.get(path)!.filter((q) => placed.has(q)) });
  }
  return makeHierarchy('inferred', names, docs, []);
}

/** The hierarchy a run uses: the configured one, none, or one inferred from the base branch (§3.5). */
export async function resolveHierarchy(cfg: TierEntry[] | 'none' | null, baseFiles: string[], read: (path: string) => Promise<string | null>,
  isReadOnly: (path: string) => boolean): Promise<Hierarchy> {
  if (cfg === 'none') return NO_HIERARCHY;
  if (cfg !== null) return hierarchyFromConfig(cfg, baseFiles, isReadOnly);
  return inferHierarchy(baseFiles, read, isReadOnly);
}
