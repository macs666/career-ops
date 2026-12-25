import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { freshLaunchOptions } from '../../apply-scope.mjs';
import { toolRequired } from '../required-tools.mjs';

const canLaunch = await chromium.launch(freshLaunchOptions({ headless: true })).then((b) => b.close().then(() => true), () => false);
const skip = !toolRequired('browser') && !canLaunch && 'Chromium is not installed';
import { normalizeQuestion } from '../../autopilot/answer-bank.mjs';
import { readFields, resolveFields, mapToOption, fillFields, detectSuccess } from '../../autopilot/form.mjs';

const FIX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const profile = { candidate: {
  form_first_name: 'Muhammed Azhar', form_last_name: 'C S', full_name: 'Muhammed Azhar C S',
  email: 'jane@example.com', phone: '+91 90000 00000', location: 'Kochi, India',
  linkedin: 'https://linkedin.com/in/example', github: 'github.com/example', portfolio_url: 'https://example.dev',
} };
const entry = (label, answer, kind = 'fact') =>
  ({ id: normalizeQuestion(label).replace(/[^a-z0-9]+/g, '-').slice(0, 40), canonical_question: normalizeQuestion(label), aliases: [], answer, kind });
const spy = (ret = null) => { const f = async (...a) => { f.calls.push(a); return ret; }; f.calls = []; return f; };

let browser;
before(async () => { if (skip) return; browser = await chromium.launch(freshLaunchOptions({ headless: true })); });
after(async () => { await browser?.close(); });
const open = async (fixture) => {
  const page = await browser.newPage();
  await page.goto(pathToFileURL(join(FIX, `${fixture}.html`)).href);
  return page;
};
const inline = async (html) => { const page = await browser.newPage(); await page.setContent(html); return page; };
const byLabel = (fields, prefix) => fields.find((f) => f.label.startsWith(prefix));

test('mapToOption', () => {
  assert.equal(mapToOption('Yes', ['Yes, I am authorized', 'No']), 'Yes, I am authorized');
  assert.equal(mapToOption('Yes', ['Yes - with sponsorship', 'Yes - without sponsorship', 'No']), null);
  assert.equal(mapToOption('no', ['Yes', 'No']), 'No');
  assert.equal(mapToOption('Maybe', ['Yes', 'No']), null);
  assert.equal(mapToOption('Yes', ['Yesterday', 'No']), null);
});

test('greenhouse fixture: required unknown question → unresolved', { skip }, async () => {
  const page = await open('greenhouse');
  const fields = await readFields(page);
  const L = (p) => byLabel(fields, p).label;
  const bank = { entries: [
    entry('Country', 'India +91'),
    entry(L('Are you currently based in any'), 'Other'),
    entry(L('Will you require Visa Sponsorship'), 'Yes', 'legal'),
    entry(L('Your authorization to work'), byLabel(fields, 'Your authorization to work').options[0], 'legal'),
    entry(L('Do you live in one of the following states'), 'No'),
    entry(L('By submitting my application'), 'Acknowledge/Confirm'),
    entry(L('Please double-check'), 'I have reviewed and confirmed'),
  ] };
  const classify = spy(null); const draft = spy('x');
  const { resolved, unresolved } = await resolveFields(fields, { bank, profile, cvPdfPath: '/tmp/cv.pdf', reportPath: 'r.md', vendor: 'greenhouse', classify, draft });
  assert.deepEqual(unresolved.map((f) => f.label), ['Where did you first hear about this role?']);
  const val = (p) => resolved.find((r) => r.field.label.startsWith(p))?.value;
  assert.equal(val('First Name'), 'Muhammed Azhar');
  assert.equal(val('Last Name'), 'C S');
  assert.equal(val('Github'), 'https://github.com/example');
  assert.equal(val('Location (City)'), 'Kochi, India');
  assert.equal(val('Resume/CV'), '/tmp/cv.pdf');
  assert.equal(val('Country'), 'India +91');
  assert.equal(val('Please double-check'), byLabel(fields, 'Please double-check').options[0]);
  assert.equal(val('How would you describe your gender'), undefined, 'optional EEO left blank');
  assert.equal(draft.calls.length, 0);
  assert.ok(classify.calls.every(([q]) => !/visa|gender/i.test(q)), 'legal questions never classified');
  await page.close();
});

