# Job-search autopilot: design (Build 1 of 3)

Date: 2026-12-25 · Status: awaiting approval

## Intent

Muhammed wants his job search to run without him for most of the day. A pipeline on his Mac finds fully remote ("work from anywhere") roles that fit his CV and submits applications automatically. It also keeps a Google Sheet he checks on his phone each morning. Anything the system can't answer on its own is held for him, and his morning answers become permanent memory, so the system needs him less every week.

The program has three builds, done in this order:
1. **Autopilot (this doc):** scan → score → fill → submit or hold → Sheet.
2. **Inbox watcher (later):** Gmail plus LinkedIn notification emails → tracker status updates and reply drafts in the Sheet. No bot ever touches the LinkedIn account. He sends replies himself.
3. **Growth (later, interactive):** skills, GitHub project ideas and interview prep from cv.md plus the gaps the pipeline finds (existing `upskill`, `ideas`, `interview-prep` modes).

Build 1 also defines the Sheet and the Google auth that Build 2 reuses.

## Goals

- Submit applications automatically, with no human click, when the form is fully answerable from stored facts.
- Hold any application that has even one question the stored facts don't answer. Surface that question in the Sheet and resume once he answers.
- Save his answers to a persistent answer bank, so the same question is never asked twice.
- Keep a Google Sheet that mirrors the tracker and is updated after every run.
- Run twice a day on his Mac, catching up after sleep, at zero cost beyond his existing Claude subscription.

## Non-goals

- No hosted app, database or server (no Supabase). Google Sheets on his phone is the UI.
- No LinkedIn automation of any kind in this build.
- No 24/7 uptime: a missed slot runs on wake.

## Anti-goals (failure even if it "works")

- **A wrong answer submitted.** Above all for salary, work authorization, sponsorship, location or legal/self-ID questions. When unsure, hold.
- **Spray-and-pray volume.** Submitting low-fit or non-remote roles, or the same company repeatedly.
- **Invented facts** in free text (the AGENTS.md Source-of-Truth Boundary still applies in full).
- Submitting to a closed or aggregator-only posting.

## Constraints

- **Cost:** $0 extra. Claude usage comes from his existing subscription(s). Google Cloud OAuth client (free tier) for Sheets, and later Gmail.
- **Machine:** his Mac, not always on. Scheduling via `launchd` (`~/Library/LaunchAgents/`), whose `StartCalendarInterval` fires a missed run on wake.
- **Fork:** he forks `santifer/career-ops` to `macs666/career-ops`. The remote uses the SSH alias `git@github.com-macs666:macs666/career-ops.git`, with upstream kept as `upstream`.
- **Updates:** `update-system.mjs apply` overwrites AGENTS.md and modes/, which would undo the auto-submit permission. In the fork, updates come from `git fetch upstream --tags && git merge career-ops-vX.Y.Z`, resolving the AGENTS.md conflict by hand once per release. `update-system.mjs apply` is not used in the fork.
- **Headless permissions:** the AGENTS.md / `modes/_headless.md` rule holds. No `--dangerously-skip-permissions`; Claude workers launch with an explicit `--allowedTools` list.
- All existing data rules hold: tracker writes via TSV + `merge-tracker.mjs` / `set-status.mjs`, report numbers via `reserve-report-num.mjs`, liveness via `check-liveness.mjs`, posting text through `posting-guard.mjs`, aggregator listings confirmed at the employer.

## Approaches considered

