export interface Ref { kind: 'code' | 'command' | 'path' | 'env' | 'link'; value: string; line: number }

/** Paths and env names in prose; also used on the lines of fenced code. */
export const PROSE_PATH = /(?:\.{0,2}\/)?(?:[\w@.-]+\/)+[\w@.-]+\.[A-Za-z0-9]{1,5}/g;
export const PROSE_ENV = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g;
/** Longer lines are not scanned: PROSE_PATH backtracks quadratically on them (an 80,000-character base64 line took 4.7 s). */
export const MAX_SCAN_LINE = 4000;

const CODE_SPAN = /(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)/g;
const LINK = /\[[^\]]*\]\(([^()\s]+)(?:\s+"[^"]*")?\)/g;
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const COMMAND = /^(?:npm|npx|pnpm|yarn|node|bun|deno) /;
const SCRIPT_RUN = /(?:^|&&|\|\||;)\s*(?:npm|pnpm|yarn|bun) run ([^\s;&|]+)/g;
const ENV_NAME = /^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$/;
const FILE_EXTENSION = /\.[A-Za-z0-9]{1,5}$/;

export interface Found { at: number; ref: Ref }

/** The package scripts a command line runs, in order: every `npm run <name>` of a chain such as `cd app && npm run build`. */
export const scriptsRun = (line: string): string[] => [...line.matchAll(SCRIPT_RUN)].map((m) => m[1]!);

function classifyCode(value: string): Ref['kind'] {
  if (COMMAND.test(value) || scriptsRun(value).length > 0) return 'command';
  if (ENV_NAME.test(value)) return 'env';
  if (!/\s/.test(value) && (value.includes('/') || FILE_EXTENSION.test(value))) return 'path';
  return 'code';
}

const blank = (s: string, start: number, end: number) => s.slice(0, start) + ' '.repeat(end - start) + s.slice(end);

/** Path and env-name matches in `text`, with their positions. */
export function proseRefs(text: string, line: number): Found[] {
  const found: Found[] = [];
  for (const m of text.matchAll(PROSE_PATH)) found.push({ at: m.index, ref: { kind: 'path', value: m[0], line } });
  for (const m of text.matchAll(PROSE_ENV)) found.push({ at: m.index, ref: { kind: 'env', value: m[0], line } });
  return found;
}

/** Code-span and link refs on one line, and the line's prose: the line with code spans and link targets blanked. */
function scanLine(raw: string, line: number): { prose: string; found: Found[] } {
  const found: Found[] = [];
  let prose = raw;
  for (const m of raw.matchAll(CODE_SPAN)) {
    prose = blank(prose, m.index, m.index + m[0].length);
    const value = m[2]!.trim().replace(/\(\)$/, '');
    if (value) found.push({ at: m.index, ref: { kind: classifyCode(value), value, line } });
  }
  for (const m of [...prose.matchAll(LINK)]) {
    const target = m[1]!;
    const targetAt = m.index + m[0].lastIndexOf(`(${target}`) + 1;
    prose = blank(prose, targetAt, targetAt + target.length);
    if (SCHEME.test(target) || target.startsWith('#')) continue;
    const value = target.replace(/[#?].*$/, '').replaceAll('%20', ' ');
    if (value) found.push({ at: m.index, ref: { kind: 'link', value, line } });
  }
  return { prose, found };
}

function lineRefs(raw: string, line: number): Ref[] {
  if (raw.length > MAX_SCAN_LINE) return [];
  const { prose, found } = scanLine(raw, line);
  found.push(...proseRefs(prose, line));
  return found.sort((a, b) => a.at - b.at).map((f) => f.ref);
}

/** The prose of doc text: code spans and link targets blanked; over-long lines dropped, as extractRefs does. */
export function proseOf(text: string): string {
  return text.split('\n').map((raw) => (raw.length > MAX_SCAN_LINE ? '' : scanLine(raw, 0).prose)).join('\n');
}

/** References in doc text, in text order. `firstLine` is the line number of the text's first line. */
export function extractRefs(text: string, firstLine: number): Ref[] {
  return text.split('\n').flatMap((raw, i) => lineRefs(raw, firstLine + i));
}
