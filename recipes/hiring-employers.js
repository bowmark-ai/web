// Recipe: hiring-employers
//
// Who is hiring for a job type in a city? Searches the big job boards for the job type in
// each city, keeps the postings whose title really is that job, merges the same posting seen
// in more than one city's search or on more than one board, and groups what is left by employer. Every employer comes back
// ready to hand to the `employer-jobs` recipe, and every posting ready to hand to `job-pay`.
//
// Input (the `input` global). `query` and `locations` are required:
//   query           string    the job type, e.g. "warehouse associate"
//   locations       string[]  up to 10 cities as "City, ST", e.g. ["Columbus, OH"]
//   sources         string[]? which boards to search: "indeed", "linkedin", "apploi" (where US
//                             nursing homes post). Default: indeed and linkedin, plus apploi when
//                             the job type is a nursing or care one
//   postedWithin    string?   "24h", "week" or "month": only postings first posted that recently
//   limit           number?   postings to read per board per city. Default 100, at most 300;
//                             with more than one city LinkedIn is read at most 25 per city
//   excludeAgencies boolean?  leave staffing agencies out of `employers`. Default false
//   resolveCareers  boolean?  also find the top 5 employers' own careers sites. Default false:
//                             each lookup is heavy, and employer-jobs does the same lookup itself
//                             from the name
//
// Run it through the recipe endpoint:
//   POST https://api.bowmark.ai/v1/recipes/hiring-employers
//   { "query": "warehouse associate", "locations": ["Columbus, OH"] }
//
// What comes back:
//   employers  one row per employer, most openings first:
//              { employer, openings, cities[], titles[], payMin, payMax, payPeriod,
//                newestPostedAt, sources[], isStaffingAgency, careersUrl, employerJobsInput }
//              payMin / payMax / payPeriod are only pay the employer POSTED, all on one period
//              (HOURLY when most posted pay is hourly, else YEARLY); null when none posted
//              employerJobsInput is the exact string for employer-jobs' `employers` list:
//              the careers site when one was found, else the employer's name
//   listings   every posting kept: { employer, title, city, location, payMin, payMax,
//              payPeriod, payText, postedAt, url, source, alsoOn[] }. Hand
//              { title, employer, location: city, url } straight to job-pay's `jobs`
//   searches   one row per board per city: { source, location, status, read, kept, error? }.
//              Nearby cities' searches overlap, so the `kept` counts add up to more than `listings`
//   totals     { employers, listings, staffingAgencies, careersFound, seconds }
//   warnings   everything that made the answer less than whole

const started = Date.now();
const text = (v) => (typeof v === "string" ? v.trim() : "");
const SOURCES = ["indeed", "linkedin", "apploi"];
const WITHIN = { "24h": 1, week: 7, month: 30 };
const NURSING = /\b(cna|gna|cma|lpn|lvn|rn|nurse|nurses|nursing|caregivers?|med(ication)? (tech|aide)|resident (care )?(aide|assistant))\b/i;
const US_STATES = new Set("AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY".split(" "));
const STATE_CODES = Object.fromEntries(
  ("alabama AL,alaska AK,arizona AZ,arkansas AR,california CA,colorado CO,connecticut CT,delaware DE,district of columbia DC,florida FL,georgia GA,hawaii HI,idaho ID,illinois IL,indiana IN,iowa IA,kansas KS,kentucky KY,louisiana LA,maine ME,maryland MD,massachusetts MA,michigan MI,minnesota MN,mississippi MS,missouri MO,montana MT,nebraska NE,nevada NV,new hampshire NH,new jersey NJ,new mexico NM,new york NY,north carolina NC,north dakota ND,ohio OH,oklahoma OK,oregon OR,pennsylvania PA,rhode island RI,south carolina SC,south dakota SD,tennessee TN,texas TX,utah UT,vermont VT,virginia VA,washington WA,west virginia WV,wisconsin WI,wyoming WY")
    .split(",").map((p) => [p.slice(0, -3), p.slice(-2)]),
);
// "Bronx, NY", "Bronx, New York", "Bronx, N.Y. 10451" all name NY; anything else is not a US state.
const usState = (location) => {
  const st = (location.split(",")[1] ?? "").replace(/\./g, "").replace(/\d{5}(-\d{4})?/, "").trim();
  return US_STATES.has(st.toUpperCase()) ? st.toUpperCase() : STATE_CODES[st.toLowerCase()] ?? null;
};
const SHORT = { st: "saint", ft: "fort", mt: "mount" };
const townOf = (v) => text(v).split(",")[0].toLowerCase().replace(/\./g, "").trim().replace(/^the /, "").replace(/^(st|ft|mt) /, (m, w) => `${SHORT[w]} `);

