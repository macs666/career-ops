import { atsVendorOf } from '../ats-vendor.mjs';
import { isCountryKeyword } from '../providers/_country.mjs';

const MIN_SCORE = 4.0;
export const DAILY_CAP = 10;
const COOLDOWN_DAYS = 90;
const COUNTED = new Set(['applied', 'responded', 'assessment', 'interview', 'offer', 'rejected']);
// India is the candidate's home country, so a restriction to India is not one (user decision 2026-12-30).
const RESTRICTION = /\b(must be based in|must reside in|must be located in|eligible to work in the|authorized to work in the|located in the)\s+(?!india\b)\S/i;
const REGIONS = new Set(['eu', 'emea', 'apac', 'latam', 'europe', 'north america', 'south america', 'asia', 'africa', 'oceania', 'dach', 'nordics', 'eea', 'uk']);
const TECH_ACRONYMS = new Set(['IT', 'AI', 'ML', 'QA', 'UI', 'UX', 'PM', 'HR', 'BI']);
// "Ireland only", "the United Kingdom only", "EMEA only": a country/region right before "only".
function hasOnlyRestriction(text) {
  for (const m of text.matchAll(/((?:[\p{L}.]+\s+){0,2}[\p{L}.]+)\s+only\b/giu)) {
    const words = m[1].split(/\s+/);
    for (let n = 1; n <= words.length; n++) {
      const t = words.slice(-n).join(' ').replace(/^the\s+/i, '');
      if (t.toLowerCase() === 'india') continue;
      if (REGIONS.has(t.toLowerCase())) return true; // regions and region codes: any case ("eu only")
      if (t.length === 2 && (t !== t.toUpperCase() || TECH_ACRONYMS.has(t))) continue; // bare ISO country code: uppercase, not "IT"/"AI"
      if (isCountryKeyword(t)) return true;
    }
  }
  return false;
}

// Remote with no country/region qualifier other than India. Unclear = false.
export function isRemoteAnywhere(locationText, jdText = '') {
  const loc = String(locationText || '').toLowerCase();
  if (!/remote|anywhere/.test(loc)) return false;
  const rest = loc.replace(/\b(fully|remote|worldwide|anywhere|global|globally|work from home|india)\b/g, '').replace(/[^a-z]/g, '');
  if (rest) return false;
  return !RESTRICTION.test(jdText || '') && !hasOnlyRestriction(jdText || '');
}

export function evaluateGates(job, ctx) {
  const reasons = [];
  const name = String(job.company || '').trim().toLowerCase();
  if (!(job.score >= MIN_SCORE)) reasons.push(`score ${job.score} below ${MIN_SCORE}`);
  if (!isRemoteAnywhere(job.location, job.jdText)) reasons.push(`not remote-anywhere: "${job.location || ''}"`);
  if ((ctx.blacklist || []).some((b) => String(b).trim().toLowerCase() === name)) reasons.push(`company on blacklist: ${job.company}`);
  const cutoff = Date.parse(ctx.today) - COOLDOWN_DAYS * 864e5;
  if (!Array.isArray(ctx.trackerRows)) reasons.push('tracker unavailable: cannot check the 90-day cooldown');
  else if (ctx.trackerRows.some((r) => String(r.company).trim().toLowerCase() === name
    && COUNTED.has(String(r.status).toLowerCase()) && !(Date.parse(r.date) <= cutoff))) {  // unparseable date/today => block
    reasons.push(`applied to ${job.company} within last ${COOLDOWN_DAYS} days`);
  }
  const cap = ctx.dailyCap ?? DAILY_CAP;
  if (!(ctx.submittedToday < cap)) reasons.push(`daily cap of ${cap} submissions reached`);
  return { pass: reasons.length === 0, reasons };
}

const ROUTES = { greenhouse: 'submit-greenhouse', lever: 'fill-lever', ashby: 'fill-ashby' };
export function routeFor(applyUrl) {
  return ROUTES[atsVendorOf(applyUrl)] || 'agent';
}
