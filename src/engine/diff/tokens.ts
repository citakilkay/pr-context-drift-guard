const KEYWORDS = [
  'abstract', 'accessor', 'any', 'as', 'asserts', 'async', 'await', 'bigint', 'boolean', 'break', 'case', 'catch', 'class', 'const',
  'constructor', 'continue', 'debugger', 'declare', 'default', 'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally',
  'for', 'from', 'function', 'get', 'global', 'if', 'implements', 'import', 'in', 'infer', 'instanceof', 'interface', 'is', 'keyof',
  'let', 'module', 'namespace', 'never', 'new', 'null', 'number', 'object', 'of', 'out', 'override', 'package', 'private', 'protected',
  'public', 'readonly', 'require', 'return', 'satisfies', 'set', 'static', 'string', 'super', 'switch', 'symbol', 'this', 'throw',
  'true', 'try', 'type', 'typeof', 'undefined', 'unique', 'unknown', 'var', 'void', 'while', 'with', 'yield',
];
const NOISE = [
  'JSON', 'HTTP', 'HTTPS', 'TODO', 'FIXME', 'NOTE', 'HACK', 'API', 'URL', 'URI', 'UUID', 'HTML', 'CSS', 'YAML', 'README', 'NULL', 'TRUE',
  'FALSE', 'GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'toString', 'forEach', 'toLowerCase', 'toUpperCase', 'console.log', 'process.env',
  'import.meta', 'module.exports', 'JSON.stringify', 'JSON.parse', 'Promise.all', 'Object.keys', 'Object.entries', 'Array.isArray',
  'beforeEach', 'afterEach', 'toEqual', 'toBe', 'toMatchObject',
];

/** JS/TS keywords plus common API and acronym noise; compared case-insensitively. */
export const STOPWORDS: ReadonlySet<string> = new Set([...KEYWORDS, ...NOISE]);
const STOP_LOWER = new Set([...STOPWORDS].map((w) => w.toLowerCase()));

const TOKEN = /[A-Za-z_$][\w$]*(?:[.-][A-Za-z_$][\w$]*)*/g;

/** Identifier-like tokens; a dotted or dashed name is followed by its parts. */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(TOKEN)) {
    out.push(m[0]);
    if (/[.-]/.test(m[0])) out.push(...m[0].split(/[.-]/));
  }
  return out;
}

/** True for names that look like code, so everyday words ("order", "config") don't match prose. */
export function isIdentifierShaped(token: string): boolean {
  if (token.length < 4 || STOP_LOWER.has(token.toLowerCase())) return false;
  return token.includes('_') || /\d/.test(token) || /[A-Za-z][.-][A-Za-z]/.test(token) || /[a-z][A-Z]/.test(token)
    || (token.match(/[A-Z]/g)?.length ?? 0) >= 2;
}
