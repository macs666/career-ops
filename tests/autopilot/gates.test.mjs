import test from 'node:test';
import assert from 'node:assert/strict';
import { isRemoteAnywhere, evaluateGates, routeFor, DAILY_CAP } from '../../autopilot/gates.mjs';

test('remote-anywhere', () => {
  for (const t of ['Remote', 'Remote - Worldwide', 'Anywhere', 'Fully remote (global)']) assert.equal(isRemoteAnywhere(t), true, t);
  for (const t of ['Remote (EMEA)', 'Remote, US', 'Remote - US time zones', 'Bangalore', '', 'Hybrid']) assert.equal(isRemoteAnywhere(t), false, t);
  assert.equal(isRemoteAnywhere('Remote', 'Candidates must be based in the United States.'), false);
});
test('gates', () => {
  const ctx = { trackerRows: [{ company: 'Acme', status: 'Applied', date: '2026-11-01' }], submittedToday: 0, today: '2026-12-25', blacklist: [] };
  assert.deepEqual(evaluateGates({ company: 'Beta', score: 4.0, location: 'Remote' }, ctx), { pass: true, reasons: [] });
  assert.match(evaluateGates({ company: 'Beta', score: 3.9, location: 'Remote' }, ctx).reasons[0], /score/);
  assert.match(evaluateGates({ company: 'acme', score: 4.5, location: 'Remote' }, ctx).reasons[0], /90 days/);
  assert.match(evaluateGates({ company: 'Beta', score: 4.5, location: 'Remote' }, { ...ctx, submittedToday: 10 }).reasons[0], /daily cap/);
  assert.match(evaluateGates({ company: 'Beta', score: 4.5, location: 'Remote' }, { ...ctx, blacklist: ['BETA'] }).reasons[0], /blacklist/);
  assert.match(evaluateGates({ company: 'Beta', score: 4.5, location: 'Bangalore' }, ctx).reasons[0], /remote/);
  // old application and non-counting status do not block
  const old = { ...ctx, trackerRows: [{ company: 'Acme', status: 'Applied', date: '2026-09-01' }, { company: 'Beta', status: 'Evaluated', date: '2026-12-20' }] };
  assert.equal(evaluateGates({ company: 'Acme', score: 4.5, location: 'Remote' }, old).pass, true);
  assert.equal(evaluateGates({ company: 'Beta', score: 4.5, location: 'Remote' }, old).pass, true);
  // all failing reasons returned
  assert.equal(evaluateGates({ company: 'Acme', score: 3, location: 'Hybrid' }, ctx).reasons.length, 3);
});
test('routing', () => {
  assert.equal(routeFor('https://job-boards.greenhouse.io/vercel/jobs/123'), 'submit-greenhouse');
  assert.equal(routeFor('https://job-boards.eu.greenhouse.io/x/jobs/1'), 'submit-greenhouse');
  assert.equal(routeFor('https://jobs.lever.co/x/abc/apply'), 'fill-lever');
  assert.equal(routeFor('https://jobs.eu.lever.co/x/abc'), 'fill-lever');
  assert.equal(routeFor('https://jobs.ashbyhq.com/x/abc'), 'fill-ashby');
  assert.equal(routeFor('https://acme.wd1.myworkdayjobs.com/x'), 'agent');
});

test('fail-closed edges', () => {
  const row = (date) => ({ trackerRows: [{ company: 'Acme', status: 'Applied', date }], submittedToday: 0, today: '2026-12-25', blacklist: [] });
  const job = { company: 'Acme', score: 4.5, location: 'Remote' };
  assert.match(evaluateGates(job, row('')).reasons[0], /90 days/);
  assert.match(evaluateGates(job, row('not-a-date')).reasons[0], /90 days/);
  assert.match(evaluateGates(job, { ...row('2026-01-01'), today: 'garbage' }).reasons[0], /90 days/);
  assert.equal(evaluateGates(job, row('2026-09-26')).pass, true); // exactly 90 days before: no block
  assert.equal(evaluateGates(job, row('2026-09-27')).pass, false);
  const { blacklist, ...noBl } = row('2026-01-01');
  assert.equal(evaluateGates(job, noBl).pass, true);
  for (const jd of ['You must be located in Germany.', 'Must be authorized to work in the US.', 'US only', 'EU only.'])
    assert.equal(isRemoteAnywhere('Remote', jd), false, jd);
  assert.equal(isRemoteAnywhere('Remote', 'We are a fast-growing team. Only the curious apply.'), true);
});

test('"<place> only" restriction', () => {
  for (const jd of ['Open to applicants in Ireland only.', 'Hiring in the United Kingdom only.', 'Candidates in Brazil only', 'US only', 'EU only', 'EMEA only', 'North America only', 'US ONLY', 'Ireland Only', 'Brazil Only.', 'eu only', 'uk only', 'EU ONLY', 'US only', 'Brazil only', 'the United Kingdom only', 'north america only'])
    assert.equal(isRemoteAnywhere('Remote', jd), false, jd);
  for (const jd of ['We hire only senior engineers.', 'AWS only', 'Go only, no Java', 'IT only roles', 'Open to us only if you like it'])
    assert.equal(isRemoteAnywhere('Remote', jd), true, jd);
});

test('I3: missing tracker rows fail closed; dailyCap overrides the default cap', () => {
  const job = { company: 'Acme', score: 4.5, location: 'Remote' };
  assert.match(evaluateGates(job, { today: '2026-12-25', submittedToday: 0 }).reasons[0], /tracker unavailable/);
  const ctx = { trackerRows: [], today: '2026-12-25', submittedToday: 2 };
  assert.equal(DAILY_CAP, 10);
  assert.equal(evaluateGates(job, ctx).pass, true);
  assert.match(evaluateGates(job, { ...ctx, dailyCap: 2 }).reasons[0], /daily cap of 2/);
  assert.match(evaluateGates(job, { ...ctx, submittedToday: 0, dailyCap: 0 }).reasons[0], /daily cap of 0/);
});

test('remote within India passes (the candidate lives there); other single-country remote still fails', () => {
  for (const t of ['India · Remote', 'Remote - India', 'Remote (India)']) assert.equal(isRemoteAnywhere(t), true, t);
  assert.equal(isRemoteAnywhere('Remote', 'Remote, anywhere in India.'), true);
  assert.equal(isRemoteAnywhere('Remote', 'This role is India only.'), true);
  assert.equal(isRemoteAnywhere('Remote', 'Candidates must be based in India.'), true);
  for (const t of ['Remote - United States', 'Bangalore, India', 'India · Hybrid']) assert.equal(isRemoteAnywhere(t), false, t);
  assert.equal(isRemoteAnywhere('Remote', 'Candidates must be based in the United States.'), false);
});