- **A. Claude drives a browser for every form.** Works on any form, but it's slow (3–8 min/form), uses a lot of Claude quota and fills forms inconsistently from run to run. Too risky with no human review.
- **B. Deterministic per-ATS scripts; Claude writes only free text.** Fast, cheap, same answer every time. Only covers supported ATSs.
- **C. Hybrid (chosen).** B runs overnight for Greenhouse, Lever and Ashby. Every other form becomes an **"approve agent apply"** row in the Sheet. A (a Claude-driven browser fill and submit) runs only after he sets that row to `go` in the morning. He picked C because it covers every form while keeping unattended submission deterministic.
- **Refinement after review:** `modes/apply.md` field notes show that Ashby rejects submissions from a Playwright browser as spam, and that Lever triggers hCaptcha when a script clicks a checkbox or radio button. Unattended submission therefore applies to **Greenhouse only**. Ashby and Lever forms are filled and saved overnight. When he sets `go` on their **"finish & submit"** row, a *visible* browser opens on the Mac with the form filled; he ticks any boxes and clicks Submit, then confirms in the row. Hiding automation from these checks is out of scope. Muhammed agreed to this (2026-12-25).

## Design

### 1. Rule change in the fork

- AGENTS.md "Ethical Use" and "Apply scope": replace "never submit without review" with: *auto-submit is allowed only through the autopilot gates below, or after the user sets `go` on a Sheet row.* The "Strongly discourage <4.0" rule becomes the hard gate.
- `modes/apply.md` unattended branch: add a `submit` outcome reachable only when the gates pass.
- `modes/_custom.md` records the standing authorization and the gate values (user layer, so it survives merges).

### 2. Answer bank

- Lives in `data/answer-bank.yml` (user layer). Planning moved it out of `config/profile.yml` because rewriting that file with js-yaml would strip his comments. `config/profile.yml` stays a read-only source of answers.
- Each entry has: `id`, `canonical_question`, `aliases[]` (seen phrasings), `answer`, `kind` (`fact` | `legal` | `freetext-template`), `source` (`user YYYY-MM-DD`), and an optional `scope` (e.g. per-currency salary answers).
- Seeded by an interview with him before the first run: salary per currency/region, notice period, work authorization per country, sponsorship, travel, years per stack, links, how he heard about the role, pronouns/demographics (or "prefer not to say").
- **Matching:** normalized exact or alias match → answer. Otherwise a cheap Claude classification call proposes a match with a confidence. Only a high-confidence match on a `fact` entry is used, and the new phrasing is appended to `aliases`. `legal` entries only match exact or alias, never by classification. No match → **hold**.

### 3. Pipeline (one run)

1. `scan` (existing) with remote-anywhere filters → new postings.
   - `triage` (existing, cheap) first-pass filter; at most **15 full evaluations per run**, best triage scores first. The rest wait for the next run.
2. Liveness, employer confirmation and posting-guard (existing).
3. Evaluate (existing `oferta` via headless Claude), producing a report, tracker TSV and tailored PDF.
4. **Gates.** All must pass, otherwise the job is tracked as `Evaluated` with the reason:
   - score ≥ 4.0
   - location is remote with no country/region restriction, or remote within India (added 2026-12-30) (per JD and form). An unclear location ("Remote (EMEA)", "US time zones", no location given) **fails** this gate. The autopilot ignores the office preferences in `config/profile.yml`; those stay for manual applications.
   - company not applied to in the last 90 days, and not blacklisted
   - fewer than 10 submissions today
5. Detect the ATS from the apply URL.
   - **Greenhouse (unattended submit), Lever / Ashby (fill only):** a Playwright script (launched via `apply-scope.mjs launch-options`) reads the form fields and resolves each from the answer bank or profile/CV. A free-text field is drafted by Claude from cv.md and the report, then passes the `verify-cv-facts.mjs` fact gate.
     - Greenhouse with every field resolved → submit, then confirm a success page/message → `set-status Applied`. A reCAPTCHA challenge → hold as "finish & submit".
     - Lever / Ashby with every field resolved → save the filled answers and add a "finish & submit" row. Lever: fill text, textarea and select inputs only; list the checkbox and radio values in the row.
     - Any field unresolved, a CAPTCHA, an upload error or an unknown field type → don't submit; mark the job held. Each unresolved question goes to the Morning tab.
   - **Any other ATS:** prepare every answer it can, then add an "approve agent apply" row to the Morning tab.