test('legal question never drafted', { skip }, async () => {
  const page = await inline('<form><label for="v">Describe your visa situation</label><textarea id="v" required></textarea></form>');
  const fields = await readFields(page);
  const draft = spy('I need a visa');
  const { resolved, unresolved } = await resolveFields(fields, { bank: { entries: [] }, profile, classify: spy(null), draft });
  assert.equal(resolved.length, 0);
  assert.deepEqual(unresolved.map((f) => f.label), ['Describe your visa situation']);
  assert.equal(draft.calls.length, 0);
  await page.close();
});

test('optional unknown field left blank, not held', { skip }, async () => {
  const page = await inline(`<form><label for="a">Favourite colour</label><input id="a">
    <label for="b">Anything else?</label><textarea id="b"></textarea></form>`);
  const fields = await readFields(page);
  const draft = spy('text');
  const { resolved, unresolved } = await resolveFields(fields, { bank: { entries: [] }, profile, classify: spy(null), draft });
  assert.deepEqual([resolved.length, unresolved.length, draft.calls.length], [0, 0, 0]);
  await page.close();
});

test('ashby fixture: drafts required free text, maps yes/no toggle', { skip }, async () => {
  const page = await open('ashby');
  const fields = await readFields(page);
  assert.deepEqual(byLabel(fields, 'Are you based in a EU').options, ['Yes', 'No']);
  const bank = { entries: [
    entry('Are you based in a EU or equivalent timezone?', 'no'),
    { ...entry('notice period', '30 days'), id: 'notice' },
  ] };
  const classify = spy(null);
  const draft = spy('Drafted answer.');
  const { resolved, unresolved } = await resolveFields(fields, { bank, profile, cvPdfPath: '/tmp/cv.pdf', reportPath: 'r.md', classify, draft });
  const get = (p) => resolved.find((r) => r.field.label.startsWith(p));
  assert.equal(get('Name').value, 'Muhammed Azhar C S');
  assert.equal(get('Resume').value, '/tmp/cv.pdf');
  assert.equal(get('Are you based in a EU').value, 'No');
  assert.equal(get('Notice').value, '30 days');
  assert.equal(get('Notice').via, 'exact', 'nbsp-spaced label normalizes to the canonical');
  assert.equal(get('Cover letter').via, 'drafted');
  assert.equal(draft.calls.length, 4);
  assert.deepEqual(draft.calls[0][0], { question: 'Cover letter', reportPath: 'r.md' });
  assert.deepEqual(unresolved.map((f) => f.label), ['What country are you based in?']);
  await page.close();
});

test('classified match is reported with entry id', { skip }, async () => {
  const page = await inline('<form><label for="n">How soon can you start?</label><input id="n" required></form>');
  const fields = await readFields(page);
  const bank = { entries: [{ ...entry('notice period', '30 days'), id: 'notice' }] };
  const { resolved } = await resolveFields(fields, { bank, profile, classify: async () => ({ id: 'notice', confidence: 0.95 }), draft: spy() });
  assert.deepEqual([resolved[0].value, resolved[0].via, resolved[0].entryId], ['30 days', 'classified', 'notice']);
  assert.deepEqual(bank.entries[0].aliases, ['how soon can you start']);
  await page.close();
});

test('lever fixture: unmappable select answer → unresolved; checkbox groups read', { skip }, async () => {
  const page = await open('lever');
  const fields = await readFields(page);
  assert.equal(byLabel(fields, 'Resume/CV').type, 'file');
  assert.equal(byLabel(fields, 'Language Skill').type, 'checkbox');
  const uni = byLabel(fields, 'Which university');
  const bank = { entries: [entry(uni.label, 'MIT')] };
  const { unresolved } = await resolveFields([uni], { bank, profile, classify: spy(null), draft: spy() });
  assert.deepEqual(unresolved, [uni]);
  await page.close();
});

