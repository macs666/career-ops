import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getAccessToken, SheetsAuthError, readMorning, upsertMorning, ensureTabs,
  syncApplications, markMorningDone, MORNING_HEADERS, REPLIES_HEADERS, readReplies, appendReplies, markReplies,
} from '../../autopilot/sheets.mjs';
import { authUrl } from '../../autopilot/google-auth.mjs';

const resp = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });
// routes: array of [predicate(url, init), response]; records calls
function fake(routes) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url: String(url), init, body: init.body && init.body[0] === '{' ? JSON.parse(init.body) : undefined });
    const r = routes.find(([p]) => p(String(url), init));
    if (!r) throw new Error('unrouted ' + url);
    return r[1];
  };
  fn.calls = calls;
  return fn;
}
const has = (s) => (u) => u.includes(s);

test('getAccessToken returns token', async () => {
  const f = fake([[has('oauth2.googleapis.com/token'), resp(200, { access_token: 'tok' })]]);
  const t = await getAccessToken({ GOOGLE_CLIENT_ID: 'i', GOOGLE_CLIENT_SECRET: 's', GOOGLE_REFRESH_TOKEN: 'r' }, f);
  assert.equal(t, 'tok');
  assert.match(f.calls[0].init.body, /grant_type=refresh_token/);
});

test('invalid_grant throws SheetsAuthError', async () => {
  const f = fake([[has('token'), resp(400, { error: 'invalid_grant' })]]);
  await assert.rejects(getAccessToken({ GOOGLE_CLIENT_ID: 'i', GOOGLE_CLIENT_SECRET: 's', GOOGLE_REFRESH_TOKEN: 'r' }, f), SheetsAuthError);
});

test('API 403 throws SheetsAuthError, 500 plain Error', async () => {
  await assert.rejects(readMorning('S', 't', fake([[has('values'), resp(403, {})]])), SheetsAuthError);
  await assert.rejects(readMorning('S', 't', fake([[has('values'), resp(500, { e: 1 })]])), (e) => !(e instanceof SheetsAuthError) && /500/.test(e.message));
});

test('readMorning maps columns', async () => {
  const f = fake([[has('Morning!A2'), resp(200, { values: [['r1', 'question', 'Acme', 'Dev', 'Q?', 'sug', 'ans', 'y', 'open'], ['r2', 'verify by hand']] })]]);
  const rows = await readMorning('S', 't', f);
  assert.deepEqual(rows[0], { row_id: 'r1', type: 'question', company: 'Acme', role: 'Dev', question: 'Q?', suggested: 'sug', your_answer: 'ans', go: 'y', state: 'open' });
  assert.equal(rows[1].company, '');
});

test('upsertMorning updates by row_id and appends new', async () => {
  const f = fake([
    [(u, i) => u.includes('Morning!A2:A') && !i.method, resp(200, { values: [['a'], ['b']] })],
    [has('values:batchUpdate'), resp(200, {})],
    [has(':append'), resp(200, {})],
  ]);
  const mk = (row_id, q) => ({ row_id, type: 'question', company: 'C', role: 'R', question: q, suggested: '', your_answer: '', go: '', state: 'open' });
  await upsertMorning('S', 't', [mk('b', 'new b'), mk('z', 'new z')], f);
  const upd = f.calls.find((c) => c.url.includes('values:batchUpdate')).body;
  assert.equal(upd.data.length, 1);
  assert.equal(upd.data[0].range, 'Morning!A3:F3');
  assert.equal(upd.data[0].values[0].length, 6);
  assert.equal(upd.data[0].values[0][4], 'new b');
  assert.ok(upd.data.every((d) => !/[G-I]\d/.test(d.range)));
  const app = f.calls.find((c) => c.url.includes(':append')).body;
  assert.equal(app.values.length, 1);
  assert.equal(app.values[0][0], 'z');
});

test('markMorningDone sets state of matching rows', async () => {
  const f = fake([
    [(u, i) => u.includes('Morning!A2:A') && !i.method, resp(200, { values: [['a'], ['b']] })],
    [has('values:batchUpdate'), resp(200, {})],
  ]);
  await markMorningDone('S', 't', ['b'], f);
  const d = f.calls.find((c) => c.url.includes('values:batchUpdate')).body.data;
  assert.deepEqual(d, [{ range: 'Morning!I3', values: [['done']] }]);
});

test('syncApplications clears then writes', async () => {
  const f = fake([[has(':clear'), resp(200, {})], [has('values:batchUpdate'), resp(200, {})]]);
  await syncApplications('S', 't', [{ num: 1, company: 'A', role: 'R', score: '4.2/5', status: 'Applied', applied: '2026-01-01', ats: 'gh', url: 'u', report: 'r', lastUpdate: 'x', notes: 'n' }], f);
  assert.match(f.calls[0].url, /Applications!A2:K:clear/);
  assert.deepEqual(f.calls[1].body.data[0].values[0], [1, 'A', 'R', '4.2/5', 'Applied', '2026-01-01', 'gh', 'u', 'r', 'x', 'n']);
});

test('ensureTabs adds only missing tabs with headers', async () => {
  const f = fake([
    [(u, i) => u.includes('?fields=') && !i.method, resp(200, { sheets: [{ properties: { title: 'Applications' } }] })],
    [(u) => u.endsWith(':batchUpdate'), resp(200, {})],
    [has('values:batchUpdate'), resp(200, {})],
  ]);
  await ensureTabs('S', 't', f);
  const add = f.calls.find((c) => c.url.endsWith(':batchUpdate')).body.requests.map((r) => r.addSheet.properties.title);
  assert.deepEqual(add, ['Morning', 'Replies']);
  const hdr = f.calls.find((c) => c.url.includes('values:batchUpdate')).body.data;
  assert.deepEqual(hdr.find((d) => d.range.startsWith('Morning')).values[0], MORNING_HEADERS);
});

