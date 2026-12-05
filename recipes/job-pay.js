// Recipe: job-pay
//
// Finds the pay for one or more jobs by cross-referencing job sites: the pay the employer
// posted for the same role elsewhere, and market salary reports for the role and city.
// Every figure comes back with where it was found, plus one best pick per job.
//
// Input (the `input` global). Only `jobs` is required:
//   jobs      object[]  required — up to 25 jobs, each { title, employer?, location?, url? }.
//                       `title` is the job title ("Registered Nurse - ICU"); `employer` the
//                       company that posted it; `location` a city and state ("Atlanta, GA");
//                       `url` the posting itself, echoed back
//   sources   string[]? which sites to check, any of:
//                         "posting"   the pay written on the job's own page (needs `url`)
//                         "indeed"    the employer's own posted pay on Indeed for this role
//                         "linkedin"  the employer's own published range on LinkedIn
//                         "market"    salary reports for the role in that city (an estimate)
//                         "government" official wage statistics for the occupation in that state (an estimate)
//                         "levels"    what employees report being paid in tech, finance and business roles, at that employer when it has reports (an estimate)
//                       Default: every one except "linkedin", which answered nothing on a 200-job
//                       benchmark and takes 20 to 65 s a batch; ask for it by name
//   compare   boolean?  also answer "how does this pay compare with other employers hiring for
//                       the same job in the same area?" Needs the job's `location`. Default false
//   compareLimit number? with `compare`: how many listings to read per job site for that
//                       comparison. Default 50
//   estimateFromNearby boolean? when a job has no posted pay, estimate it from what 3+ other
//                       employers nearby post for the same job (their p25 to p75, source
//                       "competitors"). Turns `compare` on. Default false
//
// Run it through the recipe endpoint:
//   POST https://api.bowmark.ai/v1/recipes/job-pay
//   { "jobs": [{ "title": "Registered Nurse", "employer": "Emory Healthcare", "location": "Atlanta, GA" }] }
//
// What comes back:
//   jobs   one row per job you sent, in order:
//          { job, pay, found[], checked[], warnings[] }
//          pay     the best figure: posted pay first (the employer's own); else, with
//                  `estimateFromNearby`, what similar jobs nearby post (source "competitors": their middle half, p25 to
//                  p75, from 3+ other employers); else the market estimate;
//                  { min, max, period, currency, kind: "posted" | "estimate", source, url } or null
//          found   every figure found: { source, kind, min, max, median?, period, currency, url?, reports? }
//                  period is always one of HOURLY, DAILY, WEEKLY, MONTHLY, YEARLY; currency an ISO code;
//                  a posted figure always carries the url it was read from
//          checked which sources were asked for this job
//          market  only with `compare`: the pay other employers post for the same role in the
//                  same area, or null when the job has no location or nothing answered:
//                  { role, location, period, n, p25, median, p75, min, max, competitors[], position }
//                  competitors  one row per other employer (the job's own employer is left out):
//                               { employer, min, max, period, converted, source, url, title, postings },
//                               highest midpoint first, at most 25. `converted` is true when a figure
//                               was posted in another period and rescaled (2,080 work hours a year)
//                  n, p25, median, p75, min, max  over every competitor's midpoint, in `period`
//                               (the job's own pay period, else the one most competitors post in);
//                               the percentiles are null when fewer than 3 competitors post pay
//                  position     where this job's `pay` sits among them, or null when it has no pay:
//                               { percentile, vsMedian: "above" | "at" | "below", diff }
//   warnings everything that made the answer less than whole