test('consent checkbox checked; other checkbox through the bank', { skip }, async () => {
  const page = await inline(`<form>
    <label><input type="checkbox" name="c1" required> I have read the privacy policy and agree</label>
    <label><input type="checkbox" name="c2" required> I am willing to relocate</label></form>`);
  const fields = await readFields(page);
  const bank = { entries: [entry('I am willing to relocate', 'No')] };
  const { resolved, unresolved } = await resolveFields(fields, { bank, profile, classify: spy(null), draft: spy() });
  assert.deepEqual(resolved.map((r) => [r.value, r.via]), [[true, 'consent'], [false, 'exact']]);
  assert.equal(unresolved.length, 0);
  await page.close();
});

test('fillFields: lever fills text, skips radio/checkbox', { skip }, async () => {
  const page = await open('lever');
  const fields = await readFields(page);
  const resolved = [
    { field: byLabel(fields, 'Full name'), value: 'Muhammed Azhar C S' },
    { field: byLabel(fields, 'Which university'), value: 'Aalto University' },
    { field: byLabel(fields, 'Are you a Singapore citizen'), value: 'No' },
  ];
  const { skipped } = await fillFields(page, resolved, { vendor: 'lever' });
  assert.deepEqual(skipped.map((s) => s.field.label), ['Are you a Singapore citizen?']);
  assert.equal(await page.locator('input[name=name]').inputValue(), 'Muhammed Azhar C S');
  assert.equal(await page.locator('select').first().inputValue(), 'Aalto University');
  await page.close();
});

test('fillFields: greenhouse file + radio choice + react-select-like combobox', { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'form-test-'));
  const cv = join(dir, 'cv.pdf'); writeFileSync(cv, '%PDF-1.4');
  const page = await inline(`<form>
    <label for="resume">Resume</label><input type="file" id="resume">
    <label for="r">Remote?</label><label><input type="radio" name="r" value="1"> Yes</label><label><input type="radio" name="r" value="0"> No</label>
    <label id="q-label" for="q">Hear about us?</label>
    <div class="select__control"><input id="q" role="combobox" aria-labelledby="q-label" aria-required="true"></div><div id="picked"></div>
    <script>
      const q = document.getElementById('q');
      const all = ['LinkedIn', 'Referral', 'Other'];
      const render = (open) => {
        document.getElementById('react-select-q-listbox')?.remove();
        if (!open) return;
        const lb = document.createElement('div'); lb.id = 'react-select-q-listbox'; lb.setAttribute('role', 'listbox');
        for (const o of all.filter((x) => x.toLowerCase().includes(q.value.toLowerCase()))) {
          const d = document.createElement('div'); d.setAttribute('role', 'option'); d.textContent = o;
          d.onclick = () => { document.getElementById('picked').textContent = o; q.value = ''; render(false); };
          lb.append(d);
        }
        q.closest('.select__control').after(lb);
      };
      q.addEventListener('keydown', (e) => { if (e.key === 'ArrowDown') render(true); if (e.key === 'Escape') render(false); });
      q.addEventListener('input', () => render(true));
      q.addEventListener('click', () => render(true));
    </script></form>`);
  const fields = await readFields(page);
  assert.deepEqual(byLabel(fields, 'Hear about').options, ['LinkedIn', 'Referral', 'Other']);
  assert.deepEqual(byLabel(fields, 'Remote').options, ['Yes', 'No']);
  const resolved = [
    { field: byLabel(fields, 'Resume'), value: cv },
    { field: byLabel(fields, 'Remote'), value: 'No' },
    { field: byLabel(fields, 'Hear about'), value: 'Referral' },
  ];
  const { skipped } = await fillFields(page, resolved, { vendor: 'greenhouse' });
  assert.equal(skipped.length, 0);
  assert.equal(await page.locator('#resume').evaluate((e) => e.files[0].name), 'cv.pdf');
  assert.equal(await page.locator('input[value="0"]').isChecked(), true);
  assert.equal(await page.locator('#picked').textContent(), 'Referral');
  await page.close();
});

