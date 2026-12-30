// Recipe: business-profile
//
// One profile of a business, built from small blocks that are all OFF unless asked for.
// With no `include` it returns only identity (name, domain, address, phone, LinkedIn page)
// and costs next to nothing. Each block you name in `include` adds its fields. One run
// looks each thing up once: the same page, search or listing asked for twice is answered
// from the run, and `trace` marks it `cached: true`.
//
// Input (the `input` global). Give `company`, `domain` or `address`, or `rows` for a batch:
//   company   string?    the business's name, e.g. "HubSpot"
//   domain    string?    its website, e.g. "hubspot.com"
//   address   string?    its street address (works with no website)
//   town      string?    where it is, picks the right LinkedIn page
//   include   string[]?  blocks to turn on: "contacts" (fills a missing phone or email in `basics`
//                        from the business's open map listing in its town; a phone with
//                        `office` is not the town's: "head-office", or "elsewhere" for the company's
//                        main line or the one its other website prints), "socials", "people", "tech", "news", "reviews", "ads", "hiring",
//                        "locations", "filings", "pricing", "reach", "videos". Default none.
//   filings   object?    { state }: picks the registered entity among same-named ones
//   videos    object?    video-signals options (platforms, filters, limit, ignore, judge, comments);
//                        default 5 YouTube videos each for the business and `people.named` (10 max),
//                        with `judge` on to drop namesakes
//   reviews   object?    { complaints }: lowest-rated reviews to read per site for complaint themes
//                        (0-50, default 10; 0 keeps only the ratings)
//   people    object?    { max, roles, named }: how many people to return (1-10, default 10), which
//                        roles to keep: "decides" (owner, founder, C-level, president) or
//                        "owns-work" (director, head, manager, lead), default both; and up to 5
//                        `named` people to look up by name, each with a work email when a free
//                        source has one (a commit-proven pattern is status "pattern", unverified).
//   sources   object?    { paid: "off" | "last-resort" }. Default "off": paid lookups never run.
//                        "last-resort" asks Hunter for a `people.named` person's work email only
//                        when no free source has one (needs `include: ["people"]`); each request
//                        is charged to you, or uses your own Hunter key. On POST /v1/recipes send
//                        `maxAdvancedRuns` with it (one lookup is 13 advanced runs, the default
//                        cap is 10), or your own key in x-bowmark-vendor-key-hunter.
//   budget    object?    { usd } stop starting new blocks once this much is spent
//   known     object?    a previous business-profile or resolve-business result to reuse
//   rows      object[]?  up to 25 { company, domain, address, town } rows, one profile each
//
// Run it through the recipe endpoint:
//   POST https://api.bowmark.ai/v1/recipes/business-profile
//   { "domain": "hubspot.com", "include": ["socials", "people"] }

const text = (v) => (typeof v === "string" ? v.trim() : "");
const BLOCKS = ["contacts", "socials", "people", "tech", "news", "reviews", "ads", "hiring", "locations", "filings", "pricing", "reach", "videos"];
const include = Array.isArray(input.include) ? [...new Set(input.include.map((b) => text(b).toLowerCase()).filter(Boolean))] : [];
const paid = text(input.sources?.paid) || "off";
if (paid !== "off" && paid !== "last-resort") {
  throw new Error('input.sources.paid must be "off" or "last-resort"');
}
const ROLES = ["decides", "owns-work"];
const peopleMax = Number.isInteger(input.people?.max) ? Math.min(10, Math.max(1, input.people.max)) : 10;
const wantRoles = Array.isArray(input.people?.roles) ? input.people.roles.map((r) => text(r).toLowerCase()) : ROLES;
const badRole = wantRoles.find((r) => !ROLES.includes(r));
if (badRole) throw new Error(`input.people.roles must be "decides" and/or "owns-work", got "${badRole}"`);
const DECIDES = /\b(owner|founder|co-founder|cofounder|ceo|chief executive|president|managing director|principal|proprietor|partner|chair(man|woman)?|c[a-z]o)\b/i;
const OWNS_WORK = /\b(director|head of|vp|vice president|manager|lead|supervisor|general manager)\b/i;
const roleOf = (title) => (DECIDES.test(title ?? "") ? "decides" : OWNS_WORK.test(title ?? "") ? "owns-work" : null);
const linkedinEmployees = input.sources?.linkedin === true;
const budgetUsd = typeof input.budget?.usd === "number" && input.budget.usd >= 0 ? input.budget.usd : null;
const unknownBlocks = include.filter((b) => !BLOCKS.includes(b));
const rowsIn = Array.isArray(input.rows) ? input.rows : null;
if (rowsIn && rowsIn.length > 25) throw new Error("input.rows holds at most 25 rows");

// Rough vendor cost per block, USD (measured page reads dominate); `spent` adds what ran.
// pricing 0.011: one measured page read. reach: DNS only.
// reviews 0.0035: Lou Malnati's with complaints read on 3 sites, run c5a8c661 vendorCostUsd $0.0038 (2026-12-22).
const COST = { identity: 0.0002, page: 0.01, contacts: 0.001, socials: 0, people: 0.01, named: 0.002, tech: 0, news: 0, reviews: 0.0035, ads: 0.001, hiring: 0, locations: 0.001, filings: 0.003, pricing: 0.011, reach: 0, videos: 0.001 };
// Hunter's email finder, USD a request (the rate card's api.hunter).
const PAID_EMAIL_USD = 0.098;
const namedIn = Array.isArray(input.people?.named)
  ? [...new Set(input.people.named.map(text).filter(Boolean))]
  : [];

// people.named: one person the caller names. Public people search for their title and profile
// (skipped when the people list already holds them), then a work email from free sources only:
// the company's pages, a published address, or the format its own commits prove.
const nameTokens = (s) =>
  text(s)
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N} ]+/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
const samePerson = (a, b) => {
  const x = nameTokens(a);
  const y = nameTokens(b);
  return x.length > 0 && y.length > 0 && x[0] === y[0] && x[x.length - 1] === y[y.length - 1];
};
// "Pat Kim", "pat kim" and "Pat A. Kim" are one person, looked up and paid for once.
const namedPeople = namedIn.filter((n, i) => namedIn.findIndex((m) => m === n || samePerson(m, n)) === i).slice(0, 5);
// A mailbox provider is nobody's company domain; a social or directory host is one only when the
// caller named it (a map listing's "website" is often the business's Facebook page).
const WEBMAIL = /^(gmail|googlemail|yahoo|ymail|hotmail|outlook|live|msn|aol|icloud|me|mac|proton|protonmail|comcast|att|sbcglobal|verizon)\.(com|net|me)$/i;
const SHARED_HOST = /(^|\.)(facebook\.com|instagram\.com|linkedin\.com|x\.com|twitter\.com|tiktok\.com|youtube\.com|yelp\.com|google\.com|linktr\.ee|wixsite\.com|wordpress\.com|square\.site|toasttab\.com|godaddysites\.com)$/i;
const host = (d) => text(d).toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0];
const payableDomain = (d) => !WEBMAIL.test(host(d)) && (!SHARED_HOST.test(host(d)) || host(input.domain) === host(d));

async function lookupNamed(person, ctx) {
  const { company, domain, githubOrg, li, people, warnings, trace } = ctx;
  let row = people.find((p) => samePerson(p.name, person));
  if (!row && li?.searchPeople && company) {
    const t0 = Date.now();
    try {
      // First and last named apart: a bare "Name Company" also asks the directory for the company as a surname.
      const words = person.split(/\s+/).filter((w) => w && !/^(jr|sr|ii|iii|iv|phd|md)\.?$/i.test(w.replace(/,/g, "")));
      const split = words.length > 1 ? { firstName: words[0], lastName: words[words.length - 1].replace(/,$/, "") } : {};
      const page = await li.searchPeople({ query: `${person} ${company}`, ...split, limit: 5 });
      trace.push({ key: `people|named:${person.toLowerCase()}|${company.toLowerCase()}`, cached: false, ms: Date.now() - t0 });
      // A namesake elsewhere is not this person: the profile must say they work here now.
      const flat = (t) => ` ${nameTokens(t).map((w) => w.replace(/s$/, "")).join(" ")} `;
      const want = flat(company);
      const hit = (page.profiles ?? []).find(
        (p) => p?.name && samePerson(p.name, person) && [p.currentEmployer, p.headline].some((t) => flat(t).includes(want)),
      );
      if (hit) {
        const title = hit.currentTitle ?? hit.headline ?? hit.title ?? null;
        row = { name: hit.name, title, linkedin: hit.url ?? null, linkedinState: "unknown", role: roleOf(title) };
      }
    } catch (e) {
      warnings.push(`People search for ${person} failed: ${String(e?.message ?? e).slice(0, 160)}`);
    }
  }
  row = { ...(row ?? { name: person, title: null, linkedin: null, linkedinState: "none", role: null }), named: true, email: null };
  if (!domain) return row;
  const answered = await freeEmail(row, ctx);
  if (row.email || !ctx.mayPay) return row;
  // A free lookup that failed has not shown the field empty, so nothing is bought for it.
  if (!answered) ctx.warnings.push(`No paid email lookup for ${row.name}: the free lookup failed.`);
  else await paidEmail(row, ctx);
  return row;
}

async function freeEmail(row, ctx) {
  const { company, domain, githubOrg, warnings, trace } = ctx;
  const t0 = Date.now();
  try {
    const lead = await bowmark.leads.enrich(
      {
        name: row.name,
        company: company || domain,
        domain,
        ...(row.linkedin ? { linkedin: row.linkedin } : {}),
        ...(githubOrg ? { githubOrg } : {}),
      },
      // No GitHub name search: this row takes a title and a work email, and the company's commits give the email.
      { allowPatternEmail: true, githubSearch: false, talks: false, linkedin: false, events: false, deadlineMs: 60000 },
    );
    trace.push({ key: `lead|${row.name.toLowerCase()}|${domain.toLowerCase()}`, cached: false, ms: Date.now() - t0 });
    const work = (lead.emails ?? []).filter((e) => e?.kind === "work" && e.address);
    const pick = work.find((e) => e.verified) ?? work.find((e) => e.method !== "pattern") ?? work[0];
    if (pick) {
      row.email = {
        address: pick.address,
        status: pick.verified ? "verified" : pick.method === "pattern" ? "pattern" : (pick.status ?? "unverified"),
        source: pick.citation?.url ?? pick.method ?? null,
      };
    }
    if (!row.title && typeof lead.title === "string") row.title = lead.title;
    if (!row.role) row.role = roleOf(row.title);
    return true;
  } catch (e) {
    warnings.push(`Email lookup for ${row.name} failed: ${String(e?.message ?? e).slice(0, 160)}`);
    return false;
  }
}

// The last resort: asked only for a named person every free source left without an email.
async function paidEmail(row, ctx) {
  const { domain, warnings, trace } = ctx;
  if (!payableDomain(domain)) {
    warnings.push(`No paid email lookup for ${row.name}: ${domain} is not the business's own mail domain.`);
    return;
  }
  if (row.name.trim().split(/\s+/).length < 2) {
    warnings.push(`No paid email lookup for ${row.name}: it needs a first and a last name.`);
    return;
  }
  if (!ctx.reservePaid()) {
    warnings.push(`No paid email lookup for ${row.name}: it would pass input.budget.usd.`);
    return;
  }
  const t0 = Date.now();
  try {
    const got = await bowmark.providers.hunter.findEmail({ fullName: row.name, domain });
    ctx.paidMade();
    trace.push({ key: `paid-email|${row.name.toLowerCase()}|${domain.toLowerCase()}`, cached: false, paid: true, ms: Date.now() - t0 });
    if (got.email) {
      row.email = {
        address: got.email,
        status: got.verification === "valid" ? "verified" : (got.verification ?? "unverified"),
        source: got.sources?.[0] ?? "hunter.io",
      };
      if (!row.title && got.position) row.title = got.position;
      if (!row.role) row.role = roleOf(row.title);
    }
  } catch (e) {
    ctx.paidFailed();
    warnings.push(`Paid email lookup for ${row.name} failed: ${String(e?.message ?? e).slice(0, 160)}`);
  }
}

