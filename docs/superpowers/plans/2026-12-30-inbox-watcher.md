# Inbox Watcher Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each scheduled autopilot run reads new Gmail, updates clear job-status cases on its own, and lists the rest (plus LinkedIn messages) in the Sheet's Replies tab for a `go`.

**Architecture:** `autopilot/gmail.mjs` fetches messages into the existing reply-candidate shape. `autopilot/inbox.mjs` is a pure decision function over `reply-matcher.mjs`. `run.mjs` gains one step that applies Replies `go` rows, fetches, decides, writes statuses via `set-status.mjs` and appends Replies rows.

**Tech Stack:** Node ESM, `fetch`, `node:test`. No new dependency.

**Spec:** `docs/superpowers/specs/2026-12-30-inbox-watcher-design.md`

## Global Constraints

- Gmail REST only, read-only scope (`gmail.readonly`), over `fetch`.
- Status writes only through `set-status.mjs` (`d.script`), with `--expect-status`.
- Sheet writes use `valueInputOption=RAW`.
- First look-back 30 days; later `after` = last successful inbox run − 1 day; at most 200 messages per run; body cut to 4,000 chars; `seen` keeps newest 2,000 ids.
- A Gmail or Replies failure logs and never stops the rest of the run. `--dry-run` reads Gmail, logs decisions, writes nothing.
- Test fixtures are hand-written, never copied from the real inbox.

## Review Focus

- Gmail token valid but the scope missing (403 insufficientPermissions): step logs a hint and the run continues.
- A multipart email with only `text/html`: body comes from stripped HTML, not empty.
- The same message seen twice across runs (1-day overlap): processed once.
- A Replies `go` row whose job status changed meanwhile: State becomes `skipped`, status untouched.
- The live Replies tab still has the old 6-column header: the first append rewrites row 1 to the new 10 headers.

---

### Task 1: Gmail fetch

**Files:**
- Create: `autopilot/gmail.mjs`
- Test: `tests/autopilot/gmail.test.mjs`

**Interfaces:**
- Produces: `listMessageIds(token, { afterEpoch, max }, fetchImpl = fetch) -> Promise<string[]>` (follows `nextPageToken` until `max`); `getCandidate(token, id, fetchImpl = fetch) -> Promise<{ message_id, from, subject, body_snippet, received_at }>` (`received_at` ISO from `internalDate`).

- [ ] **Step 1: Failing tests**: `listMessageIds` sends `q=after:<afterEpoch>` and stops at `max` across two pages; `getCandidate` decodes a base64url `text/plain` part inside `multipart/alternative`; an html-only message yields text with tags stripped; body capped at 4,000 chars; a 403 rejects with an Error whose message contains `gmail API 403`.
- [ ] **Step 2: Run** `node --test tests/autopilot/gmail.test.mjs` → FAIL (module missing).
- [ ] **Step 3: Implement** with `Buffer.from(data, 'base64url')`; walk `payload.parts` recursively; html strip = drop `<style>/<script>` blocks, then tags, collapse whitespace.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(autopilot): Gmail fetch into reply candidates`.

### Task 2: Replies tab

**Files:**
- Modify: `autopilot/sheets.mjs` (REPLIES_HEADERS, new functions)
- Test: `tests/autopilot/sheets.test.mjs`

**Interfaces:**
- Produces: `REPLIES_HEADERS = ['Message ID','Date','Company','Role','Classification','Subject','Suggested status','Action','Go','State']`; `readReplies(sheetId, token, fetchImpl) -> rows {message_id,date,company,role,classification,subject,suggested,action,go,state,num,from_status}`; `appendReplies(sheetId, token, rows, fetchImpl)` (writes `Replies!A1:J1` headers, then appends A:J; `go` always written empty); `markReplies(sheetId, token, ids, value, fetchImpl)` (sets column J of rows by Message ID).
- `num` and `from_status` ride inside Classification as `"<Type> (#<num>, was <Status>)"`, parsed back by `readReplies` into `num` and `from_status`. No extra column. LinkedIn rows have neither.

- [ ] **Step 1: Failing tests**: `appendReplies` sends one header write to `Replies!A1:J1` with the 10 headers and one append whose rows never fill column I; `readReplies` maps columns and parses `num: 1, from_status: "Applied"` from `"Offer (#1, was Applied)"`; `markReplies` writes only `Replies!J<n>` for matching ids.
- [ ] **Step 2: Run** `node --test tests/autopilot/sheets.test.mjs` → FAIL.
- [ ] **Step 3: Implement** reusing `getRange`, `batchWrite`, `call`.
- [ ] **Step 4: Run** → PASS (existing `ensureTabs` test still passes with new headers).
- [ ] **Step 5: Commit** `feat(autopilot): Replies tab read/append/mark`.

### Task 3: Decisions

**Files:**
- Create: `autopilot/inbox.mjs`
- Test: `tests/autopilot/inbox.test.mjs`

**Interfaces:**
- Consumes: `classifyReply`, `matchCandidates` from `../reply-matcher.mjs`.
- Produces: `decide(candidates, apps) -> { auto: [{ num, from, to, message_id, on }], rows: [replyRow] }` where `replyRow` = Task 2 row shape with `state: 'auto' | 'open'`; `on` = `received_at` date `YYYY-MM-DD`.
- Forward moves (only these auto-apply): Rejected ← Applied/Responded/Assessment/Interview; Interview ← Applied/Responded/Assessment; Applied (from `Auto-confirmation`) ← Evaluated. Status comparison case-insensitive.
- Auto only when `application_num` is set and confidence is `high` or `medium`. Offer never auto.
- Actions: Interview "Book the interview", Need Action "Complete the assessment", Responded/Unknown "Reply to the recruiter", Offer "Check the offer", LinkedIn "Reply on LinkedIn", auto rows "None, already updated".
- LinkedIn: from domain ends `linkedin.com` and subject matches `/sent you a message|inmail|new message/i` → open row (Classification `LinkedIn message`, no suggested status); other LinkedIn mail dropped.

- [ ] **Step 1: Failing tests** with an apps list `[{num:1, company:'Acme', role:'Backend Engineer', status:'Applied'}, {num:2, company:'Globex', role:'Platform Engineer', status:'Evaluated'}, {num:3, company:'Initech', role:'Staff Engineer', status:'Interview'}]`:
  - Acme "Unfortunately, we will not be moving forward" → `auto` `{num:1, from:'Applied', to:'Rejected'}` and one row state `auto`.
  - Globex "Thank you for applying" → auto `Evaluated → Applied`.
  - Initech interview invite (status already Interview) → no auto, open row.
  - Acme "job offer" → no auto, open row suggested `Offer`.
  - LinkedIn "Jane sent you a message" → open row `LinkedIn message`; LinkedIn "jobs you may like" → nothing.
  - "Job alert: new roles" → nothing.
- [ ] **Step 2: Run** `node --test tests/autopilot/inbox.test.mjs` → FAIL.
- [ ] **Step 3: Implement** `decide`.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(autopilot): inbox decisions over reply-matcher`.

