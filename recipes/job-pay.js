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
//                       Default: all
//
// Run it through the recipe endpoint:
//   POST https://api.bowmark.ai/v1/recipes/job-pay
//   { "jobs": [{ "title": "Registered Nurse", "employer": "Emory Healthcare", "location": "Atlanta, GA" }] }
//
// What comes back:
//   jobs   one row per job you sent, in order:
//          { job, pay, found[], checked[], warnings[] }
//          pay     the best figure: posted pay first (the employer's own), else the market
//                  estimate; { min, max, period, currency, kind: "posted" | "estimate", source } or null
//          found   every figure found: { source, kind, min, max, median?, period, currency, url?, reports? }
//          checked which sources were asked for this job
//   warnings everything that made the answer less than whole

const SOURCES = ["posting", "indeed", "linkedin", "market", "government"];
const text = (v) => (typeof v === "string" ? v.trim() : "");
const jobs = Array.isArray(input.jobs) ? input.jobs : [];
if (jobs.length === 0) {
  throw new Error('input.jobs is required, e.g. { "jobs": [{ "title": "Registered Nurse", "employer": "Emory Healthcare", "location": "Atlanta, GA" }] }');
}
if (jobs.length > 25) throw new Error(`input.jobs has ${jobs.length} entries; send at most 25 per call.`);
const asked = Array.isArray(input.sources) && input.sources.length > 0 ? input.sources.map((s) => text(s).toLowerCase()) : SOURCES;
const unknown = asked.filter((s) => !SOURCES.includes(s));
if (unknown.length > 0) throw new Error(`input.sources has ${unknown.map((s) => `"${s}"`).join(", ")}; it takes ${SOURCES.map((s) => `"${s}"`).join(", ")}.`);
const sources = SOURCES.filter((s) => asked.includes(s));

// Everything runs side by side, PARALLEL requests at a time across the whole call.
const PARALLEL = 10;
let inFlight = 0;
const waiting = [];
const limited = async (fn) => {
  if (inFlight >= PARALLEL) await new Promise((resolve) => waiting.push(resolve));
  inFlight++;
  try {
    return await fn();
  } finally {
    inFlight--;
    waiting.shift()?.();
  }
};
// One request per distinct question, shared by every job that asks it.
const memo = new Map();
const once = (key, fn) => {
  if (!memo.has(key)) memo.set(key, limited(fn));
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
const PERIOD = { hr: "HOURLY", hour: "HOURLY", hourly: "HOURLY", yr: "YEARLY", year: "YEARLY", yearly: "YEARLY", annual: "YEARLY", mo: "MONTHLY", month: "MONTHLY", monthly: "MONTHLY", wk: "WEEKLY", week: "WEEKLY", weekly: "WEEKLY", day: "DAILY", daily: "DAILY" };
const periodOf = (p) => (p ? PERIOD[String(p).toLowerCase().replace(/^per_?/, "")] ?? String(p).toUpperCase() : null);
const money = (s) => [...String(s ?? "").matchAll(/\$?\s*([\d,]+(?:\.\d+)?)\s*(k)?/gi)]
  .map((m) => Number(m[1].replace(/,/g, "")) * (m[2] ? 1000 : 1))
  .filter((n) => Number.isFinite(n) && n > 0);
const round = (n) => (n == null ? null : Math.round(n * 100) / 100);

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
      .filter((r) => r.salary && (r.salary.min != null || r.salary.max != null))
      .filter((r) => !job.employer || sameEmployer(r.company, job.employer))
      .map((r) => ({ r, score: titleMatch(r.title, job.title) }))
      .filter((x) => x.score >= 0.5)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3)
      .map(({ r }) => ({
        source: "indeed",
        kind: "posted",
        min: round(r.salary.min),
        max: round(r.salary.max ?? r.salary.min),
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

const READERS = { posting: fromPosting, indeed: fromIndeed, linkedin: fromLinkedin, market: fromMarket, government: fromGovernment };

const one = async (raw, i) => {
  const job = {
    title: text(raw?.title),
    employer: text(raw?.employer),
    location: text(raw?.location),
    url: text(raw?.url) || null,
  };
  if (!job.title) {
    return { job, pay: null, found: [], checked: [], warnings: [`jobs[${i}] has no title, so nothing was looked up.`] };
  }
  const warnings = [];
  const settled = await Promise.all(
    sources.map((s) =>
      READERS[s](job).then(
        (rows) => rows,
        (err) => {
          warnings.push(`${s}: not checked. ${String(err && err.message ? err.message : err).slice(0, 240)}`);
          return [];
        },
      ),
    ),
  );
  const found = settled.flat();
  const posted = found.find((f) => f.kind === "posted");
  const estimate = found.find((f) => f.kind === "estimate");
  const best = posted ?? estimate ?? null;
  return {
    job,
    pay: best
      ? { min: best.min, max: best.max, period: best.period, currency: best.currency, kind: best.kind, source: best.source }
      : null,
    found,
    checked: sources,
    warnings,
  };
};

const results = await Promise.all(jobs.map(one));
const warnings = results.flatMap((r, i) => r.warnings.map((w) => `jobs[${i}] (${r.job.title || "no title"}): ${w}`));
if (results.every((r) => r.checked.length > 0 && r.warnings.length >= r.checked.length && r.found.length === 0)) {
  throw new Error(`No source answered for any job. ${warnings.join(" ")}`);
}
return { jobs: results, warnings };
