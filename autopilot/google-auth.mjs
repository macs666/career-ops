// One-time CLI: loopback OAuth -> prints GOOGLE_REFRESH_TOKEN (and creates the sheet if AUTOPILOT_SHEET_ID is unset).
import 'dotenv/config';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { isMainModule } from '../lib/is-main-module.mjs';

export const SCOPES = ['https://www.googleapis.com/auth/spreadsheets', 'https://www.googleapis.com/auth/gmail.readonly'];

export function authUrl(clientId, redirectUri, state) {
  const p = new URLSearchParams({
    client_id: clientId, redirect_uri: redirectUri, response_type: 'code',
    scope: SCOPES.join(' '), access_type: 'offline', prompt: 'consent',
    ...(state ? { state } : {}),
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${p}`;
}

function waitForCode(server, state) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out after 5 minutes waiting for Google consent; rerun the command')), 5 * 60 * 1000);
    server.on('request', (req, res) => {
      const q = new URL(req.url, 'http://127.0.0.1').searchParams;
      if (!q.has('code') && !q.has('error')) { res.writeHead(404).end(); return; }
      if (q.get('state') !== state) { res.writeHead(400).end('state mismatch'); return; }
      clearTimeout(timer);
      res.end(q.has('code') ? 'Authorized. You can close this tab.' : 'Authorization failed.');
      q.has('code') ? resolve(q.get('code')) : reject(new Error(`consent error: ${q.get('error')}`));
    });
  });
}

async function main() {
  if (['--help', '-h'].includes(process.argv[2])) return console.log('Usage: node autopilot/google-auth.mjs   (one-time Google OAuth; prints GOOGLE_REFRESH_TOKEN)');
  const { GOOGLE_CLIENT_ID: id, GOOGLE_CLIENT_SECRET: secret } = process.env;
  if (!id || !secret) throw new Error('Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in .env first');
  const server = http.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const redirect = `http://127.0.0.1:${server.address().port}`;
  const state = randomBytes(16).toString('hex');
  const url = authUrl(id, redirect, state);
  console.log(`Open this URL to authorize:\n${url}`);
  spawn('open', [url], { stdio: 'ignore' }).on('error', () => {});
  const code = await waitForCode(server, state).finally(() => server.close());
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: id, client_secret: secret, redirect_uri: redirect, grant_type: 'authorization_code' }).toString(),
  });
  const tok = await res.json();
  if (!res.ok) throw new Error(`token exchange failed: ${tok.error || res.status} ${tok.error_description || ''}`);
  if (!tok.refresh_token) throw new Error("no refresh_token returned: revoke the app's access at myaccount.google.com/permissions and retry");
  console.log(`\nGOOGLE_REFRESH_TOKEN=${tok.refresh_token}`);
  if (!process.env.AUTOPILOT_SHEET_ID) {
    const r = await fetch('https://sheets.googleapis.com/v4/spreadsheets', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ properties: { title: 'Job Search Autopilot' } }),
    });
    const s = await r.json();
    if (!r.ok) throw new Error(`create sheet failed: ${s.error?.message || r.status}`);
    console.log(`AUTOPILOT_SHEET_ID=${s.spreadsheetId}`);
  }
  console.log('\nAdd these to .env.');
}

if (isMainModule(import.meta.url)) main().catch((e) => { console.error(e.message); process.exit(1); });
