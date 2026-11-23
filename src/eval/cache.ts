import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ModelClient, ModelRequest, ModelResponse } from '../engine/index.ts';

const NO_USAGE = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

/**
 * Keeps each model response on disk, keyed by everything that shapes it, so a re-run of an unchanged case costs
 * nothing. A hit reports zero usage. Failed calls are not cached.
 */
export class CachedModel implements ModelClient {
  hits = 0;
  misses = 0;
  readonly #inner: ModelClient;
  readonly #dir: string;

  constructor(inner: ModelClient, dir: string) {
    this.#inner = inner;
    this.#dir = dir;
  }

  async complete(req: ModelRequest): Promise<ModelResponse> {
    const key = createHash('sha256').update(JSON.stringify([req.model, req.effort, req.system, req.user, req.schema, req.maxOutputTokens])).digest('hex');
    const file = join(this.#dir, `${key}.json`);
    try {
      const cached = JSON.parse(await readFile(file, 'utf8')) as { value: unknown };
      this.hits++;
      return { value: cached.value, usage: { ...NO_USAGE } };
    } catch {
      // not cached yet, or unreadable: ask the model
    }
    this.misses++;
    const res = await this.#inner.complete(req);
    await mkdir(this.#dir, { recursive: true });
    await writeFile(file, JSON.stringify({ value: res.value, usage: res.usage }));
    return res;
  }
}
