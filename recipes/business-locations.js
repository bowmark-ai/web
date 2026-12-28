// Recipe: business-locations
//
// Where does a business operate, when is each place open, and is it one shop, a chain or a
// franchise? Reads its branches live off Google Maps (address, phone, hours, open-now line,
// rating) and reads the encyclopedia summary search engines show for the brand to tell a
// franchise from a company-run chain. No model call and no paid vendor.
//
// How the structure is decided, most specific evidence first:
//   franchise    the brand's own summary says franchise / franchisee / franchising
//   chain        the summary calls it a chain, or more than one branch carries its name
//   independent  exactly one branch found where you looked, and no summary says otherwise
//   unknown      nothing to go on (listed in `missing`)
// Every verdict carries its evidence, so a caller can check it.
//
// Input (the `input` global):
//   company  string?  the business's name, e.g. "Lou Malnati's Pizzeria" (or known.name)
//   domain   string?  its website, e.g. "loumalnatis.com"; a branch whose website is on it
//                     counts even when Maps spells the name differently
//   where    string?  a city, region or address to look around, e.g. "Chicago, IL"
//                     (default: wherever Google resolves the bare name)
//   max      number?  branches to return, default 20, max 20
//   known    object?  a resolve-business result; its name, domain and city fill gaps
//
// Run it:
//   POST https://api.bowmark.ai/v1/recipes/business-locations
//   { "company": "Lou Malnati's Pizzeria", "where": "Chicago, IL" }
//
// What comes back:
//   locations  [{ name, address, phone, website, hours, openStatus, rating, reviewCount, url,
//                categories, closed }] branches carrying its name (or its domain)
//   count      branches found; `more: true` when the search page was all branches, so there
//              are likely more than one search shows
//   structure  { kind: franchise|chain|independent|unknown, confidence, evidence: [{ source,
//              text, url }] }
//   missing    "locations" when no branch matched, "structure" when kind is unknown
//   failed     sources that did not answer (see warnings); a retry may help
//   warnings