const SOURCES = ["posting", "indeed", "linkedin", "market", "government", "levels"];
const text = (v) => (typeof v === "string" ? v.trim() : "");
const jobs = Array.isArray(input.jobs) ? input.jobs : [];
if (jobs.length === 0) {
  throw new Error('input.jobs is required, e.g. { "jobs": [{ "title": "Registered Nurse", "employer": "Emory Healthcare", "location": "Atlanta, GA" }] }');
}
if (jobs.length > 25) throw new Error(`input.jobs has ${jobs.length} entries; send at most 25 per call.`);
const asked = Array.isArray(input.sources) && input.sources.length > 0 ? input.sources.map((s) => text(s).toLowerCase()) : SOURCES.filter((s) => s !== "linkedin");
const unknown = asked.filter((s) => !SOURCES.includes(s));
if (unknown.length > 0) throw new Error(`input.sources has ${unknown.map((s) => `"${s}"`).join(", ")}; it takes ${SOURCES.map((s) => `"${s}"`).join(", ")}.`);
const sources = SOURCES.filter((s) => asked.includes(s));
const estimateFromNearby = input.estimateFromNearby === true;
const compare = input.compare === true || estimateFromNearby;
const compareLimit = Number.isFinite(Number(input.compareLimit)) && Number(input.compareLimit) >= 1
  ? Math.min(Math.floor(Number(input.compareLimit)), 200)
  : 50;

// Everything runs side by side, one pool per source: a source that throttles under load (indeed: 25 at once
// took 89 s, 13 took 21-35 s) gets its own smaller pool and never holds up the others.
const POOL = { indeed: 13 };
const PARALLEL = 25;
const pools = {};
const limited = async (fn, name = "other") => {
  const pool = (pools[name] ??= { inFlight: 0, waiting: [] });
  if (pool.inFlight >= (POOL[name] ?? PARALLEL)) await new Promise((resolve) => pool.waiting.push(resolve));
  pool.inFlight++;
  try {
    return await fn();
  } finally {
    pool.inFlight--;
    pool.waiting.shift()?.();
  }
};
// One request per distinct question, shared by every job that asks it.
const memo = new Map();
const once = (key, fn) => {
  if (!memo.has(key)) memo.set(key, limited(fn, key.split("|")[0]));
  return memo.get(key);
};

const norm = (s) => text(s).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const sameEmployer = (a, b) => {
  const x = norm(a);
  const y = norm(b);
  if (!x || !y) return false;
  return x === y || x.includes(y) || y.includes(x);
};
const titleWords = (t) => new Set(norm(t).split(" ").filter((w) => w.length > 2));
const titleMatch = (a, b) => {
  const x = titleWords(a);
  const y = titleWords(b);
  if (x.size === 0 || y.size === 0) return 0;
  let common = 0;
  for (const w of x) if (y.has(w)) common++;
  return common / Math.min(x.size, y.size);
};
const PERIOD = { hr: "HOURLY", hour: "HOURLY", hourly: "HOURLY", yr: "YEARLY", year: "YEARLY", yearly: "YEARLY", annual: "YEARLY", annually: "YEARLY", mo: "MONTHLY", month: "MONTHLY", monthly: "MONTHLY", wk: "WEEKLY", week: "WEEKLY", weekly: "WEEKLY", day: "DAILY", daily: "DAILY" };
const PERIODS = new Set(["HOURLY", "DAILY", "WEEKLY", "MONTHLY", "YEARLY"]);
const periodOf = (p) => {
  if (!p) return null;
  const w = String(p).trim().toLowerCase().replace(/^per[\s_-]*/, "");
  return PERIOD[w] ?? w.toUpperCase();
};
// A figure whose site stated no period: the size says it only when unambiguous (the rule the
// job_posting provider uses): under $500 is hourly, $20,000 and up is yearly, else unreadable.
const periodBySize = (f) => {
  const hi = f.max ?? f.min;
  const lo = f.min ?? f.max;
  return hi < 500 ? "HOURLY" : lo >= 20000 ? "YEARLY" : null;
};
const money = (s) => [...String(s ?? "").matchAll(/\$?\s*([\d,]+(?:\.\d+)?)\s*(k)?/gi)]
  .map((m) => Number(m[1].replace(/,/g, "")) * (m[2] ? 1000 : 1))
  .filter((n) => Number.isFinite(n) && n > 0);
// A zero or negative figure is a site's "no value" sentinel (Indeed sends -1 for no maximum), never pay.
const amount = (n) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null);
const round = (n) => (amount(n) == null ? null : Math.round(n * 100) / 100);

