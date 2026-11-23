/** A box in the sticky comment: Accept or Apply on one option of an item, Reject on a proposal, or Not a conflict on a conflict. */
export type Box = { kind: 'apply'; id: string; option: string } | { kind: 'reject'; id: string } | { kind: 'dismiss'; id: string };

const TICK = /^- \[([ xX])\] (Accept|Apply [ABC]|Reject|Not a conflict) <!-- dg:(apply|reject|dismiss):([0-9a-f]{12})(?::([0-9a-f]{12}))? -->\s*$/;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})\s*$/;

/** 'apply:<item id>:<option id>', 'reject:<item id>' or 'dismiss:<conflict id>': a tick counts only for the option the person saw (D-27). */
export function boxKey(b: Box): string {
  return b.kind === 'apply' ? `apply:${b.id}:${b.option}` : `${b.kind}:${b.id}`;
}

function boxOf(key: string): Box | null {
  const [kind, id, option] = key.split(':');
  if (kind === 'apply' && id && option) return { kind, id, option };
  return (kind === 'reject' || kind === 'dismiss') && id && option === undefined ? { kind, id } : null;
}

/**
 * The keys of the ticked boxes. A box counts only when its label agrees with its marker: Accept and Apply carry an option,
 * Reject and Not a conflict don't. Lines inside fenced code blocks are never read as boxes.
 */
export function parseTicks(body: string): Set<string> {
  const keys = new Set<string>();
  let fence: string | null = null;
  for (const line of body.split(/\r?\n/)) {
    if (fence !== null) {
      const close = FENCE_CLOSE.exec(line)?.[1];
      if (close !== undefined && close[0] === fence[0] && close.length >= fence.length) fence = null;
      continue;
    }
    const open = FENCE_OPEN.exec(line)?.[1];
    if (open !== undefined) {
      fence = open;
      continue;
    }
    const m = TICK.exec(line);
    if (!m || m[1] === ' ') continue;
    const [, , label, kind, id, option] = m;
    if (kind === 'apply' && (label === 'Accept' || label!.startsWith('Apply')) && option !== undefined) keys.add(boxKey({ kind, id: id!, option }));
    if (kind === 'reject' && label === 'Reject' && option === undefined) keys.add(boxKey({ kind, id: id! }));
    if (kind === 'dismiss' && label === 'Not a conflict' && option === undefined) keys.add(boxKey({ kind, id: id! }));
  }
  return keys;
}

/**
 * One choice per item (D-27): where an item has several ticked boxes, the latest tick wins. A tick is newest when the edit that
 * started this run didn't have it (it came after), then when that edit added it, oldest when it was there before. A tie at the top
 * makes the item ambiguous. `previous` is the body before that edit, null when unknown.
 */
export function chooseTicks(live: ReadonlySet<string>, event: ReadonlySet<string>, previous: ReadonlySet<string> | null): { chosen: Map<string, Box>; ambiguous: Set<string> } {
  const byItem = new Map<string, Box[]>();
  for (const key of live) {
    const box = boxOf(key);
    if (box) byItem.set(box.id, [...(byItem.get(box.id) ?? []), box]);
  }
  const generation = (key: string) => (!event.has(key) ? 2 : previous === null || !previous.has(key) ? 1 : 0);
  const chosen = new Map<string, Box>();
  const ambiguous = new Set<string>();
  for (const [id, boxes] of byItem) {
    const top = Math.max(...boxes.map((b) => generation(boxKey(b))));
    const newest = boxes.filter((b) => generation(boxKey(b)) === top);
    if (newest.length === 1) chosen.set(id, newest[0]!);
    else ambiguous.add(id);
  }
  return { chosen, ambiguous };
}
