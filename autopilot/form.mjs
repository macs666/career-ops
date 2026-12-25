// Application form reader, resolver and filler (Greenhouse / Lever / Ashby).
import { readFileSync } from 'node:fs';
import * as yaml from 'js-yaml';
import { getProfilePath } from '../path-resolver.mjs';
import { matchQuestion, isLegalQuestion } from './answer-bank.mjs';
import { classifyQuestion, draftFreeText } from './claude.mjs';

// Runs in the page: one record per question, with a CSS selector instead of a handle
// so every later action re-queries the live DOM.
function scanPage() {
  const txt = (el) => (el ? (el.innerText ?? el.textContent ?? '') : '').replace(/\s+/g, ' ').trim();
  const GENERIC = /^(attach|upload( file)?|choose file|browse)$/i;
  const esc = (v) => CSS.escape(v);
  const sel = (el) => {
    if (el.id) return `#${esc(el.id)}`;
    const name = el.getAttribute('name');
    if (name && !['radio', 'checkbox'].includes(el.type)) {
      const s = `${el.tagName.toLowerCase()}[name="${name.replace(/"/g, '\\"')}"]`;
      if (document.querySelectorAll(s).length === 1) return s;
    }
    const parts = [];
    for (let n = el; n && n !== document.body; n = n.parentElement) {
      if (n.id) { parts.unshift(`#${esc(n.id)}`); break; }
      const sibs = [...n.parentElement.children].filter((c) => c.tagName === n.tagName);
      parts.unshift(`${n.tagName.toLowerCase()}:nth-of-type(${sibs.indexOf(n) + 1})`);
    }
    return parts.join(' > ');
  };
  const holdsControl = (el) => el.matches('input,select,textarea') || el.querySelector('input,select,textarea');
  const used = new Set(); // label elements already claimed by an earlier field
  // A candidate question label for el: has text, no control, not claimed, not a label for another control.
  const usable = (c, ids) => txt(c) && !holdsControl(c) && !used.has(c)
    && !(c.tagName === 'LABEL' && c.htmlFor && !ids.includes(c.htmlFor));
  // own: ids a label may point at and still be this field's; skip: option labels inside a group.
  const preceding = (el, own = [el.id], skip = []) => {
    // Nearest text block before el inside its own field container (stops at another field's control).
    for (let n = el; n.parentElement && n.parentElement !== document.body; n = n.parentElement) {
      for (let s = n.previousElementSibling; s; s = s.previousElementSibling) {
        if (holdsControl(s)) return null;
        if (s.tagName === 'LABEL' && s.htmlFor && skip.includes(s.htmlFor)) continue;
        if (usable(s, own)) return s;
      }
    }
    return null;
  };
  const groupLabel = (el) => {
    const group = el.closest('[role=group][aria-labelledby], fieldset');
    const gl = group && (group.tagName === 'FIELDSET'
      ? group.querySelector('legend') : document.getElementById(group.getAttribute('aria-labelledby')));
    return gl && txt(gl) ? gl : null;
  };
  const labelEl = (el) => {
    const key = el.id || el.getAttribute('name');
    const forL = key && document.querySelector(`label[for="${key.replace(/"/g, '\\"')}"]`);
    if (forL && txt(forL) && !GENERIC.test(txt(forL))) return forL;
    const by = el.getAttribute('aria-labelledby');
    if (by) {
      const ref = document.getElementById(by.split(/\s+/)[0]);
      if (ref && txt(ref)) return ref;
    }
    if (el.getAttribute('aria-label') && !GENERIC.test(el.getAttribute('aria-label'))) return null;
    // Lever wraps question + control + help text in one <label>; its question is .application-label.
    const wrap = el.closest('label');
    const wl = wrap && (wrap.querySelector('.application-label') ?? wrap);
    if (wl && txt(wl) && !GENERIC.test(txt(wl))) return wl;
    return groupLabel(el) ?? preceding(el);
  };
  const clean = (s) => s.replace(/\s*[*✱]+\s*$/, '').trim();
  const labelOf = (el, l) => clean(l ? txt(l) : el.getAttribute('aria-label') ?? '');
  const vis = (n) => !!n && (n.checkVisibility ? n.checkVisibility({ visibilityProperty: true }) : n.getClientRects().length > 0);
  const isRequired = (el, l) => el.required || el.getAttribute('aria-required') === 'true'
    || !!(l && (l.querySelector('.required') || /required/i.test(l.className) || /[*✱]\s*$/.test(txt(l))));

  const out = [];
  const seenGroups = new Set();
  const controls = document.querySelectorAll('input, textarea, select');
  for (const el of controls) {
    const t = (el.getAttribute('type') || '').toLowerCase();
    if (el.tagName === 'INPUT' && ['hidden', 'submit', 'button', 'reset', 'image', 'search'].includes(t)) continue;
    if (el.getAttribute('aria-hidden') === 'true' || el.disabled) continue;
    if (el.closest('[role=listbox]')) continue;
    // Skip CSS-hidden fields; file/radio/checkbox inputs are often hidden behind a visible wrapper.
    if (!vis(el) && !(['file', 'radio', 'checkbox'].includes(t) && vis(el.parentElement))) continue;
    const group = (el.type === 'radio' || el.type === 'checkbox') && el.name
      ? [...document.querySelectorAll(`input[name="${el.name.replace(/"/g, '\\"')}"]`)] : [el];
    const isGroup = group.length > 1;
    if (isGroup && seenGroups.has(el.name)) continue;
    const l = isGroup ? null : labelEl(el);
    if (l) used.add(l);
    const base = { label: labelOf(el, l), name: el.getAttribute('name') || el.id || '', required: isRequired(el, l) };

    // Ashby yes/no: a hidden checkbox behind a group of toggle buttons.
    const toggles = el.type === 'checkbox' && el.closest('[role=group]')?.querySelectorAll('button[aria-pressed]');
    if (toggles?.length) {
      const choices = [...toggles].map((b) => ({ label: txt(b), selector: sel(b) }));
      out.push({ ...base, type: 'radio', options: choices.map((c) => c.label), choices, selector: sel(el) });
      continue;
    }
    if (el.type === 'checkbox' && !isGroup) {
      out.push({ ...base, type: 'checkbox', selector: sel(el) });
      continue;
    }
    if (isGroup || el.type === 'radio') {
      seenGroups.add(el.name);
      const forName = el.name && document.querySelector(`label[for="${el.name.replace(/"/g, '\\"')}"]`);
      const gl = groupLabel(el) ?? (forName && usable(forName, [el.name]) ? forName : null)
        ?? preceding(el, [el.name], group.map((o) => o.id).filter(Boolean));
      if (gl) used.add(gl);
      const choices = group.map((o) => {
        const ol = o.id && document.querySelector(`label[for="${o.id.replace(/"/g, '\\"')}"]`) || o.closest('label');
        return { label: clean(txt(ol)) || o.value, selector: sel(o) };
      });
      out.push({
        ...base, type: el.type, label: clean(txt(gl)), options: choices.map((c) => c.label), choices,
        required: group.some((o) => o.required) || isRequired(el, gl), selector: sel(el),
      });
      continue;
    }
    let type = 'unknown';
    if (el.tagName === 'TEXTAREA') type = 'textarea';
    else if (el.tagName === 'SELECT') type = 'select';
    else if (el.getAttribute('role') === 'combobox') type = 'select';
    else if (t === 'file') type = 'file';
    else if (['', 'text', 'email', 'tel', 'url', 'number', 'date'].includes(t)) type = 'text';
    const f = { ...base, type, selector: sel(el) };
    if (el.tagName === 'SELECT') {
      f.options = [...el.options].filter((o) => o.value !== '').map((o) => txt(o));
    } else if (type === 'select') {
      f.combobox = true;
      const lb = document.getElementById(el.getAttribute('aria-controls') || `react-select-${el.id}-listbox`);
      f.options = lb ? [...lb.querySelectorAll('[role=option]')].map(txt) : [];
    }
    out.push(f);
  }
  return out;
}

