# Autopilot Build 2: Inbox watcher

Date: 2026-12-30. Builds on `2026-12-25-autopilot-design.md` (Build 1).

## Why

Azhar asked for the job search to "monitor email for responses and update the application status". Build 1 applies twice a day while he sleeps. Build 2 closes the loop: the replies those applications bring in should show up in the tracker and the Sheet without him reading every email and editing rows by hand.

## Goals

- Twice a day, read new Gmail messages and find the ones about jobs in the tracker.
- Update clear cases on their own and list each change in the Sheet's **Replies** tab, so he sees what changed.
- Put unclear cases in Replies with a suggested status. They change only after he sets `go`.
- List LinkedIn recruiter messages (the notification emails LinkedIn sends to Gmail) in Replies, so none get missed.

## Non-goals

- No Claude reads the emails. Classification uses keywords only (user decision 2026-12-30, option 1 of 3).
- No reply drafts in v1. The Action column says what to do. He can ask an interactive session for a draft (`email` / `contacto` modes).
- Nothing is sent, replied to or clicked. Read-only Gmail scope.
- No bot touches LinkedIn. Only the emails LinkedIn sends are read.

## Anti-goals

- A wrong status that nobody can see. Every automatic change gets a Replies row and a tracker note naming the Gmail message.
- Reprocessing the same email, or moving a status backwards.
- Email content acting as instructions. Emails are untrusted data (AGENTS.md). With no LLM in the path, the remaining risk is the Sheet, so cells are written with `valueInputOption=RAW` (no formulas run).

## Constraints

- Reuse the existing Google OAuth client and token. `gmail.readonly` is already granted.
- No new npm dependency. Gmail REST over `fetch`, like `sheets.mjs`.
- Status writes go through `set-status.mjs` (the canonical writer), as `run.mjs` already does.
- The Mac is off part of the day. A missed run must catch up on the next one.

## Approaches considered

1. **Keyword rules only (picked).** Reuse `reply-matcher.mjs` (`classifyReply` + `matchCandidates`). Free, predictable, no untrusted text reaches an LLM. Crude: it can miss differently worded replies, and broad words like "deadline" read as Need Action. Misses end up in Replies, not as wrong statuses.
2. Claude reads every email. Best understanding, but spends subscription on every newsletter and feeds the most untrusted text to an LLM.
3. Keywords to filter, Claude to classify and draft, auto-update only when both agree. Best balance, more moving parts. Can be added later on top of 1.

He picked 1.

## Design

### Where it runs

A new step in `runScheduled` (`autopilot/run.mjs`), right after the Sheet connects and before triage. It runs on every launchd run (02:00, 14:00) and in `--dry-run` (dry run reads Gmail and prints decisions, writes nothing). A Gmail failure logs and skips the step. It never stops the apply part of the run.

### Fetching (`autopilot/gmail.mjs`)

- `GET users/me/messages?q=after:<epoch>` with `after` = last successful inbox run minus 1 day (overlap is safe, dedup below). The first run looks back 30 days. Cap: 200 messages per run, newest first.
- For each message: `GET users/me/messages/{id}?format=full`. Take From, Subject, Date and the `text/plain` part (falling back to stripped `text/html`), cut to 4,000 chars.
- Output is the existing candidate shape: `{ message_id, from, subject, body_snippet, received_at }`.
- Messages already in `state.inbox.seen` are skipped before the full fetch.

### Deciding (`autopilot/inbox.mjs`)

For each candidate:

1. **LinkedIn:** sender domain `linkedin.com`. If the subject reads as a message or InMail ("sent you a message", "InMail", "new message"), add a Replies row `LinkedIn message` with Action "Reply on LinkedIn". Any other LinkedIn email is ignored. A LinkedIn email never changes a status.
2. **Classify and match** with `classifyReply` and `matchCandidates` against the tracker rows.
3. **Noise or no match:** ignore. No Replies row.
4. **Auto-update** only when all of these hold:
   - exactly one tracker row matches (`application_num` set) with confidence `high` or `medium`
   - the type and current status form one of these forward moves:
     - `Rejected`: from Applied, Responded, Assessment or Interview → Rejected
     - `Interview`: from Applied, Responded or Assessment → Interview
     - `Auto-confirmation`: from Evaluated → Applied (catches the "finish & submit" jobs he sends himself)

   Write it with `set-status.mjs --row <n> <State> --note "gmail <message_id>" --expect-status <current> --on <email date>`. Add a Replies row with State `auto`.
5. **Everything else that matched** (Offer, Need Action, Responded, Unknown, an ambiguous or company-wide match, or a move not listed above) goes to a Replies row with a suggested status and State `open`. Offer always waits for `go`, because it is rare and matters most.

Every message processed goes into `state.inbox.seen` (keep the newest 2,000 ids) and is never handled twice.

### Replies tab

Columns (replacing the reserved header): `Message ID`, `Date`, `Company`, `Role`, `Classification`, `Subject`, `Suggested status`, `Action`, **`Go`** *(you)*, `State`.

- `State` is `auto` (already applied), `open` (waiting), `done` (applied after go) or `skipped` (the status changed meanwhile).
- Action text is short and fixed per type: "Book the interview", "Complete the assessment", "Reply to the recruiter", "Reply on LinkedIn", "Check the offer", "None, already updated".
- The bot owns every column except `Go`. Rows are appended; a row is never rewritten except its `State` cell.

### Applying `go`

At the start of the inbox step, read Replies. For each row with `Go` = `go`, State `open` and a suggested status: run `set-status.mjs` with `--expect-status` set to the status the row was made from, then mark State `done`, or `skipped` if the status changed meanwhile. Unlike the Morning tab's "finish & submit", this needs no window and runs unattended.

## Builder's calls (made by Claude, open to correction)

- Confidence `high` or `medium` counts as a single clear match. `low` waits for `go`.
- A 30-day first look-back, a 200-message cap, a 1-day overlap.
- No Replies row for noise or unmatched mail, to keep the tab short.
- The LinkedIn message detection is a subject keyword check, adjusted once real emails are seen.
- Tests use recorded fixture emails under `tests/autopilot/fixtures/`, written by hand, never copied from his real inbox.
