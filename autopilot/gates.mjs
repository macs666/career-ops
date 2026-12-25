import { atsVendorOf } from '../ats-vendor.mjs';

const MIN_SCORE = 4.0;
const DAILY_CAP = 10;
const COOLDOWN_DAYS = 90;
const COUNTED = new Set(['applied', 'responded', 'assessment', 'interview', 'offer', 'rejected']);
const RESTRICTION = /\b(must be based in|must reside in|must be located in|eligible to work in the|authorized to work in the|located in the)\s+\S/i;
// "US only", "EU only", "Canada only"
const ONLY = /\b[A-Z]{2,5}\s+only\b|\b(?:united states|canada|europe|india|germany|australia)\s+only\b/i;

// Remote with no country/region qualifier. Unclear = false.
export function isRemoteAnywhere(locationText, jdText = '') {
  const loc = String(locationText || '').toLowerCase();
  if (!/remote|anywhere/.test(loc)) return false;
  const rest = loc.replace(/\b(fully|remote|worldwide|anywhere|global|globally|work from home)\b/g, '').replace(/[^a-z]/g, '');
  if (rest) return false;
  return !RESTRICTION.test(jdText || '') && !ONLY.test(jdText || '');
}

export function evaluateGates(job, ctx) {
  const reasons = [];
  const name = String(job.company || '').trim().toLowerCase();
  if (!(job.score >= MIN_SCORE)) reasons.push(`score ${job.score} below ${MIN_SCORE}`);
  if (!isRemoteAnywhere(job.location, job.jdText)) reasons.push(`not remote-anywhere: "${job.location || ''}"`);
  if ((ctx.blacklist || []).some((b) => String(b).trim().toLowerCase() === name)) reasons.push(`company on blacklist: ${job.company}`);
  const cutoff = Date.parse(ctx.today) - COOLDOWN_DAYS * 864e5;
  if (ctx.trackerRows.some((r) => String(r.company).trim().toLowerCase() === name
    && COUNTED.has(String(r.status).toLowerCase()) && !(Date.parse(r.date) <= cutoff))) {  // unparseable date/today => block
    reasons.push(`applied to ${job.company} within last ${COOLDOWN_DAYS} days`);
  }
  if (ctx.submittedToday >= DAILY_CAP) reasons.push(`daily cap of ${DAILY_CAP} submissions reached`);
  return { pass: reasons.length === 0, reasons };
}

const ROUTES = { greenhouse: 'submit-greenhouse', lever: 'fill-lever', ashby: 'fill-ashby' };
export function routeFor(applyUrl) {
  return ROUTES[atsVendorOf(applyUrl)] || 'agent';
}