### Task 4: Run step

**Files:**
- Modify: `autopilot/run.mjs` (`runScheduled`, `defaultDeps`)
- Test: `tests/autopilot/run.test.mjs`

**Interfaces:**
- Consumes: Tasks 1–3.
- Produces: `d.gmail = { list(token, opts), get(token, id) }`; `d.sheets.readReplies/appendReplies/markReplies`; `state.inbox = { lastRun: ISO, seen: string[] }`.
- Step `inboxStep(ctx, sheet)` runs right after `ingestMorning`, inside its own try/catch:
  1. Replies `go` rows (case-insensitive `go`, state `open`, suggested set): `set-status --row <num> <suggested> --expect-status <from_status>`. Success → `done`; set-status exit non-zero → `skipped`.
  2. `list` with `afterEpoch` (Global Constraints), drop `seen`, `get` each, `decide` against `d.readTracker()`.
  3. Each auto: `set-status --row <num> <to> --note "gmail <message_id>" --expect-status <from> --on <on>` (set-status accepts only `set-status`/`web` as `--source`, so none is passed); failure turns its row to `open`.
  4. `appendReplies`, then push ids to `seen` (trim to 2,000), set `lastRun`, `saveState`.
  - Dry run: log each decision, call no set-status, no append, no state write.
  - Tracker unreadable → skip the step (fail closed).

- [ ] **Step 1: Failing tests** in `run.test.mjs` using `fakes()` with `gmail` fakes and a `readTracker` returning Acme Applied:
  - rejection email → `scripts` contains `['set-status.mjs','--row','1','Rejected', …'--expect-status','Applied']` and one appended row state `auto`; `state.inbox.seen` includes the id.
  - message id already in `seen` → `get` not called.
  - `--dry-run` → no set-status, no append.
  - `gmail.list` throws → run still reaches `run done`, log mentions `inbox`.
  - Replies `go` row whose set-status exits 1 → `markReplies` called with `skipped`.
- [ ] **Step 2: Run** `node --test tests/autopilot/run.test.mjs` → FAIL.
- [ ] **Step 3: Implement** `inboxStep` and wire `defaultDeps`.
- [ ] **Step 4: Run** `node --test tests/autopilot/` → all PASS.
- [ ] **Step 5: Live check** `node autopilot/run.mjs --dry-run` → log lists inbox decisions, nothing written.
- [ ] **Step 6: Commit and push to origin (fork)** `feat(autopilot): inbox watcher step`.