// The role a market estimate is asked about: the common clinical titles map to the name the
// salary reports use; anything else is asked as written.
const ROLES = [
  [/\b(nurse practitioner|aprn|fnp|crnp)\b/i, "Nurse Practitioner"],
  [/\bphysician assistant\b|\bpa-c\b/i, "Physician Assistant"],
  [/\bcrna\b|nurse anesthetist/i, "Certified Registered Nurse Anesthetist"],
  [/\b(lpn|lvn)\b|licensed (practical|vocational) nurse/i, "Licensed Practical Nurse"],
  [/\b(cna|stna)\b|nurs(e|ing) (aide|assistant)|patient care (tech|technician|assistant)/i, "Certified Nursing Assistant"],
  [/nurse manager|manager of nursing|director of nursing/i, "Nurse Manager"],
  [/charge nurse/i, "Charge Nurse"],
  [/\b(rn|bsn)\b|registered nurse|staff nurse/i, "Registered Nurse"],
];
// Titles that name only a rank: "Manager, Software Engineering" is asked as "Software Engineering Manager".
const RANK_ONLY = /^(manager|director|vp|vice president|head|lead|supervisor|executive|president|coordinator|specialist|analyst|associate)$/i;
// Level, schedule and shift words salary reports do not index on.
const LEVEL = /\b(senior|sr\.?|junior|jr\.?|staff|principal|distinguished|level \d+|(?:full|part)[- ]time|seasonal|temporary|temp|apprentice)\b\.?/gi;
const roleOf = (title) => {
  for (const [re, role] of ROLES) if (re.test(title)) return role;
  let t = title
    .replace(/\([^)]*\)/g, " ")
    .replace(LEVEL, " ")
    .replace(/\s+(?:i{1,3}|iv|v|\d)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  // Segments split on " - ", a dash or a pipe: the first one that is a role, not a schedule or a place.
  const segs = t.split(/\s+[-–|]\s*|\s*[-–|]\s+/).map((x) => x.trim()).filter(Boolean);
  t = segs[0] ?? t;
  if (segs[1] && RANK_ONLY.test(t)) t = `${segs[1]} ${t}`;
  const [head, ...rest] = t.split(/\s*,\s*/);
  if (rest.length > 0) t = RANK_ONLY.test(head) || head.split(" ").length === 1 ? `${rest.join(" ")} ${head}` : head;
  t = t.replace(/\s+(or|and)\s+.*$/i, "").replace(/\s+/g, " ").trim();
  return t || title.replace(/\s*[-|(/].*$/, "").trim() || title;
};

// The pay the employer wrote on the job's own page: structured salary data, else the pay range
// in the description. The period comes back exactly as the page states it.
const fromPosting = (job) => {
  if (!job.url) return Promise.resolve([]);
  return once(`posting|${job.url}`, async () => {
    const r = await bowmark.providers.job_posting.readPay(job.url);
    if (!r.pay) return [];
    return [{
      source: "posting",
      kind: "posted",
      min: round(r.pay.min),
      max: round(r.pay.max),
      period: r.pay.period,
      currency: r.pay.currency,
      url: r.url,
    }];
  });
};

const fromIndeed = (job) =>
  once(`indeed|${norm(job.title)}|${norm(job.employer)}|${norm(job.location)}`, async () => {
    const q = job.employer ? `${job.title} ${job.employer}` : job.title;
    const rows = await bowmark.providers.indeed.searchJobs(job.location ? { query: q, location: job.location } : { query: q });
    return rows
      .filter((r) => r.salary && (amount(r.salary.min) != null || amount(r.salary.max) != null))
      .filter((r) => !job.employer || sameEmployer(r.company, job.employer))
      .map((r) => ({ r, score: titleMatch(r.title, job.title) }))
      .filter((x) => x.score >= 0.5)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3)
      .map(({ r }) => ({
        source: "indeed",
        kind: "posted",
        min: round(amount(r.salary.min) ?? r.salary.max),
        max: round(amount(r.salary.max) ?? r.salary.min),
        period: periodOf(r.salary.type),
        currency: "USD",
        title: r.title,
        employer: r.company,
        url: r.url,
      }));
  });

