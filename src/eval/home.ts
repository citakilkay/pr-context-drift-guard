import { homedir } from 'node:os';
import { join } from 'node:path';

/** Where an eval's data lives: never inside this repository. DRIFT_EVAL_HOME overrides ~/.drift-guard-eval. */
export function evalHome(name: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(env.DRIFT_EVAL_HOME ?? join(homedir(), '.drift-guard-eval'), name);
}
