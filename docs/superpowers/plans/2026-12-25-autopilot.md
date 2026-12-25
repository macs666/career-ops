# Job-Search Autopilot Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Twice a day on his Mac, the autopilot scans for remote-anywhere roles, scores them, auto-submits Greenhouse applications whose every question is answerable from stored facts, and holds everything else. A Google Sheet shows him the held items and takes his answers on his phone.

**Architecture:** A self-contained `autopilot/` folder (not upstream, so merges never touch it) orchestrates existing career-ops scripts. Headless Claude runs under the MazharCS clauth profile for triage, evaluation and free-text drafting. Playwright fills forms from a YAML answer bank. A fetch-based Sheets REST client mirrors the tracker and reads the morning answers.

**Tech Stack:** Node.js ESM (`.mjs`), `node:test`, Playwright (already installed), js-yaml (already installed), Google Sheets REST v4 via `fetch`, macOS launchd, `clauth start MazharCS -p`.

**Spec:** `docs/superpowers/specs/2026-12-25-autopilot-design.md`

## Global Constraints

- No new npm dependencies.
- Every Claude worker is launched as `clauth start MazharCS -p "<prompt>" --allowedTools "<list>" --disallowedTools "<list>"`. Never `--dangerously-skip-permissions` or any blanket auto-approve.
- Gates: score ≥ 4.0; remote with no country/region restriction (unclear = fail); no application to the same company in the last 90 days; ≤ 10 submissions per local day; ≤ 15 full evaluations per run.
- Unattended submit happens on **Greenhouse only**. Lever and Ashby are fill-only, then a "finish & submit" row. Every other ATS gets an "approve agent apply" row.
- `legal` bank entries match by exact or alias only, never by classifier.
- Tracker writes only via `merge-tracker.mjs` (new rows) and `set-status.mjs` (updates). Report numbers only via `reserve-report-num.mjs`.
- Paths are resolved through `path-resolver.mjs` (`getDataRoot()`), never `__dirname`, for user-layer files.
- User-layer state lives in `data/answer-bank.yml`, `data/autopilot/state.json` and `data/autopilot/logs/`. Secrets live in `.env`: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`, `AUTOPILOT_SHEET_ID`.
- Sheet tabs are named exactly `Applications`, `Morning`, `Replies`.
- `--dry-run` must never click a submit button.

## Review Focus

1. **Crash after clicking Submit, before `set-status`.** The rerun must not submit again. Record `submitting` in state before the click; a job found in `submitting` on restart becomes a "verify by hand" Morning row, never a re-click. → Task 7 test.
2. **Stored answer doesn't exactly match a select's options.** Example: bank says "Yes", options are "Yes, I am authorized" / "No". Map only on a unique case-insensitive prefix or exact match; otherwise the field is unresolved (hold). → Task 5 test.
3. **Two runs at once** (launchd firing on wake plus a manual run). The second exits with code 0 and logs `locked`; a lock held by a dead PID is taken over. → Task 8 test.
4. **Claude usage limit or a non-zero exit mid-evaluation.** The run stops evaluating, leaves the remaining jobs queued for the next run, and still syncs the Sheet. → Task 8 test.
5. **Google auth expired or offline.** Sheet sync fails soft: log it, keep the local state, retry next run. Morning answers are not lost, because rows are only marked done after the bank write succeeds. → Task 6 test.

---

### Task 1: Fork, rule change and targeting

**Files:**
- Modify: `AGENTS.md` (Ethical Use, Apply scope), `modes/apply.md` (Unattended runs paragraph, line 7)
- Modify (user layer): `modes/_custom.md`, `modes/_profile.md`, `modes/_brief.md`, `portals.yml`
- Create: `docs/FORK.md` (the merge-based update steps)

- [ ] **Step 1: Fork and set remotes**

Run: `gh repo fork santifer/career-ops --clone=false` (as macs666; if `gh` is logged in as beyome-dev, have him fork in the browser). Then:
```bash
git remote rename origin upstream
git remote add origin git@github.com-macs666:macs666/career-ops.git
git push -u origin autopilot
```
Expected: `git remote -v` shows origin = macs666 and upstream = santifer.

- [ ] **Step 2: Rule change**

In AGENTS.md "Ethical Use", replace the NEVER-submit bullet with: *Submit only through the autopilot gates in `modes/_custom.md` → "Autopilot", or after the user sets `go` on that application's Sheet row. Otherwise stop before Submit.* Make the same change to the last bullet of "Apply scope" and to the "never submit" clause in `modes/apply.md` line 7. In `modes/_custom.md`, add an `## Autopilot` section listing the Global Constraints gate values and the standing authorization dated 2026-12-25.