const fromLinkedin = (job) =>
  once(`linkedin|${norm(job.title)}|${norm(job.employer)}|${norm(job.location)}`, async () => {
    const keywords = job.employer ? `${job.title} ${job.employer}` : job.title;
    const search = await bowmark.providers.linkedin.searchJobs({ keywords, location: job.location || "United States", limit: 10 });
    const rows = (Array.isArray(search) ? search : search.jobs ?? search.results ?? [])
      .filter((r) => !job.employer || sameEmployer(r.company ?? r.employer, job.employer))
      .map((r) => ({ r, score: titleMatch(r.title, job.title) }))
      .filter((x) => x.score >= 0.5)
      .sort((a, b) => b.score - a.score)
      .slice(0, 2);
    const out = [];
    for (const { r } of rows) {
      const p = await limited(() => bowmark.providers.linkedin.getJob(r.id ?? r.url));
      if (!p.salaryRange) continue;
      const [lo, hi] = money(p.salaryRange);
      if (lo == null) continue;
      out.push({
        source: "linkedin",
        kind: "posted",
        min: round(lo),
        max: round(hi ?? lo),
        period: periodOf(p.salaryPeriod),
        currency: "USD",
        title: p.title ?? r.title,
        employer: p.company ?? r.company,
        url: p.url ?? r.url,
      });
    }
    return out;
  });

const fromMarket = (job) => {
  const role = roleOf(job.title);
  return once(`market|${norm(role)}|${norm(job.location)}`, async () => {
    const d = await bowmark.providers.indeed.getSalaryDetails(job.location ? { query: role, location: job.location } : { query: role });
    // The period with the most reports is the one this role is actually paid in.
    const [period, stat] = Object.entries(d.salaryByPeriod ?? {}).sort(
      (a, b) => (b[1].numDataPoints ?? 0) - (a[1].numDataPoints ?? 0),
    )[0] ?? [];
    if (!stat || stat.estimatedMin == null) return [];
    return [{
      source: "market",
      kind: "estimate",
      min: round(stat.estimatedMin),
      max: round(stat.estimatedMax),
      median: round(stat.estimatedMedian),
      period,
      currency: d.currency ?? "USD",
      role,
      location: d.location ?? job.location ?? null,
      reports: stat.numDataPoints ?? null,
    }];
  });
};

// Official wage survey for the occupation and state: the 10th to 90th percentile range, in the
// period people in that occupation are usually quoted in. An estimate for the occupation.
const fromGovernment = (job) =>
  once(`government|${norm(job.title)}|${norm(job.location)}`, async () => {
    const d = await bowmark.providers.bls.getOccupationWages(job.title, job.location || undefined);
    if (!d) return [];
    const order = d.usualPeriod === "YEARLY" ? ["yearly", "hourly"] : ["hourly", "yearly"];
    for (const key of order) {
      const w = d[key];
      if (w.p10 == null || w.p90 == null) continue;
      return [{
        source: "government",
        kind: "estimate",
        min: round(w.p10),
        max: round(w.p90),
        median: round(w.median),
        period: key === "yearly" ? "YEARLY" : "HOURLY",
        currency: "USD",
        role: d.occupation,
        location: d.area === "US" ? "United States" : d.area,
      }];
    }
    return [];
  });

// Self-reported yearly base pay for the role, from the employer's own reports when it has them,
// else across employers. Only roles in tech, finance, business and engineering are covered. An estimate.
const fromLevels = (job) =>
  once(`levels|${norm(job.title)}|${norm(job.employer)}`, async () => {
    const d = await bowmark.providers.levels_fyi.getCompanyPay(job.title, job.employer || undefined);
    if (!d || d.baseSalary.p10 == null || d.baseSalary.p90 == null) return [];
    return [{
      source: "levels",
      kind: "estimate",
      min: round(d.baseSalary.p10),
      max: round(d.baseSalary.p90),
      median: round(d.baseSalary.p50),
      period: "YEARLY",
      currency: d.currency,
      role: d.jobFamily,
      employer: d.company,
      reports: d.sampleSize,
      url: d.url,
    }];
  });