// ── Inputs ────────────────────────────────────────────────────────────────────
const query = text(input.query);
if (!query) throw new Error('input.query is required: the job type, e.g. { "query": "warehouse associate", "locations": ["Columbus, OH"] }');
const locations = [...new Set((Array.isArray(input.locations) ? input.locations : []).map(text).filter(Boolean))];
if (locations.length === 0) throw new Error('input.locations is required: cities as "City, ST", e.g. ["Columbus, OH"]');
if (locations.length > 10) throw new Error(`input.locations has ${locations.length} cities; send at most 10 per call.`);
const asked = Array.isArray(input.sources) && input.sources.length > 0 ? input.sources.map((s) => text(s).toLowerCase()) : SOURCES.filter((s) => s !== "apploi" || NURSING.test(query));
const unknownSources = asked.filter((s) => !SOURCES.includes(s));
if (unknownSources.length > 0) throw new Error(`input.sources has ${unknownSources.map((s) => `"${s}"`).join(", ")}; it takes "indeed", "linkedin", "apploi".`);
const sources = SOURCES.filter((s) => asked.includes(s));
const postedWithin = text(input.postedWithin) || null;
if (postedWithin && !(postedWithin in WITHIN)) throw new Error(`input.postedWithin is "${postedWithin}"; it takes "24h", "week" or "month".`);
const rawLimit = input.limit === undefined || input.limit === null || input.limit === "" ? 100 : Number(input.limit);
if (!Number.isFinite(rawLimit) || rawLimit < 1) throw new Error(`input.limit is postings per board per city, a positive number; got ${JSON.stringify(input.limit)}.`);
const limit = Math.min(Math.floor(rawLimit), 300);
const excludeAgencies = input.excludeAgencies === true;
const resolveCareers = input.resolveCareers === true;
const warnings = [];
// LinkedIn pages past 25 are paced: one search for 100 took 70 s against 2 s for 25 (measured
// 2026-12-29), and several cities side by side ran past the run's time and returned nothing.
const linkedinLimit = locations.length > 1 ? Math.min(limit, 25) : limit;
if (sources.includes("linkedin") && linkedinLimit < limit) warnings.push(`LinkedIn is read ${linkedinLimit} postings per city when more than one city is searched; search one city to read more of it.`);

// ── Run work side by side, PARALLEL requests at a time ──────────────────────
const PARALLEL = 8;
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
const memo = new Map();
const once = (key, fn) => {
  if (!memo.has(key)) memo.set(key, limited(fn));
  return memo.get(key);
};
const why = (err) => text(err && err.message ? err.message : String(err)).slice(0, 300);

// ── Matching ──────────────────────────────────────────────────────────────────
const norm = (s) => text(s).toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim();
const stem = (w) => (w.length > 4 && w.endsWith("ies") ? `${w.slice(0, -3)}y` : w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);
const STOP = new Set(["and", "the", "for", "of", "a", "an", "in", "to", "or", "with", "at", "job", "jobs"]);
const queryWords = [...new Set(norm(query).split(" ").filter((w) => w && !STOP.has(w)).map(stem))];
// A posting is kept when its title carries every word of the job type. The boards broaden
// a search silently (a "warehouse associate" search also answers "Truck Driver"), and an
// employer list built on those rows would name employers who are not hiring this job.
const titleMatches = (title) => {
  const words = new Set(norm(title).split(" ").map(stem));
  return queryWords.every((w) => words.has(w));
};

const SUFFIX = /\b(inc|incorporated|llc|l l c|corp|corporation|co|company|ltd|limited|lp|llp|plc|pllc|pc|na|usa|us)\b/g;
const employerKey = (name) => norm(name).replace(/^the /, "").replace(SUFFIX, " ").replace(/\s+/g, " ").trim();

