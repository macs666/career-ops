import test from 'node:test';
import assert from 'node:assert/strict';
import { listMessageIds, getCandidate } from '../../autopilot/gmail.mjs';

const b64 = (s) => Buffer.from(s).toString('base64url');
const resp = (status, body) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });

test('listMessageIds sends after: query and stops at max across pages', async () => {
  const urls = [];
  const f = async (url) => {
    urls.push(url);
    return url.includes('pageToken=p2')
      ? resp(200, { messages: [{ id: 'c' }, { id: 'd' }] })
      : resp(200, { messages: [{ id: 'a' }, { id: 'b' }], nextPageToken: 'p2' });
  };
  assert.deepEqual(await listMessageIds('t', { afterEpoch: 1700000000, max: 3 }, f), ['a', 'b', 'c']);
  assert.match(decodeURIComponent(urls[0].replace(/\+/g, ' ')), /q=after:1700000000 -in:sent -category:promotions/);
  assert.equal(urls.length, 2);
});

const msg = (payload, internalDate = '1767052800000') => resp(200, {
  id: 'm1', internalDate,
  payload: { headers: [{ name: 'From', value: 'Acme <jobs@acme.com>' }, { name: 'Subject', value: 'Your application' }], ...payload },
});

test('getCandidate decodes text/plain inside multipart/alternative', async () => {
  const f = async () => msg({ mimeType: 'multipart/alternative', parts: [
    { mimeType: 'text/plain', body: { data: b64('Hello plain') } },
    { mimeType: 'text/html', body: { data: b64('<p>Hello html</p>') } },
  ] });
  const c = await getCandidate('t', 'm1', f);
  assert.deepEqual(c, { message_id: 'm1', from: 'Acme <jobs@acme.com>', subject: 'Your application', body_snippet: 'Hello plain', received_at: new Date(1767052800000).toISOString() });
});

test('getCandidate strips html when there is no plain part', async () => {
  const f = async () => msg({ mimeType: 'text/html', body: { data: b64('<style>p{color:red}</style><p>Hi&nbsp;there</p>\n<div>Thanks</div>') } });
  assert.equal((await getCandidate('t', 'm1', f)).body_snippet, 'Hi there Thanks');
});

test('getCandidate caps body at 4000 chars', async () => {
  const f = async () => msg({ mimeType: 'text/plain', body: { data: b64('x'.repeat(5000)) } });
  assert.equal((await getCandidate('t', 'm1', f)).body_snippet.length, 4000);
});

test('Gmail API error rejects with status', async () => {
  const f = async () => resp(403, { error: { message: 'insufficientPermissions' } });
  await assert.rejects(listMessageIds('t', { afterEpoch: 1, max: 5 }, f), /gmail API 403/);
});

test('a quota 403 or 429 is retried after a wait, then succeeds', async () => {
  let n = 0;
  const waits = [];
  const f = async () => (++n === 1 ? resp(403, { error: { message: 'Quota exceeded for quota metric' } }) : n === 2 ? resp(429, { error: { message: 'rateLimitExceeded' } }) : resp(200, { messages: [{ id: 'a' }] }));
  assert.deepEqual(await listMessageIds('t', { afterEpoch: 1, max: 5 }, f, { sleep: async (ms) => waits.push(ms) }), ['a']);
  assert.equal(waits.length, 2);
});

test('quota errors give up after the last wait', async () => {
  const f = async () => resp(429, { error: { message: 'rateLimitExceeded' } });
  await assert.rejects(getCandidate('t', 'm', f, { sleep: async () => {} }), /gmail API 429/);
});
