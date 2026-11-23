import { parse } from 'yaml';
import { z } from 'zod';
import type { Config, TierEntry } from './types.ts';

export const DEFAULT_CONFIG: Config = {
  include: [],
  exclude: [],
  readOnly: [],
  keyDocs: ['README.md', 'AGENTS.md', 'CLAUDE.md', 'CONTEXT.md', 'GLOSSARY.md'],
  hierarchy: null,
  commentLanguages: ['typescript', 'javascript'],
  maxProposals: 10,
  maxConflicts: 5,
  skipDrafts: true,
  model: { verify: null, missing: null, conflicts: null, effort: 'medium' },
};

/** `fallback` says what a bad value turns into. */
interface KeySpec { problem: string; fallback: string; apply(config: Config, raw: unknown): boolean }

function key<T>(schema: z.ZodType<T>, problem: string, set: (config: Config, value: T) => void, fallback = 'using the default'): KeySpec {
  return {
    problem,
    fallback,
    apply(config, raw) {
      const parsed = schema.safeParse(raw);
      if (parsed.success) set(config, parsed.data);
      return parsed.success;
    },
  };
}

const globs = z.array(z.string().min(1));
const GLOBS = 'must be a list of glob patterns';
const MODEL = 'must be a model name';
// An unknown entry key fails the whole hierarchy, so a typo such as `block:` misspelt never passes silently.
const tierEntry = z.strictObject({
  tier: z.string().trim().min(1), paths: globs.min(1),
  block: z.boolean().optional(), 'draft-plan-changes': z.boolean().optional(), binds: globs.optional(),
}).transform((e): TierEntry => ({ tier: e.tier, paths: e.paths, block: e.block ?? false, draftPlanChanges: e['draft-plan-changes'] ?? null, binds: e.binds ?? null }));
const hierarchy = z.union([z.literal('none'), z.array(tierEntry).min(1)]);

// Map, not an object literal, so keys like `constructor` are unknown keys rather than prototype hits.
const KEYS = new Map<string, KeySpec>([
  ['context.include', key(globs, GLOBS, (c, v) => { c.include = v; })],
  ['context.exclude', key(globs, GLOBS, (c, v) => { c.exclude = v; })],
  ['context.read-only', key(globs, GLOBS, (c, v) => { c.readOnly = v; })],
  ['context.key-docs', key(globs, GLOBS, (c, v) => { c.keyDocs = v; })],
  ['hierarchy', key(hierarchy, 'must be none or a list of tiers, each with a name and paths', (c, v) => { c.hierarchy = v; }, 'inferring one instead')],
  ['comments.languages', key(z.array(z.enum(['typescript', 'javascript'])), 'must be a list of typescript and javascript', (c, v) => { c.commentLanguages = v; })],
  ['max-proposals', key(z.number().int().min(1).max(50), 'must be an integer from 1 to 50', (c, v) => { c.maxProposals = v; })],
  ['max-conflicts', key(z.number().int().min(1).max(20), 'must be an integer from 1 to 20', (c, v) => { c.maxConflicts = v; })],
  ['skip-drafts', key(z.boolean(), 'must be true or false', (c, v) => { c.skipDrafts = v; })],
  ['model.verify', key(z.string().min(1), MODEL, (c, v) => { c.model.verify = v; })],
  ['model.missing', key(z.string().min(1), MODEL, (c, v) => { c.model.missing = v; })],
  ['model.conflicts', key(z.string().min(1), MODEL, (c, v) => { c.model.conflicts = v; })],
  ['model.effort', key(z.enum(['low', 'medium', 'high']), 'must be low, medium or high', (c, v) => { c.model.effort = v; })],
]);
const SECTIONS = new Set(['context', 'comments', 'model']);

const isMapping = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const firstLine = (err: unknown) => (err instanceof Error ? err.message : String(err)).split('\n')[0]!.trim();

/** Reads `.github/drift-guard.yml` (§6.7). Never throws: bad input keeps defaults and adds warnings. */
export function loadConfig(yamlText: string | null): { config: Config; warnings: string[] } {
  const config = structuredClone(DEFAULT_CONFIG);
  if (yamlText === null) return { config, warnings: [] };
  try {
    // logLevel 'error' still throws parse errors ('silent' would swallow them) and keeps warnings out of the log.
    const doc: unknown = parse(yamlText, { logLevel: 'error' });
    if (doc === null || doc === undefined) return { config, warnings: [] };
    if (!isMapping(doc)) return { config, warnings: ['config could not be parsed: the top level must be a mapping; using defaults'] };
    const warnings: string[] = [];
    const visit = (path: string, value: unknown) => {
      const spec = KEYS.get(path);
      if (!spec) warnings.push(`unknown key ${path}`);
      else if (!spec.apply(config, value)) warnings.push(`${path}: ${spec.problem}; ${spec.fallback}`);
    };
    for (const [name, value] of Object.entries(doc)) {
      if (!SECTIONS.has(name)) visit(name, value);
      else if (value === null) continue;
      else if (!isMapping(value)) warnings.push(`${name}: must be a mapping; using the default`);
      else for (const [sub, subValue] of Object.entries(value)) visit(`${name}.${sub}`, subValue);
    }
    return { config, warnings };
  } catch (err) {
    return { config: structuredClone(DEFAULT_CONFIG), warnings: [`config could not be parsed: ${firstLine(err)}; using defaults`] };
  }
}
