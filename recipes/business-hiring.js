// Recipe: business-hiring
//
// Is a business hiring, and for what? Reads its open jobs live and sums them up: how many,
// which teams, posted pay, the newest post and its engineering roles. The company's own
// careers board comes first (Greenhouse, Lever, Workday and the other boards
// job_search.atCompany reads). When its board cannot be read (a custom careers site), the
// recipe falls back to a public job board search and keeps only postings under the exact
// company name; `source.kind` is then "job-board" and `sampled: true`, because a board search
// shows a page of results, not every opening.
//
// Input (the `input` global). Give `company`, `domain`, or both (both is best):
//   company   string?  the business's name, e.g. "Stripe"
//   domain    string?  its website, e.g. "stripe.com"
//   query     string?  keep jobs whose title or team has every word, e.g. "engineer"
//   location  string?  keep jobs whose location contains this, e.g. "Chicago"
//   limit     number?  newest jobs to list in `jobs`, default 10, max 50
//
// Run it:
//   POST https://api.bowmark.ai/v1/recipes/business-hiring
//   { "company": "Stripe", "domain": "stripe.com" }
//
// What comes back:
//   hiring          true when any open job was found, null when nothing could be read
//   openJobs        open jobs on the company's board (before query/location); on a job-board
//                   fallback, the matching postings seen (a floor, not a total)
//   matched         jobs left after query/location
//   source          { kind: "careers-site" | "job-board", ats, boardUrl, detectedBy }
//   teams           [{ name, jobs }] most jobs first (the board's department, else a role family)
//   engineering     { jobs, titles } software, data and infrastructure roles
//   pay             { postedCount, min, max, period, currency } from posted pay only
//   newestPostAt    ISO date of the newest dated post
//   locations       [{ name, jobs }] most jobs first
//   jobs            the newest `limit` jobs: { title, team, location, postedAt, pay, url }
//   missing, warnings

