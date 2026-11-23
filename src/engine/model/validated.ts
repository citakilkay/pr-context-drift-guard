import type { z } from 'zod';
import type { ModelClient, ModelRequest } from '../types.ts';
import { ModelError } from './errors.ts';

const MAX_ISSUES = 5;

type Attempt<T> = { ok: true; value: T } | { ok: false; issues: string[] };

async function attempt<T>(model: ModelClient, req: ModelRequest, schema: z.ZodType<T>): Promise<Attempt<T>> {
  let value: unknown;
  try {
    value = (await model.complete(req)).value;
  } catch (err) {
    if (err instanceof ModelError && err.kind === 'parse') return { ok: false, issues: [err.message] };
    throw err;
  }
  const parsed = schema.safeParse(value);
  if (parsed.success) return { ok: true, value: parsed.data };
  return { ok: false, issues: parsed.error.issues.slice(0, MAX_ISSUES).map((i) => `${i.path.length > 0 ? i.path.map(String).join('.') : '(root)'}: ${i.message}`) };
}

/**
 * One model answer, checked against its pass's schema (D-25). An answer that doesn't match, or isn't JSON, is asked
 * again once with the validation errors; a second failure throws ModelError 'invalid'. Other errors propagate at once.
 */
export async function completeValidated<T>(model: ModelClient, req: ModelRequest, schema: z.ZodType<T>): Promise<T> {
  const first = await attempt(model, req, schema);
  if (first.ok) return first.value;
  const user = `${req.user}\n\nYour previous answer was not valid: ${first.issues.join('; ')}. Answer again with one JSON object that matches the schema.`;
  const second = await attempt(model, { ...req, user }, schema);
  if (second.ok) return second.value;
  throw new ModelError('invalid', `the answer did not match the schema after one retry: ${second.issues[0]}`);
}