test('detectSuccess', { skip }, async () => {
  const ok = await inline('<h1>Thank you for applying!</h1>');
  assert.equal(await detectSuccess(ok, 'lever'), true);
  const ok2 = await inline('<p>Your application has been submitted.</p>');
  assert.equal(await detectSuccess(ok2, 'ashby'), true);
  const no = await inline('<form><button>Submit application</button></form>');
  assert.equal(await detectSuccess(no, 'greenhouse'), false);
  const dir = mkdtempSync(join(tmpdir(), 'form-test-'));
  writeFileSync(join(dir, 'confirmation.html'), '<p>Done</p>');
  const conf = await browser.newPage();
  await conf.goto(pathToFileURL(join(dir, 'confirmation.html')).href);
  assert.equal(await detectSuccess(conf, 'greenhouse'), true);
  assert.equal(await detectSuccess(conf, 'lever'), false);
  for (const p of [ok, ok2, no, conf]) await p.close();
});

// ---- Fix round 1 regressions ----

test('I1: contact step is anchored and never fills a textarea', { skip }, async () => {
  const page = await inline(`<form>
    <label for="a">How did you hear about us? (LinkedIn, Indeed, referral)</label><input id="a" required>
    <label for="b">Describe a GitHub project you are proud of</label><textarea id="b" required></textarea>
    <label for="c">Referrer first name</label><input id="c" required>
    <label for="d">LinkedIn URL</label><input id="d"></form>`);
  const fields = await readFields(page);
  const draft = spy('Drafted.');
  const { resolved, unresolved } = await resolveFields(fields, { bank: { entries: [] }, profile, classify: spy(null), draft });
  assert.deepEqual(resolved.map((r) => [r.field.label, r.via]), [
    ['Describe a GitHub project you are proud of', 'drafted'], ['LinkedIn URL', 'profile']]);
  assert.deepEqual(unresolved.map((f) => f.label), ['How did you hear about us? (LinkedIn, Indeed, referral)', 'Referrer first name']);
  await page.close();
});

test('I2a: a select whose question sits in a div gets its own label, not the previous field\'s', { skip }, async () => {
  const page = await inline(`<form>
    <div><label for="r">Are you willing to relocate?</label><select id="r" required><option>Yes</option><option>No</option></select></div>
    <div class="field"><div class="q">Do you need visa sponsorship?</div><select name="s" required><option>Yes</option><option>No</option></select></div>
    <div class="field"><select name="t" required><option>Yes</option><option>No</option></select></div></form>`);
  const fields = await readFields(page);
  assert.deepEqual(fields.map((f) => f.label), ['Are you willing to relocate?', 'Do you need visa sponsorship?', '']);
  const bank = { entries: [entry('Are you willing to relocate?', 'Yes')] };
  const { resolved, unresolved } = await resolveFields(fields, { bank, profile, classify: spy(null), draft: spy() });
  assert.deepEqual(resolved.map((r) => r.field.label), ['Are you willing to relocate?']);
  assert.equal(unresolved.length, 2);
  await page.close();
});

test('I2b: radio group with label-for options takes its question, not an option label', { skip }, async () => {
  const page = await inline(`<form><div><p>Are you open to night shifts?</p>
    <label for="y">Yes</label><input type="radio" name="shift" id="y" required>
    <label for="n">No</label><input type="radio" name="shift" id="n" required></div>
    <fieldset><legend>Preferred contact?</legend><label for="e">Email</label><input type="radio" name="pc" id="e"><label for="p">Phone</label><input type="radio" name="pc" id="p"></fieldset></form>`);
  const fields = await readFields(page);
  assert.deepEqual(fields.map((f) => [f.label, f.options]), [
    ['Are you open to night shifts?', ['Yes', 'No']], ['Preferred contact?', ['Email', 'Phone']]]);
  await page.close();
});

