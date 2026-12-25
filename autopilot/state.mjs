// Crash-safe autopilot state: data/autopilot/state.json, written atomically.
import { readFileSync, openSync, writeSync, fsyncSync, closeSync, renameSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { getDataRoot } from '../path-resolver.mjs';

const defaultPath = () => join(getDataRoot(), 'data/autopilot/state.json');

// A corrupt file throws instead of resetting: a reset would forget 'submitting'
// jobs and let them be submitted twice.
export function loadState(path = defaultPath()) {
  if (!existsSync(path)) return { jobs: {}, submittedByDay: {} };
  const s = JSON.parse(readFileSync(path, 'utf8'));
  return { ...s, jobs: s.jobs ?? {}, submittedByDay: s.submittedByDay ?? {} }; // keep the orchestrator's extra keys
}

// tmp + fsync + rename: a crash or power loss leaves the old file or the new one, never a torn one.
export function writeFileAtomic(path, text) {
  const tmp = `${path}.tmp`;
  const fd = openSync(tmp, 'w');
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

export function saveState(state, path = defaultPath()) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileAtomic(path, `${JSON.stringify(state, null, 2)}\n`);
}
