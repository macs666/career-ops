// Apply step: fill one application and, on Greenhouse only, submit it.
// Crash safety: state is saved as 'submitting' BEFORE the click, and a job found
// in 'submitting' (or 'applied') is never clicked again, only surfaced for a human.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getCodeRoot } from '../path-resolver.mjs';
import { defaultLaunchOptions } from '../apply-scope.mjs';
import { upsertApplicationAnswersSection } from '../application-answers.mjs';
import { localToday } from '../lib/local-today.mjs';
import { routeFor } from './gates.mjs';
import * as form from './form.mjs';
import { loadBank, saveBank as realSaveBank, normalizeQuestion, isLegalQuestion } from './answer-bank.mjs';
import { classifyQuestion } from './claude.mjs';
import { loadState, saveState as realSaveState, writeFileAtomic } from './state.mjs';

const VENDOR = { 'submit-greenhouse': 'greenhouse', 'fill-lever': 'lever', 'fill-ashby': 'ashby' };
const SUBMIT_SEL = 'button[type=submit], input[type=submit]';
const SUCCESS_WAIT_S = 20;
// Only a visible challenge (popup or checkbox) needs a human; Greenhouse boards often load an invisible badge.
const CAPTCHA_SEL = 'iframe[src*="recaptcha"][src*="bframe"]:visible, iframe[src*="recaptcha"][src*="anchor"]:not([src*="size=invisible"]):visible';
export const hasCaptchaChallenge = async (page) => (await page.locator(CAPTCHA_SEL).count()) > 0;

const sha1 = (s) => createHash('sha1').update(s).digest('hex');
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
export const labelOf = (f) => f.label || f.name; // also the key of state.jobs[n].answers
const fmt = (v) => (v === true ? 'Yes' : v === false ? 'No' : String(v));

