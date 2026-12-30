// Google Sheets sync over plain fetch (no googleapis). Tabs: Applications, Morning, Replies.
export class SheetsAuthError extends Error {
  constructor(msg) { super(msg); this.name = 'SheetsAuthError'; }
}

export const APPLICATIONS_HEADERS = ['#', 'Company', 'Role', 'Score', 'Status', 'Applied', 'ATS', 'URL', 'Report', 'Last update', 'Notes'];
export const MORNING_HEADERS = ['Row ID', 'Type', 'Company', 'Role', 'Question', 'Suggested answer', 'Your answer', 'Go', 'State'];
export const REPLIES_HEADERS = ['Message ID', 'Date', 'Company', 'Role', 'Classification', 'Subject', 'Suggested status', 'Action', 'Go', 'State'];
const REPLY_KEYS = ['message_id', 'date', 'company', 'role', 'classification', 'subject', 'suggested', 'action', 'go', 'state'];
const MORNING_KEYS = ['row_id', 'type', 'company', 'role', 'question', 'suggested', 'your_answer', 'go', 'state'];
const APP_KEYS = ['num', 'company', 'role', 'score', 'status', 'applied', 'ats', 'url', 'report', 'lastUpdate', 'notes'];

const API = 'https://sheets.googleapis.com/v4/spreadsheets';
const enc = (s) => encodeURIComponent(s).replace(/%3A/g, ':'); // colon is legal in a path segment

export async function getAccessToken(env, fetchImpl = fetch) {
  const res = await fetchImpl('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: env.GOOGLE_REFRESH_TOKEN,
      grant_type: 'refresh_token',
    }).toString(),
  });
  if (res.status === 400 || res.status === 401) throw new SheetsAuthError(`token refresh failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  if (!res.ok) throw new Error(`token refresh failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  return (await res.json()).access_token;
}

