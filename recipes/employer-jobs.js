// Recipe: employer-jobs
//
// Every open job at a list of employers, read live off each one's own careers site
// (Workday, iCIMS, Phenom, Taleo, Greenhouse, Lever and more) and returned in ONE
// schema. Built for hiring feeds: a hospital system's nurse openings, a franchise's
// store jobs. Nothing is cached: each call reads the sites at that moment, and every
// job carries `fetchedAt`.
//
// Input (the `input` global). Only `employers` is required:
//   employers   string[]  required — each employer's careers site, careers page or
//                         domain, e.g. ["https://houstonmethodist.wd12.myworkdayjobs.com/GTI",
//                         "https://ehccareers-emory.icims.com/jobs/search"]. A careers-site
//                         link is faster and surer than a bare domain
//   query       string?   keep jobs whose title or department has every word, e.g. "nurse"
//   location    string?   keep jobs whose location text contains this, e.g. "Atlanta"
//   details     boolean?  also read each job's own page to fill a blank posted date,
//                         job type and hours. Slower; capped at 100 jobs per employer
//   pay         boolean?  fill a blank pay range from the same employer's Indeed
//                         listing when title and city match; `paySource` says so
//
// Run it through the recipe endpoint:
//   POST https://api.bowmark.ai/v1/recipes/employer-jobs
//   { "employers": ["https://ehccareers-emory.icims.com/jobs/search"], "query": "nurse" }
//
// What comes back:
//   jobs       one row per open job:
//              { employer, ats, id, title, location, department, shift[], employmentType,
//                postedAt, payMin, payMax, payPeriod, payCurrency, paySource,
//                applyUrl, requiresAccountToApply, fetchedAt }
//   employers  one row per employer you asked about, including the ones that failed:
//              { employer, ok, ats, boardUrl, total, returned, seconds, error, warnings }
//   warnings   everything that made the answer less than whole, named by employer

const text = (v) => (typeof v === "string" ? v.trim() : "");
const employers = Array.isArray(input.employers) ? input.employers.map(text).filter(Boolean) : [];
if (employers.length === 0) {
  throw new Error('input.employers is required: a list of careers sites, e.g. { "employers": ["emoryhealthcare.org"] }');
}
if (employers.length > 50) throw new Error(`input.employers has ${employers.length} entries; send at most 50 per call.`);
const query = text(input.query);
const location = text(input.location);
const details = input.details === true;
const pay = input.pay === true;

// Employers are read side by side, a few at a time, so one slow site does not hold the rest.
const AT_ONCE = 6;

const readOne = async (employer) => {
  const started = Date.now();
  const args = { url: employer, maxJobs: 2000 };
  if (query) args.query = query;
  if (location) args.location = location;
  if (details) args.details = 100;
  if (pay) args.payFromIndeed = true;
  try {
    const board = await bowmark.job_search.atCompany(args, { timeoutMs: 55000 });
    const fetchedAt = new Date().toISOString();
    return {
      status: {
        employer,
        ok: true,
        ats: board.ats,
        boardUrl: board.boardUrl,
        total: board.total,
        returned: board.jobs.length,
        seconds: Math.round((Date.now() - started) / 100) / 10,
        error: null,
        warnings: board.warnings,
      },
      jobs: board.jobs.map((j) => ({
        employer: board.company ?? employer,
        ats: j.source,
        id: j.id,
        title: j.title,
        location: j.location,
        department: j.department,
        shift: j.shift,
        employmentType: j.employmentType,
        postedAt: j.postedAt,
        payMin: j.salaryMin,
        payMax: j.salaryMax,
        payPeriod: j.salaryPeriod,
        payCurrency: j.salaryCurrency,
        paySource: j.salarySource,
        applyUrl: j.url,
        requiresAccountToApply: j.requiresAccountToApply,
        fetchedAt,
      })),
    };
  } catch (err) {
    return {
      status: {
        employer,
        ok: false,
        ats: null,
        boardUrl: null,
        total: null,
        returned: 0,
        seconds: Math.round((Date.now() - started) / 100) / 10,
        error: String(err && err.message ? err.message : err),
        warnings: [],
      },
      jobs: [],
    };
  }
};

const results = [];
for (let i = 0; i < employers.length; i += AT_ONCE) {
  results.push(...(await Promise.all(employers.slice(i, i + AT_ONCE).map(readOne))));
}

const warnings = [];
for (const r of results) {
  if (!r.status.ok) warnings.push(`${r.status.employer}: not read. ${r.status.error}`);
  for (const w of r.status.warnings) warnings.push(`${r.status.employer}: ${w}`);
}
if (results.every((r) => !r.status.ok)) {
  throw new Error(`No employer could be read. ${warnings.join(" ")}`);
}

return {
  jobs: results.flatMap((r) => r.jobs),
  employers: results.map((r) => r.status),
  warnings,
};
