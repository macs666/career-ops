import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { chromium } from 'playwright';
import { freshLaunchOptions } from '../../apply-scope.mjs';
import { toolRequired } from '../required-tools.mjs';

const canLaunch = await chromium.launch(freshLaunchOptions({ headless: true })).then((b) => b.close().then(() => true), () => false);
const skip = !toolRequired('browser') && !canLaunch && 'Chromium is not installed';
import { applyJob, hasCaptchaChallenge, formUrl, stripReaskPrefix } from '../../autopilot/apply-job.mjs';
import { loadState, saveState } from '../../autopilot/state.mjs';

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
  assert.equal(savedAtClick.submittedByDay['2026-12-25'], 1, 'counted in the same write as submitting');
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

test('a classifier hit on a legal entry is never suggested', async () => {
  const bank = { entries: [{ id: 'spons', canonical_question: 'will you require sponsorship', aliases: [], answer: 'No', kind: 'legal' }] };
  const { d } = deps(fakePage(), [field('Do you require employer support to work in the UK?')], {
    bank, classify: async () => ({ id: 'spons', confidence: 0.8 }),
  });
  const r = await applyJob(job(), d);
  assert.equal(r.outcome, 'held');
  assert.equal(r.morningRows[0].suggested, '');
});

test('a fact hit suggests only at confidence >= 0.5', async () => {
  const bank = { entries: [{ id: 'city', canonical_question: 'where do you live', aliases: [], answer: 'Kochi', kind: 'fact' }] };
  for (const [confidence, want] of [[0.6, 'Kochi'], [0.3, '']]) {
    const { d } = deps(fakePage(), [field('Which town are you in?', 'textarea', { required: true })], {
      bank, classify: async () => ({ id: 'city', confidence }),
    });
    const r = await applyJob(job(), d);
    assert.equal(r.morningRows[0].suggested, want);
  }
});

test('dry run never saves the bank or the state', async () => {
  const bank = () => ({ entries: [{ id: 'yrs', canonical_question: 'years of experience', aliases: [], answer: '8', kind: 'fact' }] });
  const classify = async (q) => (/years/.test(q) ? { id: 'yrs', confidence: 0.95 } : null);
  const cases = [
    [GH, [field('How many years have you worked?')], {}, 'dry-run'],
    [GH, [field('How many years have you worked?'), field('Why Acme?')], {}, 'held'],
    [LEVER, [field('How many years have you worked?')], {}, 'finish'],
    ['https://acme.workday.com/jobs/1', [], {}, 'agent'],
    [GH, [field('First Name')], { submitCount: 0 }, 'verify'],
  ];
  for (const [url, fields, pageOpts, outcome] of cases) {
    const page = fakePage(pageOpts);
    const { d, calls } = deps(page, fields, { dryRun: true, bank: bank(), classify });
    const r = await applyJob(job(url), d);
    assert.equal(r.outcome, outcome);
    assert.equal(calls.saveBank, 0, outcome);
    assert.equal(calls.saveState.length, 0, outcome);
    assert.deepEqual(d.state.jobs, {});
    assert.equal(page.clicks, 0);
  }
});

test('finish row id is stable when the details change', async () => {
  const radio = (label) => field(label, 'radio', { options: ['Yes', 'No'] });
  const bank = { entries: ['a', 'b'].map((x) => ({ id: x, canonical_question: `q ${x}`, aliases: [], answer: 'Yes', kind: 'fact' })) };
  const run = async (fields) => {
    const { d } = deps(fakePage(), fields, { bank, fillFields: async (_p, res) => ({ skipped: res.filter((x) => x.field.type === 'radio') }) });
    return (await applyJob(job(LEVER), d)).morningRows[0];
  };
  const a = await run([radio('Q a')]);
  const b = await run([radio('Q a'), radio('Q b')]);
  assert.notEqual(a.question, b.question);
  assert.equal(a.row_id, b.row_id);
  assert.equal(a.row_id, `042:finish-submit:${createHash('sha1').update(`finish:${LEVER}`).digest('hex').slice(0, 8)}`);
});

