// Crash-safe autopilot state: data/autopilot/state.json, written atomically.
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { getDataRoot } from '../path-resolver.mjs';

const defaultPath = () => join(getDataRoot(), 'data/autopilot/state.json');

// A corrupt file throws instead of resetting: a reset would forget 'submitting'
// jobs and let them be submitted twice.
export function loadState(path = defaultPath()) {
  if (!existsSync(path)) return { jobs: {}, submittedByDay: {} };
  const s = JSON.parse(readFileSync(path, 'utf8'));
  return { jobs: s.jobs ?? {}, submittedByDay: s.submittedByDay ?? {} };
}

export function saveState(state, path = defaultPath()) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(tmp, path);
}
