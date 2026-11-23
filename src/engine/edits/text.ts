/** A file's lines plus what it takes to write it back byte-for-byte: line ending, BOM and final newline. */
export interface FileText { lines: string[]; eol: '\n' | '\r\n'; bom: boolean; finalNewline: boolean }

export function splitText(text: string): FileText {
  const bom = text.startsWith('﻿');
  const body = bom ? text.slice(1) : text;
  const lines = body.split(/\r?\n/);
  const finalNewline = lines.length > 1 && lines[lines.length - 1] === '';
  if (finalNewline) lines.pop();
  return { lines, eol: body.includes('\r\n') ? '\r\n' : '\n', bom, finalNewline };
}

/** Reverses splitText. Mixed line endings come back out as the detected one. */
export function joinText(file: FileText): string {
  const body = file.lines.length === 0 ? '' : file.lines.join(file.eol) + (file.finalNewline ? file.eol : '');
  return (file.bom ? '﻿' : '') + body;
}
