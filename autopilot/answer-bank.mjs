import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { renameSyncWithRetry } from '../lib/rename-retry.mjs';
import { join, dirname } from 'node:path';
import * as yaml from 'js-yaml';
import { getDataRoot } from '../path-resolver.mjs';

const defaultPath = () => join(getDataRoot(), 'data/answer-bank.yml');

export function normalizeQuestion(text) {
  return String(text).toLowerCase().replace(/\s+/g, ' ').trim()
    .replace(/\s*\((required|optional)\)\s*[*:?]*$/, '')
    .replace(/[\s*:?]+$/, '')
    .replace(/\s*\((required|optional)\)$/, '')
    .trim();
}

const LEGAL_RE = /authoriz|sponsor|visa|citizen|work permit|right to work|legal|disab|veteran|gender|race|ethnic|pronoun|sexual orientation|background check|criminal|convict/i;
export const isLegalQuestion = (text) => LEGAL_RE.test(text);
// Pay questions differ by currency/period ("USD" vs "INR", hourly vs yearly): exact/alias only, never the classifier.
const SALARY_RE = /salary|compensation|\bctc\b|\bpay\b|\brate\b|remuneration/i;
export const isSalaryQuestion = (text) => SALARY_RE.test(text);

export function loadBank(path = defaultPath()) {
  if (!existsSync(path)) return { entries: [] };
  const doc = yaml.load(readFileSync(path, 'utf8'));
  return { entries: doc?.entries ?? [] };
}

export function saveBank(bank, path = defaultPath()) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, yaml.dump({ entries: bank.entries }));
  renameSyncWithRetry(tmp, path);
}

const findExact = (bank, q) =>
  bank.entries.find((e) => e.canonical_question === q) ?? null;

export async function matchQuestion(bank, question, { classify } = {}) {
  const q = normalizeQuestion(question);
  const exact = findExact(bank, q);
  if (exact) return { entry: exact, via: 'exact' };
  const alias = bank.entries.find((e) => e.aliases?.includes(q));
  if (alias) return { entry: alias, via: 'alias' };
  if (!classify || isLegalQuestion(question) || isSalaryQuestion(question)) return null;
  const hit = await classify(question, bank);
  const entry = hit && hit.confidence >= 0.9 && bank.entries.find((e) => e.id === hit.id);
  if (!entry || entry.kind !== 'fact') return null;
  (entry.aliases ??= []).push(q);
  return { entry, via: 'classified' };
}

export function addAnswer(bank, { question, answer, kind, scope }) {
  const q = normalizeQuestion(question);
  const existing = findExact(bank, q) ?? bank.entries.find((e) => e.aliases?.includes(q));
  if (existing) { existing.answer = answer; return existing; }
  const entry = {
    id: q.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''),
    canonical_question: q, aliases: [], answer, kind,
    ...(scope ? { scope } : {}),
    source: `user ${new Date().toISOString().slice(0, 10)}`,
  };
  bank.entries.push(entry);
  return entry;
}