const text = (v) => (typeof v === "string" ? v.trim() : "");
const company = text(input.company);
const domain = text(input.domain).replace(/^(https?:)?\/\//i, "").replace(/\/.*$/, "").toLowerCase();
if (!company && !domain) throw new Error("business-hiring needs a company or a domain");
const query = text(input.query);
const location = text(input.location);
const limit = Number.isFinite(input.limit) ? Math.min(50, Math.max(1, Math.floor(input.limit))) : 10;

const ENGINEERING =
  /\b(engineer(ing)?|developer|software|swe|sre|devops|data scientist|machine learning|ml|programmer|infrastructure|backend|back[- ]end|frontend|front[- ]end|full[- ]?stack|ios|android)\b/i;
const FAMILIES = [
  ["Engineering", ENGINEERING],
  ["Sales", /\b(sales|account executive|account manager|business development|sdr|bdr)\b/i],
  ["Customer success & support", /\b(customer|support|success|service|onboarding)\b/i],
  ["Marketing", /\b(marketing|brand|content|growth|seo|communications|pr)\b/i],
  ["Product & design", /\b(product|design(er)?|ux|ui|research)\b/i],
  ["Finance & legal", /\b(finance|accounting|accountant|legal|counsel|tax|payroll|controller)\b/i],
  ["People & recruiting", /\b(recruit(er|ing)?|talent|people|hr|human resources)\b/i],
  ["Operations", /\b(operations|ops|logistics|warehouse|supply|facilities)\b/i],
  ["Healthcare", /\b(nurse|rn|lpn|cna|physician|therapist|medical|clinical|pharmac)/i],
  ["Food & hospitality", /\b(cook|chef|server|bartender|host|dishwasher|barista|kitchen|housekeep)/i],
];
const familyOf = (title) => FAMILIES.find(([, re]) => re.test(title))?.[0] ?? "Other";
// Boards often prefix a cost-centre number ("1130 Global Sales"): drop it.
const teamOf = (j) => text(j.department).replace(/^\d+\s+/, "") || familyOf(j.title);
// Accents folded, any script kept (\p{L}), legal suffixes dropped.
const norm = (s) =>
  text(s)
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/(^| )(inc|llc|ltd|corp|co|the)(?= |$)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const countBy = (rows, key) => {
  const m = new Map();
  for (const r of rows) {
    const k = key(r);
    if (k) m.set(k, (m.get(k) ?? 0) + 1);
  }
  return [...m].map(([name, jobs]) => ({ name, jobs })).sort((a, b) => b.jobs - a.jobs).slice(0, 10);
};
const keep = (j) => {
  const hay = `${j.title} ${j.department ?? ""}`.toLowerCase();
  if (query && !query.toLowerCase().split(/\s+/).every((w) => hay.includes(w))) return false;
  if (location && !text(j.location).toLowerCase().includes(location.toLowerCase())) return false;
  return true;
};

const warnings = [];
let source = null;
let total = null;
let rows = [];
let sampled = false;

try {
  const board = await bowmark.job_search.atCompany({
    ...(domain ? { url: domain } : {}),
    ...(company ? { company } : {}),
  });
  source = { kind: "careers-site", ats: board.ats, boardUrl: board.boardUrl, detectedBy: board.detectedBy };
  total = num(board?.total) ?? rows.length;
  rows = (Array.isArray(board?.jobs) ? board.jobs : []).map((j) => ({
    title: text(j.title),
    department: j.department,
    location: j.location,
    postedAt: j.postedAt,
    salaryMin: j.salaryMin,
    salaryMax: j.salaryMax,
    salaryPeriod: j.salaryPeriod,
    salaryCurrency: j.salaryCurrency,
    url: j.url,
  }));
  if (Array.isArray(board?.warnings)) warnings.push(...board.warnings);
  if (board.detectedBy === "name" && !domain) {
    warnings.unshift(`The board was matched by the name "${company}" alone; pass domain to be sure it is this business.`);
  }
} catch (err) {
  const why = String(err?.message ?? err).split(". ")[0];
  if (!company) {
    warnings.push(`Could not read a careers board for ${domain}: ${why}. Pass company to also search job boards.`);
  } else {
    warnings.push(`Could not read ${company}'s own careers board (${why}); counted job-board postings instead.`);
    try {
      const found = await bowmark.job_search.search({ query: company });
      const want = norm(company);
      if (!want) throw new Error(`"${company}" has no letters to match a job-board company name against`);
      rows = (Array.isArray(found?.jobs) ? found.jobs : [])
        .filter((j) => norm(j.company) === want)
        .map((j) => ({
          title: text(j.title),
          department: null,
          location: j.location,
          postedAt: null,
          postedRelative: j.postedRelative,
          salaryMin: j.salaryMin,
          salaryMax: j.salaryMax,
          salaryPeriod: j.salaryPeriod,
          salaryCurrency: j.salaryMin != null ? "USD" : null,
          url: j.url,
        }));
      source = { kind: "job-board", ats: null, boardUrl: null, detectedBy: "search" };
      total = rows.length;
      sampled = true;
      if (Array.isArray(found?.warnings)) warnings.push(...found.warnings);
    } catch (err2) {
      warnings.push(`The job-board search failed too: ${String(err2?.message ?? err2).split(". ")[0]}.`);
    }
  }
}

const kept = rows.filter(keep);
const eng = kept.filter((j) => ENGINEERING.test(`${j.title} ${j.department ?? ""}`));
for (const j of rows) {
  j.salaryMin = num(j.salaryMin);
  j.salaryMax = num(j.salaryMax);
  j.salaryPeriod = j.salaryPeriod ?? null;
}
const paid = kept.filter((j) => j.salaryMin != null || j.salaryMax != null);
const periods = countBy(paid, (j) => j.salaryPeriod);
const period = periods[0]?.name ?? null;
const onPeriod = paid.filter((j) => j.salaryPeriod === period);
const dated = kept.filter((j) => j.postedAt && !Number.isNaN(Date.parse(j.postedAt)));
dated.sort((a, b) => Date.parse(b.postedAt) - Date.parse(a.postedAt));
const newest = [...dated, ...kept.filter((j) => !dated.includes(j))].slice(0, limit);

const missing = [];
if (!source) missing.push("hiring");
else {
  if (!paid.length) missing.push("pay");
  if (!dated.length) missing.push("newestPostAt");
}

return {
  company: company || null,
  domain: domain || null,
  hiring: source ? total > 0 : null,
  openJobs: total,
  matched: kept.length,
  sampled,
  source,
  teams: countBy(kept, teamOf),
  engineering: { jobs: eng.length, titles: [...new Set(eng.map((j) => j.title))].slice(0, 10) },
  pay: paid.length
    ? {
        postedCount: paid.length,
        min: Math.min(...onPeriod.map((j) => j.salaryMin ?? j.salaryMax)),
        max: Math.max(...onPeriod.map((j) => j.salaryMax ?? j.salaryMin)),
        period,
        currency: onPeriod.find((j) => j.salaryCurrency)?.salaryCurrency ?? null,
      }
    : null,
  newestPostAt: dated[0] ? new Date(Date.parse(dated[0].postedAt)).toISOString() : null,
  locations: countBy(kept, (j) => (/^(n\/?a|none|tbd|-)?$/i.test(text(j.location)) ? null : text(j.location))),
  jobs: newest.map((j) => ({
    title: j.title,
    team: teamOf(j),
    location: j.location ?? null,
    postedAt: j.postedAt ?? j.postedRelative ?? null,
    pay:
      j.salaryMin != null || j.salaryMax != null
        ? { min: j.salaryMin, max: j.salaryMax, period: j.salaryPeriod, currency: j.salaryCurrency }
        : null,
    url: j.url,
  })),
  missing,
  warnings,
};
