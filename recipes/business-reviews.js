// Recipe: business-reviews
//
// What do customers say about a business, and what do the unhappy ones complain about? Reads
// its star rating and review count live off each review site that lists it (Google Maps,
// Yelp, Trustpilot, G2), then reads its lowest-rated reviews and groups them into complaint
// themes (service, wait, price, quality, billing, bugs...). No model call: themes are matched
// on words, and every theme carries one real review as its example, so a caller can check it.
//
// Which sites can answer depends on what you give:
//   Google Maps  company (an address or city picks the right branch)
//   Yelp         company + address (Yelp searches near a place)
//   Trustpilot   domain
//   G2           company + domain (software products)
// A site that cannot be asked, or does not list the business, is named in `skipped` or
// `missing`, never silently left out.
//
// Input (the `input` global):
//   company     string?    the business's name, e.g. "Lou Malnati's Pizzeria"
//   domain      string?    its website, e.g. "loumalnatis.com"
//   address     string?    street address or city, e.g. "439 N Wells St, Chicago, IL"
//   sites       string[]?  any of google, yelp, trustpilot, g2 (default all four)
//   complaints  number?    lowest-rated reviews to read per site for themes, default 10,
//                          0 reads ratings only, max 50
//   known       object?    a resolve-business result; its name, domain and address fill gaps
//
// Run it:
//   POST https://api.bowmark.ai/v1/recipes/business-reviews
//   { "company": "Lou Malnati's Pizzeria", "address": "439 N Wells St, Chicago, IL" }
//
// What comes back:
//   ratings      [{ site, rating, outOf, count, url, name, address }] one per site that lists it
//   overall      { rating, count } review-count-weighted across those sites
//   complaints   { read, themes: [{ theme, reviews, share, example: { site, rating, text, url } }] }
//   skipped      [{ site, reason }] sites not asked (not enough input)
//   missing      sites asked that do not list this business (or list only a namesake or
//                another branch), plus "ratings"/"complaints" when none came back
//   failed       sites asked that did not answer (see warnings); retry may help
//   warnings