// ── Competitor pay (input.compare) ──────────────────────────────────────────────────────────
// The same role in the same area, read once per (role, location) and shared by every job that
// asks it; each job then leaves out its own employer.
const HOURS = { HOURLY: 1, DAILY: 8, WEEKLY: 40, MONTHLY: 2080 / 12, YEARLY: 2080 };
const rescale = (n, from, to) => (n == null || !HOURS[from] || !HOURS[to] ? null : (n / HOURS[from]) * HOURS[to]);
// A listing is the same job when its title reads as the same role: the same mapped role name, or
// most of the role's words in its title (titleMatch alone lets "Sales Associate" pass for "Warehouse Associate").
const covers = (title, role) => {
  const r = titleWords(role);
  if (r.size === 0) return 0;
  const t = titleWords(title);
  let common = 0;
  for (const w of r) if (t.has(w)) common++;
  return common / r.size;
};
const sameRole = (title, role) =>
  norm(roleOf(text(title))) === norm(role) || (titleMatch(title, role) >= 0.5 && covers(title, role) >= 0.75);
// How many postings LinkedIn is opened for, to read a pay range its search card does not carry.
const LINKEDIN_READS = 15;

const competitorRows = new Map();
const competitorsFor = (role, location) => {
  const key = `${norm(role)}|${norm(location)}`;
  if (competitorRows.has(key)) return competitorRows.get(key);
  const p = (async () => {
    const warnings = [];
    const note = (s) => (err) => {
      warnings.push(`${s}: not checked. ${String(err && err.message ? err.message : err).slice(0, 240)}`);
      return null;
    };
    const [indeedRows, linkedinRows] = await Promise.all([
      once(`compare-indeed|${key}`, () => bowmark.providers.indeed.searchJobs({ query: role, location, limit: compareLimit })).catch(note("indeed")),
      once(`compare-linkedin|${key}`, () => bowmark.providers.linkedin.searchJobs({ keywords: role, location, limit: compareLimit })).catch(note("linkedin")),
    ]);
    const rows = [];
    for (const r of (Array.isArray(indeedRows) ? indeedRows : []).slice(0, compareLimit)) {
      if (!r.salary || !text(r.company) || !sameRole(r.title, role)) continue;
      const lo = amount(r.salary.min) ?? amount(r.salary.max);
      const hi = amount(r.salary.max) ?? amount(r.salary.min);
      if (lo == null || !text(r.url)) continue;
      rows.push({ employer: text(r.company), min: lo, max: hi, period: r.salary.type, source: "indeed", url: r.url, title: r.title });
    }
    // LinkedIn's search card carries no pay, so a posting is opened only for an employer Indeed
    // gave no pay for, one posting per employer, at most LINKEDIN_READS.
    const li = Array.isArray(linkedinRows) ? linkedinRows : linkedinRows?.jobs ?? linkedinRows?.results ?? [];
    const toRead = [];
    for (const r of li) {
      const employer = text(r.company ?? r.employer);
      if (!employer || !sameRole(r.title, role)) continue;
      if (rows.some((x) => sameEmployer(x.employer, employer)) || toRead.some((x) => sameEmployer(text(x.company ?? x.employer), employer))) continue;
      toRead.push(r);
      if (toRead.length >= LINKEDIN_READS) break;
    }
    let unread = 0;
    const read = await Promise.all(
      toRead.map((r) =>
        once(`compare-linkedin-job|${r.id ?? r.url}`, () => bowmark.providers.linkedin.getJob(r.id ?? r.url)).catch(() => {
          unread++;
          return null;
        }),
      ),
    );
    if (unread > 0) warnings.push(`linkedin: ${unread} of ${toRead.length} postings could not be opened to read their pay.`);
    read.forEach((p, i) => {
      if (!p || !p.salaryRange) return;
      const [lo, hi] = money(p.salaryRange);
      if (lo == null) return;
      const r = toRead[i];
      rows.push({ employer: text(p.company ?? r.company ?? r.employer), min: lo, max: hi ?? lo, period: p.salaryPeriod, source: "linkedin", url: p.url ?? r.url, title: p.title ?? r.title });
    });
    // A figure whose period cannot be read is not comparable, and is never guessed.
    const kept = [];
    let unreadable = 0;
    for (const r of rows) {
      const period = r.period == null || r.period === "" ? periodBySize(r) : periodOf(r.period);
      if (!PERIODS.has(period)) {
        unreadable++;
        continue;
      }
      kept.push({ ...r, period });
    }
    if (unreadable > 0) warnings.push(`${unreadable} competitor figures had a pay period we cannot read and were left out.`);
    return { rows: kept, warnings, answered: indeedRows != null || linkedinRows != null };
  })();
  competitorRows.set(key, p);
  return p;
};