async function call(token, fetchImpl, url, method, body) {
  const res = await fetchImpl(url, {
    ...(method ? { method } : {}),
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (res.ok) return res.json();
  const full = await res.text();
  const text = full.slice(0, 200);
  const rate = /rateLimitExceeded|userRateLimitExceeded|quotaExceeded/.test(full);
  if (res.status === 401 || (res.status === 403 && !rate)) throw new SheetsAuthError(`sheets API ${res.status}: ${text}`);
  throw new Error(`sheets API ${res.status}: ${text}`);
}

const getRange = (id, token, f, range) => call(token, f, `${API}/${id}/values/${enc(range)}`).then((r) => r.values || []);
const batchWrite = (id, token, f, data) => call(token, f, `${API}/${id}/values:batchUpdate`, 'POST', { valueInputOption: 'RAW', data });

export async function ensureTabs(sheetId, token, fetchImpl = fetch) {
  const meta = await call(token, fetchImpl, `${API}/${sheetId}?fields=sheets.properties.title`);
  const have = new Set((meta.sheets || []).map((s) => s.properties.title));
  const tabs = { Applications: APPLICATIONS_HEADERS, Morning: MORNING_HEADERS, Replies: REPLIES_HEADERS };
  const missing = Object.keys(tabs).filter((t) => !have.has(t));
  if (!missing.length) return;
  await call(token, fetchImpl, `${API}/${sheetId}:batchUpdate`, 'POST', { requests: missing.map((title) => ({ addSheet: { properties: { title } } })) });
  await batchWrite(sheetId, token, fetchImpl, missing.map((t) => ({ range: `${t}!A1`, values: [tabs[t]] })));
}

// A failed write after the clear leaves the tab empty until the next successful sync; acceptable for a one-way mirror.
export async function syncApplications(sheetId, token, trackerRows, fetchImpl = fetch) {
  await call(token, fetchImpl, `${API}/${sheetId}/values/${enc('Applications!A2:K')}:clear`, 'POST', {});
  if (!trackerRows.length) return;
  await batchWrite(sheetId, token, fetchImpl, [{ range: 'Applications!A2', values: trackerRows.map((r) => APP_KEYS.map((k) => r[k] ?? '')) }]);
}

export async function readMorning(sheetId, token, fetchImpl = fetch) {
  const rows = await getRange(sheetId, token, fetchImpl, 'Morning!A2:I');
  return rows.map((r) => Object.fromEntries(MORNING_KEYS.map((k, i) => [k, r[i] ?? ''])));
}

const rowIds = async (sheetId, token, f) => (await getRange(sheetId, token, f, 'Morning!A2:A')).map((r) => r[0]);

export async function upsertMorning(sheetId, token, rows, fetchImpl = fetch) {
  const byId = new Map();
  for (const row of rows) {
    if (!row.row_id) throw new Error('upsertMorning: row without row_id');
    byId.set(row.row_id, row); // last wins
  }
  const ids = await rowIds(sheetId, token, fetchImpl);
  const updates = [], appends = [];
  for (const row of byId.values()) {
    const values = MORNING_KEYS.map((k) => row[k] ?? '');
    const i = ids.indexOf(row.row_id);
    // Existing rows: only the 6 agent-owned columns A:F; G:I (your_answer, go, state) belong to the user,
    // except `reopen: true`, which sets State (I) back to open for a question raised again. G/H never.
    if (i >= 0) {
      updates.push({ range: `Morning!A${i + 2}:F${i + 2}`, values: [values.slice(0, 6)] });
      if (row.reopen) updates.push({ range: `Morning!I${i + 2}`, values: [['open']] });
    } else appends.push(values);
  }
  if (updates.length) await batchWrite(sheetId, token, fetchImpl, updates);
  if (appends.length) await call(token, fetchImpl, `${API}/${sheetId}/values/${enc('Morning!A1')}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, 'POST', { values: appends });
}

export async function markMorningDone(sheetId, token, rowIdList, fetchImpl = fetch, value = 'done') {
  const ids = await rowIds(sheetId, token, fetchImpl);
  const data = rowIdList.map((id) => ids.indexOf(id)).filter((i) => i >= 0).map((i) => ({ range: `Morning!I${i + 2}`, values: [[value]] }));
  if (data.length) await batchWrite(sheetId, token, fetchImpl, data);
}

// Replies: the bot owns every column but I (Go). Classification carries "<Type> (#<num>, was <Status>)".
export async function readReplies(sheetId, token, fetchImpl = fetch) {
  const rows = await getRange(sheetId, token, fetchImpl, 'Replies!A2:J');
  return rows.map((r) => {
    const row = Object.fromEntries(REPLY_KEYS.map((k, i) => [k, r[i] ?? '']));
    const m = row.classification.match(/\(#(\d+), was ([^)]+)\)/);
    return { ...row, num: m ? Number(m[1]) : null, from_status: m ? m[2] : '' };
  });
}

// Header rewrite every time: the live tab was created with Build 1's reserved 6-column header.
export async function appendReplies(sheetId, token, rows, fetchImpl = fetch) {
  if (!rows.length) return;
  await batchWrite(sheetId, token, fetchImpl, [{ range: 'Replies!A1:J1', values: [REPLIES_HEADERS] }]);
  const values = rows.map((r) => REPLY_KEYS.map((k) => (k === 'go' ? '' : String(r[k] ?? ''))));
  await call(token, fetchImpl, `${API}/${sheetId}/values/${enc('Replies!A1')}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, 'POST', { values });
}

export async function markReplies(sheetId, token, idList, value, fetchImpl = fetch) {
  const ids = (await getRange(sheetId, token, fetchImpl, 'Replies!A2:A')).map((r) => r[0]);
  const data = idList.map((id) => ids.indexOf(id)).filter((i) => i >= 0).map((i) => ({ range: `Replies!J${i + 2}`, values: [[value]] }));
  if (data.length) await batchWrite(sheetId, token, fetchImpl, data);
}
