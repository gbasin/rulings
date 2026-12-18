// Optional repository configuration reader (<repoRoot>/rulings.config.json).
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const CONFIG_FILE = 'rulings.config.json';

/**
 * Load optional per-repository rulings configuration from `<repoRoot>/rulings.config.json`.
 * Returns `{}` when absent; throws a clear error when malformed.
 */
export function loadConfig(repoRoot) {
  if (!repoRoot) return {};
  const path = join(String(repoRoot), CONFIG_FILE);
  if (!existsSync(path)) return {};
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(`Invalid JSON in ${path}: ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid ${CONFIG_FILE} at ${path}: expected a JSON object`);
  }
  return parsed;
}
