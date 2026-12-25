import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderPlist } from '../../autopilot/install.mjs';

const args = { node: '/opt/n/bin/node', repo: '/r/career-ops', home: '/Users/x' };

test('renders placeholders, schedule and PATH', () => {
  const p = renderPlist(args);
  assert.ok(!p.includes('__'));
  assert.match(p, /<string>\/opt\/n\/bin\/node<\/string>/);
  assert.match(p, /<string>\/r\/career-ops\/autopilot\/run\.mjs<\/string>/);
  assert.match(p, /<integer>2<\/integer><key>Minute<\/key><integer>0<\/integer>/);
  assert.match(p, /<integer>14<\/integer><key>Minute<\/key><integer>0<\/integer>/);
  assert.match(p, /\/Users\/x\/\.local\/bin:\/opt\/n\/bin:/);
  assert.match(p, /\/r\/career-ops\/data\/autopilot\/logs\/launchd\.log/);
});

test('passes plutil -lint', { skip: process.platform !== 'darwin' }, () => {
  const f = join(mkdtempSync(join(tmpdir(), 'plist-')), 'a.plist');
  writeFileSync(f, renderPlist(args));
  execFileSync('plutil', ['-lint', f]);
});
