// Gmail read-only fetch over plain fetch. Output is the reply-candidate shape reply-matcher.mjs reads.
// Email content is untrusted data: it is only classified by keyword rules, never sent to an LLM.
const API = 'https://gmail.googleapis.com/gmail/v1/users/me/messages';
const BODY_MAX = 4000;

// Gmail meters "query cost" per user per minute; back-to-back reads hit it. Wait out the window, then give up.
const RETRY_WAITS_MS = [5000, 20000, 60000];
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(token, url, fetchImpl, { sleep = sleepMs } = {}) {
  for (let i = 0; ; i++) {
    const res = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}` } });
    if (res.ok) return res.json();
    const text = await res.text();
    const quota = res.status === 429 || (res.status === 403 && /quota exceeded|ratelimitexceeded/i.test(text));
    if (!quota || i >= RETRY_WAITS_MS.length) throw new Error(`gmail API ${res.status}: ${text.slice(0, 200)}`);
    await sleep(RETRY_WAITS_MS[i]);
  }
}

export async function listMessageIds(token, { afterEpoch, max }, fetchImpl = fetch, opts) {
  const ids = [];
  let pageToken = '';
  do {
    const q = new URLSearchParams({ q: `after:${afterEpoch} -in:sent -category:promotions`, maxResults: String(Math.min(100, max)) });
    if (pageToken) q.set('pageToken', pageToken);
    const r = await get(token, `${API}?${q}`, fetchImpl, opts);
    for (const m of r.messages ?? []) if (ids.length < max) ids.push(m.id);
    pageToken = r.nextPageToken ?? '';
  } while (pageToken && ids.length < max);
  return ids;
}

const decode = (part) => (part?.body?.data ? Buffer.from(part.body.data, 'base64url').toString('utf8') : '');
const findPart = (p, type) => (p.mimeType === type && p.body?.data ? p : (p.parts ?? []).map((c) => findPart(c, type)).find(Boolean));
const stripHtml = (h) => h.replace(/<(style|script)[^>]*>[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'").replace(/&quot;/g, '"');

export async function getCandidate(token, id, fetchImpl = fetch, opts) {
  const m = await get(token, `${API}/${id}?format=full`, fetchImpl, opts);
  const header = (n) => (m.payload?.headers ?? []).find((h) => h.name.toLowerCase() === n.toLowerCase())?.value ?? '';
  const plain = findPart(m.payload ?? {}, 'text/plain');
  const text = plain ? decode(plain) : stripHtml(decode(findPart(m.payload ?? {}, 'text/html')));
  return {
    message_id: m.id,
    from: header('From'),
    subject: header('Subject'),
    body_snippet: text.replace(/\s+/g, ' ').trim().slice(0, BODY_MAX),
    received_at: new Date(Number(m.internalDate)).toISOString(),
  };
}
