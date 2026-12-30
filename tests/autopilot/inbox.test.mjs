import test from 'node:test';
import assert from 'node:assert/strict';
import { decide } from '../../autopilot/inbox.mjs';

// Hand-written fixtures, never copied from a real inbox.
const APPS = [
  { num: 1, company: 'Acme', role: 'Backend Engineer', status: 'Applied', notes: '' },
  { num: 2, company: 'Globex', role: 'Platform Engineer', status: 'Evaluated', notes: '' },
  { num: 3, company: 'Initech', role: 'Staff Engineer', status: 'Interview', notes: '' },
];
const mail = (id, from, subject, body) => ({ message_id: id, from, subject, body_snippet: body, received_at: '2026-12-29T09:00:00.000Z' });

test('clear Acme rejection auto-updates Applied → Rejected with one auto row', () => {
  const r = decide([mail('m1', 'Acme Recruiting <jobs@acme.com>', 'Your application to Acme', 'Unfortunately, we will not be moving forward with your application for Backend Engineer.')], APPS);
  assert.deepEqual(r.auto, [{ num: 1, from: 'Applied', to: 'Rejected', message_id: 'm1', on: '2026-12-29' }]);
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0].state, 'auto');
  assert.equal(r.rows[0].classification, 'Rejected (#1, was Applied)');
  assert.equal(r.rows[0].action, 'None, already updated');
});

test('thank-you-for-applying moves an Evaluated job to Applied', () => {
  const r = decide([mail('m2', 'Globex <no-reply@globex.com>', 'Thank you for applying to Globex', 'Thank you for applying for the Platform Engineer role at Globex. We received your application.')], APPS);
  assert.deepEqual(r.auto.map((a) => [a.num, a.from, a.to]), [[2, 'Evaluated', 'Applied']]);
});

test('interview email for a job already at Interview waits as an open row', () => {
  const r = decide([mail('m3', 'Initech <talent@initech.com>', 'Interview invitation: Staff Engineer', 'We would like to invite you to interview for the Staff Engineer role at Initech. Please pick a time.')], APPS);
  assert.deepEqual(r.auto, []);
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0].state, 'open');
});

test('an offer never auto-applies', () => {
  const r = decide([mail('m4', 'Acme <jobs@acme.com>', 'Job offer from Acme', 'We are pleased to offer you the Backend Engineer position at Acme.')], APPS);
  assert.deepEqual(r.auto, []);
  assert.equal(r.rows[0].suggested, 'Offer');
  assert.equal(r.rows[0].state, 'open');
  assert.equal(r.rows[0].action, 'Check the offer');
});

test('LinkedIn message gets a row; other LinkedIn mail and job alerts get nothing', () => {
  const r = decide([
    mail('l1', 'Jane Doe via LinkedIn <messages-noreply@linkedin.com>', 'Jane Doe sent you a message', 'Hi, are you open to a Backend role?'),
    mail('l2', 'LinkedIn <jobs-noreply@linkedin.com>', 'Jobs you may be interested in', 'Backend Engineer at Acme'),
    mail('n1', 'Board <alerts@board.example>', 'Job alert: new roles', 'job alert: Backend Engineer at Acme'),
  ], APPS);
  assert.deepEqual(r.auto, []);
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0].classification, 'LinkedIn message');
  assert.equal(r.rows[0].suggested, '');
  assert.equal(r.rows[0].action, 'Reply on LinkedIn');
});

test('mail about a job never applied to gets no row (marketing from an Evaluated company)', () => {
  const r = decide([mail('e1', 'Globex <news@globex.com>', 'Globex product news', 'See what Globex shipped this month, including an online test of our new API.')], APPS);
  assert.deepEqual(r, { auto: [], rows: [] });
});

test('an Unknown email with no single clear job gets no row', () => {
  const r = decide([mail('u1', 'Someone via beBee <noreply@notification.bebee.com>', 'Engineer roles near you', 'Backend Engineer, Platform Engineer, Staff Engineer openings')], APPS);
  assert.deepEqual(r.rows, []);
});

test('an Unknown reply about an applied job still gets an open row', () => {
  const r = decide([mail('u2', 'Sam at Acme <sam@acme.com>', 'Quick question', 'Hi Muhammed, are you free to talk about Acme this week?')], APPS);
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0].state, 'open');
  assert.equal(r.rows[0].action, 'Reply to the recruiter');
});

// ---- final-review fixes ----
test('"unfortunately" in an Interview-stage email never auto-rejects', () => {
  const r = decide([mail('f1', 'Jane <jane@initech.com>', 'Staff Engineer interview at Initech', 'Unfortunately the panel is out sick; can we reschedule your Staff Engineer interview at Initech?')], APPS);
  assert.deepEqual(r.auto, []);
});

test('a newsletter naming the company in its body never auto-rejects', () => {
  const r = decide([mail('f2', 'Tech Weekly <news@techweekly.example>', 'This week in tech', 'Acme raised prices. Unfortunately for rivals, Acme keeps winning.')], APPS);
  assert.deepEqual(r.auto, []);
});

test('a receipt for a different role at the same company does not mark the tracked role Applied', () => {
  const r = decide([mail('f3', 'Globex <no-reply@globex.com>', 'Thank you for applying', 'Thank you for applying for the Senior Product Designer role at Globex.')], APPS);
  assert.deepEqual(r.auto, []);
});
