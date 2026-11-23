import picomatch from 'picomatch';
import type { Config } from './types.ts';

export type FileClass =
  | { role: 'excluded' }                                   // never read
  | { role: 'code'; lang: 'typescript' | 'javascript' }    // comments editable when the PR changed the file
  | { role: 'context'; access: 'read-only' | 'plan' | 'living'; format: 'markdown' | 'text' | 'env'; key: boolean }
  | { role: 'other' };                                     // read in the diff, never edited

type Matcher = (path: string) => boolean;

function compile(patterns: readonly string[]): Matcher {
  const fns = patterns.map((p) => picomatch(p, { dot: true, nocase: true }));
  return (path) => fns.some((fn) => fn(path));
}

const EXCLUDED = compile([
  '**/node_modules/**', '**/dist/**',
  '**/package-lock.json', '**/npm-shrinkwrap.json', '**/yarn.lock', '**/pnpm-lock.yaml', '**/bun.lock', '**/bun.lockb',
  '**/*.min.js', '**/*.map', '**/__generated__/**', '**/*.generated.*',
]);
const WORKFLOWS = compile(['.github/workflows/**']);
const MARKDOWN = compile(['**/*.md', '**/*.mdx', '**/*.mdc']);
const ENV = compile(['**/.env.example', '**/.env.sample', '**/.env.template', '**/*.env.example']);
const TEXT = compile(['**/.cursorrules', '**/.windsurfrules', '**/.clinerules']);
// §3.4 finds these "by name and folder", so changelog and history names match at any depth.
const READ_ONLY = compile(['**/CHANGELOG*', '**/HISTORY*', '**/archive/**', '**/archived/**', '**/research/**', '**/reports/**']);
const PLAN = compile([
  '**/adr/**', '**/adrs/**', '**/decisions/**', '**/*decision*', '**/*overview*', '**/roadmap*',
  '**/specs/**', '**/*spec.md', '**/plan/**', '**/plans/**',
]);
const TYPESCRIPT = compile(['**/*.{ts,tsx,mts,cts}']);
const JAVASCRIPT = compile(['**/*.{js,jsx,mjs,cjs}']);

interface ConfigMatchers { exclude: Matcher; include: Matcher; readOnly: Matcher; key: Matcher }
const cache = new WeakMap<Config, ConfigMatchers>();

function matchersFor(config: Config): ConfigMatchers {
  let m = cache.get(config);
  if (!m) {
    m = { exclude: compile(config.exclude), include: compile(config.include), readOnly: compile(config.readOnly), key: compile(config.keyDocs) };
    cache.set(config, m);
  }
  return m;
}

export function classifyFile(path: string, config: Config): FileClass {
  const m = matchersFor(config);
  if (m.exclude(path) || EXCLUDED(path)) return { role: 'excluded' };
  if (WORKFLOWS(path)) return { role: 'other' };

  const format = MARKDOWN(path) ? 'markdown' : ENV(path) ? 'env' : TEXT(path) || m.include(path) ? 'text' : null;
  if (format) {
    const access = m.readOnly(path) || (READ_ONLY(path) && !m.include(path)) ? 'read-only' : PLAN(path) ? 'plan' : 'living';
    return { role: 'context', access, format, key: m.key(path) };
  }

  const lang = TYPESCRIPT(path) ? 'typescript' : JAVASCRIPT(path) ? 'javascript' : null;
  if (lang && config.commentLanguages.includes(lang)) return { role: 'code', lang };
  return { role: 'other' };
}

const AGENT_FILES = new Set(['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', 'copilot-instructions.md', '.cursorrules', '.windsurfrules', '.clinerules']);

export function isAgentFile(path: string): boolean {
  return AGENT_FILES.has(path.slice(path.lastIndexOf('/') + 1)) || /(^|\/)\.cursor\/rules\//.test(path);
}