test('click rejects: verify, persisted state stays submitting', async () => {
  const page = fakePage({ onClick: () => { throw new Error('detached'); } });
  const { d, calls } = deps(page, [field('First Name')]);
  const r = await applyJob(job(), d);
  assert.equal(r.outcome, 'verify');
  assert.equal(r.morningRows[0].type, 'verify by hand');
  assert.equal(calls.saveState.at(-1).jobs['042'].status, 'submitting');
});

test('set-status fails after detected success: still counted, plus a verify row', async () => {
  const { d, calls } = deps(fakePage(), [field('First Name')], { setStatus: () => { throw new Error('tracker locked'); } });
  const r = await applyJob(job(), d);
  assert.equal(r.outcome, 'applied');
  assert.equal(r.morningRows.length, 1);
  assert.equal(r.morningRows[0].type, 'verify by hand');
  assert.equal(calls.saveState.at(-1).submittedByDay['2026-12-25'], 1);
  assert.equal(calls.saveState.at(-1).jobs['042'].status, 'applied');
});

test('only a visible reCAPTCHA challenge counts, not the invisible badge', { skip }, async () => {
  const browser = await chromium.launch(freshLaunchOptions({ headless: true }));
  try {
    const page = await browser.newPage();
    const frame = (src, style = '') => `<iframe style="${style}" src="data:text/html,x#${src}"></iframe>`;
    const check = async (html) => { await page.setContent(html); return hasCaptchaChallenge(page); };
    assert.equal(await check(frame('recaptcha/api2/anchor?size=invisible')), false);
    assert.equal(await check(frame('recaptcha/api2/bframe', 'visibility:hidden')), false);
    assert.equal(await check(frame('recaptcha/api2/anchor?size=invisible') + frame('recaptcha/api2/bframe', 'visibility:hidden')), false);
    assert.equal(await check(frame('recaptcha/api2/anchor?size=normal')), true);
    assert.equal(await check(frame('recaptcha/api2/bframe')), true);
  } finally {
    await browser.close();
  }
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

test('unconfirmed greenhouse click counts 1 toward the daily cap at click time', async () => {
  let savedAtClick;
  const page = fakePage({ onClick: () => { savedAtClick = calls.saveState.at(-1); } });
  const { d, calls } = deps(page, [field('First Name')], { detectSuccess: async () => false });
  const r = await applyJob(job(), d);
  assert.equal(r.outcome, 'verify');
  assert.equal(savedAtClick.submittedByDay['2026-12-25'], 1);
  assert.equal(calls.saveState.at(-1).submittedByDay['2026-12-25'], 1);
});

// ---- final fix wave ----

test('I5: Lever and Ashby open the form URL, idempotently; others unchanged', async () => {
  assert.equal(formUrl('https://jobs.lever.co/acme/abc-123'), 'https://jobs.lever.co/acme/abc-123/apply');
  assert.equal(formUrl('https://jobs.lever.co/acme/abc-123/'), 'https://jobs.lever.co/acme/abc-123/apply');
  assert.equal(formUrl('https://jobs.lever.co/acme/abc-123/apply'), 'https://jobs.lever.co/acme/abc-123/apply');
  assert.equal(formUrl('https://jobs.ashbyhq.com/acme/9f1c?utm_source=x'), 'https://jobs.ashbyhq.com/acme/9f1c/application?utm_source=x');
  assert.equal(formUrl('https://jobs.ashbyhq.com/acme/9f1c/application'), 'https://jobs.ashbyhq.com/acme/9f1c/application');
  assert.equal(formUrl(GH), GH);
  const page = fakePage();
  page.goto = async (u) => { page.went = u; };
  await applyJob(job(LEVER), deps(page, [field('First Name')]).d);
  assert.equal(page.went, `${LEVER}/apply`);
});

test('I1a: a held select/radio question lists its options in suggested', async () => {
  const sel = field('Country', 'select', { options: ['India', 'Germany'] });
  const r = await applyJob(job(), deps(fakePage(), [sel]).d);
  assert.equal(r.morningRows[0].suggested, 'Options: India | Germany');
});

test('I1b: an answer that matches no option re-raises the same row, prefixed and reopened', async () => {
  const sel = field('Country', 'select', { options: ['India', 'Germany'] });
  const first = await applyJob(job(), deps(fakePage(), [sel]).d);
  const bank = { entries: [{ id: 'country', canonical_question: 'country', aliases: [], answer: 'Atlantis', kind: 'fact' }] };
  const { d } = deps(fakePage(), [sel], { bank });
  const r = await applyJob(job(), d);
  const row = r.morningRows[0];
  assert.equal(r.outcome, 'held');
  assert.equal(row.row_id, first.morningRows[0].row_id);
  assert.equal(row.question, "Answer didn't match an option — Country");
  assert.equal(row.reopen, true);
  assert.equal(first.morningRows[0].reopen, undefined);
  assert.equal(stripReaskPrefix(row.question), 'Country');
  assert.deepEqual(d.state.jobs['042'].unresolved, ['Country']);
});

test('I1c: a required field held only for a duplicate label gives a finish row, not questions', async () => {
  const page = fakePage();
  const { d } = deps(page, [field('First Name'), field('Start date'), field('Start date')]);
  const r = await applyJob(job(), d);
  assert.equal(r.outcome, 'finish');
  assert.deepEqual(r.morningRows.map((x) => x.type), ['finish & submit']);
  assert.match(r.morningRows[0].question, /Fill by hand.*Start date/);
  assert.equal(d.state.jobs['042'].status, 'finish');
  assert.equal(d.state.jobs['042'].answers['First Name'], 'Muhammed Azhar');
  assert.equal(page.clicks, 0);
  // another unknown question alongside: ask that one first
  const mixed = await applyJob(job(), deps(fakePage(), [field('Start date'), field('Start date'), field('Why Acme?')]).d);
  assert.deepEqual(mixed.morningRows.map((x) => [x.type, x.question]), [['question', 'Why Acme?']]);
});

test('I8: a required field that appears after filling holds the greenhouse job before the click', async () => {
  const page = fakePage();
  let reads = 0;
  const visa = field('Which visa do you hold?');
  const { d, calls } = deps(page, [], { readFields: async () => (reads++ ? [field('First Name'), visa] : [field('First Name')]) });
  const r = await applyJob(job(), d);
  assert.equal(r.outcome, 'held');
  assert.equal(page.clicks, 0);
  assert.equal(calls.fill, 1);
  assert.deepEqual(r.morningRows.map((x) => x.question), ['Which visa do you hold?']);
  assert.deepEqual(d.state.jobs['042'].unresolved, ['Which visa do you hold?']);
  // once the bank knows it, the new field is filled and the job submits
  reads = 0;
  const bank = { entries: [{ id: 'visa', canonical_question: 'which visa do you hold', aliases: [], answer: 'None', kind: 'fact' }] };
  const ok = deps(fakePage(), [], { bank, readFields: async () => (reads++ ? [field('First Name'), visa] : [field('First Name')]) });
  const r2 = await applyJob(job(), ok.d);
  assert.equal(r2.outcome, 'applied');
  assert.equal(ok.calls.fill, 2);
  assert.equal(ok.d.state.jobs['042'].answers['Which visa do you hold?'], 'None');
});

test('verify-by-hand rows tell the user what to type; state records the company', async () => {
  const r = await applyJob(job(), deps(fakePage({ submitCount: 2 }), [field('First Name')]).d);
  assert.equal(r.morningRows[0].type, 'verify by hand');
  assert.equal(r.morningRows[0].suggested, 'Type applied or not applied in Your answer');
  const { d } = deps(fakePage(), [field('Why Acme?')]);
  await applyJob(job(), d);
  assert.equal(d.state.jobs['042'].company, 'Acme');
});

test('fill-failed holds carry a reason so they are never re-queued', async () => {
  const { d } = deps(fakePage(), [field('First Name')], { fillFields: async (_p, resolved) => ({ skipped: resolved }) });
  await applyJob(job(), d);
  assert.equal(d.state.jobs['042'].reason, 'fill-failed');
});