function defaultSetStatus(reportNum, note) {
  const r = spawnSync(process.execPath, [join(getCodeRoot(), 'set-status.mjs'), '--report', reportNum, 'Applied', '--note', note],
    { cwd: getCodeRoot(), encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`set-status exited ${r.status}: ${(r.stderr || r.stdout || '').trim()}`);
}

function snapshot(filled, date) {
  const s = { date, state: 'submitted', freeText: [], selections: [], fieldValues: [], files: [] };
  for (const { field, value } of filled) {
    const label = labelOf(field);
    if (field.type === 'file') s.files.push({ field: label, path: value });
    else if (field.type === 'textarea') s.freeText.push({ question: label, answer: value });
    else if (field.options || field.type === 'checkbox') s.selections.push({ question: label, selection: fmt(value) });
    else s.fieldValues.push({ question: label, answer: value });
  }
  return s;
}

export async function applyJob(job, opts = {}) {
  const {
    dryRun = false, profile, draft,
    saveState = realSaveState, saveBank = realSaveBank, setStatus = defaultSetStatus,
    readReport = (p) => readFileSync(p, 'utf8'), writeReport = writeFileAtomic,
    readFields = form.readFields, resolveFields = form.resolveFields,
    fillFields = form.fillFields, detectSuccess = form.detectSuccess,
    now = () => new Date(),
  } = opts;
  const state = opts.state ?? loadState();
  const bank = opts.bank ?? loadBank();
  const classify = opts.classify ?? ((q, b) => classifyQuestion(b, q));
  const n = job.reportNum;
  const url = job.applyUrl;

  // key: what identifies the row across runs (defaults to the question text).
  const row = (type, question, suggested = '', key = question) => ({
    row_id: `${n}:${slug(type)}:${sha1(normalizeQuestion(key || '')).slice(0, 8)}`,
    type, company: job.company, role: job.role, question, suggested: String(suggested ?? ''),
    your_answer: '', go: '', state: 'open',
  });
  const setJob = (status, extra = {}) => {
    if (dryRun) return; // a dry run leaves no persistent trace
    state.jobs[n] = { status, ...extra, updated: now().toISOString() };
    saveState(state);
  };
  // Same text every time, so a re-run updates the same Morning row.
  const unconfirmed = () => row('verify by hand',
    `Autopilot clicked Submit on ${url} but saw no confirmation. Check your email or the portal, then set the status by hand.`);

  const prior = state.jobs[n]?.status;
  if (prior === 'submitting') return { outcome: 'verify', morningRows: [unconfirmed()] };
  if (prior === 'applied') return { outcome: 'applied', morningRows: [] };

  const route = routeFor(url);
  if (route === 'agent') {
    setJob('agent');
    return { outcome: 'agent', morningRows: [row('approve agent apply', `Approve agent apply: ${url}`)] };
  }
  const vendor = VENDOR[route];

  let browser = opts.browser;
  const owned = !browser;
  let page;
  let clicked = false;
  try {
    if (owned) {
      const { chromium } = await import('../lib/hardened-chromium.mjs');
      browser = await chromium.launch(defaultLaunchOptions());
    }
    page = await browser.newPage();
    await page.goto(url, { waitUntil: 'load', timeout: 60000 });
    const fields = await readFields(page);
    if (!fields.length) throw new Error('no form fields found on the page');

    const { resolved, unresolved } = await resolveFields(fields,
      { bank, profile, cvPdfPath: job.cvPdfPath, reportPath: job.reportPath, vendor, classify, draft });
    if (!dryRun && resolved.some((r) => r.via === 'classified')) saveBank(bank);

    const missing = unresolved.filter((f) => f.required);
    if (missing.length) {
      const rows = new Map();
      for (const f of missing) {
        let suggested = '';
        // ponytail: a second classify call per held field; pass guesses out of resolveFields if cost matters.
        if (f.label && f.type !== 'file' && !isLegalQuestion(f.label)) {
          try {
            const hit = await classify(f.label, bank);
            const entry = hit?.confidence >= 0.5 && bank.entries.find((e) => e.id === hit.id);
            if (entry?.kind === 'fact') suggested = entry.answer; // never suggest a legal answer
          } catch { /* no suggestion */ }
        }
        const r = row('question', labelOf(f), suggested);
        rows.set(r.row_id, r); // duplicate labels share one row
      }
      setJob('held', { unresolved: missing.map(labelOf) });
      return { outcome: 'held', morningRows: [...rows.values()] };
    }

    const { skipped } = await fillFields(page, resolved, { vendor });
    const toTick = (i) => vendor === 'lever' && (i.field.type === 'radio' || i.field.type === 'checkbox');
    const notFilled = skipped.filter((i) => i.field.required && !toTick(i)).map((i) => labelOf(i.field));
    if (notFilled.length) {
      setJob('held', { unresolved: notFilled });
      return { outcome: 'held', morningRows: [row('verify by hand', `Autopilot could not fill ${notFilled.join(', ')} on ${url}.`, '', `fill-failed:${url}`)] };
    }

    const answers = Object.fromEntries(resolved.map((r) => [labelOf(r.field), r.value]));
    const captcha = vendor === 'greenhouse' && (await hasCaptchaChallenge(page));
    if (vendor !== 'greenhouse' || captcha) {
      setJob('finish', { answers });
      const ticks = skipped.filter(toTick).map((i) => `${labelOf(i.field)} → ${fmt(i.value)}`);
      const q = `Finish and submit ${url}${ticks.length ? `\nTick by hand: ${ticks.join('; ')}` : ''}`;
      return { outcome: 'finish', morningRows: [row('finish & submit', q, '', `finish:${url}`)] };
    }

    // Exactly one submit control, or no click at all.
    const submit = page.locator(SUBMIT_SEL).or(page.getByRole('button', { name: /submit application/i }));
    if ((await submit.count()) !== 1) {
      setJob('failed', { answers });
      return { outcome: 'verify', morningRows: [row('verify by hand', `No single submit button found on ${url}; not submitted. Apply by hand.`)] };
    }
    if (dryRun) return { outcome: 'dry-run', morningRows: [] };

    // Counted at the click, in the same write as 'submitting': a crash after the click still counts toward the cap.
    const today = localToday(now());
    state.submittedByDay[today] = (state.submittedByDay[today] ?? 0) + 1;
    setJob('submitting', { answers });
    clicked = true;
    await submit.click({ timeout: 10000 });
    let ok = false;
    for (let i = 0; i < SUCCESS_WAIT_S && !ok; i++) {
      ok = await detectSuccess(page, vendor).catch(() => false);
      if (!ok) await page.waitForTimeout(1000);
    }
    if (!ok) return { outcome: 'verify', morningRows: [unconfirmed()] };

    // Submitted: record it even if the tracker or report write fails.
    const date = localToday(now());
    const problems = [];
    try { await setStatus(n, `autopilot ${date}`); } catch (e) { problems.push(`tracker (${e.message})`); }
    try {
      const filled = resolved.filter((r) => !skipped.includes(r));
      writeReport(job.reportPath, upsertApplicationAnswersSection(readReport(job.reportPath), snapshot(filled, date)));
    } catch (e) { problems.push(`report (${e.message})`); }
    setJob('applied', { answers });
    if (!problems.length) return { outcome: 'applied', morningRows: [] };
    return {
      outcome: 'applied', error: problems.join('; '),
      morningRows: [row('verify by hand', `Autopilot submitted ${url} but could not update the tracker/report. Set status Applied by hand.`)],
    };
  } catch (e) {
    // After the click, never mark failed: the job stays 'submitting' on disk and is never retried.
    if (clicked) return { outcome: 'verify', morningRows: [unconfirmed()], error: e.message };
    setJob('failed', { error: e.message });
    return { outcome: 'verify', error: e.message, morningRows: [row('verify by hand', `Autopilot could not apply to ${url}. Apply by hand.`)] };
  } finally {
    await page?.close().catch(() => {});
    if (owned) await browser?.close().catch(() => {});
  }
}
