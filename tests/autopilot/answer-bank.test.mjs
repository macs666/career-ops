import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeQuestion, isLegalQuestion, loadBank, saveBank, matchQuestion, addAnswer } from '../../autopilot/answer-bank.mjs';

const mk = () => ({ entries: [
  { id: 'salary', canonical_question: 'salary expectations', aliases: ['expected ctc'], answer: '...', kind: 'fact', source: 'user 2026-12-25' },
  { id: 'us-auth', canonical_question: 'are you legally authorized to work in the us', aliases: [], answer: 'No', kind: 'legal', source: 'user 2026-12-25' } ] });

test('normalizes punctuation and required marker', () => {
  assert.equal(normalizeQuestion('  Expected CTC? *  '), 'expected ctc');
  assert.equal(normalizeQuestion('Notice period (required):'), 'notice period');
});
test('legal detection', () => {
  for (const q of ['Are you legally authorized to work in the US?', 'Will you require visa sponsorship?',
    'Do you have a disability?', 'Veteran status', 'Gender', 'Consent to a background check'])
    assert.equal(isLegalQuestion(q), true, q);
  assert.equal(isLegalQuestion('Years of Go experience'), false);
});
test('alias match and classified match only for fact', async () => {
  const bank = mk();
  assert.equal((await matchQuestion(bank, 'Expected CTC?')).via, 'alias');
  const classify = async () => ({ id: 'us-auth', confidence: 0.99 });
  assert.equal(await matchQuestion(bank, 'Can you work in America without sponsorship?', { classify }), null);
  const classify2 = async () => ({ id: 'salary', confidence: 0.95 });
  assert.equal((await matchQuestion(bank, 'Expected annual package', { classify: classify2 })).via, 'classified');
  const low = async () => ({ id: 'salary', confidence: 0.6 });
  assert.equal(await matchQuestion(mk(), 'Expected annual package', { classify: low }), null);
});
test('classified match appends alias; save/load round-trips', async () => {
  const bank = mk();
  await matchQuestion(bank, 'Expected annual package?', { classify: async () => ({ id: 'salary', confidence: 0.95 }) });
  const p = join(mkdtempSync(join(tmpdir(), 'ab-')), 'data/answer-bank.yml');
  saveBank(bank, p);
  const loaded = loadBank(p);
  assert.ok(loaded.entries[0].aliases.includes('expected annual package'));
  assert.equal((await matchQuestion(loaded, 'Expected annual package')).via, 'alias');
  assert.deepEqual(loadBank(join(tmpdir(), 'nope-xyz.yml')), { entries: [] });
});
test('addAnswer updates existing without duplicating', () => {
  const bank = mk();
  addAnswer(bank, { question: 'Salary expectations?', answer: 'X', kind: 'fact' });
  assert.equal(bank.entries.length, 2);
  assert.equal(bank.entries[0].answer, 'X');
  const e = addAnswer(bank, { question: 'Notice period', answer: '30 days', kind: 'fact' });
  assert.equal(bank.entries.length, 3);
  assert.match(e.source, /^user \d{4}-\d{2}-\d{2}$/);
});

test('I4: salary questions never match via the classifier', async () => {
  const bank = { entries: [{ id: 'salary-inr', canonical_question: 'expected salary (inr)', aliases: [], answer: '30 LPA', kind: 'fact' }] };
  const classify = async () => ({ id: 'salary-inr', confidence: 0.99 });
  assert.equal(await matchQuestion(bank, 'Expected salary (USD)', { classify }), null);
  assert.equal(await matchQuestion(bank, 'What is your hourly rate?', { classify }), null);
  assert.equal((await matchQuestion(bank, 'Expected salary (INR)', { classify })).via, 'exact');
  assert.deepEqual(bank.entries[0].aliases, []);
});
