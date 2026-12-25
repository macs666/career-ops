import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyJob } from '../apply-job.mjs';
import { loadState, saveState } from '../state.mjs';

const GH = 'https://job-boards.greenhouse.io/acme/jobs/123';
const LEVER = 'https://jobs.lever.co/acme/abc-123';
const profile = { candidate: { form_first_name: 'Muhammed Azhar', email: 'a@example.com' } };
const job = (applyUrl = GH) => ({
  reportNum: '042', reportPath: '/tmp/r.md', company: 'Acme', role: 'Engineer', applyUrl, cvPdfPath: '/tmp/cv.pdf',
});
const field = (label, type = 'text', extra = {}) => ({ label, name: label, type, required: true, locator: {}, ...extra });

// Fake page: counts clicks on the submit locator.
function fakePage({ submitCount = 1, captcha = 0, onClick } = {}) {
  const page = { clicks: 0, closed: false };
  const submit = { count: async () => submitCount, click: async () => { page.clicks++; onClick?.(); } };
  page.goto = async () => {};
  page.close = async () => { page.closed = true; };
  page.waitForTimeout = async () => {};
  page.url = () => GH;
  page.getByRole = () => submit;
  page.locator = (sel) => (sel.includes('recaptcha')
    ? { count: async () => captcha }
    : { or: () => submit, count: async () => submitCount, click: submit.click });
  return page;
}

function deps(page, fields, over = {}) {
  const calls = { saveState: [], setStatus: [], fill: 0, saveBank: 0, written: null };
  const d = {
    dryRun: false,
    browser: { newPage: async () => { calls.newPage = (calls.newPage ?? 0) + 1; return page; } },
    state: { jobs: {}, submittedByDay: {} },
    bank: { entries: [] },
    profile,
    classify: async () => null,
    draft: async () => null,
    readFields: async () => fields,
    fillFields: async () => { calls.fill++; return { skipped: [] }; },
    detectSuccess: async () => true,
    saveState: (s) => calls.saveState.push(structuredClone(s)),
    saveBank: () => { calls.saveBank++; },
    setStatus: (...a) => calls.setStatus.push(a),
    readReport: () => '# Report\n',
    writeReport: (_p, text) => { calls.written = text; },
    now: () => new Date(2026, 11, 25, 9, 0, 0),
    ...over,
  };
  return { d, calls };
}

test('dry-run never clicks submit', async () => {
  const page = fakePage();
  const { d, calls } = deps(page, [field('First Name')], { dryRun: true });
  const r = await applyJob(job(), d);
  assert.equal(r.outcome, 'dry-run');
  assert.equal(page.clicks, 0);
  assert.equal(calls.setStatus.length, 0);
  assert.notEqual(d.state.jobs['042']?.status, 'submitting');
});

test('job already submitting yields verify and never opens or clicks', async () => {
  const page = fakePage();
  const { d, calls } = deps(page, [field('First Name')]);
  d.state.jobs['042'] = { status: 'submitting', updated: 'x' };
  const r = await applyJob(job(), d);
  assert.equal(r.outcome, 'verify');
  assert.equal(r.morningRows.length, 1);
  assert.equal(r.morningRows[0].type, 'verify by hand');
  assert.equal(page.clicks, 0);
  assert.equal(calls.newPage, undefined);
});

test('job already applied is never resubmitted', async () => {
  const page = fakePage();
  const { d } = deps(page, [field('First Name')]);
  d.state.jobs['042'] = { status: 'applied', updated: 'x' };
  const r = await applyJob(job(), d);
  assert.equal(r.outcome, 'applied');
  assert.equal(page.clicks, 0);
});

test('one unresolved required field yields held plus exactly one question row', async () => {
  const page = fakePage();
  const { d } = deps(page, [field('First Name'), field('Why Acme?', 'text'), field('Nickname', 'text', { required: false })]);
  const r = await applyJob(job(), d);
  assert.equal(r.outcome, 'held');
  assert.equal(r.morningRows.length, 1);
  const row = r.morningRows[0];
  assert.equal(row.type, 'question');
  assert.equal(row.question, 'Why Acme?');
  assert.equal(row.company, 'Acme');
  assert.equal(row.state, 'open');
  assert.match(row.row_id, /^042:question:[0-9a-f]{8}$/);
  assert.equal(page.clicks, 0);
  assert.deepEqual(d.state.jobs['042'].unresolved, ['Why Acme?']);
  assert.equal(d.state.jobs['042'].status, 'held');
});

test('row ids are deterministic across runs', async () => {
  const a = await applyJob(job(), deps(fakePage(), [field('Why Acme?')]).d);
  const b = await applyJob(job(), deps(fakePage(), [field('Why Acme?')]).d);
  assert.equal(a.morningRows[0].row_id, b.morningRows[0].row_id);
});