const percentile = (sorted, q) => {
  const at = (sorted.length - 1) * q;
  const lo = Math.floor(at);
  const hi = Math.ceil(at);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (at - lo);
};

const marketFor = async (job, pay, warnings) => {
  if (!job.location) {
    warnings.push("compare: skipped, the job has no location to compare within.");
    return null;
  }
  const role = roleOf(job.title);
  const { rows, warnings: w, answered } = await competitorsFor(role, job.location);
  for (const x of w) warnings.push(`compare ${x}`);
  if (!answered) return null;
  // With no employer named, the job's own pay may have come from one of these same listings:
  // that employer is the job, not a competitor.
  const self = job.employer || (pay?.url ? rows.find((r) => r.url === pay.url)?.employer : null);
  const others = rows.filter((r) => !self || !sameEmployer(r.employer, self));
  // Compare in the job's own pay period; with no pay, in the period most competitors post in.
  const counts = {};
  for (const r of others) counts[r.period] = (counts[r.period] ?? 0) + 1;
  const period = pay?.period && HOURS[pay.period]
    ? pay.period
    : Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0] ?? "HOURLY";
  // One row per competitor employer: its postings' lowest min to highest max.
  const byEmployer = [];
  for (const r of others) {
    const min = rescale(r.min, r.period, period);
    const max = rescale(r.max, r.period, period);
    const converted = r.period !== period;
    const g = byEmployer.find((x) => sameEmployer(x.employer, r.employer));
    if (!g) {
      byEmployer.push({ employer: r.employer, min, max, period, converted, source: r.source, url: r.url, title: r.title, postings: 1 });
      continue;
    }
    g.min = Math.min(g.min, min);
    g.max = Math.max(g.max, max);
    g.converted = g.converted || converted;
    g.postings++;
  }
  const competitors = byEmployer
    .map((c) => ({ ...c, min: round(c.min), max: round(c.max) }))
    .sort((a, b) => b.min + b.max - (a.min + a.max));
  const mids = competitors.map((c) => (c.min + c.max) / 2).sort((a, b) => a - b);
  const n = mids.length;
  const enough = n >= 3;
  if (!enough) {
    warnings.push(`compare: only ${n} other employer${n === 1 ? "" : "s"} posted pay for ${role} in ${job.location}, too few for percentiles.`);
  }
  const median = enough ? percentile(mids, 0.5) : null;
  let position = null;
  if (pay) {
    const lo = rescale(pay.min ?? pay.max, pay.period, period);
    const hi = rescale(pay.max ?? pay.min, pay.period, period);
    const mid = lo == null ? null : (lo + hi) / 2;
    if (mid != null) {
      const below = mids.filter((m) => m < mid).length;
      const equal = mids.filter((m) => m === mid).length;
      const diff = median == null ? null : mid - median;
      position = {
        percentile: enough ? Math.round(((below + equal / 2) / n) * 100) : null,
        vsMedian: diff == null ? null : Math.abs(diff) <= median * 0.01 ? "at" : diff > 0 ? "above" : "below",
        diff: diff == null ? null : Math.round(diff * 100) / 100,
      };
    }
  }
  return {
    role,
    location: job.location,
    period,
    n,
    p25: enough ? round(percentile(mids, 0.25)) : null,
    median: round(median),
    p75: enough ? round(percentile(mids, 0.75)) : null,
    min: n > 0 ? round(Math.min(...competitors.map((c) => c.min))) : null,
    max: n > 0 ? round(Math.max(...competitors.map((c) => c.max))) : null,
    competitors: competitors.slice(0, 25),
    position,
  };
};