test('I2c: two fields sharing a label are both held', { skip }, async () => {
  const page = await inline(`<form><label>Start date <input name="a"></label><label>Start date <input name="b"></label></form>`);
  const fields = await readFields(page);
  const bank = { entries: [entry('Start date', 'ASAP')] };
  const { resolved, unresolved } = await resolveFields(fields, { bank, profile, classify: spy(null), draft: spy() });
  assert.deepEqual([resolved.length, unresolved.length], [0, 2]);
  await page.close();
});

test('I3: factual "I confirm/I agree" checkboxes are not consent; bank beats consent', { skip }, async () => {
  const page = await inline(`<form>
    <label><input type="checkbox" name="a" required> I confirm I have 5+ years of Rust experience</label>
    <label><input type="checkbox" name="b" required> I agree to relocate to our NYC office</label>
    <label><input type="checkbox" name="c" required> I agree to the processing of my data per the privacy policy</label>
    <label><input type="checkbox" name="d" required> I accept the terms and conditions</label></form>`);
  const fields = await readFields(page);
  const bank = { entries: [entry('I accept the terms and conditions', 'No')] };
  const { resolved, unresolved } = await resolveFields(fields, { bank, profile, classify: spy(null), draft: spy() });
  assert.deepEqual(resolved.map((r) => [r.field.name, r.value, r.via]), [['c', true, 'consent'], ['d', false, 'exact']]);
  assert.deepEqual(unresolved.map((f) => f.name), ['a', 'b']);
  await page.close();
});

const twoCombos = `<form>
  <label id="a-label" for="a">First?</label><div class="select__control"><input id="a" role="combobox" aria-labelledby="a-label"></div>
  <div id="react-select-a-listbox" role="listbox"><div role="option" onclick="picked.textContent='a:Other'">Other</div></div>
  <label id="b-label" for="b">Second?</label><div class="select__control"><input id="b" role="combobox" aria-labelledby="b-label"></div>
  <div id="react-select-b-listbox" role="listbox"><div role="option" onclick="picked.textContent='b:Other'">Other</div></div>
  <label id="c-label" for="c">City</label><div class="select__control"><input id="c" role="combobox" aria-labelledby="c-label"></div>
  <div id="picked"></div>
  <script>
    const c = document.getElementById('c');
    c.addEventListener('input', () => {
      document.getElementById('react-select-c-listbox')?.remove();
      const lb = document.createElement('div'); lb.id = 'react-select-c-listbox'; lb.setAttribute('role', 'listbox');
      for (const o of window.suggest ?? []) { const d = document.createElement('div'); d.setAttribute('role', 'option'); d.textContent = o; d.onclick = () => { picked.textContent = 'c:' + o; }; lb.append(d); }
      c.closest('.select__control').after(lb);
    });
  </script></form>`;

test('M1: combobox option is clicked inside its own listbox', { skip }, async () => {
  const page = await inline(twoCombos);
  const fields = await readFields(page);
  const { skipped } = await fillFields(page, [{ field: byLabel(fields, 'Second'), value: 'Other' }], { vendor: 'greenhouse' });
  assert.equal(skipped.length, 0);
  assert.equal(await page.locator('#picked').textContent(), 'b:Other');
  await page.close();
});

test('M2: empty-options combobox only accepts a suggestion containing the typed value', { skip }, async () => {
  const page = await inline(twoCombos);
  const fields = await readFields(page);
  const city = byLabel(fields, 'City');
  assert.deepEqual(city.options, []);
  await page.evaluate(() => { window.suggest = ['Paris, France']; });
  assert.equal((await fillFields(page, [{ field: city, value: 'Kochi' }], { vendor: 'greenhouse' })).skipped.length, 1);
  assert.equal(await page.locator('#picked').textContent(), '');
  await page.locator('#c').fill('');
  await page.evaluate(() => { window.suggest = ['Paris, France', 'Kochi, Kerala, India']; });
  assert.equal((await fillFields(page, [{ field: city, value: 'kochi' }], { vendor: 'greenhouse' })).skipped.length, 0);
  assert.equal(await page.locator('#picked').textContent(), 'c:Kochi, Kerala, India');
  await page.close();
});

