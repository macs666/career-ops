// Install/uninstall the autopilot launchd schedule.
//   node autopilot/install.mjs [--print | --uninstall]
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getCodeRoot } from '../path-resolver.mjs';
import { isMainModule } from '../lib/is-main-module.mjs';

const LABEL = 'com.macs666.career-autopilot';
const TEMPLATE = join(dirname(fileURLToPath(import.meta.url)), 'launchd', `${LABEL}.plist`);
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function renderPlist({ node, repo, home }) {
  const path = [`${home}/.local/bin`, dirname(node), '/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/bin'].join(':');
  const vals = { __NODE__: node, __REPO__: repo, __PATH__: path };
  return readFileSync(TEMPLATE, 'utf8').replace(/__(NODE|REPO|PATH)__/g, (m) => esc(vals[m]));
}

function main() {
  const arg = process.argv[2];
  if (arg === '--help' || arg === '-h') return console.log('Usage: node autopilot/install.mjs [--print | --uninstall]');
  const repo = getCodeRoot(), home = homedir();
  const plist = join(home, 'Library/LaunchAgents', `${LABEL}.plist`);
  const target = `gui/${process.getuid()}`;
  const bootout = () => { try { execFileSync('launchctl', ['bootout', `${target}/${LABEL}`], { stdio: 'ignore' }); } catch { /* not loaded */ } };

  if (arg === '--print') return console.log(renderPlist({ node: process.execPath, repo, home }));
  if (arg === '--uninstall') { bootout(); rmSync(plist, { force: true }); return console.log(`removed ${plist}`); }
  if (arg) { console.error('Usage: node autopilot/install.mjs [--print | --uninstall]'); process.exit(2); }

  mkdirSync(join(repo, 'data/autopilot/logs'), { recursive: true });
  mkdirSync(dirname(plist), { recursive: true });
  writeFileSync(plist, renderPlist({ node: process.execPath, repo, home }));
  bootout();
  execFileSync('launchctl', ['bootstrap', target, plist], { stdio: 'inherit' });
  console.log(`installed ${plist}\nverify: launchctl print ${target}/${LABEL}`);
}

if (isMainModule(import.meta.url)) main();