- [ ] **Step 3: Personalize targeting with him (interactive)**

Fill `modes/_profile.md` (portfolio, negotiationScripts, locationPolicy) and `modes/_brief.md` from cv.md and `config/profile.yml`, confirming each with him. Rebuild `portals.yml`:
- `title_filter` / `search_queries` for remote backend, Go, Node, platform and AI-engineer titles
- disable the Spain, Turkey and DevRel/PM queries
- add remote-first global-hiring companies via the `discover` mode

Run: `node doctor.mjs --json` → `unpersonalized: []`. Run: `node validate-portals.mjs` → exit 0.

- [ ] **Step 4: Write `docs/FORK.md`**, covering `git fetch upstream --tags && git merge career-ops-vX.Y.Z`, how to resolve the AGENTS.md conflict by keeping the autopilot wording, and "never run `update-system.mjs apply`". Also add a one-line pointer in `modes/_custom.md` so agents read it.

- [ ] **Step 5: Commit** — `git commit -m "chore(fork): autopilot rules, targeting, fork update steps"`

---

### Task 2: Answer bank

**Files:**
- Create: `autopilot/answer-bank.mjs`, `tests/autopilot/answer-bank.test.mjs`

**Interfaces:**
- Produces:
  - `normalizeQuestion(text: string): string` (lowercase, trim, collapse whitespace, strip trailing `*`/`:`/`?` and a "(required)"/"(optional)" suffix)
  - `isLegalQuestion(text: string): boolean`
  - `loadBank(path?: string): Bank` (`{ entries: Entry[] }`; missing file → empty)
  - `saveBank(bank: Bank, path?: string): void` (atomic: write tmp, then rename)
  - `matchQuestion(bank, question, { classify? }): Promise<{ entry: Entry, via: 'exact'|'alias'|'classified' } | null>`
  - `addAnswer(bank, { question, answer, kind, scope? }): Entry` (`source: 'user YYYY-MM-DD'`; an existing exact match updates `answer` and pushes no duplicate)
  - `Entry = { id, canonical_question, aliases: string[], answer, kind: 'fact'|'legal'|'freetext-template', scope?: string, source }`
- Default path: `join(getDataRoot(), 'data/answer-bank.yml')`.

- [ ] **Step 1: Write the failing tests**

```js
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
  const bank = { entries: [
    { id: 'salary', canonical_question: 'salary expectations', aliases: ['expected ctc'], answer: '...', kind: 'fact', source: 'user 2026-12-25' },
    { id: 'us-auth', canonical_question: 'are you legally authorized to work in the us', aliases: [], answer: 'No', kind: 'legal', source: 'user 2026-12-25' } ] };
  assert.equal((await matchQuestion(bank, 'Expected CTC?')).via, 'alias');
  const classify = async () => ({ id: 'us-auth', confidence: 0.99 });
  assert.equal(await matchQuestion(bank, 'Can you work in America without sponsorship?', { classify }), null);
  const classify2 = async () => ({ id: 'salary', confidence: 0.95 });
  assert.equal((await matchQuestion(bank, 'Desired compensation', { classify: classify2 })).via, 'classified');
  const low = async () => ({ id: 'salary', confidence: 0.6 });
  assert.equal(await matchQuestion(bank, 'Desired compensation', { classify: low }), null);
});
test('classified match appends alias; save/load round-trips', async () => { /* tmp dir; after classified match, saveBank, loadBank → aliases includes 'desired compensation' */ });
```