test('M3: success text while the form is still present is not success', { skip }, async () => {
  const page = await inline('<p>Thank you for applying!</p><form><input name="x"><button>Submit</button></form>');
  assert.equal(await detectSuccess(page, 'greenhouse'), false);
  await page.close();
});

test('M4: CSS-hidden fields skipped; a bad field fails fast into skipped', { skip }, async () => {
  const page = await inline(`<form><div style="display:none"><label for="h">Hidden Q</label><input id="h" required></div>
    <label for="v">Visible Q</label><input id="v" required></form>`);
  const fields = await readFields(page);
  assert.deepEqual(fields.map((f) => f.label), ['Visible Q']);
  const t0 = Date.now();
  const { skipped } = await fillFields(page, [{ field: { type: 'text', label: 'gone', locator: page.locator('#nope') }, value: 'x' }], {});
  assert.equal(skipped.length, 1);
  assert.ok(Date.now() - t0 < 8000, 'per-field timeout');
  await page.close();
});

// ---- final fix wave ----

test('consent: a work-policy commitment is not auto-checked; a privacy notice is', { skip }, async () => {
  const page = await inline(`<form>
    <label><input type="checkbox" name="a" required> I agree to comply with the remote work policy</label>
    <label><input type="checkbox" name="b" required> I accept the terms of use</label>
    <label><input type="checkbox" name="c" required> I have read the privacy notice</label></form>`);
  const fields = await readFields(page);
  const { resolved, unresolved } = await resolveFields(fields, { bank: { entries: [] }, profile, classify: spy(null), draft: spy() });
  assert.deepEqual(resolved.map((r) => [r.field.name, r.via]), [['c', 'consent']]);
  assert.deepEqual(unresolved.map((f) => f.name), ['a', 'b']);
  await page.close();
});

test('I1: unresolved reasons: duplicate label and an answer that matches no option', { skip }, async () => {
  const fields = [
    { label: 'Start date', name: 'a', type: 'text', required: true },
    { label: 'Start date', name: 'b', type: 'text', required: true },
    { label: 'Country', name: 'c', type: 'select', options: ['India', 'Germany'], required: true },
  ];
  const bank = { entries: [entry('Country', 'Atlantis')] };
  const { unresolved, reasons } = await resolveFields(fields, { bank, profile, classify: spy(null), draft: spy() });
  assert.deepEqual(unresolved.map((f) => [f.name, reasons.get(f)]), [['a', 'duplicate-label'], ['b', 'duplicate-label'], ['c', 'no-option-match']]);
});

test('I9: location combobox types only the city and picks the suggestion naming it', { skip }, async () => {
  const page = await inline(twoCombos);
  const city = byLabel(await readFields(page), 'City');
  await page.evaluate(() => { window.suggest = ['Kerala, India', 'Ernakulam, Kerala, India']; });
  assert.equal((await fillFields(page, [{ field: city, value: 'Ernakulam, Kerala, India' }], { vendor: 'greenhouse' })).skipped.length, 0);
  assert.equal(await page.locator('#c').inputValue(), 'Ernakulam');
  assert.equal(await page.locator('#picked').textContent(), 'c:Ernakulam, Kerala, India');
  await page.locator('#c').fill('');
  await page.evaluate(() => { window.suggest = ['Kerala, India']; picked.textContent = ''; });
  assert.equal((await fillFields(page, [{ field: city, value: 'Ernakulam, Kerala, India' }], { vendor: 'greenhouse' })).skipped.length, 1);
  assert.equal(await page.locator('#picked').textContent(), '');
  await page.close();
});
