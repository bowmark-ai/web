// Recipe: find-business-owner
//
// Finds who runs a small business: its LinkedIn company page, the owner (or the
// most senior local manager) with their LinkedIn profile, and their work email.
// Optionally counts staff whose titles match words you give, e.g. how many
// recruiters a staffing agency has.
//
// Input (the `input` global). Only `company` is required:
//   company     string    required — the business's name, e.g. "Barton Staffing Solutions"
//   town        string?   where it is, e.g. "Crest Hill" — picks the right LinkedIn page
//                         when several share a name
//   region      string?   its state or region as LinkedIn writes it, e.g. "Illinois" —
//                         a wider net than town, since LinkedIn lists a head office
//   domain      string?   its website, e.g. bartonstaffing.com — needed for an email
//   linkedin    string?   its LinkedIn company URL, handle or numeric id, if you know it
//   countTitles string[]? title words to count staff by, e.g. ["recruiter", "account manager"]
//   sources     { linkedin?: boolean }? LinkedIn is off by default (it needs a signed-in session);
//                         true turns on the company page, people search and staff count
//
// Run it through the recipe endpoint:
//   POST https://api.bowmark.ai/v1/recipes/find-business-owner
//   { "company": "Barton Staffing Solutions", "town": "Crest Hill", "domain": "bartonstaffing.com" }
//
// With sources.linkedin off (the default) the owner is read from the business's own pages and
// `skipped.sources.linkedin` says so. LinkedIn's people search needs the caller signed in to LinkedIn. A free LinkedIn
// account that has reached LinkedIn's monthly search limit sees at most 3 people
// per search; `warnings` says so, and `staffCount` is then a floor, not a count.
//
// What comes back:
//   linkedinCompany  { id, url, name, location } or null when no page matched
//   owner            { name, title, linkedin, why } or null
//   email            { address, status, source } or null — status is LinkedIn-free:
//                    "verified" / "catch-all" / "unknown" / "unverified"
//   staffCount       { count, capped, people } when countTitles was given
//   candidates       everyone the owner search saw, so a human can overrule the pick

