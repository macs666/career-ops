// Inbox decisions: keyword classification + tracker match (reply-matcher.mjs), no LLM.
// Auto-applies only a clear forward move on exactly one matched job; everything else waits in Replies for `go`.
import { classifyReply, matchCandidates, extractDomain } from '../reply-matcher.mjs';

// type → { to, from: statuses it may move forward from, sure: match strong enough to act unattended }.
// Offer is absent: it always waits. Nothing auto-moves out of Interview: a reschedule saying "unfortunately" reads as a rejection.
const sender = (m) => m.signals?.includes('sender-domain');
const FORWARD = {
  Rejected: { to: 'Rejected', from: ['applied', 'responded', 'assessment'], sure: (m) => sender(m) || m.confidence === 'high' },
  Interview: { to: 'Interview', from: ['applied', 'responded', 'assessment'], sure: (m) => m.confidence === 'high' || m.confidence === 'medium' },
  // a role match is required: a receipt for another role at the same company must not close this one
  'Auto-confirmation': { to: 'Applied', from: ['evaluated'], sure: (m) => m.confidence === 'high' && m.signals?.includes('role-title') },
};
const SUGGEST = { Rejected: 'Rejected', Interview: 'Interview', Offer: 'Offer', 'Auto-confirmation': 'Applied', 'Need Action': 'Assessment', Responded: 'Responded' };
const ACTION = { Interview: 'Book the interview', 'Need Action': 'Complete the assessment', Offer: 'Check the offer', Rejected: 'None', 'Auto-confirmation': 'None' };
const LINKEDIN_MSG = /sent you a message|inmail|new message/i;
// Jobs he never sent: their mail is marketing or alerts, except the receipt for one he just submitted himself.
const NOT_APPLIED = new Set(['evaluated', 'skip', 'discarded']);

export function decide(candidates, apps) {
  const auto = [];
  const rows = [];
  const byNum = new Map(apps.map((a) => [a.num, a]));
  const base = (c) => ({ message_id: c.message_id, date: String(c.received_at ?? '').slice(0, 10), subject: c.subject, go: '' });

  const rest = [];
  for (const c of candidates) {
    const domain = extractDomain(c.from) ?? '';
    if (domain === 'linkedin.com' || domain.endsWith('.linkedin.com')) {
      if (LINKEDIN_MSG.test(c.subject ?? '')) rows.push({ ...base(c), company: '', role: '', classification: 'LinkedIn message', suggested: '', action: 'Reply on LinkedIn', state: 'open' });
      continue; // a LinkedIn email never changes a status
    }
    rest.push(c);
  }

  const matches = new Map(matchCandidates(rest, apps).map((m) => [m.message_id, m]));
  for (const c of rest) {
    const { type } = classifyReply(c);
    const m = matches.get(c.message_id);
    if (type === 'Noise' || !m || m.signals?.includes('no-match')) continue;
    const app = m.application_num != null ? byNum.get(m.application_num) : null;
    if (!app) {
      // ambiguous or company-wide: show it only when the keywords say what it is; change nothing
      if (type !== 'Unknown') rows.push({ ...base(c), company: m.company_hint ?? '', role: '', classification: type, suggested: '', action: ACTION[type] ?? 'Reply to the recruiter', state: 'open' });
      continue;
    }
    const status = String(app.status ?? '').trim();
    const fwd = FORWARD[type];
    const clear = m.confidence === 'high' || m.confidence === 'medium';
    if (NOT_APPLIED.has(status.toLowerCase()) && type !== 'Auto-confirmation') continue;
    if (type === 'Unknown' && !clear) continue;
    const row = { ...base(c), company: app.company, role: app.role, classification: `${type} (#${app.num}, was ${status})` };
    if (fwd && fwd.sure(m) && fwd.from.includes(status.toLowerCase())) {
      auto.push({ num: app.num, from: status, to: fwd.to, message_id: c.message_id, on: row.date });
      rows.push({ ...row, suggested: fwd.to, action: 'None, already updated', state: 'auto' });
    } else {
      rows.push({ ...row, suggested: SUGGEST[type] ?? '', action: ACTION[type] ?? 'Reply to the recruiter', state: 'open' });
    }
  }
  return { auto, rows };
}