async function openCombobox(page, selector) {
  try {
    await page.locator(selector).focus({ timeout: 2000 });
    await page.keyboard.press('ArrowDown');
    await page.waitForTimeout(250);
  } catch { /* not focusable: options stay as read */ }
}

export async function readFields(page) {
  // react-select renders its menu only while open, so open each combobox once to load options.
  const first = await page.evaluate(scanPage);
  for (const f of first.filter((x) => x.combobox && !x.options.length)) {
    await openCombobox(page, f.selector);
    const opts = await page.evaluate((s) => {
      const el = document.querySelector(s);
      const lb = el && document.getElementById(el.getAttribute('aria-controls') || `react-select-${el.id}-listbox`);
      return lb ? [...lb.querySelectorAll('[role=option]')].map((o) => o.textContent.replace(/\s+/g, ' ').trim()) : [];
    }, f.selector);
    await page.keyboard.press('Escape').catch(() => {});
    f.options = opts;
  }
  return first.map(({ selector, choices, ...f }) => ({
    ...f,
    locator: page.locator(selector),
    ...(choices ? { choices: choices.map((c) => ({ label: c.label, locator: page.locator(c.selector) })) } : {}),
  }));
}

const norm = (s) => String(s).toLowerCase().replace(/\s+/g, ' ').trim();