const AGENCY_NAMES = [
  "adecco", "randstad", "manpower", "manpowergroup", "kelly services", "kelly", "aerotek", "staffmark",
  "peopleready", "express employment", "express employment professionals", "robert half", "spherion",
  "elwood", "elwood staffing", "labor finders", "belflex", "surge staffing", "hirequest", "insight global",
  "trueblue", "allegis", "aston carter", "volt", "kforce", "tempositions", "pridestaff", "snelling",
  "employbridge", "prolink", "nesco", "integrity staffing", "qualified staffing", "acro service",
  "everstaff", "partnerone", "barrett", "aya healthcare", "amn healthcare", "bartech group",
  "gojob", "indeed flex", "instawork", "wonolo", "veryable", "shiftsmart", "inergroup", "remedy intelligent staffing",
  "lancesoft", "advantage resourcing", "staffmax", "jobot", "beacon hill", "tandym", "atrium", "ultimate staffing",
];
const AGENCY_WORDS = /\b(staffing|staff|workforce|personnel|temps?|temporary|employment agency|employment services|recruiting|recruiters?|recruitment|talent|insourcing|labor ready|placements?|manpower)\b/;
const isAgency = (name) => {
  // "InergroupInsourcingSolutions": a name written without spaces still names its words.
  const key = employerKey(name.replace(/([a-z])([A-Z])/g, "$1 $2"));
  if (AGENCY_NAMES.some((a) => key === a || key.startsWith(`${a} `))) return true;
  return AGENCY_WORDS.test(key);
};

