import { parse } from '@babel/parser';

export interface CodeComment { startLine: number; endLine: number; text: string; kind: 'block' | 'line'; attachedTo: { name: string | null; startLine: number; endLine: number } | null }

interface Loc { start: { line: number }; end: { line: number } }
interface BabelComment { type: 'CommentBlock' | 'CommentLine'; start: number; end: number; loc: Loc }
interface AstNode { type: string; start: number; end: number; loc: Loc; leadingComments?: BabelComment[] | null; [key: string]: unknown }

const DECLARATIONS = new Set([
  'FunctionDeclaration', 'TSDeclareFunction', 'ClassDeclaration', 'ClassMethod', 'ClassPrivateMethod', 'ObjectMethod', 'TSDeclareMethod',
  'VariableDeclaration', 'ExportNamedDeclaration', 'ExportDefaultDeclaration', 'TSTypeAliasDeclaration', 'TSInterfaceDeclaration', 'TSEnumDeclaration',
]);

const stripBom = (text: string) => (text.startsWith('﻿') ? text.slice(1) : text);

function pluginsFor(path: string): Array<'typescript' | 'jsx'> {
  const ext = path.slice(path.lastIndexOf('.')).toLowerCase();
  if (ext === '.ts' || ext === '.mts' || ext === '.cts') return ['typescript'];
  if (ext === '.tsx') return ['typescript', 'jsx'];
  return ['jsx'];
}

function parseFile(path: string, text: string): { program: AstNode; comments: BabelComment[] } | null {
  try {
    const ast = parse(text, { sourceType: 'unambiguous', errorRecovery: true, plugins: pluginsFor(path) });
    return { program: ast.program as unknown as AstNode, comments: (ast.comments ?? []) as unknown as BabelComment[] };
  } catch {
    return null;
  }
}

const field = (v: unknown, key: string): unknown => (typeof v === 'object' && v !== null ? (v as Record<string, unknown>)[key] : undefined);
const isNode = (v: unknown): v is AstNode => typeof field(v, 'type') === 'string' && typeof field(v, 'start') === 'number';

function identifierName(v: unknown): string | null {
  const type = field(v, 'type');
  if (type === 'Identifier') return field(v, 'name') as string;
  if (type === 'PrivateName') return identifierName(field(v, 'id'));
  if (type === 'StringLiteral') return field(v, 'value') as string;
  return null;
}

function declaredName(node: unknown): string | null {
  switch (field(node, 'type')) {
    case 'VariableDeclaration':
      return identifierName(field((field(node, 'declarations') as unknown[] | undefined)?.[0], 'id'));
    case 'ExportNamedDeclaration':
    case 'ExportDefaultDeclaration': {
      const declaration = field(node, 'declaration');
      return declaration ? declaredName(declaration) : null;
    }
    case 'ClassMethod':
    case 'ClassPrivateMethod':
    case 'ObjectMethod':
    case 'TSDeclareMethod':
      return field(node, 'computed') ? null : identifierName(field(node, 'key'));
    default:
      return identifierName(field(node, 'id'));
  }
}

/** Every declaration-level node, found with an explicit stack so deep ASTs can't overflow the call stack. */
function declarations(program: AstNode): AstNode[] {
  const out: AstNode[] = [];
  const stack: unknown[] = [program];
  while (stack.length > 0) {
    const v = stack.pop();
    if (Array.isArray(v)) {
      for (const item of v) stack.push(item);
      continue;
    }
    if (!isNode(v)) continue;
    if (DECLARATIONS.has(v.type)) out.push(v);
    for (const key of Object.keys(v)) {
      if (key === 'loc' || key === 'extra' || key.endsWith('Comments')) continue;
      const child = v[key];
      if (child !== null && typeof child === 'object') stack.push(child);
    }
  }
  return out;
}

/** Consecutive line comments merge when the next starts on the following line with only whitespace between. */
function commentBlocks(text: string, comments: BabelComment[]): BabelComment[][] {
  const blocks: BabelComment[][] = [];
  for (const c of comments) {
    const block = blocks[blocks.length - 1];
    const prev = block?.[block.length - 1];
    const merges = prev !== undefined && prev.type === 'CommentLine' && c.type === 'CommentLine'
      && c.loc.start.line === prev.loc.end.line + 1 && text.slice(prev.end, c.start).trim() === '';
    if (merges) block!.push(c);
    else blocks.push([c]);
  }
  return blocks;
}

function attachment(block: BabelComment[], decls: AstNode[]): CodeComment['attachedTo'] {
  const first = block[0]!;
  const last = block[block.length - 1]!;
  const starts = new Set(block.map((c) => c.start));
  let best: AstNode | null = null;
  for (const d of decls) {
    const leading = d.leadingComments?.some((c) => starts.has(c.start)) ?? false;
    const contains = d.start <= first.start && last.end <= d.end;
    if ((leading || contains) && (best === null || d.end - d.start < best.end - best.start)) best = d;
  }
  return best ? { name: declaredName(best), startLine: best.loc.start.line, endLine: best.loc.end.line } : null;
}

/** Comment blocks in a TS/JS file, each with the declaration it belongs to. Null when Babel can't parse the file. */
export function extractComments(path: string, text: string): CodeComment[] | null {
  const src = stripBom(text);
  const parsed = parseFile(path, src);
  if (!parsed) return null;
  const lines = src.split(/\r?\n/);
  const decls = declarations(parsed.program);
  return commentBlocks(src, parsed.comments).map((block) => {
    const startLine = block[0]!.loc.start.line;
    const endLine = block[block.length - 1]!.loc.end.line;
    return {
      startLine, endLine, text: lines.slice(startLine - 1, endLine).join('\n'),
      kind: block[0]!.type === 'CommentLine' ? 'line' : 'block', attachedTo: attachment(block, decls),
    };
  });
}

/** The comments whose own lines, or whose attached code's lines, include a changed line. */
export function commentsForChange(comments: CodeComment[], changedLines: ReadonlySet<number>): CodeComment[] {
  const hit = (start: number, end: number) => [...changedLines].some((l) => l >= start && l <= end);
  return comments.filter((c) => hit(c.startLine, c.endLine) || (c.attachedTo !== null && hit(c.attachedTo.startLine, c.attachedTo.endLine)));
}

/** The code with every comment removed and whitespace runs collapsed, for checking that an edit changed only comments. */
export function codeWithoutComments(path: string, text: string): string | null {
  const src = stripBom(text);
  const parsed = parseFile(path, src);
  if (!parsed) return null;
  let out = '';
  let at = 0;
  for (const c of parsed.comments) {
    out += src.slice(at, c.start);
    at = c.end;
  }
  return (out + src.slice(at)).replace(/\s+/g, ' ');
}