const text = (v) => (typeof v === "string" ? v.trim() : "");
const known = input && typeof input.known === "object" && input.known && !Array.isArray(input.known) ? input.known : {};
const basics = typeof known.basics === "object" && known.basics ? known.basics : known;
const pick = (...vs) => vs.map((v) => (typeof v === "object" && v ? v.value : v)).map(text).find(Boolean) ?? "";
const company = pick(input?.company, basics.name, basics.company, known.name, known.company);
const domain = pick(input?.domain, basics.domain, basics.website, known.domain, known.website)
  .replace(/^(https?:)?\/\//i, "")
  .replace(/^www\./i, "")
  .replace(/[/?#].*$/, "")
  .replace(/:\d+$/, "")
  .toLowerCase();
const addrOf = (a) => (typeof a === "object" && a ? pick(a.city, a.full, a.value) : text(a));
const knownAddress = addrOf(basics.address) || addrOf(known.address);
const where = pick(input?.where, input?.address, knownAddress);
if (!company) throw new Error("business-locations needs a company name");
const maxIn = Number(input?.max);
const max = Number.isFinite(maxIn) && maxIn >= 1 ? Math.min(20, Math.floor(maxIn)) : 20;

// Accents folded, any script kept, legal suffixes and "the" dropped.
const norm = (s) =>
  text(s)
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/['’`]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/(^| )(inc|llc|ltd|corp|co|the)(?= |$)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
// The same business: equal names, or the longer one is the shorter one (2+ words) plus a
// branch suffix ("Lou Malnati's Pizzeria - River North"). A one-word name must be equal, so
// "Joe's" never takes "Joe's Crab Shack".
const sameName = (a, b) => {
  const x = norm(a);
  const y = norm(b);
  if (!x || !y) return Boolean(text(a) && text(a).toLowerCase() === text(b).toLowerCase());
  if (x === y) return true;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  // "Medspa" and "Med Spa" are one spelling: whole leading words are compared with the spaces out.
  const want = short.replace(/ /g, "");
  if (want === long.replace(/ /g, "")) return true;
  const words = long.split(" ");
  return short.split(" ").length >= 2 && words.some((_w, i) => words.slice(0, i + 1).join("") === want);
};
const hostOf = (u) => {
  try {
    const t = text(u);
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : `https://${t}`).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return "";
  }
};
const onDomain = (u) => {
  const h = hostOf(u);
  return Boolean(domain && h && (h === domain || h.endsWith(`.${domain}`)));
};
const why = (err) => String(err?.message ?? err).split(". ")[0];
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

const warnings = [];
const failed = [];
const missing = [];

// Branches and the brand summary are independent: ask both at once.
const [mapsRes, summaryRes] = await Promise.allSettled([
  bowmark.providers.google_maps.searchPlaces({ query: [company, where].filter(Boolean).join(" ") }),
  bowmark.providers.duckduckgo.getInstantAnswer({ query: company }),
]);

let locations = [];
let pageFull = false;
if (mapsRes.status === "fulfilled") {
  const list = Array.isArray(mapsRes.value) ? mapsRes.value : Array.isArray(mapsRes.value?.places) ? mapsRes.value.places : [];
  // With a domain known, a same-named place whose website is on ANOTHER site is a namesake.
  const mine = list.filter(
    (p) => p && typeof p === "object" && (onDomain(p.website) || (sameName(p.name, company) && !(domain && hostOf(p.website)))),
  );
  const seen = new Set();
  for (const p of mine) {
    const key = text(p.featureId) || text(p.placeId) || `${norm(p.name)}|${norm(p.address)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    locations.push({
      name: text(p.name),
      address: text(p.address) || null,
      phone: text(p.phone) || null,
      website: text(p.website) || null,
      hours: Array.isArray(p.hours) ? p.hours : null,
      openStatus: text(p.openStatus) || null,
      rating: num(p.rating),
      reviewCount: num(p.reviewCount),
      url: text(p.url) || null,
      categories: Array.isArray(p.categories) ? p.categories : [],
      featureId: text(p.featureId) || null,
      businessStatus: text(p.businessStatus) || null,
      closed: p.businessStatus === "closed",
    });
  }
  pageFull = list.length >= 20 && mine.length === list.length;
  const dropped = list.length - mine.length;
  if (dropped > 0 && mine.length === 0 && list.length) {
    warnings.push(`Google Maps answered ${list.length} places for "${company}", none carrying that name${domain ? ` or a ${domain} website` : ""}.`);
  }
} else {
  failed.push("google_maps");
  warnings.push(`Google Maps did not answer: ${why(mapsRes.reason)}.`);
}
const total = locations.length;
// The verdict reads every open branch found, not just the ones returned.
const openAll = locations.filter((l) => !l.closed);
const closedCount = total - openAll.length;
// Same-named places on several different websites are several businesses, not one chain.
const hosts = new Set(openAll.map((l) => hostOf(l.website)).filter(Boolean));
locations = locations.slice(0, max);
if (!total && mapsRes.status === "fulfilled") missing.push("locations");

// The brand summary counts only when its heading is this business (a namesake's summary
// would say nothing about this one).
const evidence = [];
let summaryKind = null;
// Reads one summary answer; returns true when it named this business with a verdict.
const readSummary = (a) => {
  const abstract = text(typeof a?.abstract === "object" && a.abstract ? a.abstract.text : a?.abstract);
  const heading = text(a?.heading);
  const url = text(a?.abstractUrl) || null;
  // "Subway (restaurant)" counts; "Kasama (film)" is a namesake and does not.
  const qualifier = (heading.match(/\(([^)]*)\)\s*$/) ?? [])[1] ?? "";
  const businessLike = !qualifier || BUSINESS_WORDS.test(qualifier);
  const named = Boolean(heading) && businessLike && sameName(heading.replace(/\s*\([^)]*\)\s*$/, ""), company);
  if (!abstract || !named) return false;
  const sentences = abstract.split(/(?<=[.!?])\s+/);
  // The summary's first sentence says what the thing IS: it must be a business, never a film,
  // a railway or a person that shares the name.
  const lead = sentences[0] ?? "";
  if (!/\b(restaurant|company|chain|franchise|brand|retailer|business|store|firm|corporation|llc|inc|cafe|coffeehouse|bakery|pizzeria|operator)\b/i.test(lead)) return false;
  if (/\b(film|movie|novel|album|song|band|television|tv series|railway|rail|transit|metro|singer|actor|actress|footballer|politician)\b/i.test(lead)) return false;
  const franchise = sentences.find((x) => /\bfranchis(e|ee|ees|es|ed|ing|or)\b/i.test(x));
  const chain = sentences.find((x) => /\b(chain|locations|restaurants in|stores in|outlets)\b/i.test(x));
  const hit = franchise ?? chain;
  if (!hit) return false;
  summaryKind = franchise ? "franchise" : "chain";
  evidence.push({ source: text(a.abstractSource) || "summary", text: hit.slice(0, 300), url });
  return true;
};
const BUSINESS_WORDS = /\b(restaurant|company|chain|brand|business|store|retailer|franchise|firm|bakery|cafe|coffee|pizzeria|bar)\b/i;
if (summaryRes.status === "fulfilled") {
  // A bare brand name often answers its other sense ("Subway" the railway). When it did and
  // Maps found branches, ask once more with what Maps says the business is.
  if (!readSummary(summaryRes.value) && total > 0) {
    const cats = locations.flatMap((l) => l.categories).join(" ");
    const hint = /restaurant|food|pizza|sandwich|burger|cafe|coffee|bakery|bar\b|grill|diner/i.test(cats) ? "restaurant" : /store|shop|retail/i.test(cats) ? "store" : "company";
    try {
      readSummary(await bowmark.providers.duckduckgo.getInstantAnswer({ query: `${company} ${hint}` }));
    } catch (err) {
      warnings.push(`The brand summary did not answer: ${why(err)}.`);
    }
  }
} else {
  failed.push("summary");
  warnings.push(`The brand summary did not answer: ${why(summaryRes.reason)}.`);
}

let kind = "unknown";
let confidence = "low";
if (summaryKind === "franchise") {
  kind = "franchise";
  confidence = "high";
} else if (summaryKind === "chain") {
  kind = "chain";
  confidence = "high";
} else if (openAll.length > 1 && hosts.size > 1 && !domain) {
  warnings.push(
    `${openAll.length} places named ${company} link ${hosts.size} different websites, so they may be different businesses; pass a domain to pick one.`,
  );
} else if (openAll.length > 1) {
  kind = "chain";
  confidence = openAll.length >= 3 ? "medium" : "low";
  evidence.push({ source: "google_maps", text: `${openAll.length} open places named ${company}${where ? ` around ${where}` : ""}.`, url: null });
} else if (openAll.length === 1) {
  kind = "independent";
  confidence = where ? "medium" : "low";
  evidence.push({ source: "google_maps", text: `One place named ${company}${where ? ` around ${where}` : ""}.`, url: null });
}
if (kind === "unknown") missing.push("structure");
if (closedCount) warnings.push(`${closedCount} branch(es) found are marked permanently closed by Google; the verdict leaves them out.`);

return {
  company,
  where: where || null,
  locations,
  count: total,
  more: pageFull,
  structure: { kind, confidence, evidence },
  missing,
  failed,
  warnings,
};