test('a Lever job fills but never clicks submit; skipped radios listed in finish row', async () => {
  const page = fakePage();
  const radio = field('Are you okay?', 'radio', { options: ['Yes', 'No'] });
  const bank = { entries: [{ id: 'ok', canonical_question: 'are you okay', aliases: [], answer: 'Yes', kind: 'fact' }] };
  const { d, calls } = deps(page, [field('First Name'), radio], {
    bank,
    fillFields: async (_p, resolved) => { calls.fill++; return { skipped: resolved.filter((x) => x.field.type === 'radio') }; },
  });
  const r = await applyJob(job(LEVER), d);
  assert.equal(r.outcome, 'finish');
  assert.equal(page.clicks, 0);
  assert.equal(calls.fill, 1);
  assert.equal(r.morningRows[0].type, 'finish & submit');
  assert.match(r.morningRows[0].question, /Are you okay\? → Yes/);
  assert.equal(d.state.jobs['042'].status, 'finish');
  assert.equal(d.state.jobs['042'].answers['First Name'], 'Muhammed Azhar');
});

test('greenhouse success: submitting saved before click, then set-status, report, applied, counter', async () => {
  let savedAtClick;
  const page = fakePage({ onClick: () => { savedAtClick = calls.saveState.at(-1); } });
  const { d, calls } = deps(page, [field('First Name')]);
  const r = await applyJob(job(), d);
  assert.equal(r.outcome, 'applied');
  assert.equal(page.clicks, 1);
  assert.equal(savedAtClick.jobs['042'].status, 'submitting');
  assert.deepEqual(calls.setStatus, [['042', 'autopilot 2026-12-25']]);
  assert.match(calls.written, /## Application Answers/);
  assert.match(calls.written, /\*\*State:\*\* submitted/);
  assert.equal(d.state.jobs['042'].status, 'applied');
  assert.equal(d.state.submittedByDay['2026-12-25'], 1);
  assert.equal(calls.saveState.at(-1).jobs['042'].status, 'applied');
  assert.ok(page.closed);
});

test('success not detected yields verify and stays submitting', async () => {
  const page = fakePage();
  const { d, calls } = deps(page, [field('First Name')], { detectSuccess: async () => false });
  const r = await applyJob(job(), d);
  assert.equal(r.outcome, 'verify');
  assert.equal(page.clicks, 1);
  assert.equal(r.morningRows[0].type, 'verify by hand');
  assert.equal(d.state.jobs['042'].status, 'submitting');
  assert.equal(calls.setStatus.length, 0);
});

test('zero or several submit buttons: verify, never click', async () => {
  for (const submitCount of [0, 2]) {
    const page = fakePage({ submitCount });
    const r = await applyJob(job(), deps(page, [field('First Name')]).d);
    assert.equal(r.outcome, 'verify');
    assert.equal(page.clicks, 0);
  }
});

test('reCAPTCHA on greenhouse: finish, no click', async () => {
  const page = fakePage({ captcha: 1 });
  const r = await applyJob(job(), deps(page, [field('First Name')]).d);
  assert.equal(r.outcome, 'finish');
  assert.equal(page.clicks, 0);
});

test('required field skipped by fill holds a greenhouse job', async () => {
  const page = fakePage();
  const { d } = deps(page, [field('First Name')], { fillFields: async (_p, resolved) => ({ skipped: resolved }) });
  const r = await applyJob(job(), d);
  assert.equal(r.outcome, 'held');
  assert.equal(page.clicks, 0);
});

test('classified alias saves the bank before submit', async () => {
  const bank = { entries: [{ id: 'yrs', canonical_question: 'years of experience', aliases: [], answer: '8', kind: 'fact' }] };
  let bankSavedAtClick = false;
  const page = fakePage({ onClick: () => { bankSavedAtClick = calls.saveBank === 1; } });
  const { d, calls } = deps(page, [field('How many years have you worked?')], {
    bank, classify: async () => ({ id: 'yrs', confidence: 0.95 }),
  });
  await applyJob(job(), d);
  assert.ok(bankSavedAtClick);
});

test('agent route returns an approve row without opening a page', async () => {
  const { d, calls } = deps(fakePage(), []);
  const r = await applyJob(job('https://acme.workday.com/jobs/1'), d);
  assert.equal(r.outcome, 'agent');
  assert.equal(r.morningRows[0].type, 'approve agent apply');
  assert.equal(calls.newPage, undefined);
});

test('state round-trips atomically and creates the directory', () => {
  const p = join(mkdtempSync(join(tmpdir(), 'ap-state-')), 'data/autopilot/state.json');
  assert.deepEqual(loadState(p), { jobs: {}, submittedByDay: {} });
  saveState({ jobs: { 1: { status: 'held', updated: 'x' } }, submittedByDay: {} }, p);
  assert.equal(loadState(p).jobs[1].status, 'held');
  assert.ok(!existsSync(`${p}.tmp`));
  writeFileSync(p, '{broken');
  assert.throws(() => loadState(p));
  assert.ok(readFileSync(p, 'utf8'));
});