6. Save submitted/filled answers into the job's report (`application-answers.mjs`, existing).
7. Sync the Sheet.

### 4. Morning resume (start of each run)

- Read the Morning tab. For every row with **Your answer** filled in: write it to the answer bank (`source: user <date>`), mark the row done, then re-run step 5 for held jobs that now resolve fully.
- For every "finish & submit" row set to `go`: open the saved filled form in a visible Playwright window and wait for him to submit and confirm. This runs only when he starts the morning step by hand (`node autopilot.mjs morning`), never from launchd.
- For every "approve agent apply" row set to `go`: run a headless Claude `apply` session for that job with the submit outcome allowed. On success → `Applied`. On failure → note it in the row.

### 5. Google Sheet

One spreadsheet, three tabs. The bot owns every column except the ones marked *(you)*.

- **Applications:** #, company, role, score, status, applied date, ATS, URL, report link, last update, notes. The tracker stays the source of truth; the Sheet is a one-way mirror (Sheets edits here are overwritten).
- **Morning:** row id, type (`question` | `finish & submit` | `approve agent apply`), company/role, question text, suggested answer, **Your answer** *(you)*, **Go** *(you)*, state.
- **Replies:** reserved for Build 2.

**Answer classification:** for each morning answer the bot sets `kind` and `scope`. A question about the company itself ("Why X?") or a salary for one specific posting is saved to that job's report only, never to the global bank. Anything touching authorization, visa, legal, background checks, disability, veteran status or demographics is saved as `legal` (exact or alias match only).

**Google auth:** one OAuth Desktop client in his own Google Cloud project, publishing status **In production** (unverified), so refresh tokens don't expire after 7 days as they do in Testing mode. He clicks past the "unverified app" warning once.

Access goes through the Sheets REST API with `fetch` and an OAuth refresh token in `.env`. No new npm dependency. The same OAuth client later gets the Gmail scope for Build 2.

### 6. Schedule

- A `launchd` agent runs `autopilot.mjs` at 02:00 and 14:00. A lockfile stops overlapping runs. Logs go to `data/autopilot/logs/`.
- Headless Claude workers run on the **MazharCS** clauth profile (personal), never the work account BeyomeDev.
- A run that hits the Claude usage limit stops cleanly, and the next run resumes. (clauth lets him switch profiles manually; automatic profile rotation is out of scope.)

## Decided by Muhammed

- Fully remote, work from anywhere, any employer country. Occasional travel is fine.
- Fully automatic submission in a fork, with the rules changed.
- Unknown questions → hold, review next morning, answers saved and reused.
- Google Sheets (phone) as the UI, nothing paid.
- Runs on his Mac, not 24/7.
- Approach C, with A only after a morning `go`.
- LinkedIn: monitor and suggest replies only (Build 2), via the notification emails it sends to Gmail.
- Ashby and Lever: fill overnight, finish and submit by hand via a morning `go` (only Greenhouse submits unattended).
- Claude account: MazharCS.
- Profile office preferences stay for manual applications; the autopilot is remote-anywhere only.

## Calls I made (he can override)

- Gates: score ≥ 4.0, max 10 submissions/day, 90-day per-company cooldown.
- Runs at 02:00 and 14:00.
- Answer bank in `data/answer-bank.yml`; legal questions only answered by exact match.
- Sheet is a one-way mirror of the tracker.
- Fork updates via git merge, not `update-system.mjs apply`.
- `triage` pre-filter and 15 evaluations per run.
- An unclear remote location fails the gate.
- Job-specific answers stay in that job's report; legal-type answers are exact-match only.
- Google OAuth app in "In production" (unverified) status.

## Left to the builder

- Code layout (a new top-level `autopilot/` folder or `autopilot.mjs` + `lib/`). Confirm that `update-system`-style pruning and upstream merges never touch it.
- Per-ATS field detection details and the success-page heuristics.
- Exact `--allowedTools` lists for each headless worker.
- Sheet row identity and the sync algorithm.
