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
//
// Run it through the recipe endpoint:
//   POST https://api.bowmark.ai/v1/recipes/job-pay
//   { "jobs": [{ "title": "Registered Nurse", "employer": "Emory Healthcare", "location": "Atlanta, GA" }] }
//
// What comes back:
//   jobs   one row per job you sent, in order:
//          { job, pay, found[], checked[], warnings[] }
//          pay     the best figure: posted pay first (the employer's own), else the market
//                  estimate; { min, max, period, currency, kind: "posted" | "estimate", source, url } or null
//          found   every figure found: { source, kind, min, max, median?, period, currency, url?, reports? }
//                  period is always one of HOURLY, DAILY, WEEKLY, MONTHLY, YEARLY; currency an ISO code;
//                  a posted figure always carries the url it was read from
//          checked which sources were asked for this job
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
    return { job, pay: null, found: [], checked: [], warnings: [`jobs[${i}] has no title, so nothing was looked up.`] };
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
  return {
    job,
    pay: best
      ? { min: best.min, max: best.max, period: best.period, currency: best.currency, kind: best.kind, source: best.source, url: best.url ?? null }
      : null,
    found,
    checked: sources,
    warnings,
    failed,
  };
};

const results = await Promise.all(jobs.map(one));
const warnings = results.flatMap((r, i) => r.warnings.map((w) => `jobs[${i}] (${r.job.title || "no title"}): ${w}`));
if (results.every((r) => r.checked.length > 0 && r.failed >= r.checked.length && r.found.length === 0)) {
  throw new Error(`No source answered for any job. ${warnings.join(" ")}`);
}
return { jobs: results.map(({ failed, ...r }) => r), warnings };