const READERS = { posting: fromPosting, indeed: fromIndeed, linkedin: fromLinkedin, market: fromMarket, government: fromGovernment, levels: fromLevels };

// No per-source deadline: the script isolate has no timers (no setTimeout), so a slow source holds
// its job until the provider call returns. Speed comes from shared lookups and the PARALLEL pool.
const one = async (raw, i) => {
  const job = {
    title: text(raw?.title),
    employer: text(raw?.employer),
    location: text(raw?.location),
    url: text(raw?.url) || null,
  };
  if (!job.title) {
    const none = { job, pay: null, found: [], checked: [], warnings: [`jobs[${i}] has no title, so nothing was looked up.`] };
    return compare ? { ...none, market: null } : none;
  }
  const warnings = [];
  let failed = 0;
  const settled = await Promise.all(
    sources.map((s) =>
      READERS[s](job).then(
        (rows) => rows,
        (err) => {
          failed++;
          warnings.push(`${s}: not checked. ${String(err && err.message ? err.message : err).slice(0, 240)}`);
          return [];
        },
      ),
    ),
  );
  // A figure with no usable number is not a figure. Every figure leaves in one shape: a canonical
  // period (a period we cannot read is dropped, never guessed), an ISO currency, and for posted pay
  // the page it came from (the posting source read job.url itself).
  const found = [];
  for (const f of settled.flat()) {
    if (f.min == null && f.max == null) continue;
    const period = f.period == null || f.period === "" ? periodBySize(f) : periodOf(f.period);
    if (!PERIODS.has(period)) {
      warnings.push(`${f.source}: dropped a figure with a pay period we cannot read ("${f.period}").`);
      continue;
    }
    const url = text(f.url) || (f.source === "posting" ? job.url : null);
    if (f.kind === "posted" && !url) {
      warnings.push(`${f.source}: dropped a posted figure with no link to where it was posted.`);
      continue;
    }
    found.push({ ...f, period, currency: /^[A-Za-z]{3}$/.test(text(f.currency)) ? text(f.currency).toUpperCase() : "USD", ...(url ? { url } : {}) });
  }
  const posted = found.find((f) => f.kind === "posted");
  // An estimate built from that employer's own reports beats one for the role in general.
  const estimate = found.find((f) => f.kind === "estimate" && f.employer) ?? found.find((f) => f.kind === "estimate");
  const best = posted ?? estimate ?? null;
  const pay = best
    ? { min: best.min, max: best.max, period: best.period, currency: best.currency, kind: best.kind, source: best.source, url: best.url ?? null }
    : null;
  const out = { job, pay, found, checked: sources, warnings, failed };
  if (compare) out.market = await marketFor(job, pay, warnings);
  // With no posted pay, the posted pay of the same job at 3+ other employers nearby is a better
  // estimate than a salary report for the role in general: it is live, local and posted. An
  // estimate from this employer's own reports still wins, since it is about the employer.
  const m = out.market;
  if (estimateFromNearby && !posted && !(estimate && estimate.employer) && m && m.n >= 3 && m.p25 != null && m.p75 != null) {
    const nearby = { source: "competitors", kind: "estimate", min: m.p25, max: m.p75, median: m.median, period: m.period, currency: "USD", reports: m.n };
    found.push(nearby);
    out.pay = { min: nearby.min, max: nearby.max, period: nearby.period, currency: "USD", kind: "estimate", source: "competitors", url: null };
    // The job's pay is now read off this same market, so placing it there would say nothing.
    m.position = null;
  }
  return out;
};

const results = await Promise.all(jobs.map(one));
const warnings = results.flatMap((r, i) => r.warnings.map((w) => `jobs[${i}] (${r.job.title || "no title"}): ${w}`));
if (results.every((r) => r.checked.length > 0 && r.failed >= r.checked.length && r.found.length === 0)) {
  throw new Error(`No source answered for any job. ${warnings.join(" ")}`);
}
return { jobs: results.map(({ failed, ...r }) => r), warnings };