- [ ] **Step 2: Run** `node --test tests/autopilot/answer-bank.test.mjs`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement.** Classified threshold: `confidence >= 0.9` and `entry.kind === 'fact'`. `isLegalQuestion` is a keyword regex over: authoriz, sponsor, visa, citizen, work permit, right to work, legal, disab, veteran, gender, race, ethnic, pronoun, sexual orientation, background check, criminal, convict.
- [ ] **Step 4: Run tests.** Expected: PASS.
- [ ] **Step 5: Commit** — `feat(autopilot): answer bank`

---

### Task 3: Gates and routing

**Files:**
- Create: `autopilot/gates.mjs`, `tests/autopilot/gates.test.mjs`

**Interfaces:**
- Consumes: `atsVendorOf(url)` from `ats-vendor.mjs`; tracker rows from `tracker-parse.mjs`.
- Produces:
  - `isRemoteAnywhere(locationText: string, jdText?: string): boolean`
  - `evaluateGates(job, ctx): { pass: boolean, reasons: string[] }`, where `job = { company, score, location, jdText }` and `ctx = { trackerRows, submittedToday: number, today: 'YYYY-MM-DD', blacklist: string[] }`
  - `routeFor(applyUrl: string): 'submit-greenhouse' | 'fill-lever' | 'fill-ashby' | 'agent'`

- [ ] **Step 1: Write failing tests**

```js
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
});
test('routing', () => {
  assert.equal(routeFor('https://job-boards.greenhouse.io/vercel/jobs/123'), 'submit-greenhouse');
  assert.equal(routeFor('https://jobs.lever.co/x/abc/apply'), 'fill-lever');
  assert.equal(routeFor('https://jobs.ashbyhq.com/x/abc'), 'fill-ashby');
  assert.equal(routeFor('https://acme.wd1.myworkdayjobs.com/x'), 'agent');
});
```

- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** The 90-day check compares company names case-insensitively against rows with status in `Applied|Responded|Assessment|Interview|Offer|Rejected`. Restriction phrases in the JD: "must be based in", "must reside in", "eligible to work in the", "located in the", followed by a country/region.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** — `feat(autopilot): gates and ATS routing`

---

### Task 4: Claude worker wrapper

**Files:**
- Create: `autopilot/claude.mjs`, `tests/autopilot/claude.test.mjs`

**Interfaces:**
- Produces:
  - `runClaude({ prompt, kind: 'triage'|'evaluate'|'draft'|'classify'|'apply', timeoutMs, spawn? }): Promise<{ ok: boolean, text: string, limitHit: boolean }>`
  - `classifyQuestion(bank, question): Promise<{ id, confidence } | null>` (passed as `classify` to `matchQuestion`)
  - `draftFreeText({ question, reportPath }): Promise<string | null>` (null if `verify-cv-facts.mjs` fails)
- Tool scopes: `triage`, `evaluate`, `draft` and `classify` reuse the read-only scopes from `web/src/lib/claude-invocation.mjs` (import `scopeFrom`; evaluate's scope for evaluate, research's for the rest). The evaluate report is persisted by the harness with `persist-evaluation-report.mjs`, not by the worker. `apply` gets Read, Bash(node:*) and the Playwright MCP tools, used only for a morning `go`.
- `limitHit`: true when the exit is non-zero and stdout/stderr matches `/usage limit|rate limit|limit reached/i`.

- [ ] **Step 1: Write failing tests** with an injected `spawn` fake that asserts `argv[0] === 'clauth'`, `argv.slice(1,3)` equals `['start','MazharCS']`, `-p` is present, `--allowedTools` is present and no `--dangerously-skip-permissions` is present. A fake exit of 1 with stderr "Claude usage limit reached" → `limitHit: true`. A fake `verify-cv-facts` failure → `draftFreeText` returns null.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** `classifyQuestion`'s prompt lists the bank's `id: canonical_question` pairs and asks for JSON `{"id": ..., "confidence": 0-1}` or `null`. Parse defensively: invalid JSON → null.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** — `feat(autopilot): headless claude wrapper on MazharCS`