// Leaders off public profile pages a web search lists: LinkedIn's own directory searches person
// names only. A row counts only when a phrase of its title or snippet STARTS with a leading role
// and ENDS at this company's name, so "Reported to the CEO of X", "former Owner at X" and
// "Owner at X Catering" do not.
const LEADER = "(?:(?:co-?)?founder|(?:co-?)?owner|chief [a-z]+ officer|c[efmortp]o|[se]?vp|vice president|president|managing director|managing partner|general manager|director|principal|proprietor|partner|head|manager)";
const QUALIFIER = "(?:(?:senior|sr|regional|area|district|general|executive|managing|assistant|marketing|sales|operations|product|store|kitchen)\\s+){0,2}";
// The name people write on a profile: "Daubert Chemical Company, Inc." is "Daubert Chemical" there.
// What is left keeps two words, or one long one ("Metraflex Company"): "The Morey Corporation" is
// "Morey Corporation", for "Morey" is anybody.
function plainName(company) {
  let name = company.replace(/\s+/g, " ").trim();
  // Only at the end, and never after "&": "Johnson & Co. Hardware" and "Smith & Co" are said in full.
  const legal = /(?:,| ,?)\s?(?:inc|llc|ltd|corp|co)\.?$/i;
  while (legal.test(name) && !/(?:&|\band),?\s\S+$/i.test(name)) name = name.replace(legal, "");
  for (const extra of [/,?\s(?:company|corporation|incorporated|limited)$/i, /^the\s/i]) {
    const shorter = name.replace(extra, "");
    if (/(?:&|\band)$/i.test(shorter)) continue;
    const left = shorter.split(" ").filter((w) => !/^the$/i.test(w));
    if (left.length >= 2 || (left[0] ?? "").length >= 8) name = shorter;
  }
  return name || company;
}
function leadersFrom(results, company) {
  const words = (plainName(company).replace(/\b(inc|llc|ltd|corp|co)\b\.?/gi, " ").match(/[\p{L}\p{N}]+/gu) ?? [])
    // "Pures Food" and "Pure's Food" are one name.
    .map((w) => (w.length > 3 ? w.replace(/s$/i, "['’]?s") : w));
  if (!words.length) return [];
  const one = `${QUALIFIER}${LEADER}(?:\\s*\\([a-z]{2,8}\\))?`;
  const roles = `${one}(?:\\s*(?:&|and|,|/)\\s*${one})*(?:\\s+(?:of|for)\\s+[a-z&]+(?:\\s+[a-z&]+){0,2}?)??`;
  const name = `${words.join("[\\s'’.&-]*")}(?:['’]?s)?(?:\\s+(?:co|company|inc|corp)\\b\\.?)?(?=\\s*(?:$|[,;!|·…]|\\.(?![\\p{L}\\p{N}])|\\s[-–]\\s))`;
  const at = new RegExp(`^(?:experience\\s*[:·]?\\s*)?(${roles})(?:\\s+(?:at|of)\\s+|\\s*@\\s*)(?:the\\s+)?${name}`, "iu");
  // LinkedIn's own experience line: "Owner. Company. Jun 2025 - Present".
  const current = new RegExp(`(?:^|·\\s*)(${roles})\\.\\s*${name}\\.\\s*[a-z]{3,9} \\d{4} - present`, "iu");
  const past = /\b(19|20)\d\d\s*[-–]\s*(19|20)\d\d\b|\b(until|former|formerly|previously|alumni|alumnus)\b/i;
  // A title in the name's place: it opens "<role> of/at/&" or is only a role, or ends in a word nobody is named.
  const jobTitle = new RegExp(`^(?:${QUALIFIER}${LEADER}(?:\\s*(?:$|[&/])|\\s+(?:of|at|for)\\s)|vice[ -]president\\b)|\\b(?:owner|founder|manager|officer|president|director|executive|member|distributor|operations|staff|ceo|cfo|coo|cto)$`, "iu");
  // A finished date range right after the role: "President at X · Jan 2001 - Dec 2015".
  const ended = /^[\s.·|,;()]*(?:[a-z]{3,9}\.? )?(19|20)\d\d\s*[-–]\s*(?:[a-z]{3,9}\.? )?(19|20)\d\d/i;
  // First and last name, without initials in brackets or letters after them ("Pat A. Kim MBA" is "Pat Kim").
  const samePersonKey = (who) => {
    const words = nameTokens(who.replace(/\([^)]*\)/g, " ")).filter((w) => !/^(jr|sr|ii|iii|iv|mba|phd|cpa|pe|md)$/.test(w));
    return `${words[0]} ${words[words.length - 1]}`;
  };
  const out = [];
  const keys = [];
  for (const r of results) {
    if (!/linkedin\.com\/in\//i.test(r?.url ?? "")) continue;
    const [first, ...rest] = String(r.title ?? "").split(/\s+[-–|]\s+/);
    const who = first.split(",")[0].replace(/\s*\(?@.*$/, "").trim();
    if (nameTokens(who).length < 2 || nameTokens(who).join(" ") === nameTokens(company).join(" ")) continue;
    if (jobTitle.test(who)) continue;
    let role = null;
    for (const raw of [rest.join(" - "), String(r.snippet ?? "")]) {
      // "Sr." must not end a phrase, or "Former Sr. Director" loses its "Former".
      const text = raw.replace(/\b(sr|jr|st)\./gi, "$1");
      for (const phrase of text.split(/(?<=[.!?])\s+|\s*[;|·•]\s*/)) {
        const m = phrase.trim().match(at);
        if (m && !past.test(phrase) && !ended.test(text.slice(text.indexOf(phrase) + phrase.length))) { role = m[1].trim(); break; }
      }
      role = role ?? text.match(current)?.[1]?.trim() ?? null;
      if (role) break;
    }
    if (!role) continue;
    const row = {
      name: who,
      title: `${role} at ${company}`,
      linkedin: r.url,
      linkedinState: "unknown",
      role: /vice president/i.test(role) ? "owns-work" : /\bchief\b/i.test(role) ? "decides" : roleOf(role),
    };
    // One person's second profile adds nothing, unless it shows the deciding role. A Jr. and a Sr. are two people.
    const key = `${samePersonKey(who)}|${/\b(jr|sr|ii|iii|iv)\b/i.exec(first)?.[1]?.toLowerCase() ?? ""}`;
    const at2 = keys.indexOf(key);
    if (at2 === -1) {
      keys.push(key);
      out.push(row);
    } else if (row.role === "decides" && out[at2].role !== "decides") out[at2] = row;
  }
  return out;
}

// reviews block: star rating and review count off each review site that lists the business,
// then its lowest-rated reviews grouped into complaint themes (the same shape the
// business-reviews recipe returns: ratings, overall, complaints { read, themes }).
const reviewDepth = Number.isFinite(input.reviews?.complaints) ? Math.min(50, Math.max(0, Math.floor(input.reviews.complaints))) : 10;
const REV_THEMES = [
  ["Customer service", /\b(customer service|support|rude|unhelpful|ignored|attitude|manager|staff|waiter|waitress|our server|the server was)\b/i],
  ["No reply or follow-up", /\b(no (reply|response|answer|call back)|never (heard|called|responded|replied|got back)|unanswered|ghosted|can'?t reach|no one (answers|picks up))\b/i],
  ["Wait or slow", /\b(wait(ed|ing)?|slow|took (forever|hours|an hour)|late|delay(ed)?|long line)\b/i],
  ["Price or value", /\b(overpriced|expensive|price[ds]?|pricey|rip[- ]?off|not worth|costs?|costly)\b/i],
  ["Billing, refunds or cancelling", /\b(billed|billing|overbill(ed|ing)?|double[- ]charged|charg(e|ed|es)|refund|cancel(led|ling|lation)?|subscription|renewal|contract|invoice|scam)\b/i],
  ["Quality", /\b(was cold|were cold|cold food|lukewarm|stale|burnt|bland|undercooked|tasteless|poor quality|low quality|broke(n)?|defective|terrible food)\b/i],
  ["Wrong or missing order", /\b(wrong order|missing (items?|food|from|sauce|drinks?|part of)|forgot|never (arrived|received|delivered)|incorrect order|not delivered)\b/i],
  ["Cleanliness", /\b(dirty|filthy|unclean|gross|smell(s|ed|y)?|cockroach|roach|bugs? in|hair in)\b/i],
  ["Product bugs or reliability", /\b(bug(gy|s)?|crash(es|ed)?|glitch|outage|downtime|went down|is down|doesn'?t work|not working|errors?)\b/i],
  ["Hard to use", /\b(confusing|complicated|clunky|hard to use|difficult to use|steep learning|not intuitive)\b/i],
];
const revClean = (s) =>
  text(s)
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();
const revNorm = (s) =>
  text(s)
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/['’`]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/(^| )(inc|llc|ltd|corp|co|the)(?= |$)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
// Equal names, or the longer is the shorter (2+ words) plus a branch suffix. One word must be equal.
const revSame = (a, b) => {
  const x = revNorm(a);
  const y = revNorm(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  // "Medspa" and "Med Spa" are one spelling: whole leading words are compared with the spaces out.
  const want = short.replace(/ /g, "");
  if (want === long.replace(/ /g, "")) return true;
  const words = long.split(" ");
  return short.split(" ").length >= 2 && words.some((_w, i) => words.slice(0, i + 1).join("") === want);
};
const revStreet = (s) => {
  const m = text(s)
    .toLowerCase()
    .match(/^\s*(\d+[a-z]?)\s+(?:(?:n|s|e|w|north|south|east|west|ne|nw|se|sw)\.?\s+)?([\p{L}\p{N}]+)/u);
  return m ? `${m[1]} ${m[2]}` : null;
};
const REV_STATES = Object.fromEntries(
  "alabama:AL,alaska:AK,arizona:AZ,arkansas:AR,california:CA,colorado:CO,connecticut:CT,delaware:DE,district of columbia:DC,florida:FL,georgia:GA,hawaii:HI,idaho:ID,illinois:IL,indiana:IN,iowa:IA,kansas:KS,kentucky:KY,louisiana:LA,maine:ME,maryland:MD,massachusetts:MA,michigan:MI,minnesota:MN,mississippi:MS,missouri:MO,montana:MT,nebraska:NE,nevada:NV,new hampshire:NH,new jersey:NJ,new mexico:NM,new york:NY,north carolina:NC,north dakota:ND,ohio:OH,oklahoma:OK,oregon:OR,pennsylvania:PA,rhode island:RI,south carolina:SC,south dakota:SD,tennessee:TN,texas:TX,utah:UT,vermont:VT,virginia:VA,washington:WA,west virginia:WV,wisconsin:WI,wyoming:WY"
    .split(",")
    .map((pair) => pair.split(":")),
);
// The state at the end of "street, City, ST 12345" (or spelled out); null when the text names none.
const revState = (s) => {
  const parts = text(s).replace(/,\s*(usa|us|united states)\s*$/i, "").split(",");
  const last = parts.pop().trim().replace(/\s+\d{5}(-\d{4})?$/, "");
  if (/^[A-Za-z]{2}$/.test(last)) return last.toUpperCase();
  // A lone "New York" or "Washington" is a city, so a spelled-out state needs something before it.
  return parts.length ? (REV_STATES[last.toLowerCase()] ?? null) : null;
};
const revFull = (p) =>
  [p.address, p.location?.displayAddress].flat().filter((v) => typeof v === "string").join(", ");
const revNum = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
async function readReviews(name, domain, address, town) {
  const warnings = [];
  const ratings = [];
  const missing = [];
  const failed = [];
  const low = []; // { site, rating, text, url }: reviews of 2 stars or less
  const lowOf = (site, rows) => {
    for (const r of Array.isArray(rows) ? rows : []) {
      if (!r || typeof r !== "object") continue;
      const t = revClean(r.text);
      if (!t || revNum(r.rating) == null || r.rating > 2) continue;
      if (low.some((x) => x.text === t)) continue; // the same review on two sites counts once
      low.push({ site, rating: r.rating, text: t, url: typeof r.url === "string" ? r.url : null });
    }
  };
  const key = revStreet(address);
  const near = address || town || "";
  const state = revState(address) ?? revState(town);
  const city = revNorm(text(town).split(",")[0]).replace(/\bsaint\b/g, "st");
  const inCity = (p) => ` ${revNorm(revFull(p)).replace(/\bsaint\b/g, "st")} `.includes(` ${city} `);
  const hostOf = (u) => String(u ?? "").toLowerCase().replace(/^(https?:)?\/\//, "").replace(/^www\./, "").replace(/[/?#:].*$/, "");
  const pickOne = (site, list, addrOf, siteOf) => {
    const named = list.filter((p) => revSame(p.name, name));
    // Same name, or same house number and street word, in another state is another business.
    let same = named.filter((p) => {
      const at = revState(revFull(p));
      if (state && at && at !== state) return false;
      // With no state to go by, only the town tells two same-named businesses apart.
      return !(city && !key && !state && revFull(p) && !inCity(p));
    });
    if (!same.length && named.length) warnings.push(`${site} lists ${name}, but none in ${near}; left out.`);
    if (city && !key && same.length) {
      const here = same.filter(inCity);
      if (here.length) same = here;
      // A neighbourhood and its city ("Astoria", "Queens") read as two towns, so it is kept and said.
      else if (revFull(same[0])) warnings.push(`${site} lists ${name} at ${revFull(same[0])}, not in ${text(town)}; check it is the same business.`);
    }
    // No street given: a listing whose own website is the asked domain beats a same-named branch elsewhere.
    if (!key && domain && siteOf) {
      const d = String(domain).toLowerCase();
      const mine = same.filter((p) => {
        const h = hostOf(siteOf(p));
        return h && (h === d || h.endsWith(`.${d}`));
      });
      if (mine.length) same = mine;
    }
    if (key) {
      const hit = same.find((p) => revStreet(addrOf(p)) === key);
      if (!hit && same.length) warnings.push(`${site} lists ${name}, but none at ${address}; left out.`);
      return hit ?? null;
    }
    if (same.length > 1) warnings.push(`${site} lists ${same.length} ${name} locations; took the first. Pass an address to pick one.`);
    return same[0] ?? null;
  };
  const err1 = (e) => String(e?.message ?? e).split(". ")[0];
  if (name) {
    try {
      const places = await bowmark.providers.google_maps.searchPlaces({ query: [name, near].filter(Boolean).join(" ") });
      const place = pickOne("Google Maps", Array.isArray(places) ? places : [], (p) => p.streetAddress ?? p.address ?? null, (p) => p.website);
      if (place) {
        const row = {
          site: "google",
          rating: revNum(place.rating),
          outOf: 5,
          count: revNum(place.reviewCount),
          url: place.url ?? null,
          name: place.name ?? null,
          address: place.address ?? null,
        };
        ratings.push(row);
        if (reviewDepth && !place.featureId) warnings.push("Google Maps gave no place id, so its reviews were not read.");
        if (reviewDepth && place.featureId) {
          try {
            const page = await bowmark.providers.google_maps.listReviews({ featureId: place.featureId, sort: "lowest", limit: reviewDepth });
            if (revNum(page?.reviewCount) != null && (row.count == null || page.reviewCount > row.count)) row.count = page.reviewCount;
            lowOf("google", (page?.reviews ?? []).map((r) => ({ rating: r.rating, text: r.text, url: r.link })));
          } catch (e) {
            warnings.push(`Google Maps reviews could not be read: ${err1(e)}.`);
          }
        }
      } else missing.push("google");
    } catch (e) {
      failed.push("google");
      warnings.push(`Google Maps search failed: ${err1(e)}.`);
    }
    if (near) {
      try {
        const found = await bowmark.providers.yelp.search({ term: name, location: near, limit: 10 });
        const biz = pickOne("Yelp", Array.isArray(found) ? found : [], (b) => b.location?.address1 ?? null);
        if (biz) {
          ratings.push({
            site: "yelp",
            rating: revNum(biz.rating),
            outOf: 5,
            count: revNum(biz.reviewCount),
            url: biz.url ?? null,
            name: biz.name ?? null,
            address: Array.isArray(biz.location?.displayAddress)
              ? biz.location.displayAddress.join(", ") || null
              : text(biz.location?.displayAddress) || null,
          });
          if (reviewDepth) {
            try {
              const page = await bowmark.providers.yelp.getReviews({ business: biz.alias ?? biz.url, sort: "lowest", stars: [1, 2], limit: reviewDepth });
              lowOf("yelp", (page?.reviews ?? []).map((r) => ({ rating: r.rating, text: r.text, url: biz.url })));
            } catch (e) {
              warnings.push(`Yelp reviews could not be read: ${err1(e)}.`);
            }
          }
        } else missing.push("yelp");
      } catch (e) {
        failed.push("yelp");
        warnings.push(`Yelp search failed: ${err1(e)}.`);
      }
    }
  }
  if (domain) {
    try {
      const got = await bowmark.reviews.forCompany({ name: name || domain.split(".")[0], domain, sources: ["trustpilot"], limit: Math.max(reviewDepth * 2, 1) });
      const t = got?.sources?.trustpilot;
      if (t && (revNum(t.reviewCount) ?? 0) > 0) {
        ratings.push({ site: "trustpilot", rating: revNum(t.stars), outOf: 5, count: revNum(t.reviewCount), url: t.url ?? null, name: t.name ?? null, address: null });
        const rows = Array.isArray(got?.reviews) ? got.reviews : [];
        if (reviewDepth) lowOf("trustpilot", rows.filter((r) => r && r.source === "trustpilot").slice(0, reviewDepth * 2));
      } else missing.push("trustpilot");
      for (const w of Array.isArray(got?.warnings) ? got.warnings : []) warnings.push(w);
    } catch (e) {
      failed.push("trustpilot");
      warnings.push(`Trustpilot could not be read: ${err1(e)}.`);
    }
  }
  const rated = ratings.filter((r) => r.rating != null && r.count);
  const total = rated.reduce((s, r) => s + r.count, 0);
  const themes = [];
  for (const [theme, re] of REV_THEMES) {
    const hits = low.filter((r) => re.test(r.text));
    if (!hits.length) continue;
    const ex = hits[0];
    themes.push({
      theme,
      reviews: hits.length,
      share: Math.round((hits.length / low.length) * 100) / 100,
      example: { site: ex.site, rating: ex.rating, text: ex.text.length > 240 ? `${ex.text.slice(0, 237)}...` : ex.text, url: ex.url },
    });
  }
  themes.sort((a, b) => b.reviews - a.reviews);
  if (reviewDepth && ratings.length && !low.length) missing.push("complaints");
  return {
    warnings,
    failed,
    missing,
    value: ratings.length
      ? {
          ratings,
          overall: total ? { rating: Math.round((rated.reduce((s, r) => s + r.rating * r.count, 0) / total) * 10) / 10, count: total } : null,
          complaints: { read: low.length, themes },
        }
      : null,
  };
}

// ads block: is it advertising, where and since when. Google's Ads Transparency Center is read by
// website, Meta's Ad Library by the Facebook Page whose name equals the business (the
// business-ads recipe reads the same evidence in full, with samples).
const adsNorm = (s) =>
  text(s)
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/['’`]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/(^| )(inc|llc|ltd|corp|co|the)(?= |$)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
const adsHost = (u) => {
  try {
    return new URL(text(u)).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return "";
  }
};
const adsOn = (h, d) => Boolean(h && d && (h === d || h.endsWith(`.${d}`)));
const adsDay = (d) => {
  const t = typeof d === "string" ? Date.parse(d) : Number.NaN;
  return Number.isNaN(t) ? null : new Date(t).toISOString().slice(0, 10);
};
const adsMin = (xs) => xs.filter(Boolean).sort()[0] ?? null;
const adsMax = (xs) => xs.filter(Boolean).sort().slice(-1)[0] ?? null;
async function readAds(name, domain, facebookPage) {
  const dom = text(domain).replace(/^www\./, "").toLowerCase();
  const warnings = [];
  const platforms = [];
  const missing = [];
  const failed = [];
  const err1 = (e) => String(e?.message ?? e).split(". ")[0].slice(0, 160);
  const google = async () => {
    if (!dom) return;
    let r;
    try {
      r = await bowmark.providers.google_ads_transparency.getAds({ domain: dom, limit: 20 });
    } catch (e) {
      failed.push("google");
      warnings.push(`google ads: ${err1(e)}`);
      return;
    }
    const ads = (r.ads ?? []).filter((a) => !a.domain || adsOn(String(a.domain).toLowerCase(), dom));
    if (!ads.length) return void missing.push("google");
    const est = r.totalEstimate;
    platforms.push({
      platform: "google",
      advertiser: ads.map((a) => a.advertiserName).find(Boolean) ?? null,
      url: `https://adstransparency.google.com/?domain=${encodeURIComponent(dom)}`,
      adCount: est ? { min: est.min, max: est.max } : { min: ads.length, max: ads.length },
      since: adsMin(ads.map((a) => adsDay(a.firstShown))),
      lastSeen: adsMax(ads.map((a) => adsDay(a.lastShown))),
      // Google shows no active flag: live = shown in the last 7 days.
      active: ads.some((a) => a.lastShown && Date.now() - Date.parse(a.lastShown) < 7 * 86_400_000),
    });
  };
  const meta = async () => {
    if (!name) return;
    let found;
    try {
      found = await bowmark.providers.facebook.searchAdLibrary({ query: name, limit: 30 });
    } catch (e) {
      failed.push("meta");
      warnings.push(`meta ads: ${err1(e)}`);
      return;
    }
    const mine = (found.ads ?? []).filter((a) => adsNorm(a.pageName) && adsNorm(a.pageName) === adsNorm(name));
    const sure = dom ? mine.filter((a) => adsOn(adsHost(a.linkUrl ?? ""), dom) || adsOn(String(a.caption ?? "").toLowerCase(), dom)) : mine;
    const chosen = sure[0];
    if (!chosen?.pageId && !facebookPage) return void missing.push("meta");
    let page;
    try {
      page = await bowmark.providers.facebook.listPageAds({ ...(chosen?.pageId ? { pageId: chosen.pageId } : { pageUrl: facebookPage }), status: "all", limit: 10 });
    } catch (e) {
      failed.push("meta");
      warnings.push(`meta ads: ${err1(e)}`);
      return;
    }
    const ads = page.ads ?? [];
    // The Page the site links can carry a longer name ("Acme Nails Evergreen"); a different
    // name altogether is somebody else's Page (the food hall a cafe sits in).
    const linked = adsNorm(page.pageName ?? ads[0]?.pageName ?? "");
    const want = adsNorm(name);
    // A one-word name starts too many other names ("Mesa" / "Mesa Food Hall").
    if (!chosen?.pageId && !(ads.length && (linked === want || (want.includes(" ") && linked.startsWith(`${want} `))))) {
      return void missing.push("meta");
    }
    platforms.push({
      platform: "meta",
      advertiser: page.pageName ?? chosen?.pageName ?? ads[0]?.pageName ?? null,
      url: chosen?.pageUrl ?? (chosen ? `https://www.facebook.com/ads/library/?view_all_page_id=${chosen.pageId}` : facebookPage),
      adCount: page.totalAds ?? null,
      activeAds: page.activeAds ?? null,
      since: adsMin(ads.map((a) => adsDay(a.startDate))),
      lastSeen: ads.some((a) => a.isActive) ? adsDay(new Date().toISOString()) : adsMax(ads.map((a) => adsDay(a.endDate ?? a.startDate))),
      active: (page.activeAds ?? 0) > 0 || ads.some((a) => a.isActive),
    });
  };
  await Promise.all([google(), meta()]);
  if (!platforms.length && failed.length === 2) return { warnings, failed, value: null };
  const running = platforms.some((p) => p.active);
  return {
    warnings,
    failed,
    value: {
      running: platforms.length ? running : null,
      since: adsMin(platforms.map((p) => p.since)),
      lastSeen: adsMax(platforms.map((p) => p.lastSeen)),
      platforms: platforms.map(({ active, ...p }) => p),
      notFoundOn: missing,
    },
  };
}

// hiring block: the same reading as the business-hiring recipe, summarised to the fields a
// profile needs. The company's own careers board first; a job-board search under the exact
// name when the board cannot be read (`sampled: true`).
const ENGINEERING =
  /\b(engineer(ing)?|developer|software|swe|sre|devops|data scientist|machine learning|ml|programmer|infrastructure|backend|back[- ]end|frontend|front[- ]end|full[- ]?stack|ios|android)\b/i;
const normName = (s) =>
  text(s)
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/(^| )(inc|llc|ltd|corp|co|the)(?= |$)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
async function readHiring(name, domain) {
  const warnings = [];
  let source = null;
  let total = null;
  let rows = [];
  let sampled = false;
  try {
    const board = await bowmark.job_search.atCompany({
      ...(domain ? { url: domain } : {}),
      ...(name ? { company: name } : {}),
    });
    source = { kind: "careers-site", ats: board.ats ?? null, boardUrl: board.boardUrl ?? null };
    rows = Array.isArray(board?.jobs) ? board.jobs : [];
    total = Number.isFinite(board?.total) ? board.total : rows.length;
    if (Array.isArray(board?.warnings)) warnings.push(...board.warnings);
    if (board.detectedBy === "name" && !domain) {
      warnings.unshift(`The careers board was matched by the name "${name}" alone; pass domain to be sure.`);
    }
  } catch (err) {
    const why = String(err?.message ?? err).split(". ")[0];
    if (!name) {
      warnings.push(`Could not read a careers board for ${domain}: ${why}.`);
    } else {
      warnings.push(`Could not read ${name}'s own careers board (${why}); counted job-board postings instead.`);
      try {
        const found = await bowmark.job_search.search({ query: name });
        const want = normName(name);
        if (!want) throw new Error(`"${name}" has no letters to match a company name against`);
        rows = (Array.isArray(found?.jobs) ? found.jobs : []).filter((j) => normName(j.company) === want);
        source = { kind: "job-board", ats: null, boardUrl: null };
        total = rows.length;
        sampled = true;
        if (Array.isArray(found?.warnings)) warnings.push(...found.warnings);
      } catch (err2) {
        warnings.push(`The job-board search failed too: ${String(err2?.message ?? err2).split(". ")[0]}.`);
      }
    }
  }
  const teams = new Map();
  for (const j of rows) {
    const t = text(j.department).replace(/^\d+\s+/, "");
    if (t) teams.set(t, (teams.get(t) ?? 0) + 1);
  }
  const eng = rows.filter((j) => ENGINEERING.test(`${j.title ?? ""} ${j.department ?? ""}`));
  const dated = rows
    .map((j) => Date.parse(j.postedAt ?? ""))
    .filter((t) => !Number.isNaN(t))
    .sort((a, b) => b - a);
  const paid = rows.filter((j) => Number.isFinite(j.salaryMin) || Number.isFinite(j.salaryMax));
  return {
    warnings,
    value: source
      ? {
          hiring: total > 0,
          openJobs: total,
          sampled,
          source,
          topTeams: [...teams].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([n, jobs]) => ({ name: n, jobs })),
          engineeringJobs: eng.length,
          jobsWithPay: paid.length,
          newestPostAt: dated[0] != null ? new Date(dated[0]).toISOString() : null,
        }
      : null,
  };
}

// locations block: branches off Google Maps plus whether the brand is a franchise, a chain or
// one shop (the business-locations recipe reads the same evidence in full).
const locNorm = (s) =>
  text(s)
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/['’`]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/(^| )(inc|llc|ltd|corp|co|the)(?= |$)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
const locSame = (a, b) => {
  const x = locNorm(a);
  const y = locNorm(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  // "Medspa" and "Med Spa" are one spelling: whole leading words are compared with the spaces out.
  const want = short.replace(/ /g, "");
  if (want === long.replace(/ /g, "")) return true;
  const words = long.split(" ");
  return short.split(" ").length >= 2 && words.some((_w, i) => words.slice(0, i + 1).join("") === want);
};
const locHost = (u) => {
  try {
    const t = text(u);
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : `https://${t}`).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return "";
  }
};
async function readLocations(name, domain, where) {
  const warnings = [];
  const evidence = [];
  const dom = text(domain).replace(/^www\./, "").toLowerCase();
  const onDom = (u) => {
    const h = locHost(u);
    return Boolean(dom && h && (h === dom || h.endsWith(`.${dom}`)));
  };
  const err1 = (e) => String(e?.message ?? e).split(". ")[0];
  const [mapsRes, ddgRes] = await Promise.allSettled([
    bowmark.providers.google_maps.searchPlaces({ query: [name, where].filter(Boolean).join(" ") }),
    bowmark.providers.duckduckgo.getInstantAnswer({ query: name }),
  ]);
  const found = [];
  if (mapsRes.status === "fulfilled") {
    const list = Array.isArray(mapsRes.value) ? mapsRes.value : [];
    const seen = new Set();
    for (const p of list) {
      if (!p || typeof p !== "object") continue;
      if (!(onDom(p.website) || (locSame(p.name, name) && !(dom && locHost(p.website))))) continue;
      const key = text(p.featureId) || text(p.placeId) || `${locNorm(p.name)}|${locNorm(p.address)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      found.push({
        name: text(p.name),
        address: text(p.address) || null,
        phone: text(p.phone) || null,
        website: text(p.website) || null,
        hours: Array.isArray(p.hours) ? p.hours : null,
        rating: typeof p.rating === "number" ? p.rating : null,
        closed: p.businessStatus === "closed",
      });
    }
  } else {
    warnings.push(`Google Maps did not answer: ${err1(mapsRes.reason)}.`);
  }
  const open = found.filter((l) => !l.closed);
  let kind = "unknown";
  let confidence = "low";
  const readSummary = (a) => {
    const abstract = text(typeof a?.abstract === "object" && a.abstract ? a.abstract.text : a?.abstract);
    const heading = text(a?.heading).replace(/\s*\([^)]*\)\s*$/, "");
    const lead = abstract.split(/(?<=[.!?])\s+/)[0] ?? "";
    // Only a summary that names this business and leads with a business word counts.
    if (!abstract || !locSame(heading, name) || !/\b(restaurant|company|chain|franchise|brand|retailer|business|store|firm|corporation|cafe|bakery|pizzeria)\b/i.test(lead) || /\b(film|movie|novel|album|song|band|railway|rail|transit|singer|actor|footballer)\b/i.test(lead)) return;
    const sentences = abstract.split(/(?<=[.!?])\s+/);
    const franchise = sentences.find((x) => /\bfranchis(e|ee|ees|es|ed|ing|or)\b/i.test(x));
    const chain = sentences.find((x) => /\b(chain|locations|restaurants in|stores in|outlets)\b/i.test(x));
    const hit = franchise ?? chain;
    if (!hit) return;
    kind = franchise ? "franchise" : "chain";
    confidence = "high";
    evidence.push({ source: text(a.abstractSource) || "summary", text: hit.slice(0, 300), url: text(a.abstractUrl) || null });
  };
  if (ddgRes.status === "fulfilled") {
    readSummary(ddgRes.value);
    // A bare brand name often answers its other sense ("Subway" the railway): ask once more with what Maps says it is.
    if (kind === "unknown" && found.length) {
      try {
        readSummary(await bowmark.providers.duckduckgo.getInstantAnswer({ query: `${name} restaurant` }));
      } catch (e) {
        warnings.push(`The brand summary did not answer: ${err1(e)}.`);
      }
    }
  } else {
    warnings.push(`The brand summary did not answer: ${err1(ddgRes.reason)}.`);
  }
  if (kind === "unknown") {
    const hosts = new Set(open.map((l) => locHost(l.website)).filter(Boolean));
    if (open.length > 1 && hosts.size > 1 && !dom) {
      warnings.push(`${open.length} places named ${name} link ${hosts.size} different websites, so they may be different businesses.`);
    } else if (open.length > 1) {
      kind = "chain";
      confidence = open.length >= 3 ? "medium" : "low";
      evidence.push({ source: "google_maps", text: `${open.length} open places named ${name}${where ? ` around ${where}` : ""}.`, url: null });
    } else if (open.length === 1) {
      kind = "independent";
      confidence = where ? "medium" : "low";
      evidence.push({ source: "google_maps", text: `One place named ${name}${where ? ` around ${where}` : ""}.`, url: null });
    }
  }
  return {
    warnings,
    mapsFailed: mapsRes.status !== "fulfilled",
    value: found.length || kind !== "unknown" ? { count: found.length, branches: found.slice(0, 10), structure: { kind, confidence, evidence } } : null,
  };
}

// contacts: the business's own map listing in its town, then the open-data record (Overture Maps) at
// that same door under that name or website. A listing's phone wins; the record adds the email its
// page shows. Never a named person's, an applicant's or a legal mailbox, or one on another domain.
const contactMail = (e, dom) => {
  const [local = "", at = ""] = text(e).toLowerCase().split("@");
  if (!at || /^(dpo|gdpr|privacy|legal|compliance|abuse|no-?reply|webmaster|press|media|careers?|jobs?|hr|resumes?|recruit\w*|hiring|apply|talent)\d*$/.test(local)) return false;
  return WEBMAIL.test(at) || (!!dom && (at === dom || at.endsWith(`.${dom}`)) && !/^[a-z]+[._][a-z]+$/.test(local));
};
async function readContacts(name, dom, where, address) {
  const city = locNorm(where.split(",")[0]);
  const rows = await bowmark.providers.google_maps.searchPlaces({ query: `${name} ${address || where}` });
  const site = (p) => locHost(p.website);
  const doorOf = (a) => /^\s*(\d+(?:-\d+)?)\b/.exec(text(a).split(",").find((part) => /^\s*\d/.test(part)) ?? "")?.[1];
  const state = revState(where);
  const asked = doorOf(address);
  // Aurora, IL is not Aurora, CO. With no town given, only the given house number says which one.
  const here = (p) =>
    city
      ? ` ${locNorm(p.address)} `.includes(` ${city} `) && (!state || revState(p.address) === state)
      : !!asked && asked === doorOf(p.address);
  const inTown = (Array.isArray(rows) ? rows : []).filter(
    (p) =>
      p?.coordinates &&
      p.businessStatus !== "closed" &&
      here(p) &&
      ((dom && site(p) === dom) || (locSame(p.name, name) && !(dom && site(p)))),
  );
  const atDoor = inTown.filter((p) => asked && doorOf(p.address) === asked);
  const listings = atDoor.length ? atDoor : inTown;
  const [listing] = listings;
  // Same-named listings with different websites are different businesses: neither is taken.
  if (!listing || new Set(listings.map(site).filter(Boolean)).size > 1) return null;
  // Several branches in one town: which one's phone was meant is a guess, the company's mailbox is not.
  const oneDoor = new Set(listings.map((p) => locNorm(p.address))).size === 1;
  const listed = oneDoor ? text(listing.phone) : "";
  const found = { phone: listed ? { number: listed, source: "google_maps", url: listing.url ?? null } : null, email: null };
  const door = doorOf(listing.address);
  if (!door) return found;
  const { places = [] } = await bowmark.providers.overturemaps.placesNear({
    latitude: listing.coordinates.lat,
    longitude: listing.coordinates.lng,
    radiusMeters: 300,
    houseNumber: door,
    limit: 100,
  });
  const home = dom || site(listing);
  const own = places.filter(
    (p) => p.operatingStatus !== "permanently_closed" && (locSame(p.name, name) || locSame(p.name, listing.name) || (home && (p.websites ?? []).some((u) => locHost(u) === home))),
  );
  const mail = own.flatMap((p) => p.emails ?? []).find((e) => contactMail(e, home));
  if (mail) found.email = { address: mail.toLowerCase(), source: "overturemaps" };
  const number = own.flatMap((p) => p.phones ?? [])[0];
  if (oneDoor && !found.phone && number) found.phone = { number, source: "overturemaps", url: null };
  return found;
}

// No phone in town: the company's main line, from a map listing elsewhere that links this same website. A plant or a
// warehouse is often listed without a number (Turano's Bolingbrook bakery, 2026-12-30). Only in the US, and only one
// number: branches with numbers of their own do not say which is the main one, and a shop is not one. It is called
// the head office only when Google does ("Corporate office", or "Headquarters" in the name). Of several numbers, the
// one toll-free number, or the one printed in two or more towns, is the company's and not a
// branch's (Nexeo Plastics). Google lists different branches on each call and favours one near whoever asks, so two
// searches are read together, and a lone number the headquarters search did not give must be in the asked state.
const hqWords = (v) => /\b(head ?quarters|corporate office)\b/i.test(v);
const tollFree = (v) => /^\(8(00|33|44|55|66|77|88)\)/.test(v);
function mainLine(own, name, loneCounts) {
  const usable = own.filter(
    (p) => p?.phone && p.businessStatus !== "closed" && /^\(\d{3}\) \d{3}-\d{4}$/.test(text(p.phone)) && (!text(p.address) || Object.values(REV_STATES).includes(revState(p.address))) && (locSame(p.name, name) || hqWords(p.name)),
  );
  const said = usable.filter((p) => hqWords(`${p.name} ${(p.categories ?? []).join(" ")}`));
  let picked = said.length ? said : usable.filter((p) => !(p.categories ?? []).some((c) => /\b(store|shop|restaurant)\b/i.test(c)));
  // By town, not street: Google keeps a branch's old address beside its new one (ProLogistix, Ogden).
  const towns = new Map();
  for (const p of picked) {
    const town = locNorm(text(p.address).split(",").slice(-2).join(" ").replace(/\d{5}(-\d{4})?/, ""));
    const seen = towns.get(text(p.phone)) ?? new Set();
    towns.set(text(p.phone), town ? seen.add(town) : seen);
  }
  const wide = (p) => tollFree(text(p.phone)) || towns.get(text(p.phone)).size > 1;
  picked = picked.filter((p) => wide(p) || (towns.size === 1 && (said.length || loneCounts(p))));
  if (new Set(picked.map((p) => text(p.phone))).size !== 1) return null;
  return { number: text(picked[0].phone), source: "google_maps", url: picked[0].url ?? null, office: said.length ? "head-office" : "elsewhere", address: text(picked[0].address) || null };
}
// A division often has a website of its own: Google's listing under exactly the asked name links finlays-solutions.com
// while the company was given as finlays.net. It is the same company when that site links back to the asked one and its
// domain spells the start of the asked name (a dealer links to its brand too, but adds its own town or name:
// carpetonefloorfarmington.com). Then the phone and general mailbox it prints, on its homepage or contact page, are
// the division's. Two such sites are two dealers, so neither is taken.
async function readSisterSite(rows, name, dom, mayRead, searchToo = false) {
  const flat = (v) => locNorm(v).replace(/ /g, "");
  const spelled = (host) => {
    const label = flat(host.split(".").slice(-2)[0]);
    return label.length >= 4 && flat(name).startsWith(label);
  };
  const shop = (p) => (p.categories ?? []).some((c) => /\b(store|shop|restaurant)\b/i.test(c));
  const named = rows.filter((p) => p?.phone && p.businessStatus !== "closed" && !shop(p) && locNorm(p.name) === locNorm(name));
  // A foreign company's US site has no US listing of its own (veridos.us), so a web search may name it.
  const found = searchToo ? await bowmark.search.web({ query: name, limit: 10 }).catch(() => null) : null;
  const hosts = searchToo ? (found?.results ?? []).map((r) => locHost(r?.url)).filter((h) => h && spelled(h)) : named.map((p) => locHost(p.website));
  const sites = [...new Set(hosts)].filter((h) => h && h !== dom && !h.endsWith(`.${dom}`));
  if (sites.length === 1 && spelled(sites[0])) {
    const [site] = sites;
    const read = async (url) => (mayRead() ? bowmark.read.contacts(url, { timeoutMs: 15000 }).catch(() => null) : null);
    const home = await read(`https://${site}/`);
    const links = (home?.links ?? []).map((l) => text(l?.url));
    if (!links.some((u) => locHost(u) === dom)) return null;
    const contactUrl = links.find((u) => locHost(u) === site && /\/contact[^/]*\/?$/i.test(u.split(/[?#]/)[0]));
    const contact = contactUrl ? await read(contactUrl) : null;
    let phone = null;
    let email = null;
    for (const [page, url] of [[home, `https://${site}/`], [contact, contactUrl]]) {
      const numbers = [...new Set((page?.phones ?? []).map((p) => /^\+1(\d{3})(\d{3})(\d{4})$/.exec(text(p?.phone))).filter(Boolean).map((m) => `(${m[1]}) ${m[2]}-${m[3]}`))];
      const free = numbers.filter(tollFree);
      const number = free.length === 1 ? free[0] : numbers.length === 1 ? numbers[0] : null;
      if (!phone && number) phone = { number, source: site, url, office: "elsewhere", address: null };
      const mail = (page?.emails ?? [])
        .map((e) => text(e?.email).toLowerCase())
        .find((e) => /^(info|contact|contactus|office|hello|sales)@/.test(e) && (contactMail(e, site) || site.endsWith(`.${e.split("@")[1]}`)));
      if (!email && mail) email = { address: mail, source: site };
    }
    return { phone, email };
  }
  return null;
}
async function readHeadOffice(name, dom, where, mayRead) {
  if (!dom) return null;
  const ask = async (query) => {
    const rows = await bowmark.providers.google_maps.searchPlaces({ query });
    return Array.isArray(rows) ? rows : [];
  };
  const [first, second] = await Promise.all([ask(`${name} headquarters`), ask(name).catch(() => [])]);
  const all = [...first, ...second];
  const own = all.filter((p) => locHost(p?.website) === dom);
  if (!own.length) return readSisterSite(all, name, dom, mayRead);
  const state = revState(where);
  const phone = mainLine(own, name, (p) => first.some((q) => q.phone === p.phone) || (!!state && revState(p.address) === state));
  if (!phone && own.every((p) => text(p.address) && !revState(p.address))) return readSisterSite(all, name, dom, mayRead, true);
  return { phone, email: null };
}

async function profile(row, known) {
  const company = text(row.company);
  let domain = text(row.domain);
  const address = text(row.address);
  const town = text(row.town);
  const warnings = [];
  let spent = 0;
  let paidCalls = 0;
  // Reserved before the request, so named people looked up in turn cannot pass the budget together.
  const reservePaid = () => {
    if (budgetUsd !== null && spent + PAID_EMAIL_USD > budgetUsd) return false;
    spent += PAID_EMAIL_USD;
    return true;
  };
  const paidMade = () => {
    paidCalls += 1;
  };
  const paidFailed = () => {
    spent -= PAID_EMAIL_USD;
  };
  const blocksRun = [];

  // A previous result's parked verdict still holds for the same domain, never for a different one.
  const hostOf = (d) => {
    try {
      return new URL(/^https?:/i.test(text(d)) ? text(d) : `https://${text(d)}`).hostname.replace(/^www\./, "");
    } catch {
      return text(d).toLowerCase();
    }
  };
  const parkedBefore = (Array.isArray(known?.warnings) ? known.warnings : []).filter(
    (w) => String(w).includes("is parked or for sale") && (!domain || hostOf(String(w).split(" ")[0]) === hostOf(domain)),
  );
  let resolved = known?.basics ? { basics: known.basics, missing: known.missing ?? [], trace: [], warnings: parkedBefore } : null;
  if (!resolved) {
    if (!company && !domain && !address) {
      throw new Error('Give at least one of company, domain or address, e.g. { "domain": "hubspot.com" }');
    }
    resolved = await bowmark.business.resolve({
      ...(company ? { company } : {}),
      ...(domain ? { domain } : {}),
      ...(address ? { address } : {}),
      ...(town ? { town } : {}),
    });
    spent += COST.identity;
  }
  for (const w of resolved.warnings ?? []) warnings.push(w);
  const basics = { ...resolved.basics };
  // A parked domain is a seller's page: no block may read it as the business's site.
  if ((resolved.warnings ?? []).some((w) => String(w).includes("is parked or for sale"))) domain = "";
  const trace = [...(resolved.trace ?? [])];
  const out = {
    identity: {
      name: basics.name ?? null,
      domain: basics.domain ?? null,
      address: basics.address ?? null,
      phone: basics.phone ?? null,
      linkedin: basics.linkedin ?? null,
    },
    basics,
  };
  const overBudget = (next) => budgetUsd !== null && spent + next > budgetUsd;
  const skippedBlocks = [];
  const missing = [...(resolved.missing ?? [])];

  // Blocks do not depend on each other, so with no budget they run side by side: one after
  // another, all eight blocks on HubSpot outlasted the run's time limit and hiring failed
  // (prod run 513537f5, 2026-12-22). A budget needs the running total, so it keeps the order.
  const runBlock = async (block) => {
    if (!BLOCKS.includes(block)) return;
    if (overBudget(COST[block])) {
      skippedBlocks.push({ block, reason: "budget" });
      return;
    }
    if (block === "contacts") {
      const name = company || text(basics.name);
      const where = town || text(basics.address);
      out.contacts = { phone: null, email: null };
      if (basics.phone && basics.email) {
        blocksRun.push(block);
        return;
      }
      if (!name || !where) {
        skippedBlocks.push({ block, reason: "needs a business name and a town or address" });
        return;
      }
      const t0 = Date.now();
      try {
        const got = await readContacts(name, basics.domain || domain ? hostOf(basics.domain || domain) : "", town, text(basics.address));
        trace.push({ key: `contacts|${name.toLowerCase()}|${where.toLowerCase()}`, cached: false, ms: Date.now() - t0 });
        spent += COST.contacts;
        let found = got?.phone;
        let mail = got?.email;
        if (!basics.phone && !found) {
          const main = await readHeadOffice(name, basics.domain || domain ? hostOf(basics.domain || domain) : "", where, () => {
            if (overBudget(COST.page)) return false;
            spent += COST.page;
            return true;
          }).catch(() => null);
          found = main?.phone;
          mail ??= main?.email;
          if (found?.source === "google_maps") warnings.push(`the phone is the company's ${found.office === "head-office" ? "head office" : "listing"}${found.address ? ` at ${found.address}` : ""}: no listing in ${where} prints one`);
          else if (found) warnings.push(`the phone is from ${found.source}, a website of ${name} that links to the asked one: no listing in ${where} prints one`);
        }
        if (!basics.phone && found) {
          out.contacts.phone = found;
          basics.phone = found.number;
          out.identity.phone = found.number;
          if (missing.includes("phone")) missing.splice(missing.indexOf("phone"), 1);
        }
        if (!basics.email && mail) {
          out.contacts.email = mail;
          basics.email = mail.address;
        }
        if (!out.contacts.phone && !out.contacts.email) missing.push("contacts");
        blocksRun.push(block);
      } catch (e) {
        skippedBlocks.push({ block, reason: `the map listing did not answer: ${String(e?.message ?? e).slice(0, 160)}` });
      }
    }
    if (block === "socials") {
      // The site's own links, plus Instagram, Facebook and TikTok accounts found by name.
      let found = (basics.social ?? []).map((s) => ({ network: s.network, url: s.url, handle: s.handle ?? null }));
      try {
        const got = await socialsRecipe({
          company: company || basics.name || "",
          ...(town ? { town } : {}),
          ...(domain ? { domain } : {}),
          known: { basics, missing: [] },
          followers: false,
        });
        found = (got.socials ?? []).map((s) => ({
          network: s.network,
          url: s.url,
          handle: s.handle ?? null,
          ...(s.foundBy ? { followers: s.followers, foundBy: s.foundBy, matchedBy: s.matchedBy } : {}),
        }));
        for (const w of got.warnings ?? []) if (!warnings.includes(w)) warnings.push(w);
      } catch (e) {
        warnings.push(`The search for accounts the site does not link failed: ${String(e?.message ?? e).slice(0, 160)}`);
      }
      out.socials = found;
      if (!out.socials.length) missing.push("socials");
      blocksRun.push(block);
    }
    if (block === "people") {
      const name = company || basics.name;
      const li = bowmark.providers?.linkedin;
      if (!name) {
        skippedBlocks.push({ block, reason: "no business name to search by" });
        return;
      }
      const t0 = Date.now();
      let people = [];
      const skippedSources = {};
      const personRow = (p) => ({
        name: p.name,
        title: p.headline ?? p.title ?? null,
        linkedin: p.url ?? p.linkedin ?? null,
        linkedinState: "unknown",
        role: roleOf(p.headline ?? p.title),
      });
      if (bowmark.search?.web) {
        const searchRows = async (query, key) => {
          const found = await bowmark.search.web({ query: query.replace(/\s+/g, " "), limit: 10 });
          trace.push({ key, cached: false, ms: Date.now() - t0 });
          for (const w of found.warnings ?? []) if (!warnings.includes(w)) warnings.push(w);
          return found.results ?? [];
        };
        const key = `people|search:${name.toLowerCase()}`;
        const asked = plainName(name);
        try {
          people = leadersFrom(await searchRows(`site:linkedin.com/in "${asked}" ${town} owner OR founder OR CEO OR president`, key), name);
        } catch (e) {
          // Not every search source takes site:, quotes or OR: ask again in plain words, the town still in.
          const again = await Promise.all(
            ["president", "founder owner"].map((role) => searchRows(`${asked} ${town} ${role} LinkedIn`, `${key}|${role}`).catch(() => null)),
          );
          people = leadersFrom(again.flatMap((rows) => rows ?? []), name);
          if (!people.length && again.some((rows) => !rows)) warnings.push(`Public people search failed: ${String(e?.message ?? e)}`);
        }
      }

      if (!people.length && linkedinEmployees && li?.searchCompanies && li?.listCompanyEmployees) {
        try {
          const found = await li.searchCompanies(name);
          const key = `linkedin|company:${name.toLowerCase()}`;
          trace.push({ key, cached: false, ms: Date.now() - t0 });
          const pageUrl = basics.linkedin ?? null;
          const pick =
            (pageUrl &&
              found.results.find(
                (c) =>
                  c.url &&
                  pageUrl.toLowerCase().includes(String(c.url).toLowerCase().replace(/^https?:\/\/(www\.)?/, "")),
              )) ??
            (found.results.length === 1 ? found.results[0] : null);
          if (pick) {
            const page = await li.listCompanyEmployees({
              company: pick.id ?? pick.url,
              keywords: "owner OR founder OR CEO OR president OR director",
            });
            trace.push({ key: `linkedin|employees:${pick.id ?? pick.url}`, cached: false, ms: Date.now() - t0 });
            for (const w of page.warnings ?? []) if (!warnings.includes(w)) warnings.push(w);
            people = page.results.slice(0, 10).map((p) => ({ ...personRow(p), linkedinState: "active" }));
          } else {
            warnings.push(`No LinkedIn company page matched "${name}"${town ? ` near ${town}` : ""}.`);
          }
        } catch (e) {
          warnings.push(`LinkedIn employee search failed: ${String(e?.message ?? e)}`);
        }
      } else if (!linkedinEmployees) {
        skippedSources.linkedin =
          "employee list needs sources.linkedin true and a saved LinkedIn login; used public people search instead";
      }

      if (!people.length && !skippedSources.linkedin) {
        skippedSources.linkedin = li
          ? "no people matched from public search; pass sources.linkedin true with a saved login for employee list"
          : "LinkedIn is not available";
      }

      spent += COST.people;
      const rankRole = (p) => (p.role === "decides" ? 0 : p.role === "owns-work" ? 1 : 2);
      const keptRoles = people.filter((p) => p.role && wantRoles.includes(p.role));
      // Fall back to the unfiltered list only when no role was asked for explicitly.
      people = (input.people?.roles ? keptRoles : people)
        .sort((a, b) => rankRole(a) - rankRole(b))
        .slice(0, peopleMax);
      if (namedPeople.length) {
        const domainForNamed = basics.domain ?? (domain || null);
        const ghSocial = (basics.social ?? []).find((s) => s.network === "github")?.handle;
        const companyForNamed = company || basics.name || "";
        // A guessed org is safe: an org whose commits carry no @domain address proves no format.
        const githubOrg = ghSocial || (/^[A-Za-z0-9-]{2,39}$/.test(companyForNamed.replace(/\s+/g, "")) ? companyForNamed.replace(/\s+/g, "") : "");
        const named = [];
        // Counted first, so a paid lookup cannot pass the budget ahead of it.
        spent += COST.named * namedPeople.length;
        for (const person of namedPeople) {
          named.push(
            await lookupNamed(person, {
              company: companyForNamed,
              domain: domainForNamed,
              githubOrg,
              li,
              people,
              warnings,
              trace,
              mayPay: paid === "last-resort",
              reservePaid,
              paidMade,
              paidFailed,
            }),
          );
        }
        people = [...named, ...people.filter((p) => !named.some((n) => samePerson(n.name, p.name)))];
        if (named.some((n) => !n.email)) missing.push("people.named.email");
      }
      out.people = people;
      if (Object.keys(skippedSources).length) out.skipped = { ...(out.skipped ?? {}), sources: skippedSources };
      if (!people.length) missing.push("people");
      blocksRun.push(block);
    }
    if (block === "reviews") {
      const domainForBlock = basics.domain ?? (domain || null);
      const label = domainForBlock ? domainForBlock.replace(/^www\./, "").split(".")[0] : "";
      const nameForBlock = company || (basics.name && basics.name.length <= 60 ? basics.name : "") || label;
      const rawAddr = basics.address && typeof basics.address === "object" ? basics.address.full ?? basics.address.value : basics.address;
      const addressForBlock = address || text(rawAddr);
      if (!nameForBlock && !domainForBlock) {
        skippedBlocks.push({ block, reason: "no business name or website to find reviews by" });
        return;
      }
      const t0 = Date.now();
      try {
        const got = await readReviews(nameForBlock, domainForBlock, addressForBlock, town);
        for (const w of got.warnings) warnings.push(w);
        trace.push({ key: `reviews|${(domainForBlock || nameForBlock).toLowerCase()}`, cached: false, ms: Date.now() - t0 });
        if (!got.value) {
          if (got.failed.length && got.failed.length >= got.missing.length + got.failed.length) {
            skippedBlocks.push({ block, reason: `${got.failed.join(", ")} did not answer` });
          } else {
            missing.push("reviews");
            skippedBlocks.push({ block, reason: "no review site lists this business" });
          }
          return;
        }
        out.reviews = got.value;
        spent += COST.reviews;
        for (const s of got.missing) missing.push(`reviews.${s}`);
        blocksRun.push(block);
      } catch (e) {
        skippedBlocks.push({ block, reason: String(e?.message ?? e).slice(0, 160) });
      }
      return;
    }
    if (block === "ads") {
      const nameForBlock = company || (basics.name && basics.name.length <= 60 ? basics.name : "");
      const domainForBlock = basics.domain ?? (domain || "");
      if (!nameForBlock && !domainForBlock) {
        skippedBlocks.push({ block, reason: "no business name or website to find ads by" });
        return;
      }
      const t0 = Date.now();
      try {
        const got = await readAds(nameForBlock, domainForBlock, (basics.social ?? []).find((s) => s.network === "facebook")?.url);
        for (const w of got.warnings) warnings.push(w);
        trace.push({ key: `ads|${domainForBlock.toLowerCase()}|${nameForBlock.toLowerCase()}`, cached: false, ms: Date.now() - t0 });
        if (!got.value) {
          skippedBlocks.push({ block, reason: "no ad library answered" });
          return;
        }
        out.ads = got.value;
        if (!got.value.platforms.length) missing.push("ads");
        blocksRun.push(block);
      } catch (e) {
        skippedBlocks.push({ block, reason: String(e?.message ?? e).slice(0, 160) });
      }
      return;
    }
    if (block === "hiring") {
      const domainForBlock = basics.domain ?? (domain || null);
      // The page-title name a resolve can return ("Financial Infrastructure to Grow Your Revenue")
      // finds no board: prefer the name the caller gave, then the domain's own label
      // ("stripe.com" -> "stripe"), then a short resolved name.
      const label = domainForBlock ? domainForBlock.replace(/^www\./, "").split(".")[0] : "";
      const nameForBlock = company || label || (basics.name && basics.name.length <= 40 ? basics.name : "");
      if (!domainForBlock && !nameForBlock) {
        skippedBlocks.push({ block, reason: "no business name or website to find a careers board by" });
        return;
      }
      const t0 = Date.now();
      try {
        const got = await readHiring(nameForBlock, domainForBlock);
        for (const w of got.warnings) warnings.push(w);
        trace.push({ key: `hiring|${(domainForBlock || nameForBlock).toLowerCase()}`, cached: false, ms: Date.now() - t0 });
        if (!got.value) {
          missing.push("hiring");
          skippedBlocks.push({ block, reason: "no job listing could be read" });
          return;
        }
        out.hiring = got.value;
        if (!got.value.jobsWithPay) missing.push("hiring.pay");
        if (!got.value.newestPostAt) missing.push("hiring.newestPostAt");
        blocksRun.push(block);
      } catch (e) {
        skippedBlocks.push({ block, reason: String(e?.message ?? e).slice(0, 160) });
      }
      return;
    }
    if (block === "locations") {
      const nameForBlock = company || (basics.name && basics.name.length <= 60 ? basics.name : "");
      const rawAddr = basics.address && typeof basics.address === "object" ? basics.address.city ?? basics.address.full ?? basics.address.value : basics.address;
      const whereForBlock = town || text(rawAddr);
      if (!nameForBlock) {
        skippedBlocks.push({ block, reason: "no business name to find branches by" });
        return;
      }
      const t0 = Date.now();
      try {
        const got = await readLocations(nameForBlock, basics.domain ?? (domain || null), whereForBlock);
        for (const w of got.warnings) warnings.push(w);
        trace.push({ key: `locations|${nameForBlock.toLowerCase()}|${whereForBlock.toLowerCase()}`, cached: false, ms: Date.now() - t0 });
        if (!got.value) {
          if (got.mapsFailed) {
            skippedBlocks.push({ block, reason: "google_maps did not answer" });
          } else {
            missing.push("locations");
            skippedBlocks.push({ block, reason: "no branch found under this name" });
          }
          return;
        }
        out.locations = got.value;
        if (got.value.structure.kind === "unknown") missing.push("locations.structure");
        blocksRun.push(block);
      } catch (e) {
        skippedBlocks.push({ block, reason: String(e?.message ?? e).slice(0, 160) });
      }
      return;
    }
    if (block === "filings") {
      const nameForBlock = company || (basics.name && basics.name.length <= 60 ? basics.name : "");
      if (!nameForBlock) {
        skippedBlocks.push({ block, reason: "no business name to search registers by" });
        return;
      }
      const t0 = Date.now();
      try {
        const state = text(input.filings?.state);
        const got = await filingsRecipe({
          company: nameForBlock,
          ...(state ? { state } : {}),
          known: { basics: { ...basics, address: basics.address || address } },
        });
        for (const w of got.warnings) warnings.push(w);
        trace.push({ key: `filings|${nameForBlock.toLowerCase()}`, cached: false, ms: Date.now() - t0 });
        if (!got.entity && !got.sec.public && got.failed.length) {
          skippedBlocks.push({ block, reason: `${got.failed.join(", ")} did not answer` });
          return;
        }
        out.filings = { entity: got.entity, candidates: got.candidates, relatedCompanies: got.relatedCompanies, sec: got.sec };
        spent += COST.filings;
        for (const m of got.missing) missing.push(`filings.${m}`);
        blocksRun.push(block);
      } catch (e) {
        skippedBlocks.push({ block, reason: String(e?.message ?? e).slice(0, 160) });
      }
      return;
    }
    if (block === "pricing") {
      const domainForBlock = basics.domain ?? (domain || null);
      if (!domainForBlock) {
        skippedBlocks.push({ block, reason: "no website to read" });
        return;
      }
      const t0 = Date.now();
      try {
        const got = await pricingRecipe({ domain: domainForBlock });
        for (const w of got.warnings) warnings.push(w);
        trace.push({ key: `pricing|${domainForBlock.toLowerCase()}`, cached: false, ms: Date.now() - t0 });
        spent += COST.pricing;
        if (got.tried.every((t) => t.status === "failed")) {
          skippedBlocks.push({ block, reason: "the pricing page could not be read" });
          return;
        }
        out.pricing = { ...got.pricing, plans: got.plans };
        for (const m of got.missing) missing.push(m);
        blocksRun.push(block);
      } catch (e) {
        skippedBlocks.push({ block, reason: String(e?.message ?? e).slice(0, 160) });
      }
      return;
    }
    if (block === "videos") {
      const label = text(basics.domain ?? domain).replace(/^www\./, "").split(".")[0];
      const nameForBlock = company || (basics.name && basics.name.length <= 40 ? basics.name : "") || label;
      const options = input.videos && typeof input.videos === "object" ? input.videos : {};
      // "439 N Wells St, Chicago, IL 60654" -> "Chicago": narrows a small business's search and tells the judge which one.
      const parts = (address || text(typeof basics.address === "string" ? basics.address : basics.address?.full ?? basics.address?.value))
        .replace(/,\s*(usa|us|united states)\s*$/i, "")
        .split(",")
        .map((s) => s.trim());
      const where = town || (parts.length >= 3 ? parts[parts.length - 2] : "");
      // A person shares their name with strangers: without the model check, a video of theirs must
      // also name the business, in full, without its legal suffix, joined up as a handle, or by web
      // address. Never a shorter cut of the name ("San Diego Plumbing" would tie on the city).
      const ownName = company || basics.name ? nameForBlock : "";
      const legalless = ownName.replace(/[,\s]+(l\.?l\.?c|p\.?l\.?l\.?c|l\.?l\.?p|inc|incorporated|corp|corporation|ltd|limited)\.?$/i, "").trim();
      const written = [ownName, legalless].flatMap((n) => [n, n.replace(/\s*&\s*/g, " and "), n.replace(/\s+and\s+/gi, " & "), n.split(/\s+/).length > 1 ? n.replace(/[^\p{L}\p{N}]+/gu, "") : ""]);
      const ownSite = basics.domain ?? domain;
      if (ownSite && !SHARED_HOST.test(host(ownSite))) written.push(host(ownSite));
      // A tie that is only the person's own name ("Robert Peters" of Robert Peters Electric) ties nothing.
      const tiesFor = (person) => {
        const them = nameTokens(person).join("");
        return [...new Set(written.filter(Boolean))].filter((t) => !them.includes(nameTokens(t).join("")));
      };
      const signals = [
        ...(nameForBlock ? [{ id: "business", kind: "business", name: nameForBlock, ...(where ? { context: where } : {}) }] : []),
        ...namedPeople.map((name) => ({ id: `person:${name}`, kind: "person", name, context: nameForBlock, alsoMentions: tiesFor(name) })),
      ];
      if (!signals.length && !options.signals) {
        skippedBlocks.push({ block, reason: "no business or person name to search videos for" });
        return;
      }
      const t0 = Date.now();
      try {
        const got = await videoRecipe({ signals, limit: { videos: Math.min(10, 5 * signals.length) }, judge: true, ...options });
        trace.push({ key: `videos|${(nameForBlock || "signals").toLowerCase()}`, cached: false, ms: Date.now() - t0 });
        for (const [platform, why] of Object.entries(got.skipped.failedPlatforms)) warnings.push(`${platform} video search failed: ${why}`);
        const unjudged = got.trace.find((t) => t.step === "llm.judge" && t.error);
        if (unjudged) warnings.push("Videos were not checked for namesakes by a model (the call could not run): a named person's videos are kept only when they also name the business, and other matches are unchecked.");
        out.videos = { videos: got.videos, skipped: got.skipped, ignoreToken: got.ignoreToken };
        spent += COST.videos;
        if (!got.videos.length) missing.push("videos");
        blocksRun.push(block);
      } catch (e) {
        skippedBlocks.push({ block, reason: String(e?.message ?? e).slice(0, 160) });
      }
      return;
    }
    if (block === "tech" || block === "news") {
      const domainForBlock = basics.domain ?? (domain || null);
      const nameForBlock = company || basics.name;
      const t0 = Date.now();
      try {
        if (block === "tech") {
          if (!domainForBlock) {
            skippedBlocks.push({ block, reason: "no website to read" });
            return;
          }
          const key = `tech|${domainForBlock.toLowerCase()}`;
          const got = await bowmark.business.techSignals({ domain: domainForBlock });
          out.tech = got;
          for (const m of got.missing ?? []) missing.push(`tech.${typeof m === "string" ? m : m.field ?? "field"}`);
          for (const w of got.warnings ?? []) warnings.push(w);
          trace.push({ key, cached: false, ms: Date.now() - t0 });
        } else {
          if (!nameForBlock) {
            skippedBlocks.push({ block, reason: "no business name to search by" });
            return;
          }
          const key = `news|${nameForBlock.toLowerCase()}`;
          const got = await bowmark.business.news({ name: nameForBlock, ...(domainForBlock ? { domain: domainForBlock } : {}) });
          out.news = got;
          for (const w of got.warnings ?? []) warnings.push(w);
          trace.push({ key, cached: false, ms: Date.now() - t0 });
        }
        blocksRun.push(block);
      } catch (e) {
        skippedBlocks.push({ block, reason: String(e?.message ?? e).slice(0, 160) });
      }
    }
  };
  // reach runs last: it also checks the addresses the people block found.
  const runReach = async () => {
    const block = "reach";
    const domainForBlock = basics.domain ?? (domain || null);
    if (!domainForBlock) {
      skippedBlocks.push({ block, reason: "no website to check mail for" });
      return;
    }
    const t0 = Date.now();
    try {
      const mail = await bowmark.business.checkEmailReach({ domain: domainForBlock });
      for (const w of mail.warnings ?? []) warnings.push(w);
      const addresses = [];
      for (const person of out.people ?? []) {
        if (!person.email?.address) continue;
        const got = await bowmark.business.checkEmailReach({ email: person.email.address });
        addresses.push({ name: person.name, address: person.email.address, status: got.status, addressClass: got.addressClass });
      }
      trace.push({ key: `reach|${domainForBlock.toLowerCase()}`, cached: false, ms: Date.now() - t0 });
      out.reach = { domain: mail.domain, status: mail.status, mailHost: mail.mailHost, acceptAll: mail.acceptAll, addresses };
      for (const m of mail.missing ?? []) missing.push(`reach.${m}`);
      blocksRun.push(block);
    } catch (e) {
      skippedBlocks.push({ block, reason: String(e?.message ?? e).slice(0, 160) });
    }
  };
  if (budgetUsd === null) await Promise.all(include.map(runBlock));
  else for (const block of include) await runBlock(block);
  if (include.includes("reach") && !skippedBlocks.some((s) => s.block === "reach")) await runReach();
  const rank = (b) => include.indexOf(b);
  blocksRun.sort((a, b) => rank(a) - rank(b));

  return {
    ...out,
    included: blocksRun,
    skippedBlocks,
    missing: [...new Set(missing)],
    spent: { usd: Number(spent.toFixed(5)), estimated: true },
    paid: { mode: paid, used: paidCalls > 0 },
    trace,
    warnings,
  };
}

if (unknownBlocks.length) {
  throw new Error(`Unknown include block(s): ${unknownBlocks.join(", ")}. Available now: ${BLOCKS.join(", ")}.`);
}

if (rowsIn) {
  // Rows run in small parallel groups: one after another, 20 rows outlast the run's time
  // ceiling and the later ones fail with an internal error (measured on prod, 2026-12-21).
  const results = [];
  const GROUP = 10;
  for (let i = 0; i < rowsIn.length; i += GROUP) {
    const group = rowsIn.slice(i, i + GROUP);
    const done = await Promise.all(
      group.map(async (row) => {
        try {
          const r = await profile(row ?? {}, null);
          return { input: row, ...r };
        } catch (e) {
          return { input: row, error: String(e?.message ?? e), missing: ["identity"], spent: { usd: 0, estimated: true } };
        }
      }),
    );
    results.push(...done);
  }
  const total = results.reduce((s, r) => s + (r.spent?.usd ?? 0), 0);
  return { rows: results, spent: { usd: Number(total.toFixed(5)), estimated: true } };
}

const known = input.known && typeof input.known === "object" && !Array.isArray(input.known) ? input.known : null;
const result = await profile(input, known);
return result;

// ── business-filings.js, run here as filingsRecipe(input) ──
async function filingsRecipe(input) {
// Recipe: business-filings
//
// What do public records say about a business's legal standing? Finds its registered entity (legal
// name, where it is registered, active or not, when it formed, registered agent, previous names)
// from the open company registers, and, when it is publicly traded, its latest SEC filings and
// headline reported numbers. No model call and no paid vendor.
//
// Input (the `input` global):
//   company  string?  the business's name, e.g. "HubSpot" (or known.name)
//   state    string?  a US state ("DE", "Illinois") or country code ("gb") to pick the registered
//                     entity among same-named ones; default: the address in `known`, else the
//                     best-known match
//   forms    string[]? SEC form types to list, default ["10-K","10-Q","8-K"]
//   limit    number?  filings to list, default 5, max 20
//   known    object?  a resolve-business result; its name and address fill gaps
//
// Run it:
//   POST https://api.bowmark.ai/v1/recipes/business-filings
//   { "company": "HubSpot" }
//
// What comes back:
//   entity      { legalName, jurisdiction, jurisdictionCode, companyNumber, status, active,
//               companyType, formed, registeredAddress, agent, previousNames, officersListed,
//               officers: [{ name, title }] (from the state's own filing, US states only), url }
//               or null. With a US `state`, a company too new for the open registers is read from
//               that state's filing
//   candidates  other registered entities with the same name (other states or countries), when the
//               registered one could not be told from them by `state`
//   relatedCompanies  Colorado only: other companies with the same registered agent at the same
//               business address or under this business's name (name, status, formed, address),
//               usually the owner's. null when not checked
//   sec         { public: true, cik, ticker, name, filings: [...], annual: { revenue,
//               netIncome, ... } } for a company listed with the SEC, else { public: false }
//   missing     "entity" when no register holds it, "formed" when the register hides the date,
//               "officers" when no state filing named them: the open registers list only how many. Not being
//               listed with the SEC is an answer (sec.public false), never a gap
//   failed      sources that did not answer; a retry may help
//   warnings

const text = (v) => (typeof v === "string" ? v.trim() : "");
const known = input && typeof input.known === "object" && input.known && !Array.isArray(input.known) ? input.known : {};
const basics = typeof known.basics === "object" && known.basics ? known.basics : known;
const pick = (...vs) => vs.map((v) => (typeof v === "object" && v ? v.value : v)).map(text).find(Boolean) ?? "";
const company = pick(input?.company, basics.name, basics.company, known.name, known.company);
if (!company) throw new Error("business-filings needs a company name");
const addrText = (a) => (typeof a === "object" && a ? [a.full, a.value, a.state, a.region].map(text).join(" ") : text(a));
const stateIn = pick(input?.state, addrText(basics.address) || addrText(known.address));
const limitIn = Number(input?.limit);
const limit = Number.isFinite(limitIn) && limitIn >= 1 ? Math.min(20, Math.floor(limitIn)) : 5;
const forms = Array.isArray(input?.forms) && input.forms.length ? input.forms.map(text).filter(Boolean).slice(0, 10) : ["10-K", "10-Q", "8-K"];

const US_STATES = {
  alabama: "al", alaska: "ak", arizona: "az", arkansas: "ar", california: "ca", colorado: "co", connecticut: "ct",
  delaware: "de", florida: "fl", georgia: "ga", hawaii: "hi", idaho: "id", illinois: "il", indiana: "in", iowa: "ia",
  kansas: "ks", kentucky: "ky", louisiana: "la", maine: "me", maryland: "md", massachusetts: "ma", michigan: "mi",
  minnesota: "mn", mississippi: "ms", missouri: "mo", montana: "mt", nebraska: "ne", nevada: "nv",
  "new hampshire": "nh", "new jersey": "nj", "new mexico": "nm", "new york": "ny", "north carolina": "nc",
  "north dakota": "nd", ohio: "oh", oklahoma: "ok", oregon: "or", pennsylvania: "pa", "rhode island": "ri",
  "south carolina": "sc", "south dakota": "sd", tennessee: "tn", texas: "tx", utah: "ut", vermont: "vt",
  virginia: "va", washington: "wa", "west virginia": "wv", wisconsin: "wi", wyoming: "wy", "district of columbia": "dc",
};
// "DE", "Delaware", "us_de", "Chicago, IL 60601" -> "us_de"; a two-letter country code stays; else "".
const jurisdictionOf = (s) => {
  const t = text(s).toLowerCase();
  if (!t) return "";
  if (/^us[_-][a-z]{2}$/.test(t)) return t.replace("-", "_");
  if (US_STATES[t]) return `us_${US_STATES[t]}`;
  // The two letters before the ZIP win: "Kansas City, MO" is Missouri, "Washington St, Boston, MA" is not Washington.
  const abbr = t.match(/,\s*([a-z]{2})(?:\s+\d{5}(?:-\d{4})?)?(?:,\s*(?:usa|us|united states))?\s*$/) ?? t.match(/^([a-z]{2})$/);
  if (abbr && Object.values(US_STATES).includes(abbr[1])) return `us_${abbr[1]}`;
  // A state spelled out: the last one named, longest first so "West Virginia" is not "Virginia".
  const names = Object.keys(US_STATES).sort((a, b) => b.length - a.length).join("|");
  const named = [...t.matchAll(new RegExp(`\\b(${names})\\b`, "g"))].pop();
  if (named) return `us_${US_STATES[named[1]]}`;
  return "";
};
const stateCode = jurisdictionOf(stateIn);
const countryIn = !stateCode && /^[a-z]{2}$/i.test(stateIn) ? stateIn.toLowerCase() : "";

// Accents folded, legal suffixes and "the" dropped, so "HUBSPOT, INC." equals "HubSpot".
const norm = (s) =>
  text(s)
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/['’`]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/(^| )(inc|incorporated|llc|ltd|limited|corp|corporation|co|company|plc|the)(?= |$)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
const sameName = (a, b) => {
  const x = norm(a);
  const y = norm(b);
  return Boolean(x && y && x === y);
};
const why = (err) => String(err?.message ?? err).split(". ")[0];

const warnings = [];
const failed = [];
const missing = ["officers"];

const [regRes, secRes] = await Promise.allSettled([
  bowmark.providers.opencorporates.findCompanies({ query: company, limit: 20 }),
  bowmark.providers.sec_edgar.findCompany({ query: company, limit: 10 }),
]);

// ── The registered entity ───────────────────────────────────────────────────────────────────
let entity = null;
let candidates = [];
if (regRes.status === "fulfilled") {
  const rows = Array.isArray(regRes.value?.companies) ? regRes.value.companies : [];
  const named = rows.filter((r) => r && sameName(r.name, company));
  const inPlace = named.filter((r) => {
    const j = text(r.jurisdictionCode).toLowerCase();
    return (stateCode && j === stateCode) || (countryIn && j === countryIn);
  });
  const active = (r) => /^active$/i.test(text(r.status));
  let chosen = null;
  if (inPlace.length) {
    chosen = inPlace.find(active) ?? inPlace[0];
  } else if (named.length === 1) {
    chosen = named[0];
  } else if (named.length > 1) {
    // Several same-named entities and nothing to pick by: the US parent (a US state register)
    // that is active is the usual answer, but say it was a guess.
    const us = named.filter((r) => /^us_/.test(text(r.jurisdictionCode)) && active(r));
    if (us.length === 1) {
      chosen = us[0];
      warnings.push(`${named.length} registered entities are named ${company}; chose the one registered in ${us[0].jurisdictionCode}. Pass state to pick another.`);
    } else {
      warnings.push(`${named.length} registered entities are named ${company} and none could be picked; pass state (e.g. "DE") to choose.`);
    }
  }
  if (stateIn && !inPlace.length && named.length) {
    warnings.push(`No entity named ${company} is registered in ${stateIn}; showing the closest match.`);
  }
  candidates = named
    .filter((r) => r !== chosen)
    .slice(0, 10)
    .map((r) => ({ name: text(r.name), jurisdictionCode: text(r.jurisdictionCode) || null, companyNumber: text(r.companyNumber) || null, status: text(r.status) || null, url: text(r.opencorporatesUrl) || null }));
  if (chosen) {
    let rec = null;
    try {
      rec = await bowmark.providers.opencorporates.getCompany({ jurisdictionCode: chosen.jurisdictionCode, companyNumber: chosen.companyNumber });
    } catch (err) {
      warnings.push(`The registry record did not answer: ${why(err)}; showing the register listing only.`);
    }
    const r = rec && typeof rec === "object" ? rec : {};
    const status = text(r.status) || text(chosen.status) || null;
    entity = {
      legalName: text(r.name) || text(chosen.name),
      jurisdiction: text(r.jurisdiction) || null,
      jurisdictionCode: text(chosen.jurisdictionCode) || null,
      companyNumber: text(chosen.companyNumber) || null,
      status,
      active: status ? /^(active|good standing|in good standing)$/i.test(status) : null,
      companyType: text(r.companyType) || null,
      formed: text(r.incorporationDate) || null,
      registeredAddress: text(r.registeredAddress) || text(chosen.legalAddress) || null,
      agent: text(r.agentName) ? { name: text(r.agentName), address: text(r.agentAddress) || null } : null,
      previousNames: Array.isArray(r.previousNames) ? r.previousNames : [],
      officersListed: typeof r.officersAvailable === "number" ? r.officersAvailable : null,
      url: text(chosen.opencorporatesUrl) || text(r.url) || null,
    };
    if (!entity.formed) missing.push("formed");
  } else {
    missing.push("entity");
  }
} else {
  failed.push("registry");
  warnings.push(`The company registers did not answer: ${why(regRes.reason)}.`);
}

// ── The state's own filing ─────────────────────────────────────────────────────────────────
// The open registers above trail by months; a state's filing is there the week a company forms, and
// names its people. Asked only when the caller's state says where to look.
const usState = /^us_[a-z]{2}$/.test(stateCode) ? stateCode.slice(3).toUpperCase() : "";
if (usState && (!entity || entity.jurisdictionCode === stateCode)) {
  const base = company.replace(/[\s,.]+$/, "");
  const tries = /\b(llc|inc|corp|corporation|company|co|ltd|lp|llp|pllc)$/i.test(base.replace(/\./g, "")) ? [base] : [`${base} LLC`, `${base} Inc`, base];
  try {
    for (const name of tries) {
      const got = await bowmark.providers.bizapedia_com.lookupEntity({ name, state: usState });
      const e = got?.found ? got.entity : null;
      if (!e || !sameName(e.name, company)) continue;
      // A same-named filing of another number is another company, so it adds no people to this one.
      if (entity && entity.companyNumber && e.fileNumber && entity.companyNumber !== e.fileNumber) break;
      const officers = (e.people ?? []).filter((x) => x.role !== "Registered Agent").map((x) => ({ name: x.name, title: x.role ?? null }));
      const status = text(e.status) || entity?.status || null;
      entity = {
        legalName: entity?.legalName || text(e.name),
        jurisdiction: entity?.jurisdiction ?? Object.keys(US_STATES).find((k) => US_STATES[k] === usState.toLowerCase())?.replace(/\b\w/g, (c) => c.toUpperCase()) ?? null,
        jurisdictionCode: stateCode,
        companyNumber: entity?.companyNumber ?? e.fileNumber ?? null,
        status,
        active: status ? /^(active|good standing|in good standing)$/i.test(status) : null,
        companyType: entity?.companyType ?? null,
        formed: entity?.formed ?? e.foundingDate ?? null,
        registeredAddress: entity?.registeredAddress ?? e.address ?? null,
        agent: entity?.agent ?? (e.registeredAgent ? { name: e.registeredAgent.name, address: e.registeredAgent.address ?? null } : null),
        previousNames: entity?.previousNames ?? [],
        officersListed: officers.length || (entity?.officersListed ?? null),
        officers,
        url: entity?.url ?? e.url ?? null,
      };
      for (const [field, value] of [["entity", true], ["formed", entity.formed], ["officers", officers.length]]) {
        if (value && missing.includes(field)) missing.splice(missing.indexOf(field), 1);
      }
      break;
    }
  } catch (err) {
    failed.push("state-filing");
    warnings.push(`The ${usState} filing lookup did not answer: ${why(err)}.`);
  }
}

// ── Colorado: the registered agent's other companies ────────────────────────────────────────
// Colorado publishes its whole business register, and a small company's agent is usually its owner.
// Another company with that agent AT THE SAME BUSINESS ADDRESS is theirs. A shared name alone is a
// stranger, and a shared agent address alone is a lawyer's or accountant's client.
const AGENT_FILES_FOR_OTHERS = 25;
const PAGE = 500;
const coRows = async (where) => {
  const url = `https://data.colorado.gov/resource/4ykn-tg5h.json?$where=${encodeURIComponent(where)}&$order=${encodeURIComponent("entityformdate DESC")}&$limit=${PAGE}`;
  const page = await bowmark.read.page(url);
  const body = page?.json ?? JSON.parse(String(page?.content ?? "").replace(/^```\w*\n?|```[\s\S]*$/g, "").trim() || "null");
  if (!Array.isArray(body)) throw new Error("the Colorado register did not return a list");
  // A cut list cannot say a name is unique or that these are all of them.
  if (body.length >= PAGE) throw new Error("too many rows to tell them apart");
  return body;
};
const soql = (s) => text(s).toUpperCase().replace(/'/g, "''");
// The register writes a lapsed company as "Acme LLC, Delinquent March 1, 2024".
const registerName = (n) => text(n).replace(/,\s*(delinquent|dissolved)\b.*$/i, "");
// "404 Ballard Cir", "Silt" -> one key. A first line with no number ("Attorney at Law") is a care-of
// address, not the business's own. A second line that restates the first is dropped, a suite is kept.
const businessAddress = (r) => {
  const first = text(r.principaladdress1);
  if (!/\d/.test(first) || !text(r.principalcity)) return "";
  const second = text(r.principaladdress2);
  const unit = second.split(/\s+/)[0] === first.split(/\s+/)[0] ? "" : second;
  return `${first} ${unit} ${r.principalcity}`.toUpperCase().replace(/[.,#]/g, " ").replace(/\s+/g, " ").trim();
};
const sameMiddle = (a, b) => !text(a.agentmiddlename) || !text(b.agentmiddlename) || text(a.agentmiddlename)[0].toUpperCase() === text(b.agentmiddlename)[0].toUpperCase();
let relatedCompanies = null;
if ((entity ? entity.jurisdictionCode : stateCode) === "us_co") {
  try {
    const number = /^\d+$/.test(entity?.companyNumber ?? "") ? entity.companyNumber : "";
    const legal = entity?.legalName || company;
    const words = norm(legal).split(" ").filter(Boolean);
    const rows = number ? await coRows(`entityid='${number}'`) : words.length ? await coRows(`upper(entityname) like '%${words.map(soql).join("%")}%'`) : [];
    const own = rows.filter((r) => number || sameName(registerName(r.entityname), legal));
    const mine = own.length === 1 ? own[0] : null;
    const here = mine ? businessAddress(mine) : "";
    if (here && text(mine.agentfirstname) && text(mine.agentlastname) && !text(mine.agentorganizationname)) {
      const agent = `${text(mine.agentfirstname)} ${text(mine.agentlastname)}`;
      // Or the same agent under this business's own name ("Tacos Los Rorros 2", a second location).
      const tradeName = words.length > 1 ? ` ${words.join(" ")} ` : "";
      const theirs = (await coRows(`upper(agentfirstname)='${soql(mine.agentfirstname)}' AND upper(agentlastname)='${soql(mine.agentlastname)}'`))
        .filter((r) => r.entityid !== mine.entityid && sameMiddle(r, mine) && (businessAddress(r) === here || (tradeName && ` ${norm(registerName(r.entityname))} `.includes(tradeName))));
      if (theirs.length > AGENT_FILES_FOR_OTHERS) {
        warnings.push(`${agent} is the registered agent of ${theirs.length} companies at that address, too many to call them the owner's.`);
      } else {
        relatedCompanies = theirs.map((r) => ({
          name: registerName(r.entityname),
          companyNumber: text(r.entityid) || null,
          status: text(r.entitystatus) || null,
          active: /^(good standing|exists)$/i.test(text(r.entitystatus)),
          formed: text(r.entityformdate).slice(0, 10) || null,
          address: [r.principaladdress1, r.principaladdress2, r.principalcity].map(text).filter(Boolean).join(", "),
          agent,
          matchedBy: businessAddress(r) === here ? "same registered agent at the same business address" : "same registered agent, under this business's name",
        }));
      }
    }
  } catch (err) {
    failed.push("related-companies");
    warnings.push(`The Colorado register could not be read for related companies: ${why(err)}.`);
  }
}

// ── SEC: public, or not ─────────────────────────────────────────────────────────────────────
let sec = { public: false };
if (secRes.status === "fulfilled") {
  const rows = Array.isArray(secRes.value) ? secRes.value : [];
  const hit = rows.find((r) => sameName(r.name, company)) ?? null;
  if (hit) {
    sec = { public: true, cik: hit.cik, ticker: hit.ticker || null, name: hit.name, filings: [], annual: null };
    const [filRes, factRes] = await Promise.allSettled([
      bowmark.providers.sec_edgar.listFilings({ company: hit.cik, forms, limit }),
      bowmark.providers.sec_edgar.companyFacts({ company: hit.cik }),
    ]);
    if (filRes.status === "fulfilled") {
      sec.filings = (filRes.value?.filings ?? []).slice(0, limit).map((f) => ({
        form: f.form, filed: f.filingDate, period: f.reportDate ?? null, url: f.url,
      }));
    } else {
      failed.push("sec-filings");
      warnings.push(`SEC filings did not answer: ${why(filRes.reason)}.`);
    }
    if (factRes.status === "fulfilled") {
      const annual = {};
      for (const f of factRes.value?.facts ?? []) {
        const a = f?.latestAnnual;
        if (a) annual[f.key] = { value: a.value, unit: a.unit, fiscalYear: a.fiscalYear ?? null, periodEnd: a.periodEnd, form: a.form };
      }
      sec.annual = Object.keys(annual).length ? annual : null;
    } else {
      failed.push("sec-facts");
      warnings.push(`SEC reported numbers did not answer: ${why(factRes.reason)}.`);
    }
  }
} else {
  failed.push("sec");
  warnings.push(`SEC EDGAR did not answer: ${why(secRes.reason)}.`);
}

return { company, entity, candidates, relatedCompanies, sec, missing, failed, warnings };
}

// ── business-pricing.js, run here as pricingRecipe(input) ──
async function pricingRecipe(input) {
// Recipe: business-pricing
//
// What does a business charge? Reads the business's own public pricing page (a plain page read,
// no login, no key, no model call) and lists each plan it can tell apart: name, headline price,
// currency, billing period and unit. Tries /pricing, then /plans and /prices, and stops at the
// first page that shows at least one price. A page that shows no price (a "contact us" page, a
// quote form, a brochure site) comes back with `plans: []` and "pricing" in `missing`, never an
// invented number.
//
// Input (the `input` global):
//   domain  string?  e.g. "hubspot.com"
//   url     string?  the exact pricing page, when you know it (skips the guesses)
//   known   object?  a resolve-business result; its domain fills a gap
//
// Run it:
//   POST https://api.bowmark.ai/v1/recipes/business-pricing
//   { "domain": "hubspot.com" }
//
// What comes back:
//   pricing   { found, url, currency, lowest, free, contactOnly }
//   plans     [{ name, price, amount, currency, period, unit, note }]  "Free" has amount 0;
//             "Custom" / "Contact sales" has amount null and note "contact sales"
//   tried     [{ url, status }]  every page asked
//   missing   ["pricing"] when no plan with a price or a contact-only tier was found
//   warnings

const text = (v) => (typeof v === "string" ? v.trim() : "");
const known = input && typeof input.known === "object" && input.known && !Array.isArray(input.known) ? input.known : {};
const bare = (s) =>
  text(s)
    .replace(/^(https?:)?\/\//i, "")
    .replace(/^www\./i, "")
    .replace(/[/?#].*$/, "")
    .replace(/:\d+$/, "")
    .toLowerCase();
const domain = bare(text(input?.domain) || text(known.domain) || text(known.website));
const givenUrl = text(input?.url);
if (!domain && !givenUrl) throw new Error("business-pricing needs a domain or a url");
const host = domain || bare(givenUrl);
if (givenUrl && !/^https?:\/\//i.test(givenUrl)) throw new Error("business-pricing url must start with http:// or https://");

const candidates = givenUrl
  ? [givenUrl]
  : ["pricing", "plans", "prices"].map((p) => `https://www.${host}/${p}`);

const SYMBOLS = { "$": "USD", "€": "EUR", "£": "GBP" };
const PRICE = /(^|[^\w])(US\$|CA\$|A\$|\$|€|£)\s?(\d{1,3}(?:,\d{3})+|\d+)(\.\d{1,2})?/;
const PERIOD = /(?:\/|\bper\b|\ba\b)\s*(mo(?:nth)?|yr|year|week|day|hour|hr)\b|\b(monthly|annually|yearly|billed (?:monthly|annually|yearly))\b/i;
const UNIT = /(?:\/|\bper\b)\s*(?:mo(?:nth)?|yr|year)?\s*(?:\/|\bper\b)?\s*(seat|user|member|agent|contact|location|employee)\b|\b(per|\/)\s*(seat|user|member|agent|contact|location|employee)\b/i;
const FREE = /^\W*(free|\$0|0)\W*(forever|plan|trial)?\W*$/i;
const CONTACT = /^\W*(custom|contact (?:us|sales)|talk to sales|get a quote|request a quote|let'?s talk)\b/i;
const strip = (s) =>
  s
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`#>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const periodOf = (s) => {
  const m = s.match(PERIOD);
  const w = (m?.[1] ?? m?.[2] ?? "").toLowerCase();
  if (!w) return null;
  if (/^mo|monthly/.test(w) || /monthly/.test(w)) return "month";
  if (/^y|annual/.test(w) || /annual|yearly/.test(w)) return "year";
  if (/^w/.test(w)) return "week";
  if (/^d/.test(w)) return "day";
  return "hour";
};

// The price as written: from the symbol to the end of its period/unit words, never into a second
// price or a button label, and never cut mid-word.
const headline = (line, m) => {
  let t = line.slice(m.index + m[1].length);
  const second = t.slice(m[0].length - m[1].length).search(PRICE);
  if (second >= 0) t = t.slice(0, m[0].length - m[1].length + second).replace(/\s+[A-Z][a-z]+$/, "");
  t = t.replace(/(\d)(per|a)\b/i, "$1 $2").replace(/\s+(Learn|Get|Talk|Buy|Start|Try|See|Contact)\b.*$/i, "").trim();
  if (t.length > 40) t = t.slice(0, 40).replace(/\s+\S*$/, "");
  return t;
};

// Walk the markdown: a heading starts a plan; the first price (or Free / Contact) within the next
// few text lines is its headline price.
function parse(md) {
  const lines = md.split("\n");
  const plans = [];
  const seen = new Set();
  for (let i = 0; i < lines.length; i++) {
    const h = lines[i].match(/^\s{0,3}#{2,4}\s+(.+?)\s*#*\s*$/);
    if (!h) continue;
    const name = strip(h[1]);
    if (!name || name.length > 60 || PRICE.test(name) && name.length < 3) continue;
    let looked = 0;
    for (let j = i + 1; j < lines.length && looked < 8; j++) {
      if (/^\s{0,3}#{1,4}\s/.test(lines[j])) break;
      const line = strip(lines[j]);
      if (!line) continue;
      looked++;
      const m = line.match(PRICE);
      let plan = null;
      if (m) {
        const sym = m[2].replace(/^(US|CA|A)/, "");
        const amount = Number(`${m[3].replace(/,/g, "")}${m[4] ?? ""}`);
        if (!Number.isFinite(amount)) continue;
        plan = {
          name,
          price: headline(line, m),
          amount,
          currency: m[2].startsWith("CA") ? "CAD" : m[2].startsWith("A$") ? "AUD" : SYMBOLS[sym] ?? null,
          period: periodOf(line),
          unit: (line.match(UNIT)?.[1] ?? line.match(UNIT)?.[3] ?? "").toLowerCase() || null,
          note: null,
        };
      } else if (FREE.test(line)) {
        plan = { name, price: "Free", amount: 0, currency: null, period: null, unit: null, note: null };
      } else if (CONTACT.test(line)) {
        plan = { name, price: line.slice(0, 40), amount: null, currency: null, period: null, unit: null, note: "contact sales" };
      }
      if (plan) {
        const key = `${plan.name}|${plan.price}`;
        if (!seen.has(key)) {
          seen.add(key);
          plans.push(plan);
        }
        break;
      }
    }
  }
  return plans;
}

const warnings = [];
const tried = [];
let found = null;
for (const url of candidates) {
  let page;
  try {
    page = await bowmark.read.page(url);
  } catch (e) {
    tried.push({ url, status: "failed" });
    warnings.push(`${url}: ${String(e?.message ?? e).slice(0, 120)}`);
    continue;
  }
  if (!page?.ok || !text(page.content)) {
    tried.push({ url, status: page?.needsLogin ? "needs-login" : "no-page" });
    continue;
  }
  const plans = parse(String(page.content));
  const priced = plans.some((p) => p.amount !== null && p.amount > 0);
  tried.push({ url, status: plans.length ? (priced ? "priced" : "no-price") : "no-plans" });
  if (priced) {
    found = { url: page.url || url, plans };
    break;
  }
  if (!found && plans.length) found = { url: page.url || url, plans };
}

const plans = found?.plans ?? [];
const priced = plans.filter((p) => p.amount !== null && p.amount > 0);
const currencies = [...new Set(priced.map((p) => p.currency).filter(Boolean))];
if (currencies.length > 1) warnings.push(`plans quote more than one currency: ${currencies.join(", ")}`);
const lowest = priced.length ? priced.reduce((a, b) => (b.amount < a.amount ? b : a)) : null;
return {
  domain: host || null,
  pricing: {
    found: plans.length > 0,
    url: found?.url ?? null,
    currency: currencies[0] ?? null,
    lowest: lowest ? { plan: lowest.name, price: lowest.price, amount: lowest.amount } : null,
    free: plans.some((p) => p.amount === 0),
    contactOnly: plans.length > 0 && !priced.length && !plans.some((p) => p.amount === 0),
  },
  plans,
  tried,
  missing: plans.length ? [] : ["pricing"],
  warnings,
};
}

// ── find-socials.js, run here as socialsRecipe(input) ──
async function socialsRecipe(input) {
// Recipe: find-socials
//
// Lists public social accounts for a business or a person. For a business it reads
// the profiles linked on its own homepage. Instagram, Facebook and TikTok accounts the
// site does not link (or a business with no site) are searched for by name: one is kept
// only when its handle or title is the business's whole name AND it shows the website,
// phone or town somewhere besides the name, without naming another state (`matchedBy`
// says which; a town seen only in a search result also needs the state). A name with
// nothing to check it against is not searched for. For a person pass profile URLs you already know (LinkedIn,
// X). Follower counts are read for Facebook, Instagram, TikTok and YouTube; the
// last-post date for Instagram. Anything a read cannot give stays null (never guessed);
// share links never become handles.
//
// Input (the `input` global):
//   company   string?   business name, e.g. "HubSpot"
//   domain    string?   business site, e.g. "hubspot.com"
//   address   string?   street address when there is no website
//   town      string?   "Town, ST" — narrows the name search and checks its matches
//   person    object?   { name, company?, linkedin?, x? } — person mode
//   known     object?   previous resolve-business basics to reuse
//   search    boolean?  false = only the accounts the site links, no name search
//   followers boolean?  false = do not read the profiles of accounts the site links
//
// Run it:
//   POST https://api.bowmark.ai/v1/recipes/find-socials
//   { "domain": "hubspot.com" }

const text = (v) => (typeof v === "string" ? v.trim() : "");
const personRaw = input.person && typeof input.person === "object" ? input.person : null;
const person = personRaw
  ? {
      name: text(personRaw.name),
      company: text(personRaw.company) || undefined,
      linkedin: text(personRaw.linkedin) || undefined,
      x: text(personRaw.x) || undefined,
    }
  : null;
const known = input.known && typeof input.known === "object" ? input.known : null;

// Fill followers / lastPostAt / active from each platform's own public profile.
// One read per network, in parallel; a failed read leaves that row's nulls alone.
const parseCount = (t) => {
  const m = /([\d.,]+)\s*([KMB])?/i.exec(String(t ?? ""));
  if (!m) return null;
  const n = parseFloat(m[1].replace(/,/g, ""));
  const mult = { K: 1e3, M: 1e6, B: 1e9 }[(m[2] || "").toUpperCase()] || 1;
  return Number.isFinite(n) ? Math.round(n * mult) : null;
};
// What one profile says about itself. A failed read is null: the read is a bonus, never a
// reason to fail the recipe.
const readProfile = async (row) => {
  try {
    if (row.network === "facebook") {
      const r = await bowmark.providers.facebook.getPageInfo({ handle: row.handle });
      return { followers: r?.followerCount ?? null, about: [r?.name] };
    }
    if (row.network === "tiktok") {
      const r = await bowmark.providers.tiktok.getProfile({ username: row.handle });
      return { followers: r?.followerCount ?? null, about: [r?.nickname, r?.signature] };
    }
    if (row.network === "instagram") {
      const r = await bowmark.providers.instagram.getProfile({ username: row.handle });
      const times = (r?.latestPosts ?? []).map((p) => Date.parse(p.postedAt)).filter(Number.isFinite);
      const last = times.length ? new Date(Math.max(...times)).toISOString() : null;
      return {
        followers: r?.followerCount ?? null,
        lastPostAt: last,
        active: last ? Date.now() - Date.parse(last) < 90 * 864e5 : null,
        about: [r?.fullName, r?.biography, r?.externalUrl],
      };
    }
    if (row.network === "youtube") {
      const r = await bowmark.providers.youtube.getChannel({ channel: row.url });
      return { followers: parseCount(r?.subscriberCountText) };
    }
  } catch (_e) {
    // nothing to add
  }
  return null;
};
const withFacts = (row, read) => {
  if (!read) return row;
  const { about: _about, ...facts } = read;
  return { ...row, ...facts };
};
const enrichRow = async (row) => (row.handle ? withFacts(row, await readProfile(row)) : row);

// ── Accounts the site does not link: found by searching for the business's name ─────────
const SEARCHED = ["instagram", "facebook", "tiktok"];
const STATES = Object.fromEntries(
  "AL:Alabama AK:Alaska AZ:Arizona AR:Arkansas CA:California CO:Colorado CT:Connecticut DE:Delaware DC:District_of_Columbia FL:Florida GA:Georgia HI:Hawaii ID:Idaho IL:Illinois IN:Indiana IA:Iowa KS:Kansas KY:Kentucky LA:Louisiana ME:Maine MD:Maryland MA:Massachusetts MI:Michigan MN:Minnesota MS:Mississippi MO:Missouri MT:Montana NE:Nebraska NV:Nevada NH:New_Hampshire NJ:New_Jersey NM:New_Mexico NY:New_York NC:North_Carolina ND:North_Dakota OH:Ohio OK:Oklahoma OR:Oregon PA:Pennsylvania RI:Rhode_Island SC:South_Carolina SD:South_Dakota TN:Tennessee TX:Texas UT:Utah VT:Vermont VA:Virginia WA:Washington WV:West_Virginia WI:Wisconsin WY:Wyoming"
    .split(" ")
    .map((pair) => [pair.split(":")[0], pair.split(":")[1].replace(/_/g, " ")]),
);
const flat = (t) =>
  String(t ?? "")
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
// The whole name, with and without a legal suffix or a branch number ("Tacos Los Rorros 2").
// "& Co" is part of a name, not a suffix: "Bloom & Co" is not "bloom".
const nameKeys = (name) => {
  const unsuffixed = name.replace(/(?<!&|\band)[,\s]+(llc|l\.l\.c\.?|inc|ltd|co|corp|pllc|pc)\.?$/i, "");
  const unnumbered = unsuffixed.replace(/^(\S+\s.*\S)\s+(#\d+|[2-9])$/, "$1");
  const forms = [name, unsuffixed, unnumbered].flatMap((n) => [flat(n), flat(n.replace(/&/g, " and "))]);
  return [...new Set(forms)].filter((k) => k.length >= 5);
};
const profileFromUrl = (raw) => {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase().replace(/^(www|m|web)\./, "");
  const parts = u.pathname.split("/").filter(Boolean);
  if (!parts.length) return null;
  if (host === "instagram.com") {
    if (parts.length !== 1 || /^(p|reel|reels|explore|stories|tv|accounts)$/i.test(parts[0])) return null;
    return { network: "instagram", handle: parts[0], url: `https://www.instagram.com/${parts[0]}/` };
  }
  if (host === "tiktok.com") {
    if (!parts[0].startsWith("@")) return null;
    return { network: "tiktok", handle: parts[0].slice(1), url: `https://www.tiktok.com/${parts[0]}` };
  }
  if (host !== "facebook.com") return null;
  if (parts[0] === "profile.php") {
    const id = u.searchParams.get("id");
    return /^\d{6,}$/.test(id ?? "") ? { network: "facebook", handle: id, url: `https://www.facebook.com/profile.php?id=${id}` } : null;
  }
  if (parts[0] === "p") {
    const m = /^(.*)-(\d{6,})$/.exec(parts[1] ?? "");
    return m ? { network: "facebook", handle: m[2], slug: m[1], url: `https://www.facebook.com/p/${parts[1]}/` } : null;
  }
  if (/^(groups|pages|watch|photo|photo\.php|people|events|marketplace|login|login\.php|help|stories|business|policies|public|share|sharer|story\.php|permalink\.php|hashtag|reel)$/i.test(parts[0])) return null;
  // A page's own photo or post names the page in its first path segment.
  if (parts.length > 1 && !/^(photos|videos|posts|about|reels)$/i.test(parts[1])) return null;
  return { network: "facebook", handle: parts[0], url: `https://www.facebook.com/${parts[0]}` };
};
const nameMatches = (found, title, keys, town) => {
  const suffixes = ["", "llc", "co", "inc", "official", ...(town ? [flat(town), `${flat(town)}co`] : [])];
  const titled = flat(String(title ?? "").split(/\s*(?:\(@|\(\u2022|\||\u2022| - | \u2013 )/)[0]);
  const handle = flat(found.slug ?? found.handle);
  return keys.some((k) => suffixes.some((s) => handle === k + s || titled === k + s));
};
// Where the business is, checked against what the account says about itself. The name is
// taken out first: "Austin Subaru" says nothing about which Austin it is in.
const literal = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const CODE_BY_NAME = Object.fromEntries(Object.entries(STATES).map(([code, state]) => [state.toLowerCase(), code]));
// "Denver, CO" or "Portland OR"; a state written out, unless it names a street.
const STATE_CODE = new RegExp(`(?:\\p{Ll},?|,)[ \\t]*\\b(${Object.keys(STATES).join("|")})\\b`, "gu");
const STATE_NAME = new RegExp(`\\b(${Object.values(STATES).join("|")})\\b(?![ \\t]+(?:st|street|ave|avenue|blvd|rd|road|dr)\\b)`, "gi");
const placeOf = (profile, listing, place, name) => {
  const nameWords = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean).map(literal);
  const inName = new RegExp(nameWords.join("[^\\p{L}\\p{N}]*(?:and[^\\p{L}\\p{N}]*)?"), "giu");
  const strip = (parts) => parts.filter(Boolean).join(" \n ").replace(inName, " ");
  const own = strip(profile);
  const said = `${own} \n ${strip(listing)}`;
  if (place.domain && new RegExp(`(^|[^a-z0-9.-]|www\\.)${literal(place.domain)}(?![a-z0-9-]|\\.[a-z0-9])`, "i").test(said)) return { by: "name and website" };
  if (place.phone && said.replace(/\D/g, "").includes(place.phone)) return { by: "name and phone" };
  const states = new Set([
    ...[...said.matchAll(STATE_CODE)].map((m) => m[1]),
    ...[...said.matchAll(STATE_NAME)].map((m) => CODE_BY_NAME[m[1].toLowerCase()]),
  ]);
  const inState = Boolean(place.state && states.has(place.state));
  if (place.state && states.size && !inState) return { elsewhere: true };
  if (!place.town) return inState ? { by: "name and state" } : {};
  // As a place name is written: "mobile detailing" is not the town of Mobile.
  const written = (text) => [...text.matchAll(new RegExp(`(?<!\\p{L})${literal(place.town)}(?!\\p{L})`, "giu"))].some((m) => /^\p{Lu}/u.test(m[0]));
  const townInName = name.toLowerCase().includes(place.town.toLowerCase());
  const proven = (written(own) && (inState || !townInName)) || (written(said) && (inState || !place.state));
  return proven ? { by: "name and town", inState } : {};
};
const searchByName = async (name, networks, place) => {
  const keys = nameKeys(name);
  if (!keys.length || !bowmark.search?.web) return { rows: [], failed: false };
  let failed = false;
  const answers = await Promise.all(
    networks.map(async (network) => {
      try {
        const got = await bowmark.search.web({ query: `${name} ${network} ${place.town ?? ""}`.trim(), limit: 10 });
        return got.results ?? [];
      } catch (_e) {
        failed = true;
        return [];
      }
    }),
  );
  let namesakeElsewhere = false;
  const rows = await Promise.all(
    networks.map(async (network) => {
      const candidates = new Map();
      for (const hit of answers.flat()) {
        const found = profileFromUrl(hit.url);
        if (found?.network !== network || !nameMatches(found, hit.title, keys, place.town)) continue;
        if (!candidates.has(found.handle.toLowerCase())) candidates.set(found.handle.toLowerCase(), { found, hit });
      }
      for (const { found, hit } of [...candidates.values()].slice(0, 2)) {
        const row = { network, url: found.url, handle: found.handle, followers: null, lastPostAt: null, active: null };
        const read = await readProfile(row);
        const match = placeOf(read?.about ?? [], [hit.title, hit.snippet], place, name);
        if (match.elsewhere) namesakeElsewhere = true;
        if (match.by) return { row: { ...withFacts(row, read), foundBy: "search", matchedBy: match.by }, townOnly: match.inState === false };
      }
      return null;
    }),
  );
  // With the same name seen in another state, a town alone does not say which one this is.
  const kept = rows.filter((r) => r && !(namesakeElsewhere && r.townOnly && place.state)).map((r) => r.row);
  return { rows: kept, failed };
};
const placeFor = (basics) => {
  const given = text(input.town);
  const inAddress = /,\s*([^,]+),\s*([A-Z]{2})(?:\s+\d{5}(?:-\d{4})?)?(?:,|$)/.exec(text(basics?.address) || text(input.address));
  const town = given ? given.split(",")[0].trim() : (inAddress?.[1]?.trim() ?? "");
  const state = (/,\s*([A-Za-z]{2})\b/.exec(given)?.[1] ?? inAddress?.[2] ?? "").toUpperCase();
  const host = text(input.domain || basics?.domain).toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0];
  // A page on a shared host ("facebook.com/…" given as the website) names nobody.
  const domain = /(^|\.)(facebook\.com|instagram\.com|tiktok\.com|yelp\.com|google\.com|linktr\.ee|wixsite\.com|wordpress\.com|square\.site|godaddysites\.com)$/.test(host) ? "" : host;
  const digits = text(basics?.phone).replace(/\D/g, "").slice(-10);
  return { town: town || null, state: state || null, domain: domain || null, phone: digits.length === 10 ? digits : null };
};

const withReads = async (res) =>
  res && Array.isArray(res.socials)
    ? { ...res, socials: await Promise.all(res.socials.map(enrichRow)) }
    : res;

if (person?.name) {
  return await withReads(await bowmark.business.findSocials({ person }));
}

const company = text(input.company);
const domain = text(input.domain);
const address = text(input.address);
if (!company && !domain && !address && !known?.basics) {
  throw new Error(
    'Give a business (company, domain or address), a person.name, or known.basics, e.g. { "domain": "hubspot.com" }',
  );
}

const found = await bowmark.business.findSocials({
  ...(company ? { company } : {}),
  ...(domain ? { domain } : {}),
  ...(address ? { address } : {}),
  ...(known ? { known } : {}),
});
if (!Array.isArray(found?.socials)) return found;
const linked = input.followers === false ? found.socials : (await withReads(found)).socials;
const name = company || text(known?.basics?.name);
const unlinked = SEARCHED.filter((n) => !found.socials.some((s) => s.network === n));
if (input.search === false || !unlinked.length) return { ...found, socials: linked };
if (!name) {
  return { ...found, socials: linked, warnings: [...(found.warnings ?? []), "Pass company to search for accounts the site does not link."] };
}
const place = placeFor(known?.basics);
if (!place.town && !place.state && !place.domain && !place.phone) {
  return {
    ...found,
    socials: linked,
    warnings: [...(found.warnings ?? []), 'Pass town ("Town, ST"), domain or address to search for accounts by name.'],
  };
}
const searched = await searchByName(name, unlinked, place);
const socials = [...linked, ...searched.rows];
return {
  ...found,
  socials,
  missing: socials.length ? (found.missing ?? []).filter((f) => f !== "socials") : found.missing,
  warnings: searched.failed
    ? [...(found.warnings ?? []), "The search for accounts the site does not link did not finish."]
    : (found.warnings ?? []),
};
}

// ── video-signals.js, run here as videoRecipe(input) ──
async function videoRecipe(input) {
// Recipe: video-signals
//
// Finds videos where a signal is spoken or written: a person mentioned, a product
// discussed, a topic raised. One search and transcript pass serves every signal.
// Stateless: pass the returned `ignoreToken` back next run to skip videos already seen.
//
// Input (the `input` global):
//   signals   object[]  1-20 of { id, kind, name, aliases?, context?, mustInclude?, exclude?,
//                         alsoMentions? }
//   platforms string[]? default ["youtube"]. YouTube, TikTok, Dailymotion,
//                         Twitch, Kick and podcasts are supported
//   match     string[]? any of "spoken", "title", "description", "comments"
//   filters   object?   { publishedAfter, publishedBefore (ISO dates), minViews,
//                         minDurationSec, maxDurationSec, type: ["video"|"short"|"live"],
//                         channelsOnly, channelsExclude, captionsRequired }
//   ignore    object?   { videos: ["youtube:<id>"], channels: [], comments: [], token }
//   comments  object?   { include: "none"|"matching"|"top"|"all", maxPerVideo, sort, since }
//   metadata  "basic" | "full"   default "basic"
//   transcript "matches" | "full" | "none"   default "matches"
//   sort      "newest" | "relevance" | "views"   default "relevance"
//   limit     object?   { videos: number (default 20) }
//   judge     boolean?  default false. One model call over the matched videos drops namesakes (a
//                         different person or product sharing the name, told apart by each signal's
//                         `context`). Costs a model call; counted in skipped.namesakes. If the
//                         judge cannot run, trace says why.
//
// `alsoMentions` tells a signal from its namesakes without a model: when no judge ran (off, or it
// could not run), a video is kept for that signal only if its title, description, channel or
// captions also name one of these. A judge that ran decides instead.

const SUPPORTED = ["youtube", "tiktok", "dailymotion", "twitch", "kick", "podcasts"];
const DAY = 86400;
const signals = Array.isArray(input.signals) ? input.signals : [];
if (signals.length < 1 || signals.length > 20) {
  throw new Error('Give 1-20 signals, e.g. { "signals": [{ "id": "p", "kind": "person", "name": "Dharmesh Shah" }] }');
}
for (const s of signals) {
  if (!s || typeof s.id !== "string" || !s.id.trim() || !((typeof s.name === "string" && s.name.trim()) || (Array.isArray(s.aliases) && s.aliases.length))) {
    throw new Error("Each signal needs a string `id` and a `name` (or `aliases`)");
  }
}
const platforms = Array.isArray(input.platforms) && input.platforms.length ? input.platforms : ["youtube"];
const match = Array.isArray(input.match) && input.match.length ? input.match : ["spoken", "title", "description"];
const filters = input.filters && typeof input.filters === "object" ? input.filters : {};
const ignore = input.ignore && typeof input.ignore === "object" ? input.ignore : {};
const commentsInput = input.comments && typeof input.comments === "object" ? input.comments : {};
const commentsMode = ["matching", "top", "all"].includes(commentsInput.include) ? commentsInput.include : "none";
const maxComments = Math.max(1, Math.min(Number(commentsInput.maxPerVideo) || 50, 200));
const metadataMode = input.metadata === "full" ? "full" : "basic";
const transcriptMode = input.transcript === "full" || input.transcript === "none" ? input.transcript : "matches";
const sort = ["newest", "views"].includes(input.sort) ? input.sort : "relevance";
const maxVideos = Math.max(1, Math.min(Number(input.limit?.videos) || 20, 100));

const skipped = {
  ignored: 0, filtered: 0, noCaptions: 0, belowConfidence: 0, namesakes: 0,
  unsupportedPlatforms: platforms.filter((p) => !SUPPORTED.includes(p)),
  unsupportedFilters: {},
  // A platform whose search refused or broke this run: { twitch: "<why>" }. The other
  // platforms' videos still come back; the run reads as partial, never as complete.
  failedPlatforms: {},
};
const trace = [];
const now = Date.now();
const ms = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? t : null; };
const after = filters.publishedAfter ? ms(filters.publishedAfter) : null;
const before = filters.publishedBefore ? ms(filters.publishedBefore) : null;
if ((filters.publishedAfter && after == null) || (filters.publishedBefore && before == null)) {
  throw new Error("filters.publishedAfter / publishedBefore must be ISO dates, e.g. 2026-11-01");
}

const tokenState = { videos: [], comments: {} };
if (typeof ignore.token === "string" && ignore.token.startsWith("vs1.")) {
  tokenState.videos = ignore.token.slice(4).split(",").filter(Boolean);
} else if (typeof ignore.token === "string" && ignore.token.startsWith("vs2.")) {
  try {
    const decoded = JSON.parse(decodeURIComponent(ignore.token.slice(4)));
    if (Array.isArray(decoded.videos)) tokenState.videos = decoded.videos.filter((v) => typeof v === "string");
    if (decoded.comments && typeof decoded.comments === "object") tokenState.comments = decoded.comments;
  } catch {}
}
const previouslySeenVideos = new Set(tokenState.videos);
const explicitlyIgnoredVideos = new Set(Array.isArray(ignore.videos) ? ignore.videos : []);
const ignoredChannels = new Set(Array.isArray(ignore.channels) ? ignore.channels : []);
const ignoredComments = new Set(Array.isArray(ignore.comments) ? ignore.comments : []);
const commentWatermarks = { ...tokenState.comments };

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Read the text as written (so "Acme’s" still names Acme) and with apostrophes dropped
// (so "Malnatis", "Malnati's" and "Malnati’s" are one name).
const plain = (s) => s.replace(/['’`]/g, "");
const wordRe = (term) => new RegExp(`(?<![\\p{L}\\p{N}])${escape(plain(term))}(?![\\p{L}\\p{N}])`, "iu");
const termsOf = (s) => [s.name, ...(Array.isArray(s.aliases) ? s.aliases : [])].filter((t) => typeof t === "string" && t.trim()).map((t) => t.trim());
const sigRes = signals.map((s) => ({
  s,
  terms: termsOf(s).map((t) => ({ t, re: wordRe(t) })),
  must: (s.mustInclude || []).map(wordRe),
  not: (s.exclude || []).map(wordRe),
  also: (Array.isArray(s.alsoMentions) ? s.alsoMentions : []).filter((t) => typeof t === "string" && t.trim()).map((t) => wordRe(t.trim())),
}));
// A signal "hits" a piece of text when a term appears whole-word, every mustInclude does and no exclude does.
const hitIn = (sr, raw) => {
  if (!raw) return null;
  const bare = plain(raw);
  const has = (re) => re.test(raw) || re.test(bare);
  if (sr.not.some(has) || !sr.must.every(has)) return null;
  for (const { t, re } of sr.terms) if (has(re)) return t;
  return null;
};

// ---- youtube adapter ----
const within = (afterMs) => {
  if (afterMs == null) return undefined;
  const age = (now - afterMs) / 1000;
  return age <= DAY ? "today" : age <= 7 * DAY ? "week" : age <= 31 * DAY ? "month" : age <= 366 * DAY ? "year" : undefined;
};
const typeMap = { short: "shorts", video: "video" };
const searchYoutube = async () => {
  const wantTypes = Array.isArray(filters.type) ? filters.type : [];
  const single = wantTypes.length === 1 ? typeMap[wantTypes[0]] : undefined;
  if (wantTypes.includes("live") ) skipped.unsupportedFilters.youtube = [...(skipped.unsupportedFilters.youtube || []), "type:live"];
  const seen = new Map();
  for (const s of signals) {
    const query = [termsOf(s)[0], s.context].filter(Boolean).join(" ");
    const rows = await bowmark.providers.youtube.search({
      query,
      limit: maxVideos,
      ...(within(after) ? { uploadedWithin: within(after) } : {}),
      ...(single ? { type: single } : {}),
      ...(filters.captionsRequired ? { features: ["subtitles"] } : {}),
      ...(sort === "views" ? { sortBy: "popularity" } : {}),
    });
    trace.push({ step: "youtube.search", signal: s.id, query, rows: rows.length });
    for (const [rank, r] of rows.entries()) if (!seen.has(r.videoId)) seen.set(r.videoId, { ...r, platform: "youtube", rank });
  }
  return [...seen.values()];
};

const searchTiktok = async () => {
  const unsupported = ["publishedAfter", "publishedBefore", "minDurationSec", "maxDurationSec", "type", "captionsRequired"]
    .filter((key) => filters[key] != null);
  if (unsupported.length) skipped.unsupportedFilters.tiktok = unsupported;
  const seen = new Map();
  for (const s of signals) {
    const query = [termsOf(s)[0], s.context].filter(Boolean).join(" ");
    const found = await bowmark.providers.tiktok.searchVideos({ query });
    trace.push({ step: "tiktok.searchVideos", signal: s.id, query, rows: found.length });
    for (const [rank, r] of found.entries()) if (!seen.has(r.id)) seen.set(r.id, {
      rank, platform: "tiktok", videoId: r.id,
      url: `https://www.tiktok.com/@${r.author.uniqueId}/video/${r.id}`,
      title: r.caption, description: r.caption,
      channel: r.author.nickname, channelId: r.author.id, channelHandle: r.author.uniqueId,
      views: r.stats.playCount,
    });
  }
  return [...seen.values()];
};

const noteUnsupported = (platform, names) => {
  const asked = names.filter((key) => filters[key] != null);
  if (asked.length) skipped.unsupportedFilters[platform] = asked;
};
const durationSeconds = (value) => {
  if (typeof value === "number") return value;
  if (typeof value !== "string") return null;
  const parts = [...value.matchAll(/(\d+)([hms])/g)];
  return parts.reduce((sum, [, n, unit]) => sum + Number(n) * (unit === "h" ? 3600 : unit === "m" ? 60 : 1), 0) || null;
};
const searchDailymotion = async () => {
  noteUnsupported("dailymotion", ["type", "captionsRequired"]);
  const seen = new Map();
  for (const s of signals) {
    const query = [termsOf(s)[0], s.context].filter(Boolean).join(" ");
    const found = await bowmark.providers.dailymotion.searchVideos({ query, limit: maxVideos, ...(sort === "newest" ? { sort: "recent" } : {}) });
    trace.push({ step: "dailymotion.searchVideos", signal: s.id, query, rows: found.videos.length });
    for (const [rank, r] of found.videos.entries()) if (!seen.has(r.id)) seen.set(r.id, { rank, platform: "dailymotion", videoId: r.id, url: r.url, title: r.title, description: r.description, channel: r.owner.name, channelId: r.owner.id, channelHandle: r.owner.username, views: r.views, lengthSeconds: r.durationSeconds, publishedAt: r.publishedAt });
  }
  return [...seen.values()];
};
const searchTwitch = async () => {
  noteUnsupported("twitch", ["captionsRequired", "type"]);
  const seen = new Map();
  for (const s of signals) {
    const query = [termsOf(s)[0], s.context].filter(Boolean).join(" ");
    const found = await bowmark.providers.twitch.searchVideos({ query });
    trace.push({ step: "twitch.searchVideos", signal: s.id, query, rows: found.length });
    for (const [rank, r] of found.entries()) if (!seen.has(r.id)) seen.set(r.id, { rank, platform: "twitch", videoId: r.id, url: `https://www.twitch.tv/videos/${r.id}`, title: r.title, description: "", channel: r.creatorDisplayName, channelHandle: r.creatorLogin, views: r.viewCount, lengthSeconds: durationSeconds(r.duration), publishedAt: r.publishedAt });
  }
  return [...seen.values()];
};
const searchKick = async () => {
  noteUnsupported("kick", ["captionsRequired", "type"]);
  const seen = new Map();
  for (const s of signals) {
    const query = [termsOf(s)[0], s.context].filter(Boolean).join(" ");
    const found = await bowmark.providers.kick.search({ query });
    trace.push({ step: "kick.search", signal: s.id, query, rows: found.channels.length });
    let rank = 0;
    for (const channel of found.channels.slice(0, 5)) {
      const listed = await bowmark.providers.kick.listChannelVideos({ channel: channel.slug });
      trace.push({ step: "kick.listChannelVideos", channel: channel.slug, rows: listed.videos.length });
      for (const r of listed.videos) if (!seen.has(r.videoId)) seen.set(r.videoId, { rank: rank++, platform: "kick", videoId: r.videoId, url: `https://kick.com/${channel.slug}/videos/${r.videoId}`, title: r.title || "", description: "", channel: r.channel || channel.username || channel.slug, channelId: String(channel.channelId), channelHandle: channel.slug, views: r.views, lengthSeconds: r.durationSeconds, publishedAt: r.createdAt });
    }
  }
  return [...seen.values()];
};
const searchPodcasts = async () => {
  noteUnsupported("podcasts", ["captionsRequired", "type", "minViews", "channelsOnly", "channelsExclude"]);
  const seen = new Map();
  for (const s of signals) {
    const query = [termsOf(s)[0], s.context].filter(Boolean).join(" ");
    const found = await bowmark.providers.itunes.searchPodcastEpisodes({ term: query, limit: maxVideos });
    trace.push({ step: "itunes.searchPodcastEpisodes", signal: s.id, query, rows: found.episodes.length });
    for (const [rank, r] of found.episodes.entries()) if (!seen.has(String(r.trackId))) seen.set(String(r.trackId), { rank, platform: "podcasts", videoId: String(r.trackId), url: r.url, title: r.title, description: r.description || "", channel: r.show, channelId: r.showId == null ? null : String(r.showId), lengthSeconds: r.durationMs == null ? null : r.durationMs / 1000, publishedAt: r.releaseDate });
  }
  return [...seen.values()];
};

const searchers = {
  youtube: searchYoutube, tiktok: searchTiktok, dailymotion: searchDailymotion,
  twitch: searchTwitch, kick: searchKick, podcasts: searchPodcasts,
};
const rows = [];
for (const platform of SUPPORTED) {
  if (!platforms.includes(platform)) continue;
  try {
    rows.push(...(await searchers[platform]()));
  } catch (e) {
    const why = String(e?.message || e).slice(0, 200);
    skipped.failedPlatforms[platform] = why;
    trace.push({ step: `${platform}.search`, error: why });
  }
}
if (rows.length === 0 && Object.keys(skipped.failedPlatforms).length && Object.keys(skipped.failedPlatforms).length === platforms.filter((p) => SUPPORTED.includes(p)).length) {
  throw new Error(`every platform asked for failed: ${Object.entries(skipped.failedPlatforms).map(([p, why]) => `${p}: ${why}`).join("; ")}`);
}
const keep = [];
for (const r of rows) {
  const key = `${r.platform}:${r.videoId}`;
  const publishedMs = r.publishedAt ? ms(r.publishedAt) : r.publishedAgeSeconds == null ? null : now - r.publishedAgeSeconds * 1000;
  const revisitingForNewComments =
    previouslySeenVideos.has(key) &&
    (commentsMode !== "none" || match.includes("comments")) &&
    Number.isFinite(commentWatermarks[key]);
  if (
    explicitlyIgnoredVideos.has(key) ||
    (previouslySeenVideos.has(key) && !revisitingForNewComments) ||
    (r.channelId && ignoredChannels.has(r.channelId))
  ) { skipped.ignored++; continue; }
  const out =
    (after != null && publishedMs != null && publishedMs < after) ||
    (before != null && publishedMs != null && publishedMs > before) ||
    (filters.minViews != null && (r.views ?? 0) < filters.minViews) ||
    (filters.minDurationSec != null && (r.lengthSeconds ?? Infinity) < filters.minDurationSec) ||
    (filters.maxDurationSec != null && (r.lengthSeconds ?? 0) > filters.maxDurationSec) ||
    (Array.isArray(filters.channelsOnly) && filters.channelsOnly.length > 0 && !filters.channelsOnly.includes(r.channelId) && !filters.channelsOnly.includes(r.channelHandle)) ||
    (Array.isArray(filters.channelsExclude) && (filters.channelsExclude.includes(r.channelId) || filters.channelsExclude.includes(r.channelHandle)));
  if (out) { skipped.filtered++; continue; }
  keep.push({ r, key, publishedMs });
}
// Every search's best rows first, so one signal or platform cannot fill the limit alone.
// A date filter drops some rows only once their real date is read, so spare rows stand behind them.
const spare = after != null || before != null ? 3 : 1;
const candidates = keep.sort((a, b) => a.r.rank - b.r.rank).slice(0, maxVideos * spare);
let taken = 0;

const videos = [];
// The signals a video matched by name without naming anything from their `alsoMentions`.
const untied = new Map();
for (const { r, key, publishedMs } of candidates) {
  if (taken >= maxVideos) break;
  const commentWatermark = Number.isFinite(commentWatermarks[key]) ? commentWatermarks[key] : null;
  const isCommentRevisit = previouslySeenVideos.has(key) && commentWatermark != null;
  const hits = [];
  const add = (sr, where, text, matched, at) => hits.push({
    id: `${key}@${at ?? 0}:${sr.s.id}`, signalId: sr.s.id, where,
    ...(at != null ? { at, url: `${r.url}${r.url.includes("?") ? "&" : "?"}t=${Math.floor(at)}` } : { url: r.url }),
    text, matched,
  });
  for (const sr of sigRes) {
    if (!isCommentRevisit && match.includes("title")) { const m = hitIn(sr, r.title); if (m) add(sr, "title", r.title, m); }
    if (!isCommentRevisit && match.includes("description")) { const m = hitIn(sr, r.description); if (m) add(sr, "description", r.description, m); }
  }
  let fullMetadata = null;
  // A search row often carries only "3 weeks ago", which puts a video up to a unit too new, so a
  // date filter is checked against the video's own upload date.
  const checkDate = (after != null || before != null) && !r.publishedAt && r.platform !== "podcasts";
  let exactMs = null;
  if (metadataMode === "full" || checkDate) {
    try {
      const provider = r.platform === "podcasts" ? null : bowmark.providers[r.platform];
      if (!provider) throw new Error("podcast search rows are already the full available metadata");
      const args = r.platform === "twitch" ? { vodId: r.videoId } : { video: r.videoId, ...(r.platform === "kick" && r.channelHandle ? { channel: r.channelHandle } : {}) };
      fullMetadata = await provider.getVideo(args);
      trace.push({ step: `${r.platform}.getVideo`, video: r.videoId });
    } catch (e) { trace.push({ step: `${r.platform}.getVideo`, video: r.videoId, error: String(e?.message || e).slice(0, 120) }); }
  }
  if (checkDate && fullMetadata?.uploadDate) exactMs = ms(fullMetadata.uploadDate);
  if (exactMs != null && ((after != null && exactMs < after) || (before != null && exactMs > before))) {
    skipped.filtered++;
    continue;
  }
  if (metadataMode !== "full") fullMetadata = null;
  taken++;
  let transcript = null;
  let hasTranscript = false;
  let transcriptReason;
  const supportsTranscript = r.platform === "youtube" || r.platform === "tiktok" || r.platform === "dailymotion";
  if ((match.includes("spoken") || transcriptMode !== "none") && supportsTranscript) {
    try {
      const t = await bowmark.providers[r.platform].getTranscript({ video: r.videoId });
      trace.push({ step: `${r.platform}.getTranscript`, video: r.videoId, segments: t.segments.length });
      hasTranscript = t.segments.length > 0;
      if (!hasTranscript) { transcriptReason = "no caption track"; skipped.noCaptions++; }
      else {
        transcript = t.segments;
        if (!isCommentRevisit && match.includes("spoken")) {
          t.segments.forEach((seg, i) => {
            const around = t.segments.slice(Math.max(0, i - 1), i + 2).map((x) => x.text).join(" ");
            for (const sr of sigRes) {
              const m = hitIn(sr, seg.text) && hitIn(sr, around);
              if (m) add(sr, "spoken", around, hitIn(sr, seg.text), seg.startSeconds);
            }
          });
        }
      }
    } catch (e) {
      transcriptReason = `transcript failed: ${String(e?.message || e).slice(0, 120)}`;
      trace.push({ step: `${r.platform}.getTranscript`, video: r.videoId, error: transcriptReason });
    }
  } else if (match.includes("spoken") || transcriptMode !== "none") {
    transcriptReason = `${r.platform} does not provide transcripts`;
    trace.push({ step: `${r.platform}.getTranscript`, video: r.videoId, unavailable: true });
  }
  if (filters.captionsRequired && !hasTranscript) { skipped.filtered++; continue; }
  const comments = [];
  if (commentsMode !== "none" || match.includes("comments")) {
    try {
      const page = await bowmark.providers[r.platform].listComments({ video: r.videoId, ...(r.platform === "youtube" ? { sortBy: commentsInput.sort === "newest" ? "newest" : "top" } : {}) });
      const raw = (page.comments || []).slice(0, maxComments);
      trace.push({ step: `${r.platform}.listComments`, video: r.videoId, rows: raw.length });
      for (const c of raw) {
        const id = c.commentId || c.id;
        if (!id || ignoredComments.has(`${r.platform}:${id}`) || ignoredComments.has(id)) continue;
        const publishedAt = c.createTime ? new Date(c.createTime * 1000).toISOString() : c.publishedTime || null;
        const publishedAtMs = publishedAt ? Date.parse(publishedAt) : null;
        if (Number.isFinite(publishedAtMs)) {
          commentWatermarks[key] = Math.max(commentWatermarks[key] || 0, publishedAtMs);
        }
        if (commentWatermark != null && (!Number.isFinite(publishedAtMs) || publishedAtMs <= commentWatermark)) continue;
        if (commentsInput.since && publishedAt && Date.parse(publishedAt) < Date.parse(commentsInput.since)) continue;
        const commentHits = [];
        for (const sr of sigRes) {
          const m = hitIn(sr, c.text);
          if (m) commentHits.push({ id: `${key}@comment:${id}:${sr.s.id}`, signalId: sr.s.id, where: "comment", text: c.text, matched: m, url: `${r.url}#comment-${id}` });
        }
        if (match.includes("comments")) hits.push(...commentHits);
        if (commentsMode === "matching" && !commentHits.length) continue;
        comments.push({ id, url: `${r.url}#comment-${id}`, author: typeof c.author === "object" ? { name: c.author.nickname, handle: c.author.uniqueId, id: c.author.id, avatar: c.author.avatar } : { name: c.author, handle: c.authorHandle, id: c.authorChannelId, avatar: c.authorAvatar }, text: c.text, likes: c.likeCount, replyCount: c.replyCount, publishedAt, hearted: c.isLikedByAuthor ?? c.creatorHearted ?? false, hits: commentHits });
      }
    } catch (e) { trace.push({ step: `${r.platform}.listComments`, video: r.videoId, error: String(e?.message || e).slice(0, 120) }); }
  }
  if (!hits.length) continue;
  const about = plain([r.title, r.description, r.channel, r.channelHandle, fullMetadata?.description, ...(transcript || []).map((x) => x.text)].filter(Boolean).join(" "));
  const found = {
    video: {
      id: r.videoId, platform: r.platform, url: r.url, title: r.title,
      channel: { id: r.channelId, name: r.channel, handle: r.channelHandle },
      publishedAt: (exactMs ?? publishedMs) == null ? null : new Date(exactMs ?? publishedMs).toISOString().slice(0, 10),
      publishedApprox: exactMs == null, views: r.views, durationSec: r.lengthSeconds,
      hasTranscript, ...(transcriptReason ? { transcriptReason } : {}),
      ...(fullMetadata ? { metadata: fullMetadata } : {}),
    },
    hits,
    ...(commentsMode !== "none" || match.includes("comments") ? { comments, commentsLoaded: true, stoppedEarly: comments.length >= maxComments ? "cap" : null } : {}),
    ...(transcriptMode === "full" && transcript ? { transcript: transcript.map((x) => ({ start: x.startSeconds, text: x.text })) } : {}),
  };
  untied.set(found, new Set(sigRes.filter((sr) => sr.also.length && !sr.also.some((re) => re.test(about))).map((sr) => sr.s.id)));
  videos.push(found);
}
let judged = false;
if (input.judge === true && videos.length) {
  try {
    const sigById = new Map(signals.map((s) => [s.id, s]));
    const items = videos.map((v, i) => {
      const ids = [...new Set(v.hits.map((h) => h.signalId))];
      return {
        id: String(i),
        signals: ids.map((id) => { const s = sigById.get(id); return { kind: s.kind, name: s.name, context: s.context || null }; }),
        title: v.video.title, channel: v.video.channel?.name,
        snippets: v.hits.slice(0, 3).map((h) => String(h.text).slice(0, 240)),
      };
    });
    const res = await bowmark.llm.judge({
      question: "Each item is a video that matched a name. Set hide=true when the video is about a DIFFERENT person, product or thing that merely shares the name with the signal (use each signal's context to tell them apart). Set hide=false when it is about the signal itself, or when the evidence is too thin to rule it out.",
      items,
    });
    const drop = new Set((res.verdicts || []).filter((v) => v.hide).map((v) => Number(v.id)));
    trace.push({ step: "llm.judge", videos: videos.length, dropped: drop.size });
    judged = true;
    for (let i = videos.length - 1; i >= 0; i--) if (drop.has(i)) { videos.splice(i, 1); skipped.namesakes++; }
  } catch (e) { trace.push({ step: "llm.judge", error: String(e?.message || e).slice(0, 160) }); }
}
if (!judged) {
  for (let i = videos.length - 1; i >= 0; i--) {
    const bad = untied.get(videos[i]);
    if (!bad.size) continue;
    const tied = (h) => !bad.has(h.signalId);
    videos[i].hits = videos[i].hits.filter(tied);
    for (const c of videos[i].comments || []) c.hits = c.hits.filter(tied);
    if (commentsMode === "matching" && videos[i].comments) videos[i].comments = videos[i].comments.filter((c) => c.hits.length);
    if (!videos[i].hits.length) { videos.splice(i, 1); skipped.namesakes++; }
  }
}
if (sort === "newest") videos.sort((a, b) => (b.video.publishedAt || "").localeCompare(a.video.publishedAt || ""));
else if (sort === "views") videos.sort((a, b) => (b.video.views || 0) - (a.video.views || 0));

const seenNow = [...new Set([...tokenState.videos, ...videos.map((v) => `${v.video.platform}:${v.video.id}`)])];
return {
  videos,
  skipped,
  ignoreToken: `vs2.${encodeURIComponent(JSON.stringify({ videos: seenNow, comments: commentWatermarks }))}`,
  trace,
};
}
