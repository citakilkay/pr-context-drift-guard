import type { FileDiff, FileStatus, Hunk } from '../types.ts';

interface FileState {
  headerOld: string | null; headerNew: string | null;           // from `diff --git`, the fallback
  minus: string | null | undefined; plus: string | null | undefined; // from `---`/`+++`: null is /dev/null, undefined is absent
  renameFrom: string | null; renameTo: string | null;
  added: boolean; deleted: boolean; binary: boolean; hunks: Hunk[];
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const ESCAPES = new Map([['a', 7], ['b', 8], ['t', 9], ['n', 10], ['v', 11], ['f', 12], ['r', 13], ['"', 34], ['\\', 92]]);
const utf8 = new TextEncoder();

/** Decodes a C-quoted git path ("a/\303\274.md"); octal escapes are UTF-8 bytes. Unquoted input is returned as is. */
function unquote(s: string): string {
  if (s.length < 2 || !s.startsWith('"') || !s.endsWith('"')) return s;
  const bytes: number[] = [];
  const end = s.length - 1;
  let i = 1;
  while (i < end) {
    if (s[i] === '\\' && i + 1 < end) {
      let j = i + 1;
      let value = 0;
      while (j < end && j < i + 4 && s[j]! >= '0' && s[j]! <= '7') value = value * 8 + Number(s[j++]);
      if (j > i + 1) {
        bytes.push(value & 0xff);
        i = j;
      } else {
        bytes.push(ESCAPES.get(s[i + 1]!) ?? s.charCodeAt(i + 1));
        i += 2;
      }
      continue;
    }
    const char = String.fromCodePoint(s.codePointAt(i)!);
    bytes.push(...utf8.encode(char));
    i += char.length;
  }
  return new TextDecoder('utf-8').decode(new Uint8Array(bytes));
}

const stripPrefix = (path: string, prefix: string) => (path.startsWith(prefix) ? path.slice(prefix.length) : path);

/** A `---`/`+++` operand: git appends a tab when the name has a space; `/dev/null` means no file. */
function markerPath(raw: string, prefix: string): string | null {
  const name = raw.split('\t')[0]!;
  return name === '/dev/null' ? null : stripPrefix(unquote(name), prefix);
}

/** The two paths of `diff --git <a> <b>`. Only a fallback, so ambiguous unquoted names with spaces take the best guess. */
function headerPaths(rest: string): [string | null, string | null] {
  let a: string;
  let b: string;
  if (rest.startsWith('"')) {
    let i = 1;
    while (i < rest.length && rest[i] !== '"') i += rest[i] === '\\' ? 2 : 1;
    a = rest.slice(0, i + 1);
    b = rest.slice(i + 2);
  } else if (rest.endsWith('"') && rest.includes(' "')) {
    const at = rest.lastIndexOf(' "');
    a = rest.slice(0, at);
    b = rest.slice(at + 1);
  } else {
    const mid = (rest.length - 1) / 2;
    if (Number.isInteger(mid) && rest[mid] === ' ' && rest.slice(2, mid) === rest.slice(mid + 3)) {
      a = rest.slice(0, mid);
      b = rest.slice(mid + 1);
    } else {
      const at = rest.lastIndexOf(' b/');
      if (at < 0) return [null, null];
      a = rest.slice(0, at);
      b = rest.slice(at + 1);
    }
  }
  return [stripPrefix(unquote(a), 'a/'), stripPrefix(unquote(b), 'b/')];
}

function finish(f: FileState): FileDiff {
  const oldName = f.renameFrom ?? (f.minus !== undefined ? f.minus : f.headerOld);
  const newName = f.renameTo ?? (f.plus !== undefined ? f.plus : f.headerNew);
  const renamed = (f.renameFrom !== null || f.renameTo !== null) && oldName !== newName;
  const status: FileStatus = f.added || f.minus === null ? 'added' : f.deleted || f.plus === null ? 'deleted' : renamed ? 'renamed' : 'modified';
  const path = status === 'deleted' ? (oldName ?? newName ?? '') : (newName ?? oldName ?? '');
  const oldPath = status === 'added' ? null : status === 'modified' ? path : (oldName ?? path);
  return { path, oldPath, status, binary: f.binary, hunks: f.hunks };
}

/** Parses `git diff` output (unified format, any context size) into one FileDiff per file. */
export function parseUnifiedDiff(text: string): FileDiff[] {
  const out: FileDiff[] = [];
  let file: FileState | null = null;
  let hunk: Hunk | null = null;
  let oldLine = 0;
  let newLine = 0;
  let oldLeft = 0;
  let newLeft = 0;

  for (const line of text.split('\n')) {
    // Inside a hunk the counts decide, so a removed line such as "--- x" is never mistaken for a header.
    if (hunk && (oldLeft > 0 || newLeft > 0)) {
      const c = line[0];
      if (c === ' ') {
        hunk.lines.push({ type: ' ', text: line.slice(1), oldLine: oldLine++, newLine: newLine++ });
        oldLeft--;
        newLeft--;
        continue;
      }
      if (c === '-') {
        hunk.lines.push({ type: '-', text: line.slice(1), oldLine: oldLine++, newLine: null });
        oldLeft--;
        continue;
      }
      if (c === '+') {
        hunk.lines.push({ type: '+', text: line.slice(1), oldLine: null, newLine: newLine++ });
        newLeft--;
        continue;
      }
      if (c === '\\') continue;
      hunk = null; // a short hunk: read the line as a header
    }

    if (line.startsWith('diff --git ')) {
      if (file) out.push(finish(file));
      const [headerOld, headerNew] = headerPaths(line.slice('diff --git '.length));
      file = { headerOld, headerNew, minus: undefined, plus: undefined, renameFrom: null, renameTo: null, added: false, deleted: false, binary: false, hunks: [] };
      hunk = null;
      continue;
    }
    if (!file) continue;

    const m = HUNK_HEADER.exec(line);
    if (m) {
      const [oldStart, oldLines, newStart, newLines] = [Number(m[1]), m[2] === undefined ? 1 : Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
      hunk = { oldStart, oldLines, newStart, newLines, lines: [] };
      file.hunks.push(hunk);
      [oldLine, newLine, oldLeft, newLeft] = [oldStart, newStart, oldLines, newLines];
    } else if (line.startsWith('--- ')) file.minus = markerPath(line.slice(4), 'a/');
    else if (line.startsWith('+++ ')) file.plus = markerPath(line.slice(4), 'b/');
    else if (line.startsWith('rename from ')) file.renameFrom = unquote(line.slice('rename from '.length));
    else if (line.startsWith('rename to ')) file.renameTo = unquote(line.slice('rename to '.length));
    else if (line.startsWith('new file mode ')) file.added = true;
    else if (line.startsWith('deleted file mode ')) file.deleted = true;
    else if (line.startsWith('Binary files ') || line === 'GIT binary patch') file.binary = true;
  }
  if (file) out.push(finish(file));
  return out;
}