---

### Task 5: Form reader and filler

**Files:**
- Create: `autopilot/form.mjs`, `tests/autopilot/form.test.mjs`, `tests/autopilot/fixtures/{greenhouse,lever,ashby}.html` (trimmed copies of real forms saved by hand)

**Interfaces:**
- Consumes: `matchQuestion`, `isLegalQuestion` (Task 2); `draftFreeText`, `classifyQuestion` (Task 4); `freshLaunchOptions` from `apply-scope.mjs`.
- Produces:
  - `readFields(page): Promise<Field[]>`, where `Field = { label, name, type: 'text'|'textarea'|'select'|'radio'|'checkbox'|'file'|'unknown', required, options?: string[], locator }`
  - `resolveFields(fields, ctx): Promise<{ resolved: Array<{ field, value }>, unresolved: Field[] }>`, where `ctx = { bank, profile, cvPdfPath, reportPath, vendor }`
  - `mapToOption(answer: string, options: string[]): string | null`
  - `fillFields(page, resolved, { vendor }): Promise<{ skipped: Array<{ field, value }> }>` (Lever: radio/checkbox go to `skipped`)
  - `detectSuccess(page, vendor): Promise<boolean>`
- Resolution order per field: resume upload → `cvPdfPath`; standard contact fields (name, email, phone, LinkedIn, GitHub, location) → `config/profile.yml` (name split per the user's form rule: first "Muhammed Azhar", last "C S"); otherwise `matchQuestion`; for an unmatched non-legal `textarea`, try `draftFreeText`; otherwise unresolved. An optional field that stays unresolved is left blank, not held.

- [ ] **Step 1: Write failing tests**

```js
test('mapToOption', () => {
  assert.equal(mapToOption('Yes', ['Yes, I am authorized', 'No']), 'Yes, I am authorized');
  assert.equal(mapToOption('Yes', ['Yes - with sponsorship', 'Yes - without sponsorship', 'No']), null);
  assert.equal(mapToOption('no', ['Yes', 'No']), 'No');
  assert.equal(mapToOption('Maybe', ['Yes', 'No']), null);
});
test('greenhouse fixture: required unknown question → unresolved', async () => {
  // launch chromium headless on file:// fixture; readFields; resolveFields with a bank lacking one required custom question
  // assert unresolved.length === 1 and its label matches the fixture's custom question
});
test('legal question never drafted', async () => { /* bank empty, required textarea "Describe your visa situation" → unresolved, draftFreeText not called */ });
test('optional unknown field left blank, not held', async () => { /* ... */ });
```

- [ ] **Step 2: Run** `node --test tests/autopilot/form.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.** Labels come from `<label for>`, `aria-label`, or the nearest preceding label/legend. Follow the react-select handling in `modes/apply.md` lines ~536–545 (re-query the locator on each keystroke). `detectSuccess`: Greenhouse URL contains `/confirmation`, or the page text matches `/thank you for applying|application (has been )?(submitted|received)/i`.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** — `feat(autopilot): form reader, resolver, filler`

---

### Task 6: Google auth and Sheet sync

**Files:**
- Create: `autopilot/google-auth.mjs` (one-time CLI), `autopilot/sheets.mjs`, `tests/autopilot/sheets.test.mjs`

**Interfaces:**
- Produces:
  - `getAccessToken(env, fetchImpl?): Promise<string>` (refresh-token grant against `https://oauth2.googleapis.com/token`)
  - `ensureTabs(sheetId, token)` (creates `Applications`, `Morning` and `Replies` with headers if missing)
  - `syncApplications(sheetId, token, trackerRows)` (clear `Applications!A2:K` and write all rows; one-way)
  - `readMorning(sheetId, token): Promise<MorningRow[]>`
  - `upsertMorning(sheetId, token, rows: MorningRow[])` (keyed by `row_id` in column A, never by position)
  - `markMorningDone(sheetId, token, rowIds: string[])`
  - `MorningRow = { row_id, type: 'question'|'finish & submit'|'approve agent apply'|'verify by hand', company, role, question, suggested, your_answer, go, state }`
- Headers: Applications = `# | Company | Role | Score | Status | Applied | ATS | URL | Report | Last update | Notes`. Morning = `Row ID | Type | Company | Role | Question | Suggested answer | Your answer | Go | State`.
- `google-auth.mjs`: loopback OAuth on `http://127.0.0.1:<random port>`, scopes `spreadsheets` and `gmail.readonly` (the latter for Build 2). It prints the refresh token to write into `.env` and creates the spreadsheet if `AUTOPILOT_SHEET_ID` is unset.

- [ ] **Step 1: Write failing tests** with a fake `fetchImpl`: `upsertMorning` updates an existing `row_id` in place and appends new ones; `readMorning` maps columns to fields; a token refresh returning 400 `invalid_grant` makes `getAccessToken` throw `SheetsAuthError`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** with the Sheets v4 `values.get`, `values.batchUpdate`, `values.append`, `values.clear` and `spreadsheets.batchUpdate` (addSheet) endpoints.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Manual check (with him):** create the Google Cloud project with publishing status **In production**, run `node autopilot/google-auth.mjs`, fill `.env`, then run `node -e "…ensureTabs…"`. Expected: the sheet shows 3 tabs with headers.
- [ ] **Step 6: Commit** — `feat(autopilot): google auth and sheet sync`

---

### Task 7: Apply step with crash-safe state

**Files:**
- Create: `autopilot/state.mjs`, `autopilot/apply-job.mjs`, `tests/autopilot/apply-job.test.mjs`

**Interfaces:**
- Consumes: Tasks 2–5.
- Produces:
  - `loadState()` / `saveState(state)` at `data/autopilot/state.json` (atomic). Shape: `{ jobs: { [reportNum]: { status: 'queued'|'held'|'submitting'|'applied'|'finish'|'agent'|'failed', unresolved?: string[], answers?: object, updated } }, submittedByDay: { 'YYYY-MM-DD': number } }`
  - `applyJob(job, { dryRun, browser, state, bank }): Promise<{ outcome: 'applied'|'held'|'finish'|'agent'|'verify'|'dry-run', morningRows: MorningRow[] }>`
- Flow: `routeFor` → `agent` returns at once with an "approve agent apply" row. Otherwise open the form, `readFields`, `resolveFields`. Any unresolved required field → `held` plus one `question` row per field (`suggested` = classifier's best guess, if any). Lever/Ashby fully resolved → fill, save answers, `finish` row. Greenhouse fully resolved:
  1. `dryRun` → `dry-run`, no click.
  2. Otherwise set state `submitting` and save, then click Submit.
  3. `detectSuccess` → `node set-status.mjs --report <n> Applied --note "autopilot <date>"`, then `upsertApplicationAnswersSection` into the report, state `applied`, and `submittedByDay[today]++`.
  4. Not detected → `verify` row.
- On load, any job in `submitting` → `verify` row; never retried.
- reCAPTCHA iframe present (`iframe[src*="recaptcha"]`) → `finish`.

- [ ] **Step 1: Write failing tests** with fake page/browser objects:
  - dry-run never calls `click` on the submit locator
  - a job with state `submitting` at start yields `verify` and no click
  - one unresolved required field yields `held` plus exactly one `question` row
  - a Lever job never clicks submit
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** — `feat(autopilot): crash-safe apply step`

---

### Task 8: Orchestrator

**Files:**
- Create: `autopilot/run.mjs` (CLI), `tests/autopilot/run.test.mjs`

**Interfaces:**
- CLI: `node autopilot/run.mjs [--dry-run]` (scheduled run) and `node autopilot/run.mjs morning` (interactive: finish & submit plus agent applies for `go` rows).
- Consumes: everything above; `scan.mjs`, `reserve-report-num.mjs`, `merge-tracker.mjs`, `persist-evaluation-report.mjs`, `check-liveness.mjs`, `confirm-at-employer.mjs`, `posting-guard.mjs` as child processes.
- Scheduled run order:
  1. Take the lock `data/autopilot/run.lock` (`{pid, started}`). If it's held by a live PID → log `locked`, exit 0. A dead PID → take it over.
  2. Ingest the Morning tab: rows with `your_answer` → `addAnswer` (kind via `isLegalQuestion`; questions naming the row's company → saved only to that job's report), `saveBank`, then `markMorningDone`. Held jobs are re-queued.
  3. `node scan.mjs`. Then for each new pipeline item: liveness, then employer confirmation (aggregator), then posting-guard.
  4. Triage, best first. Evaluate up to 15 (`runClaude kind:'evaluate'`, persist, reserve the number, write the TSV) and `merge-tracker.mjs` once at the end. `limitHit` → stop evaluating; the rest stay queued.
  5. Gates → `applyJob` for passes; failures keep `Evaluated` with `--note` giving the reasons.
  6. Sync the Sheet (`ensureTabs`, `syncApplications`, `upsertMorning`). A `SheetsAuthError` or network error → log it and exit 0; state is kept.
  7. Release the lock. Logs go to `data/autopilot/logs/YYYY-MM-DD.log`.
- `morning`:
  - each `finish & submit` row with `go` → headed browser (`HEADED_APPLY_LAUNCH`), refill from the saved answers, wait for him to type `done`/`skip` in the terminal → `set-status Applied` or leave it.
  - each `approve agent apply` row with `go` → `runClaude kind:'apply'` with a prompt naming the report and saying the user approved submission → on success, `set-status Applied`.

- [ ] **Step 1: Write failing tests** with all child processes and modules injected:
  - lock held by a live PID → exit 0, no scan
  - dead-PID lock → run proceeds
  - `limitHit` on evaluation 3 → evaluations 4–15 not attempted, Sheet sync still called
  - Sheet sync throws `SheetsAuthError` → exit code 0, state saved
  - a Morning answer is written to the bank before `markMorningDone` is called (bank write fails → `markMorningDone` not called)
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `node --test tests/autopilot/`. Expected: all PASS.
- [ ] **Step 5: Commit** — `feat(autopilot): orchestrator and morning command`

---

### Task 9: Schedule and go-live

**Files:**
- Create: `autopilot/launchd/com.macs666.career-autopilot.plist`, `autopilot/install.mjs`
- Modify (user layer): `data/answer-bank.yml` (seeded)

- [ ] **Step 1: plist:** `ProgramArguments` = node path, `autopilot/run.mjs`; `WorkingDirectory` = repo root; `StartCalendarInterval` = `[{Hour:2,Minute:0},{Hour:14,Minute:0}]`; `StandardOutPath`/`StandardErrorPath` = `data/autopilot/logs/launchd.log`; `EnvironmentVariables.PATH` includes `~/.local/bin` (clauth). `install.mjs` fills in absolute paths, copies the file to `~/Library/LaunchAgents/` and runs `launchctl bootstrap gui/$(id -u) <plist>`.
- [ ] **Step 2: Seed the answer bank with him (interactive).** Cover:
  - salary per currency (INR, USD, EUR)
  - notice period
  - work authorization and sponsorship per region (all `legal`)
  - travel willingness
  - years per stack
  - how he heard about the role
  - demographic answers or "prefer not to say"

  Every answer is his words; nothing is inferred.
- [ ] **Step 3: Dry run.** Run `node autopilot/run.mjs --dry-run`. Expected: the log shows scan → triage → ≤15 evaluations → gate results → routes; no submit clicks; the Sheet shows Applications and Morning rows. Review it with him.
- [ ] **Step 4: First live run** with him watching: `node autopilot/run.mjs`. Expected: Greenhouse passes reach `Applied` with a confirmation detected; everything else appears in Morning.
- [ ] **Step 5: Install the schedule.** Run `node autopilot/install.mjs`, then `launchctl print gui/$(id -u)/com.macs666.career-autopilot`. Expected: state loaded, next fire time shown.
- [ ] **Step 6: Commit and push** — `feat(autopilot): launchd schedule`, then `git push origin autopilot`.