test('authUrl has scopes and offline consent', () => {
  const u = new URL(authUrl('cid', 'http://127.0.0.1:1234'));
  assert.equal(u.searchParams.get('access_type'), 'offline');
  assert.equal(u.searchParams.get('prompt'), 'consent');
  assert.match(u.searchParams.get('scope'), /spreadsheets.*gmail\.readonly/);
  assert.equal(u.searchParams.get('redirect_uri'), 'http://127.0.0.1:1234');
});

test('upsertMorning throws on missing row_id and dedupes (last wins)', async () => {
  const mk = (row_id, q) => ({ row_id, question: q });
  await assert.rejects(upsertMorning('S', 't', [mk(undefined, 'x')], fake([])), /row_id/);
  const f = fake([
    [(u, i) => u.includes('Morning!A2:A') && !i.method, resp(200, { values: [['a']] })],
    [has('values:batchUpdate'), resp(200, {})],
  ]);
  await upsertMorning('S', 't', [mk('a', 'one'), mk('a', 'two')], f);
  const d = f.calls.find((c) => c.url.includes('values:batchUpdate')).body.data;
  assert.equal(d.length, 1);
  assert.equal(d[0].values[0][4], 'two');
});

test('403 rate/quota is a plain Error, other 403 is SheetsAuthError', async () => {
  const quota = fake([[has('values'), resp(403, { error: { errors: [{ reason: 'rateLimitExceeded' }] } })]]);
  await assert.rejects(readMorning('S', 't', quota), (e) => !(e instanceof SheetsAuthError) && /403/.test(e.message));
});

test('quota 403 with a long message before reason is still a plain Error', async () => {
  const body = { error: { message: 'x'.repeat(400), errors: [{ reason: 'rateLimitExceeded' }] } };
  await assert.rejects(readMorning('S', 't', fake([[has('values'), resp(403, body)]])), (e) => !(e instanceof SheetsAuthError) && /403/.test(e.message));
});

test('I1: upsertMorning reopen sets only column I back to open, never G/H', async () => {
  const f = fake([
    [(u, i) => u.includes('Morning!A2:A') && !i.method, resp(200, { values: [['a'], ['b']] })],
    [has('values:batchUpdate'), resp(200, {})],
  ]);
  const mk = (row_id, extra = {}) => ({ row_id, type: 'question', company: 'C', role: 'R', question: 'q', suggested: '', your_answer: 'x', go: 'go', state: 'open', ...extra });
  await upsertMorning('S', 't', [mk('a'), mk('b', { reopen: true })], f);
  const ranges = f.calls.find((c) => c.url.includes('values:batchUpdate')).body.data.map((d) => [d.range, d.values[0]]);
  assert.deepEqual(ranges.map(([r]) => r), ['Morning!A2:F2', 'Morning!A3:F3', 'Morning!I3']);
  assert.deepEqual(ranges[2][1], ['open']);
  assert.ok(ranges.every(([r]) => !/[GH]\d/.test(r)));
});

const reply = (over = {}) => ({ message_id: 'm1', date: '2026-12-30', company: 'Acme', role: 'Dev', classification: 'Offer (#1, was Applied)', subject: 'Offer', suggested: 'Offer', action: 'Check the offer', go: 'go', state: 'open', ...over });

test('appendReplies writes the 10 headers, then appends rows with Go left empty', async () => {
  const f = fake([[has('values:batchUpdate'), resp(200, {})], [has(':append'), resp(200, {})]]);
  await appendReplies('S', 't', [reply()], f);
  const hdr = f.calls.find((c) => c.url.includes('values:batchUpdate')).body;
  assert.deepEqual(hdr.data, [{ range: 'Replies!A1:J1', values: [REPLIES_HEADERS] }]);
  assert.equal(REPLIES_HEADERS.length, 10);
  const app = f.calls.find((c) => c.url.includes(':append'));
  assert.match(app.url, /valueInputOption=RAW/);
  assert.deepEqual(app.body.values, [['m1', '2026-12-30', 'Acme', 'Dev', 'Offer (#1, was Applied)', 'Offer', 'Offer', 'Check the offer', '', 'open']]);
});

test('readReplies maps columns and parses num and from_status from Classification', async () => {
  const f = fake([[has('Replies!A2'), resp(200, { values: [['m1', '2026-12-30', 'Acme', 'Dev', 'Offer (#1, was Applied)', 'Offer', 'Offer', 'Check the offer', 'go', 'open'], ['m2', '', '', '', 'LinkedIn message']] })]]);
  const rows = await readReplies('S', 't', f);
  assert.deepEqual(rows[0], { ...reply(), num: 1, from_status: 'Applied' });
  assert.equal(rows[1].num, null);
  assert.equal(rows[1].from_status, '');
});

test('markReplies writes only column J of matching rows', async () => {
  const f = fake([[(u, i) => u.includes('Replies!A2:A') && !i.method, resp(200, { values: [['m1'], ['m2']] })], [has('values:batchUpdate'), resp(200, {})]]);
  await markReplies('S', 't', ['m2', 'zz'], 'done', f);
  assert.deepEqual(f.calls.find((c) => c.url.includes('values:batchUpdate')).body.data, [{ range: 'Replies!J3', values: [['done']] }]);
});