const text = (v) => (typeof v === "string" ? v.trim() : "");
const known = input && typeof input.known === "object" && input.known && !Array.isArray(input.known) ? input.known : {};
const pick = (...vs) => vs.map(text).find(Boolean) ?? "";
const company = pick(input?.company, known.name, known.company);
const domain = pick(input?.domain, known.domain, known.website)
  .replace(/^(https?:)?\/\//i, "")
  .replace(/^www\./i, "")
  .replace(/[/?#].*$/, "")
  .replace(/:\d+$/, "")
  .toLowerCase();
const knownAddress = typeof known.address === "object" && known.address ? known.address.full ?? known.address.value : known.address;
const address = pick(input?.address, knownAddress);
if (!company && !domain) throw new Error("business-reviews needs a company or a domain");

const ALL = ["google", "yelp", "trustpilot", "g2"];
const rawSites = typeof input?.sites === "string" ? [input.sites] : Array.isArray(input?.sites) ? input.sites : [];
const named = rawSites.map((s) => text(s).toLowerCase()).filter(Boolean);
const asked = named.length ? named : ALL;
const unknown = asked.filter((s) => !ALL.includes(s));
if (unknown.length) throw new Error(`business-reviews sites must be among ${ALL.join(", ")}; got ${unknown.join(", ")}`);
const sites = ALL.filter((s) => asked.includes(s));
const depth = Number.isFinite(input?.complaints) ? Math.min(50, Math.max(0, Math.floor(input.complaints))) : 10;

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
// "Joe's" never takes "Joe's Crab Shack" and "Pizzeria" never takes "Lou Malnati's Pizzeria".
const sameName = (a, b) => {
  let x = norm(a);
  let y = norm(b);
  if (!x || !y) {
    x = text(a).toLowerCase();
    y = text(b).toLowerCase();
    return Boolean(x && x === y);
  }
  if (x === y) return true;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  // "Medspa" and "Med Spa" are one spelling: whole leading words are compared with the spaces out.
  const want = short.replace(/ /g, "");
  if (want === long.replace(/ /g, "")) return true;
  const words = long.split(" ");
  return short.split(" ").length >= 2 && words.some((_w, i) => words.slice(0, i + 1).join("") === want);
};
// Street number + street name (directions dropped), to pick the right branch of a chain.
const streetKey = (s) => {
  const m = text(s)
    .toLowerCase()
    .match(/^\s*(\d+[a-z]?)\s+(?:(?:n|s|e|w|north|south|east|west|ne|nw|se|sw)\.?\s+)?([\p{L}\p{N}]+)/u);
  return m ? `${m[1]} ${m[2]}` : null;
};
// Picks the asked business out of a site's results: by street when the address has one,
// else the first same-named result, flagged when it is one of several branches.
const hostOf = (u) => String(u ?? "").toLowerCase().replace(/^(https?:)?\/\//, "").replace(/^www\./, "").replace(/[/?#:].*$/, "");
const pickBranch = (site, list, addrOf, siteOf) => {
  let same = list.filter((p) => sameName(p.name, company));
  const key = streetKey(address);
  // No street given: a listing whose own website is the asked domain beats a same-named branch elsewhere.
  if (!key && domain && siteOf) {
    const mine = same.filter((p) => {
      const h = hostOf(siteOf(p));
      return h && (h === domain || h.endsWith(`.${domain}`));
    });
    if (mine.length) same = mine;
  }
  if (key) {
    const hit = same.find((p) => streetKey(addrOf(p)) === key);
    if (!hit && same.length) warnings.push(`${site} lists ${company}, but none at ${address}; left out.`);
    return hit ?? null;
  }
  if (same.length > 1 && new Set(same.map(addrOf)).size > 1) {
    warnings.push(`${site} lists ${same.length} ${company} locations; took the first (${addrOf(same[0]) ?? "no address"}). Pass a street address to pick one.`);
  }
  return same[0] ?? null;
};
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const why = (err) => String(err?.message ?? err).split(". ")[0];
const clean = (s) =>
  text(s)
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();

const ratings = [];
const low = []; // { site, rating, text, url }
const skipped = [];
const missing = []; // asked, answered, and does not list it
const failed = []; // asked, and the site did not answer
const warnings = [];
const lowOf = (site, rows) => {
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r || typeof r !== "object") continue;
    const t = clean(r.text);
    if (!t || num(r.rating) == null || r.rating > 2) continue;
    if (low.some((x) => x.text === t)) continue; // the same review posted on two sites counts once
    low.push({ site, rating: r.rating, text: t, url: typeof r.url === "string" ? r.url : null });
  }
};

// ---- Google Maps ----
if (sites.includes("google")) {
  if (!company) skipped.push({ site: "google", reason: "needs company" });
  else {
    try {
      const places = await bowmark.providers.google_maps.searchPlaces({ query: [company, address].filter(Boolean).join(" ") });
      const list = Array.isArray(places) ? places : [];
      const place = pickBranch("Google Maps", list, (p) => p.streetAddress ?? p.address ?? null, (p) => p.website);
      if (!place) {
        missing.push("google");
        if (list[0] && !list.some((p) => sameName(p.name, company))) {
          warnings.push(`Google Maps' top match was "${list[0].name}", not ${company}; left out.`);
        }
      } else {
        const row = {
          site: "google",
          rating: num(place.rating),
          outOf: 5,
          count: num(place.reviewCount),
          url: place.url ?? null,
          name: place.name,
          address: place.address ?? null,
        };
        ratings.push(row);
        if (depth && !place.featureId) warnings.push("Google Maps gave no place id, so its reviews were not read.");
        if (depth && place.featureId) {
          try {
            const page = await bowmark.providers.google_maps.listReviews({ featureId: place.featureId, sort: "lowest", limit: depth });
            if (num(page?.reviewCount) != null && (row.count == null || page.reviewCount > row.count)) row.count = page.reviewCount;
            lowOf("google", (page?.reviews ?? []).map((r) => ({ rating: r.rating, text: r.text, url: r.link })));
          } catch (err) {
            warnings.push(`Google Maps reviews could not be read: ${why(err)}.`);
          }
        }
      }
    } catch (err) {
      failed.push("google");
      warnings.push(`Google Maps search failed: ${why(err)}.`);
    }
  }
}

// ---- Yelp ----
if (sites.includes("yelp")) {
  if (!company || !address) skipped.push({ site: "yelp", reason: !company ? "needs company" : "needs address or city" });
  else {
    try {
      const found = await bowmark.providers.yelp.search({ term: company, location: address, limit: 10 });
      const biz = pickBranch("Yelp", Array.isArray(found) ? found : [], (b) => b.location?.address1 ?? null);
      if (!biz) missing.push("yelp");
      else {
        ratings.push({
          site: "yelp",
          rating: num(biz.rating),
          outOf: 5,
          count: num(biz.reviewCount),
          url: biz.url ?? null,
          name: biz.name,
          address: Array.isArray(biz.location?.displayAddress)
            ? biz.location.displayAddress.join(", ") || null
            : text(biz.location?.displayAddress) || null,
        });
        if (depth) {
          try {
            const page = await bowmark.providers.yelp.getReviews({ business: biz.alias ?? biz.url, sort: "lowest", stars: [1, 2], limit: depth });
            lowOf("yelp", (page?.reviews ?? []).map((r) => ({ rating: r.rating, text: r.text, url: r.url ?? biz.url })));
          } catch (err) {
            warnings.push(`Yelp reviews could not be read: ${why(err)}.`);
          }
        }
      }
    } catch (err) {
      failed.push("yelp");
      warnings.push(`Yelp search failed: ${why(err)}.`);
    }
  }
}

// ---- Trustpilot + G2 (one call) ----
const tp = sites.includes("trustpilot") && Boolean(domain);
const g2 = sites.includes("g2") && Boolean(domain && company);
if (sites.includes("trustpilot") && !domain) skipped.push({ site: "trustpilot", reason: "needs domain" });
if (sites.includes("g2") && !g2) skipped.push({ site: "g2", reason: !domain ? "needs domain" : "needs company" });
if (tp || g2) {
  try {
    const got = await bowmark.reviews.forCompany({
      name: company || domain.split(".")[0],
      domain,
      sources: [...(g2 ? ["g2"] : []), ...(tp ? ["trustpilot"] : [])],
      limit: Math.max(depth * 2, 1),
    });
    const t = got?.sources?.trustpilot;
    if (tp) {
      if (t && (num(t.reviewCount) ?? 0) > 0) {
        ratings.push({ site: "trustpilot", rating: num(t.stars), outOf: 5, count: num(t.reviewCount), url: t.url ?? null, name: t.name ?? null, address: null });
      } else missing.push("trustpilot");
    }
    const g = got?.sources?.g2;
    if (g2) {
      // A G2 match with no reviews is usually another product of the same name (a plugin);
      // a differently named one ("Notion Backups for Jira") is another product outright.
      // Trustpilot needs no name check: it is looked up by the domain itself.
      if (g && (num(g.reviewCount) ?? 0) > 0 && sameName(g.name, company)) {
        ratings.push({ site: "g2", rating: num(g.rating), outOf: 5, count: num(g.reviewCount), url: g.url ?? null, name: g.name ?? null, address: null });
      } else {
        missing.push("g2");
        if (g && !sameName(g.name, company)) warnings.push(`G2's closest listing is "${g.name}", not ${company}; left out.`);
        else if (g) warnings.push(`G2's "${g.name}" listing has no reviews, so it is probably not this business; left out.`);
      }
    }
    const rows = Array.isArray(got?.reviews) ? got.reviews : [];
    const counted = new Set(ratings.map((r) => r.site));
    const bySite = (s) => rows.filter((r) => r && r.source === s && counted.has(s)).slice(0, depth * 2);
    if (depth) lowOf("trustpilot", bySite("trustpilot"));
    if (depth) lowOf("g2", bySite("g2"));
    for (const w of Array.isArray(got?.warnings) ? got.warnings : []) warnings.push(w);
  } catch (err) {
    if (tp) failed.push("trustpilot");
    if (g2) failed.push("g2");
    warnings.push(`Trustpilot/G2 could not be read: ${why(err)}.`);
  }
}

// ---- Complaint themes ----
const THEMES = [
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
const themes = [];
for (const [theme, re] of THEMES) {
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

const rated = ratings.filter((r) => r.rating != null && r.count);
const total = rated.reduce((s, r) => s + r.count, 0);
if (!ratings.length && !failed.length) missing.push("ratings");
if (depth && ratings.length && !low.length) missing.push("complaints");

return {
  company: company || null,
  domain: domain || null,
  ratings,
  overall: total ? { rating: Math.round((rated.reduce((s, r) => s + r.rating * r.count, 0) / total) * 10) / 10, count: total } : null,
  complaints: { read: low.length, themes },
  skipped,
  missing: [...new Set(missing)],
  failed,
  warnings,
};
