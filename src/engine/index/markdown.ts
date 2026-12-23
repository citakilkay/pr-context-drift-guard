import MarkdownIt from 'markdown-it';
import { extractRefs, MAX_SCAN_LINE, proseRefs, scriptsRun, type Found, type Ref } from './refs.ts';

export interface Claim { path: string; startLine: number; endLine: number; text: string; kind: 'heading' | 'paragraph' | 'list-item' | 'table-row' | 'code-block' | 'line'; section: string; refs: Ref[] }
export interface Section { heading: string; level: number; startLine: number; endLine: number }
export interface DocIndex { path: string; sections: Section[]; claims: Claim[] }
export interface IndexedDoc { path: string; access: 'plan' | 'living'; key: boolean; format: 'markdown' | 'text' | 'env'; index: DocIndex }

const md = new MarkdownIt();
const COMMAND_LINE = /^\s*(npm|npx|pnpm|yarn|node|bun|deno)\s+\S.*$/;
const FENCE_MARKER = /^\s{0,3}(`{3,}|~{3,})\s*$/;
const ENV_KEY = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;

/** Lines as splitText sees them: no BOM, CRLF or LF, and no empty string after a final newline. */
export function docLines(text: string): string[] {
  const lines = (text.startsWith('﻿') ? text.slice(1) : text).split(/\r?\n/);
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** The 1-based line of the closing `---` of front matter, or 0 when there is none. */
function frontMatterEnd(lines: string[]): number {
  if (lines[0]?.trimEnd() !== '---') return 0;
  for (let i = 1; i < lines.length; i++) if (lines[i]!.trimEnd() === '---' || lines[i]!.trimEnd() === '...') return i + 1;
  return 0;
}

/** Commands, paths and env names on the code lines of a fence or indented block, without the fence markers. */
function codeRefs(lines: string[], startLine: number, endLine: number, fenced: boolean): Ref[] {
  const from = fenced ? startLine + 1 : startLine;
  const to = fenced && endLine > startLine && FENCE_MARKER.test(lines[endLine - 1]!) ? endLine - 1 : endLine;
  const refs: Ref[] = [];
  for (let n = from; n <= to; n++) {
    const text = lines[n - 1]!;
    if (text.length > MAX_SCAN_LINE) continue;
    const found: Found[] = [];
    if (COMMAND_LINE.test(text) || scriptsRun(text).length > 0) {
      found.push({ at: text.length - text.trimStart().length, ref: { kind: 'command', value: text.trim(), line: n } });
    }
    found.push(...proseRefs(text, n));
    refs.push(...found.sort((a, b) => a.at - b.at).map((f) => f.ref));
  }
  return refs;
}

function indexMarkdown(path: string, lines: string[]): DocIndex {
  const fmEnd = frontMatterEnd(lines);
  const tokens = md.parse(lines.map((l, i) => (i < fmEnd ? '' : l)).join('\n'), {});
  const claims: Claim[] = [];
  const headings: Array<{ title: string; level: number; line: number }> = [];
  const open: Array<{ title: string; level: number }> = [];
  let listDepth = 0;

  const add = (kind: Claim['kind'], startLine: number, endLine: number) => {
    const text = lines.slice(startLine - 1, endLine).join('\n');
    const refs = kind === 'code-block' ? [] : extractRefs(text, startLine);
    const claim: Claim = { path, startLine, endLine, text, kind, section: open.map((h) => h.title).join(' > '), refs };
    claims.push(claim);
    return claim;
  };

  tokens.forEach((t, i) => {
    if (t.type === 'list_item_open') listDepth++;
    if (t.type === 'list_item_close') listDepth--;
    if (!t.map) return;
    const [startLine, endLine] = [t.map[0] + 1, t.map[1]];
    if (t.type === 'heading_open') {
      const level = Number(t.tag.slice(1));
      const title = tokens[i + 1]?.content.trim() ?? '';
      while (open.length > 0 && open[open.length - 1]!.level >= level) open.pop();
      open.push({ title, level });
      headings.push({ title, level, line: startLine });
      add('heading', startLine, endLine);
    } else if (t.type === 'paragraph_open') {
      add(listDepth > 0 ? 'list-item' : 'paragraph', startLine, endLine);
    } else if (t.type === 'tr_open') {
      add('table-row', startLine, endLine);
    } else if (t.type === 'fence' || t.type === 'code_block') {
      add('code-block', startLine, endLine).refs = codeRefs(lines, startLine, endLine, t.type === 'fence');
    }
  });

  const sections: Section[] = [];
  const firstHeading = headings[0]?.line ?? lines.length + 1;
  if (lines.slice(fmEnd, firstHeading - 1).some((l) => l.trim() !== '')) {
    sections.push({ heading: '', level: 0, startLine: fmEnd + 1, endLine: firstHeading - 1 });
  }
  headings.forEach((h, k) => {
    const next = headings.slice(k + 1).find((o) => o.level <= h.level);
    sections.push({ heading: h.title, level: h.level, startLine: h.line, endLine: next ? next.line - 1 : lines.length });
  });
  return { path, sections, claims };
}

function indexText(path: string, lines: string[]): Claim[] {
  const claims: Claim[] = [];
  let start = -1;
  const close = (end: number) => {
    const text = lines.slice(start, end).join('\n');
    claims.push({ path, startLine: start + 1, endLine: end, text, kind: 'paragraph', section: '', refs: extractRefs(text, start + 1) });
    start = -1;
  };
  lines.forEach((l, i) => {
    if (l.trim() === '') {
      if (start >= 0) close(i);
    } else if (start < 0) start = i;
  });
  if (start >= 0) close(lines.length);
  return claims;
}

function indexEnv(path: string, lines: string[]): Claim[] {
  const claims: Claim[] = [];
  lines.forEach((text, i) => {
    if (text.trim() === '') return;
    const key = ENV_KEY.exec(text);
    const refs: Ref[] = key ? [{ kind: 'env', value: key[1]!, line: i + 1 }] : extractRefs(text, i + 1);
    claims.push({ path, startLine: i + 1, endLine: i + 1, text, kind: 'line', section: '', refs });
  });
  return claims;
}

/** Splits a context file into claims (checkable statements) and sections, with 1-based head lines. */
export function indexDocument(path: string, text: string, format: 'markdown' | 'text' | 'env'): DocIndex {
  const lines = docLines(text);
  if (format === 'markdown') return indexMarkdown(path, lines);
  const sections: Section[] = [{ heading: '', level: 0, startLine: 1, endLine: lines.length }];
  return { path, sections, claims: format === 'env' ? indexEnv(path, lines) : indexText(path, lines) };
}