export function mapToOption(answer, options) {
  const a = norm(answer);
  if (!a) return null;
  const exact = options.filter((o) => norm(o) === a);
  if (exact.length === 1) return exact[0];
  const lead = options.filter((o) => {
    const n = norm(o);
    return n.startsWith(a) && !/[a-z0-9]/.test(n[a.length]);
  });
  return lead.length === 1 ? lead[0] : null;
}

const CONTACT = [
  [/^(legal |preferred )?(first|given) name$/, (c) => c.form_first_name],
  [/^(legal )?(last name|surname|family name)$/, (c) => c.form_last_name],
  [/^(full |legal |full legal )?name$/, (c) => c.full_name],
  [/^e-?mail( address)?$/, (c) => c.email],
  [/^(phone|mobile|telephone)( number)?$/, (c) => c.phone],
  [/^linkedin( profile)?( url)?$/, (c) => c.linkedin],
  [/^github( url| profile)?$/, (c) => c.github && (/^https?:\/\//.test(c.github) ? c.github : `https://${c.github}`)],
  [/^(portfolio|website|personal website)( url)?$/, (c) => c.portfolio_url],
  [/^(current )?location( \(city\))?$|^city$/, (c) => c.location],
];
// Only policy/data acknowledgements; "I confirm I have 5 years of X" is a factual claim, not consent.
// Bare "policy"/"terms" is not enough: "I agree to comply with the remote work policy" is a commitment.
const CONSENT_RE = /privacy (policy|notice)|terms (of service|and conditions|& conditions)|data (processing|protection)|gdpr|information (provided|submitted) is (true|accurate|correct)/i;
const RESUME_RE = /resume|\bcv\b/i;

function contactValue(label, candidate) {
  const l = norm(label).replace(/[*:]+$/, '').trim();
  for (const [re, get] of CONTACT) if (re.test(l)) return get(candidate) || null;
  return null;
}

const loadProfile = () => yaml.load(readFileSync(getProfilePath(), 'utf8'));

export async function resolveFields(fields, ctx) {
  const { bank, cvPdfPath, reportPath } = ctx;
  const candidate = (ctx.profile ?? loadProfile())?.candidate ?? {};
  const classify = ctx.classify ?? ((q, b) => classifyQuestion(b, q));
  const draft = ctx.draft ?? draftFreeText;
  const resolved = [];
  const unresolved = [];
  const reasons = new Map(); // field → why it stayed unresolved, when that is more than "no answer"

  const seen = new Map();
  for (const f of fields) if (f.label) seen.set(norm(f.label), (seen.get(norm(f.label)) ?? 0) + 1);

  for (const field of fields) {
    const done = (value, via, extra = {}) => resolved.push({ field, value, via, ...extra });
    const { label, type } = field;
    // Two fields with one label: we cannot tell which question is which, so hold both.
    if (label && seen.get(norm(label)) > 1) { unresolved.push(field); reasons.set(field, 'duplicate-label'); continue; }
    if (type === 'file') {
      if (RESUME_RE.test(label) && cvPdfPath) done(cvPdfPath, 'resume');
      else if (field.required) unresolved.push(field);
      continue;
    }
    const contact = contactValue(label, candidate);
    if (contact && !['radio', 'checkbox', 'textarea'].includes(type)) {
      const v = field.options?.length ? mapToOption(contact, field.options) : contact;
      if (v) { done(v, 'profile'); continue; }
    }
    const hit = label ? await matchQuestion(bank, label, { classify }) : null;
    if (hit) {
      const extra = { entryId: hit.entry.id };
      if (type === 'checkbox' && !field.options) {
        const yn = mapToOption(hit.entry.answer, ['Yes', 'No']);
        if (yn) { done(yn === 'Yes', hit.via, extra); continue; }
        reasons.set(field, 'no-option-match');
      } else if (field.options) {
        const v = mapToOption(hit.entry.answer, field.options);
        if (v) { done(v, hit.via, extra); continue; }
        reasons.set(field, 'no-option-match');
      } else if (type === 'text' || type === 'textarea') {
        done(String(hit.entry.answer), hit.via, extra);
        continue;
      }
    } else if (type === 'checkbox' && !field.options && field.required && CONSENT_RE.test(label) && !isLegalQuestion(label)) {
      done(true, 'consent');
      continue;
    } else if (type === 'textarea' && field.required && label && !isLegalQuestion(label)) {
      // ponytail: optional textareas are not drafted (left blank) to save Claude calls and fabrication risk.
      const text = await draft({ question: label, reportPath });
      if (text) { done(text, 'drafted'); continue; }
    }
    if (field.required) unresolved.push(field);
  }
  return { resolved, unresolved, reasons };
}

const T = { timeout: 5000 };
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const LOCATION_RE = /location|city/i;

async function fillCombobox(page, field, value) {
  // Async location search: type only the city ("Ernakulam" of "Ernakulam, Kerala, India") and pick a suggestion naming it.
  if (!field.options?.length && LOCATION_RE.test(field.label ?? '')) value = value.split(',')[0].trim();
  await field.locator.click(T);
  // react-select rebuilds its DOM per keystroke: type one char at a time through the lazy locator.
  for (const ch of value) {
    await field.locator.pressSequentially(ch, T);
    await page.waitForTimeout(100);
  }
  const lbId = await field.locator.evaluate((el) => el.getAttribute('aria-controls') || `react-select-${el.id}-listbox`, null, T);
  const opts = page.locator(`[id="${lbId.replace(/"/g, '\\"')}"] [role=option]`);
  // Known options: exact text. Async suggestions (location): only one that contains what we typed.
  const target = field.options?.length
    ? opts.filter({ hasText: new RegExp(`^\\s*${reEsc(value)}\\s*$`) })
    : opts.filter({ hasText: new RegExp(reEsc(value), 'i') });
  await target.first().click({ timeout: 3000 });
}

export async function fillFields(page, resolved, { vendor } = {}) {
  const skipped = [];
  for (const item of resolved) {
    const { field, value } = item;
    if (vendor === 'lever' && (field.type === 'radio' || field.type === 'checkbox')) { skipped.push(item); continue; }
    try {
      if (field.type === 'text' || field.type === 'textarea') await field.locator.fill(String(value), T);
      else if (field.type === 'file') await field.locator.setInputFiles(value, T);
      else if (field.type === 'select' && field.combobox) await fillCombobox(page, field, String(value));
      else if (field.type === 'select') await field.locator.selectOption({ label: String(value) }, T);
      else if (field.type === 'checkbox' && !field.choices) await field.locator.setChecked(Boolean(value), T);
      else if (field.choices) {
        const choice = field.choices.find((c) => c.label === value);
        if (!choice) throw new Error('no such option');
        const isInput = await choice.locator.evaluate((el) => el.tagName === 'INPUT', null, T);
        if (isInput) await choice.locator.check(T); else await choice.locator.click(T);
      } else throw new Error(`cannot fill ${field.type}`);
    } catch {
      await page.keyboard.press('Escape').catch(() => {});
      skipped.push(item);
    }
  }
  return { skipped };
}

const SUCCESS_RE = /thank you for applying|application (has been )?(submitted|received)/i;

export async function detectSuccess(page, vendor) {
  if (vendor === 'greenhouse' && page.url().includes('/confirmation')) return true;
  // Success text alone is not enough while the application form is still on the page.
  if (await page.locator('form').count() > 0) return false;
  const text = await page.locator('body').innerText().catch(() => '');
  return SUCCESS_RE.test(text);
}