const text = (v) => (typeof v === "string" ? v.trim() : "");
const company = text(input.company);
if (!company) throw new Error('input.company is required, e.g. { "company": "Barton Staffing Solutions" }');
const town = text(input.town);
const region = text(input.region);
const domain = text(input.domain).replace(/^https?:\/\//i, "").replace(/^www\./i, "").replace(/\/.*$/, "").toLowerCase();
const countTitles = Array.isArray(input.countTitles) ? input.countTitles.map(text).filter(Boolean) : [];
const li = bowmark.providers.linkedin;
// LinkedIn's company and people searches need the caller signed in, and a run with no
// session pauses for a login (needs_user). So they run only when the caller opts in with
// sources.linkedin: true; otherwise the owner comes from the business's own pages.
const useLinkedin = input.sources?.linkedin === true;
const skipped = {};
const warnings = [];
const noteLimit = (page) => {
  for (const w of page?.warnings ?? []) if (!warnings.includes(w)) warnings.push(w);
};

// Words that carry no identity: "Staffing" matches every agency on LinkedIn.
const GENERIC = new Set(["staffing", "services", "service", "solutions", "solution", "group", "personnel", "employment", "professionals", "inc", "llc", "ltd", "co", "the", "and", "of", "temps", "temporary", "labor", "resources", "agency", "partners", "associates", "network"]);
const words = (s) => text(s).toLowerCase().replace(/[^a-z0-9& ]+/g, " ").split(/\s+/).filter(Boolean);
const distinct = words(company).filter((w) => !GENERIC.has(w));
const escape = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// "IL" must not match "Brazil", and "abc" must not match "Fabcorp".
const wholeWords = (phrase) => new RegExp(`(^|[^a-z0-9])${escape(phrase.toLowerCase())}($|[^a-z0-9])`, "i");
const nameFits = (name) => {
  const got = new Set(words(name));
  return distinct.length ? distinct.every((w) => got.has(w)) : words(company).every((w) => got.has(w));
};

// 0. Canonical basics when we have a website — same path business-profile uses.
let linkedinCompany = null;
const given = text(input.linkedin);
if (!given && (domain || company) && bowmark.business?.resolve) {
  try {
    const resolved = await bowmark.business.resolve({
      ...(company ? { company } : {}),
      ...(domain ? { domain } : {}),
    });
    const basics = resolved?.basics;
    if (basics?.linkedin) {
      linkedinCompany = {
        id: null,
        url: basics.linkedin,
        name: basics.name ?? company,
        location: null,
        how: "resolved from the business site",
      };
    }
  } catch (e) {
    warnings.push(`Business resolve failed: ${String(e?.message ?? e)}`);
  }
}

// 1. The company's LinkedIn page.
if (given) {
  linkedinCompany = { id: /^\d+$/.test(given) ? given : null, url: /^\d+$/.test(given) ? null : given, name: company, location: null, how: "given" };
} else if (!linkedinCompany && useLinkedin) {
  const found = await li.searchCompanies(company);
  const fits = found.results.filter((c) => nameFits(c.name));
  const near = (loc) => [town, region].some((p) => p && wholeWords(p).test(loc ?? ""));
  const local = fits.filter((c) => near(c.location));
  const pick = local[0] ?? (fits.length === 1 ? fits[0] : null);
  if (pick) linkedinCompany = { id: pick.id, url: pick.url, name: pick.name, location: pick.location, how: local[0] ? "name and place match" : "only name match" };
  else warnings.push(`No LinkedIn company page matched "${company}"${fits.length > 1 ? ` (${fits.length} share the name, none in the right place: ${fits.map((c) => c.name).join("; ")})` : ""}.`);
}
const companyRef = useLinkedin && linkedinCompany ? linkedinCompany.id ?? linkedinCompany.url : null;
if (!useLinkedin) {
  skipped.sources = { linkedin: 'LinkedIn people search needs a signed-in session; skipped. Pass sources: { linkedin: true } to use it. The owner comes from the business\'s own pages.' };
}

// 2. The owner, or the most senior local manager. LinkedIn ranks matches, so two
// narrow searches beat one broad one when the account is limited to 3 a page.
const RANKS = [
  [/\b(owner|co-owner|founder|co-founder|franchisee|franchise owner|proprietor|principal)\b/i, "owner"],
  [/\b(president|ceo|chief executive)\b/i, "president"],
  [/\b(branch manager|general manager|area manager|regional manager|office manager|managing director|director)\b/i, "manager"],
];
const rankOf = (headline) => {
  const h = headline ?? "";
  if (/\bvice[- ]president\b|\bvp\b/i.test(h)) return { score: 2.5, role: "vice president" };
  for (let i = 0; i < RANKS.length; i++) if (RANKS[i][0].test(h)) return { score: i, role: RANKS[i][1] };
  return null;
};
const mentionsCompany = (headline) => {
  const h = headline ?? "";
  return distinct.length ? distinct.every((w) => wholeWords(w).test(h)) : wholeWords(company).test(h);
};
// A headline that names an employer ("Owner at X", "Founder @ X") which is not this company.
const worksElsewhere = (headline) => /\s(?:at|@)\s/i.test(headline ?? "") && !mentionsCompany(headline);

const candidates = [];
let owner = null;
if (companyRef) {
  // One title family per search: a limited account sees only the top 3 matches, and
  // "president" alone also matches every vice president, so owners go first.
  for (const keywords of ["owner OR founder OR franchisee OR principal", "president OR CEO", '"branch manager" OR "general manager" OR director']) {
    const page = await li.listCompanyEmployees({ company: companyRef, keywords });
    noteLimit(page);
    for (const p of page.results) {
      if (!p.url || candidates.some((c) => c.linkedin === p.url)) continue;
      const rank = rankOf(p.headline);
      // A headline naming ANOTHER company is a past job LinkedIn still matched.
      const atOther = worksElsewhere(p.headline);
      candidates.push({ name: p.name, title: p.headline, linkedin: p.url, location: p.location, rank, atOther });
    }
    const best = candidates.filter((c) => c.rank && !c.atOther).sort((a, b) => a.rank.score - b.rank.score)[0];
    if (best && best.rank.score === 0) break; // an owner: no need to look further
  }
  const best = candidates.filter((c) => c.rank && !c.atOther).sort((a, b) => a.rank.score - b.rank.score)[0];
  if (best) owner = { name: best.name, title: best.title, linkedin: best.linkedin, why: `headline reads as ${best.rank.role}` };
}

// 2b. Without LinkedIn: the business's own pages. JSON-LD founder/employee first, then a
// "Name, Owner", "Owner: Name" or "Name founded <the company>" line on the home page, the about,
// story and team pages the site itself links, and the usual addresses for them.
if (!owner && !useLinkedin && domain) {
  const NAME = "[A-Z][a-zA-Z'’.-]+(?: [A-Z][a-zA-Z'’.-]+){1,2}";
  const ROLE = "(?:Co-?Founder|Founder|Owner|Co-?Owner|President|CEO|Chief Executive Officer|Managing Director|General Manager|Principal|Proprietor)";
  const titled = [new RegExp(`(${NAME})\\s*[,|\\-–—:(]\\s*(${ROLE})\\b`, "g"), new RegExp(`\\b(${ROLE})\\s*[:\\-–—|,]\\s*(${NAME})`, "g")];
  // "George Barton founded Barton Staffing" / "Acme was founded in 1998 by Jane Doe". Strict on
  // purpose: a wrong name is worse than none. The whole company name (or "the company") has to be what
  // was founded, and the name has to open its clause and read as a person.
  const anyCase = (w) => [...w].map((c) => (/[a-z]/.test(c) ? `[${c}${c.toUpperCase()}]` : escape(c))).join("");
  const filler = [...new Set([...GENERIC, ...words(company)])].filter((w) => w !== distinct[0]).map(anyCase).join("|");
  // Case follows the page, since "Barton Memorial Hospital" and "Barton County" are not "Barton".
  const ourName = distinct[0]
    ? `${distinct.map(anyCase).join("[ &]+")}(?:,? (?:${filler})(?![a-z])\\.?)*`
    : words(company).map(anyCase).join(" +");
  const PERSON = "(?!(?:When|While|After|Since|And|But|Then|Today|The|Our|In) )[A-Z][a-z'’][A-Za-z'’-]*(?: [A-Z]\\.)?(?: [A-Z][a-z'’][A-Za-z'’-]*){1,2}";
  const OPENS = "(?<=^|[.!?:] |\\n *|, |(?:When|While|After|Since|And) |In \\d{4} )";
  const ENDS = "(?=\\s*(?:[.,;!?)]|$)| (?:in \\d{4}|back in|more than|over \\d)\\b)";
  const founderDid = new RegExp(`${OPENS}(${PERSON}) (?:first )?(?:co-)?founded (?:${ourName}|(?:the|our|this) (?:company|business|firm|agency))${ENDS}`, "g");
  const foundedBy = new RegExp(`(?:${OPENS}(?:The|Our|This) (?:company|business|firm|agency)|${ourName}) was (?:first )?(?:co-)?(?:founded|started)(?: in \\d{4})? by (${PERSON})(?=\\s*(?:[.,;!?)]|$)| (?:in|and|who|after|as)\\b)`, "g");
  // Capitalised words that open a sentence or name a place, a department or a group, not a person.
  const NOT_A_NAME = /^(?:When|While|After|Before|Since|In|And|But|Then|Today|The|Our|As|Hill|Hills|County|City|Valley|Park|Veterans?|Veteran-Owned|Family|Human|Resources|Business|Owned|Staffing|Solutions|Services|Group|Company|Inc|LLC)$/;
  const founder = (name) => (name.split(" ").some((w) => NOT_A_NAME.test(w)) ? null : name);
  // A page of the site's own about itself, by its last path part; never a client's or a job's.
  const ABOUT_PAGE = /^(?:about(?:-[a-z0-9-]+)?|our-(?:story|team|history|founders?)|story|history|leadership|founders?|team|meet-[a-z0-9-]+|who-we-are)$/i;
  const NOT_OURS = /client|customer|success|case-stud|testimonial|job|career|news|event|blog|press|\/(?:19|20)\d\d\//i;
  const pathOf = (u) => u.replace(/^https?:\/\/[^/]+/i, "").replace(/[?#].*$/, "").replace(/\/+$/, "").toLowerCase();
  const found = [];
  const seen = new Set();
  const urls = ["", "/about", "/about-us", "/team", "/our-team", "/leadership", "/contact"].map((path) => `https://${domain}${path}`);
  for (let i = 0; i < urls.length; i++) {
    // The guessed addresses often 404; the site's own links say where its story is.
    if (i === 1 && bowmark.read.contacts) {
      try {
        const links = (await bowmark.read.contacts(urls[0]))?.links ?? [];
        const seenPaths = new Set(urls.map(pathOf));
        const own = [];
        for (const l of links) {
          const u = String(l.url).replace(/[?#].*$/, "");
          const host = u.match(/^https?:\/\/(?:www\.)?([^/]+)/i)?.[1].toLowerCase();
          const path = pathOf(u);
          if (host !== domain || NOT_OURS.test(`${path}/`) || !ABOUT_PAGE.test(path.split("/").pop()) || seenPaths.has(path)) continue;
          seenPaths.add(path);
          own.push(u);
        }
        const story = (u) => (/story|founder|leadership|about(-us)?$/.test(pathOf(u)) ? 0 : 1);
        urls.splice(1, 0, ...own.sort((a, b) => story(a) - story(b) || a.length - b.length).slice(0, 3));
      } catch (e) {
        warnings.push(`Could not list ${domain}'s links: ${String(e?.message ?? e)}`);
      }
    }
    const next = urls[i];
    let body = "";
    try {
      const page = await bowmark.read.page(next);
      body = page?.ok === false ? "" : String(page?.content ?? "");
    } catch (e) {
      continue;
    }
    if (!body || seen.has(body.length)) continue;
    seen.add(body.length);
    for (const m of body.matchAll(/"@type"\s*:\s*"Person"[^}]*?"name"\s*:\s*"([^"]+)"[^}]*?"jobTitle"\s*:\s*"([^"]+)"/g)) found.push({ name: m[1], title: m[2], url: next });
    titled[0].lastIndex = titled[1].lastIndex = 0;
    for (const m of body.matchAll(titled[0])) found.push({ name: m[1], title: m[2], url: next });
    for (const m of body.matchAll(titled[1])) found.push({ name: m[2], title: m[1], url: next });
    const plain = body.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\*\*|__|^#+ */gm, "");
    for (const re of [founderDid, foundedBy]) {
      for (const m of plain.matchAll(re)) {
        const name = founder(m[1]);
        if (name) found.push({ name, title: "Founder", url: next });
      }
    }
    if (found.some((f) => rankOf(f.title)?.score === 0)) break;
    if (found.length >= 3) break;
  }
  for (const f of found) {
    if (candidates.some((c) => c.name === f.name)) continue;
    candidates.push({ name: f.name, title: f.title, linkedin: null, location: null, rank: rankOf(f.title), atOther: false, source: f.url });
  }
  const best = candidates.filter((c) => c.rank).sort((a, b) => a.rank.score - b.rank.score)[0];
  if (best) owner = { name: best.name, title: best.title, linkedin: null, why: `the business's own page names them ${best.rank.role}`, source: best.source };
  else warnings.push(`No owner named on ${domain}'s own pages.`);
}

// 3. Their work email, from the company's own pages or a name pattern its mail
// server accepts. Free public sources only.
let email = null;
if (owner?.name && domain && owner.name !== "LinkedIn Member") {
  try {
    // Only a work email is wanted here, so the searches for their GitHub, talks and events are off.
    const lead = await bowmark.leads.enrich(
      { name: owner.name, company, domain, linkedin: owner.linkedin },
      { githubSearch: false, xGuess: false, talks: false, events: false, ...(useLinkedin ? {} : { linkedin: false }) },
    );
    const work = (lead.emails ?? []).filter((e) => e.kind === "work");
    const pick = work.find((e) => e.verified) ?? work[0];
    if (pick) email = { address: pick.address, status: pick.verified ? "verified" : pick.status ?? "unverified", source: pick.citation?.url ?? pick.method ?? null };
  } catch (e) {
    warnings.push(`Email lookup failed: ${String(e?.message ?? e)}`);
  }
}

// 4. Staff whose titles match countTitles.
let staffCount = null;
if (countTitles.length && !useLinkedin) {
  skipped.staffCount = "Counting staff by title needs LinkedIn; pass sources: { linkedin: true }.";
}
if (companyRef && countTitles.length) {
  const keywords = countTitles.map((t) => (t.includes(" ") ? `"${t}"` : t)).join(" OR ");
  const people = [];
  let capped = false;
  let start = 0;
  // Two pages at most: past LinkedIn's monthly limit a page holds 3, so 6 people
  // already says "5 or more", and every page is one more search on the account.
  for (let i = 0; i < 2 && start !== null; i++) {
    const page = await li.listCompanyEmployees({ company: companyRef, keywords, start });
    noteLimit(page);
    if (page.warnings?.length) capped = true;
    for (const p of page.results) {
      // LinkedIn already matched the title words (stems too: "recruiter" finds
      // "Recruiting Manager"), so keep everyone except a past job at another firm.
      const elsewhere = worksElsewhere(p.headline);
      const key = p.url ?? p.id ?? `${p.name}|${p.headline}`;
      if (!elsewhere && !people.some((x) => x.key === key)) {
        people.push({ key, name: p.name, title: p.headline });
      }
    }
    start = capped ? null : page.nextStart;
  }
  // Stopped with pages left: the count is a floor, not a total.
  if (start !== null) capped = true;
  staffCount = { count: people.length, capped, people: people.map(({ key, ...p }) => p) };
}

return { company, linkedinCompany, owner, email, staffCount, candidates, warnings, ...(Object.keys(skipped).length ? { skipped } : {}) };