// ── Pay: only what the employer posted, on one period ─────────────────────────
// Hours in each period: a figure per period divides by its hours to become hourly.
const PERIODS = { HOURLY: 1, DAILY: 8, WEEKLY: 40, MONTHLY: 2080 / 12, YEARLY: 2080 };
const periodOf = (p) => {
  const w = text(p).toUpperCase();
  if (w in PERIODS) return w;
  const m = { PER_HOUR: "HOURLY", PER_WEEK: "WEEKLY", PER_DAY: "DAILY", PER_MONTH: "MONTHLY", PER_YEAR: "YEARLY", HOUR: "HOURLY", HR: "HOURLY", YEAR: "YEARLY", YR: "YEARLY", ANNUAL: "YEARLY", MONTH: "MONTHLY", MO: "MONTHLY", WEEK: "WEEKLY", WK: "WEEKLY", DAY: "DAILY" };
  return m[w] ?? null;
};
const round = (n) => (n === null || n === undefined ? null : Math.round(n * 100) / 100);
// A figure whose size contradicts its label is the board's mislabel, read by its size: $16
// "a year" is an hourly rate, $45,000 "an hour" a salary.
const fixPeriod = (period, amount) => {
  if (amount === null || amount === undefined || !period) return period;
  if (period === "YEARLY" && amount < 1000) return "HOURLY";
  if (period === "HOURLY" && amount > 1000) return "YEARLY";
  return period;
};
const convert = (amount, from, to) => (amount === null || amount === undefined ? null : round((amount * PERIODS[to]) / PERIODS[from]));
const isoDate = (v) => {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

// ── Search every board in every city ─────────────────────────────────────────
const searches = [];
const raw = [];
const searchOne = async (source, location) => {
  const row = { source, location, status: "ok", read: 0, kept: 0 };
  searches.push(row);
  try {
    let rows;
    if (source === "indeed") {
      rows = await once(`indeed|${location}`, () =>
        bowmark.providers.indeed.searchJobs({ query, location, limit, ...(postedWithin ? { postedWithinDays: WITHIN[postedWithin] } : {}) }),
      );
      for (const r of rows ?? []) {
        // A zero or negative figure is the board's "no value" sentinel, never pay.
        const s = r.salary ? { ...r.salary, min: r.salary.min > 0 ? r.salary.min : null, max: r.salary.max > 0 ? r.salary.max : null } : null;
        const period = s ? periodOf(s.type) : null;
        raw.push({
          source, location, employer: text(r.company), title: text(r.title), where: text(r.location),
          payMin: period ? s.min ?? s.max ?? null : null, payMax: period ? s.max ?? s.min ?? null : null,
          payPeriod: period && (s.min !== null || s.max !== null) ? fixPeriod(period, s.min ?? s.max) : null, payText: s ? s.text ?? null : null,
          postedAt: isoDate(r.postedAt), url: r.url,
        });
      }
    } else if (source === "apploi") {
      // Apploi matches a city to the letter ("Bronx" is not "The Bronx"), so the state is read
      // once and each city picked out here.
      const state = usState(location);
      const found = await once(`apploi|${state}`, async () => {
        const jobs = [];
        let after = null;
        for (let page = 0; page < 3; page++) {
          let r;
          try {
            r = await bowmark.providers.apploi.searchJobs({ query, state, maxJobs: 1000, ...(after ? { after } : {}) });
          } catch (err) {
            if (page === 0) throw err;
            break;
          }
          jobs.push(...(r.jobs ?? []));
          after = r.coverage?.nextCursor ?? null;
          if (!after) break;
        }
        if (after) warnings.push(`apploi holds more postings in ${state} than the ${jobs.length} read, so some are missing.`);
        return jobs;
      });
      const newest = found
        .filter((r) => townOf(r.location) === townOf(location))
        .filter((r) => !postedWithin || !r.postedDate || Date.parse(r.postedDate) >= started - (WITHIN[postedWithin] + 1) * 86400000)
        .sort((a, b) => (b.postedDate ?? "").localeCompare(a.postedDate ?? ""));
      rows = newest.slice(0, limit);
      for (const r of rows) {
        const period = r.pay ? periodOf(r.pay.unit) : null;
        const min = r.pay?.min > 0 ? r.pay.min : null;
        const max = r.pay?.max > 0 ? r.pay.max : null;
        const paid = period && (min !== null || max !== null);
        raw.push({
          source, location, employer: text(r.employer), title: text(r.title), where: `${text(r.location).split(",")[0].replace(/^The /, "")}, ${state}`,
          payMin: paid ? min ?? max : null, payMax: paid ? max ?? min : null,
          payPeriod: paid ? fixPeriod(period, min ?? max) : null, payText: null, postedAt: isoDate(r.postedDate), url: r.url,
        });
      }
    } else {
      rows = await once(`linkedin|${location}`, () =>
        bowmark.providers.linkedin.searchJobs({ keywords: query, location, limit: linkedinLimit, ...(postedWithin ? { postedWithin } : {}) }),
      );
      for (const r of rows ?? []) {
        raw.push({
          source, location, employer: text(r.company), title: text(r.title), where: text(r.location),
          payMin: null, payMax: null, payPeriod: null, payText: null, postedAt: isoDate(r.postedDate), url: r.url,
        });
      }
    }
    row.read = (rows ?? []).length;
    if (Array.isArray(rows?.warnings)) for (const w of rows.warnings) warnings.push(`${source} in ${location}: ${w}`);
  } catch (err) {
    row.status = "error";
    row.error = why(err);
    warnings.push(`${source} could not be searched in ${location}, so its postings there are missing: ${row.error}`);
  }
};
const pairs = locations.flatMap((loc) => sources.filter((src) => src !== "apploi" || usState(loc)).map((src) => [src, loc]));
if (pairs.length === 0) throw new Error('apploi covers US cities only, written "City, ST"; add "indeed" or "linkedin" to input.sources for the others.');
await Promise.all(pairs.map(([src, loc]) => searchOne(src, loc)));
searches.sort((a, b) => locations.indexOf(a.location) - locations.indexOf(b.location) || sources.indexOf(a.source) - sources.indexOf(b.source));
if (searches.every((s) => s.status === "error")) {
  throw new Error(`Every search failed, so there is no answer: ${searches.map((s) => `${s.source} in ${s.location} (${s.error})`).join("; ")}`);
}

// ── Keep the real matches, merge the same posting across boards ──────────────
// A board's "posted within" can keep a reposted ad that still carries its first posting date,
// so the window is also held to the date each listing prints. A day of slack: dates have no hour.
const cutoff = postedWithin ? started - (WITHIN[postedWithin] + 1) * 86400000 : null;
const tooOld = new Set();
// Nearby cities' searches answer the same posting again; it counts once, under its own town
// when that town was searched.
const inTown = (r) => `${norm(r.where)} `.startsWith(`${norm(r.location)} `);
const byUrl = new Map();
for (const r of [...raw].sort((a, b) => locations.indexOf(a.location) - locations.indexOf(b.location))) {
  if (!r.employer || !r.title || !titleMatches(r.title)) continue;
  if (cutoff !== null && r.postedAt && Date.parse(r.postedAt) < cutoff) {
    tooOld.add(r.url);
    continue;
  }
  const id = r.url ? `${r.source} ${r.url}` : r;
  const had = byUrl.get(id);
  const searches = had ? had.searches : new Set();
  searches.add(`${r.source} ${r.location}`);
  if (!had || (!inTown(had) && inTown(r))) byUrl.set(id, { ...r, searches });
}
if (tooOld.size) warnings.push(`${tooOld.size} reposted ${tooOld.size === 1 ? "posting was" : "postings were"} left out: first posted before the "${postedWithin}" asked for.`);

// Two postings on ONE board with the same employer, title and city are two openings (a day
// shift and a night shift); only a posting matched on ANOTHER board is the same one again.
const byPosting = new Map();
const kept = [];
for (const r of byUrl.values()) {
  // The posting's own town, not the searched one: two boards can find it from different towns.
  const key = `${employerKey(r.employer)}|${norm(r.title)}|${norm(r.where).replace(/ \d{5}( \d{4})?$/, "") || norm(r.location)}`;
  if (!byPosting.has(key)) byPosting.set(key, []);
  const bucket = byPosting.get(key);
  const seen = bucket.find((b) => b.source !== r.source && !b.alsoOn.some((a) => a.source === r.source));
  if (!seen) {
    const row = { ...r, alsoOn: [] };
    bucket.push(row);
    kept.push(row);
    continue;
  }
  // The same posting on a second board: keep one row, the posted pay and the newer date.
  seen.alsoOn.push({ source: r.source, url: r.url });
  for (const x of r.searches) seen.searches.add(x);
  if (seen.payPeriod === null && r.payPeriod !== null) Object.assign(seen, { payMin: r.payMin, payMax: r.payMax, payPeriod: r.payPeriod, payText: r.payText });
  if (r.postedAt && (!seen.postedAt || r.postedAt > seen.postedAt)) seen.postedAt = r.postedAt;
}
for (const s of searches) s.kept = kept.filter((k) => k.searches.has(`${s.source} ${s.location}`)).length;

// ── Group by employer ────────────────────────────────────────────────────────
// One employer under a longer and a shorter name ("NAPA" and "NAPA Auto Parts", "Crimson Cup"
// and "Crimson Cup Coffee & Tea") is one employer: a key that starts with a shorter key, at a
// word boundary, files under the shorter one.
const keys = [...new Set(kept.map((l) => employerKey(l.employer)).filter(Boolean))].sort((a, b) => a.length - b.length);
const canonical = new Map();
for (const k of keys) {
  const shorter = keys.find((s) => s.length >= 4 && s.length < k.length && k.startsWith(`${s} `));
  canonical.set(k, shorter ? canonical.get(shorter) ?? shorter : k);
}
const groups = new Map();
for (const l of kept) {
  const key = canonical.get(employerKey(l.employer));
  if (!key) continue;
  if (!groups.has(key)) groups.set(key, { spellings: new Map(), listings: [] });
  const g = groups.get(key);
  g.spellings.set(l.employer, (g.spellings.get(l.employer) ?? 0) + 1);
  g.listings.push(l);
}
// One period for the whole answer, so employers sort and compare: HOURLY when hourly
// postings are at least half of those with pay (hourly work), else YEARLY.
const paidAll = kept.filter((l) => l.payPeriod);
const PERIOD = paidAll.length && paidAll.filter((l) => l.payPeriod === "HOURLY").length * 2 >= paidAll.length ? "HOURLY" : "YEARLY";
let employers = [...groups.values()].map((g) => {
  const name = [...g.spellings.entries()].sort((a, b) => b[1] - a[1] || a[0].length - b[0].length)[0][0];
  const paid = g.listings.filter((l) => l.payPeriod);
  const target = paid.length === 0 ? null : PERIOD;
  const mins = paid.map((l) => convert(l.payMin, l.payPeriod, target)).filter((n) => n !== null);
  const maxes = paid.map((l) => convert(l.payMax, l.payPeriod, target)).filter((n) => n !== null);
  const titleCount = new Map();
  for (const l of g.listings) titleCount.set(l.title, (titleCount.get(l.title) ?? 0) + 1);
  const dates = g.listings.map((l) => l.postedAt).filter(Boolean).sort();
  const boards = new Set();
  for (const l of g.listings) {
    boards.add(l.source);
    for (const a of l.alsoOn) boards.add(a.source);
  }
  return {
    employer: name,
    openings: g.listings.length,
    cities: locations.filter((loc) => g.listings.some((l) => l.location === loc)),
    titles: [...titleCount.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([t]) => t),
    payMin: mins.length ? Math.min(...mins) : null,
    payMax: maxes.length ? Math.max(...maxes) : null,
    payPeriod: target,
    newestPostedAt: dates.length ? dates[dates.length - 1] : null,
    sources: SOURCES.filter((s) => boards.has(s)),
    isStaffingAgency: isAgency(name),
    careersUrl: null,
    employerJobsInput: name,
  };
});
employers.sort((a, b) => b.openings - a.openings || a.employer.localeCompare(b.employer));
const agencies = employers.filter((e) => e.isStaffingAgency).length;
if (excludeAgencies) employers = employers.filter((e) => !e.isStaffingAgency);

// ── Each top employer's own careers site, for employer-jobs ──────────────────
// Off unless asked (`resolveCareers: true`), then capped at the top CAREERS_TOP employers by
// openings, one at a time, each lookup bounded, and
// skipped once the run has spent most of its time: a careers site is a convenience, never a
// reason to lose the list. The cap is memory, not time: measured 2026-12-04, a by-name
// careers lookup asks about two dozen job boards and the run held on to roughly 50 MB per
// lookup, so 8 to 15 of them in one run reached the run's 1 GB ceiling, which throws the
// whole answer away. On 2026-12-04 the default-on lookup (8, two at a time) did exactly that on
// local-prod for "warehouse associate" in Columbus, so it is now opt-in: employer-jobs looks the
// careers site up from the name itself, one employer at a time.
const CAREERS_TOP = 5;
let careersFound = 0;
if (resolveCareers && employers.length > 0) {
  const top = employers.slice(0, CAREERS_TOP);
  const misses = [];
  let skipped = 0;
  let careersInFlight = 0;
  const careersWaiting = [];
  const careersLimited = async (fn) => {
    if (careersInFlight >= 1) await new Promise((resolve) => careersWaiting.push(resolve));
    careersInFlight++;
    try {
      return await fn();
    } finally {
      careersInFlight--;
      careersWaiting.shift()?.();
    }
  };
  await Promise.all(
    top.map((e) =>
      careersLimited(async () => {
        if ((Date.now() - started) / 1000 > 55) {
          skipped++;
          return;
        }
        try {
          const found = await bowmark.job_search.atCompany({ company: e.employer, query, maxJobs: 20 }, { timeoutMs: 12000 });
          // A board found only by guessing from the name must at least carry that name back.
          const same = found && found.boardUrl && (found.detectedBy !== "name" || employerKey(found.company ?? "") === employerKey(e.employer));
          if (same) {
            e.careersUrl = found.boardUrl;
            e.employerJobsInput = found.boardUrl;
            careersFound++;
          } else {
            misses.push(e.employer);
          }
        } catch (err) {
          misses.push(e.employer);
        }
      }),
    ),
  );
  if (misses.length) warnings.push(`No careers site was found for ${misses.length} of the top ${top.length} employers (${misses.slice(0, 8).join(", ")}${misses.length > 8 ? ", …" : ""}); their employerJobsInput is the name.`);
  if (skipped) warnings.push(`Careers-site lookup was skipped for ${skipped} employers to finish inside the run's time; their employerJobsInput is the name.`);
}

const listings = kept
  .sort((a, b) => (b.postedAt ?? "").localeCompare(a.postedAt ?? ""))
  .map((l) => ({
    employer: l.employer, title: l.title, city: l.location, location: l.where,
    payMin: l.payMin, payMax: l.payMax, payPeriod: l.payPeriod, payText: l.payText,
    postedAt: l.postedAt, url: l.url, source: l.source, alsoOn: l.alsoOn,
  }));

return {
  query,
  locations,
  totals: {
    employers: employers.length,
    listings: listings.length,
    staffingAgencies: agencies,
    careersFound,
    seconds: Math.round((Date.now() - started) / 100) / 10,
  },
  employers,
  listings,
  searches,
  warnings,
};
