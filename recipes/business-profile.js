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
//   include   string[]?  blocks to turn on: "socials", "people", "tech", "news", "reviews", "ads", "hiring", "locations". Default none.
//   reviews   object?    { complaints }: lowest-rated reviews to read per site for complaint themes
//                        (0-50, default 10; 0 keeps only the ratings)
//   people    object?    { max, roles, named }: how many people to return (1-10, default 10), which
//                        roles to keep: "decides" (owner, founder, C-level, president) or
//                        "owns-work" (director, head, manager, lead), default both; and up to 5
//                        `named` people to look up by name, each with a work email when a free
//                        source has one (a commit-proven pattern is status "pattern", unverified).
//   sources   object?    { paid: "off" | "last-resort" }. Default "off": paid lookups never run.
//   budget    object?    { usd } stop starting new blocks once this much is spent
//   known     object?    a previous business-profile or resolve-business result to reuse
//   rows      object[]?  up to 25 { company, domain, address, town } rows, one profile each
//
// Run it through the recipe endpoint:
//   POST https://api.bowmark.ai/v1/recipes/business-profile
//   { "domain": "hubspot.com", "include": ["socials", "people"] }

const text = (v) => (typeof v === "string" ? v.trim() : "");
const BLOCKS = ["socials", "people", "tech", "news", "reviews", "ads", "hiring", "locations"];
const PLANNED = [
  "filings", "pricing", "reach", "videos",
];
const include = Array.isArray(input.include) ? input.include.map((b) => text(b).toLowerCase()).filter(Boolean) : [];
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
// reviews 0.0035: Lou Malnati's with complaints read on 3 sites, run c5a8c661 vendorCostUsd $0.0038 (2026-12-22).
const COST = { identity: 0.0002, socials: 0, people: 0.01, named: 0.002, tech: 0, news: 0, reviews: 0.0035, ads: 0.001, hiring: 0, locations: 0.001 };
const namedIn = Array.isArray(input.people?.named)
  ? [...new Set(input.people.named.map(text).filter(Boolean))].slice(0, 5)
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
async function lookupNamed(person, ctx) {
  const { company, domain, githubOrg, li, people, warnings, trace } = ctx;
  let row = people.find((p) => samePerson(p.name, person));
  if (!row && li?.searchPeople && company) {
    const t0 = Date.now();
    try {
      const page = await li.searchPeople({ query: `${person} ${company}`, limit: 5 });
      trace.push({ key: `people|named:${person.toLowerCase()}|${company.toLowerCase()}`, cached: false, ms: Date.now() - t0 });
      const hit = (page.results ?? []).find((p) => p?.name && samePerson(p.name, person));
      if (hit) {
        const title = hit.headline ?? hit.title ?? null;
        row = { name: hit.name, title, linkedin: hit.url ?? null, linkedinState: "unknown", role: roleOf(title) };
      }
    } catch (e) {
      warnings.push(`People search for ${person} failed: ${String(e?.message ?? e).slice(0, 160)}`);
    }
  }
  row = { ...(row ?? { name: person, title: null, linkedin: null, linkedinState: "none", role: null }), named: true, email: null };
  if (!domain) return row;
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
      { allowPatternEmail: true, talks: false, linkedin: false, events: false, deadlineMs: 60000 },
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
  } catch (e) {
    warnings.push(`Email lookup for ${row.name} failed: ${String(e?.message ?? e).slice(0, 160)}`);
  }
  return row;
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
  return short.split(" ").length >= 2 && long.startsWith(`${short} `);
};
const revStreet = (s) => {
  const m = text(s)
    .toLowerCase()
    .match(/^\s*(\d+[a-z]?)\s+(?:(?:n|s|e|w|north|south|east|west|ne|nw|se|sw)\.?\s+)?([\p{L}\p{N}]+)/u);
  return m ? `${m[1]} ${m[2]}` : null;
};
const revNum = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
async function readReviews(name, domain, address) {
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
  const hostOf = (u) => String(u ?? "").toLowerCase().replace(/^(https?:)?\/\//, "").replace(/^www\./, "").replace(/[/?#:].*$/, "");
  const pickOne = (site, list, addrOf, siteOf) => {
    let same = list.filter((p) => revSame(p.name, name));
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
      const places = await bowmark.providers.google_maps.searchPlaces({ query: [name, address].filter(Boolean).join(" ") });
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
    if (address) {
      try {
        const found = await bowmark.providers.yelp.search({ term: name, location: address, limit: 10 });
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
              lowOf("yelp", (page?.reviews ?? []).map((r) => ({ rating: r.rating, text: r.text, url: r.url ?? biz.url })));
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
async function readAds(name, domain) {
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
    if (!chosen?.pageId) return void missing.push("meta");
    let page;
    try {
      page = await bowmark.providers.facebook.listPageAds({ pageId: chosen.pageId, status: "all", limit: 10 });
    } catch (e) {
      failed.push("meta");
      warnings.push(`meta ads: ${err1(e)}`);
      return;
    }
    const ads = page.ads ?? [];
    platforms.push({
      platform: "meta",
      advertiser: page.pageName ?? chosen.pageName ?? null,
      url: chosen.pageUrl ?? `https://www.facebook.com/ads/library/?view_all_page_id=${chosen.pageId}`,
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
  return short.split(" ").length >= 2 && long.startsWith(`${short} `);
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

async function profile(row, known) {
  const company = text(row.company);
  const domain = text(row.domain);
  const address = text(row.address);
  const town = text(row.town);
  const warnings = [];
  let spent = 0;
  const blocksRun = [];

  let resolved = known?.basics ? { basics: known.basics, missing: known.missing ?? [], trace: [], warnings: [] } : null;
  if (!resolved) {
    if (!company && !domain && !address) {
      throw new Error('Give at least one of company, domain or address, e.g. { "domain": "hubspot.com" }');
    }
    resolved = await bowmark.business.resolve({
      ...(company ? { company } : {}),
      ...(domain ? { domain } : {}),
      ...(address ? { address } : {}),
    });
    spent += COST.identity;
  }
  for (const w of resolved.warnings ?? []) warnings.push(w);
  const basics = resolved.basics;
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
    if (block === "socials") {
      out.socials = (basics.social ?? []).map((s) => ({ network: s.network, url: s.url, handle: s.handle ?? null }));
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
      const ownerish = /\b(owner|founder|co-founder|ceo|chief executive|president|managing director|director)\b/i;
      const mentionsBiz = (headline) => {
        const h = headline ?? "";
        const bits = name
          .toLowerCase()
          .replace(/[^a-z0-9& ]+/g, " ")
          .split(/\s+/)
          .filter((w) => w.length > 2 && !/^(inc|llc|ltd|co|the|and|group)$/.test(w));
        return bits.length ? bits.some((w) => h.toLowerCase().includes(w)) : name.length > 2 && h.toLowerCase().includes(name.toLowerCase());
      };

      if (li?.searchPeople) {
        try {
          const query = `${name} founder OR CEO OR president`;
          const page = await li.searchPeople({ query, limit: 8 });
          trace.push({ key: `people|search:${name.toLowerCase()}`, cached: false, ms: Date.now() - t0 });
          for (const w of page.warnings ?? []) if (!warnings.includes(w)) warnings.push(w);
          const ranked = (page.results ?? [])
            .filter((p) => p?.name && (ownerish.test(p.headline ?? "") || mentionsBiz(p.headline)))
            .slice(0, 10);
          people = ranked.map(personRow);
        } catch (e) {
          warnings.push(`Public people search failed: ${String(e?.message ?? e)}`);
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
      if (namedIn.length) {
        const domainForNamed = basics.domain ?? (domain || null);
        const ghSocial = (basics.social ?? []).find((s) => s.network === "github")?.handle;
        const companyForNamed = company || basics.name || "";
        // A guessed org is safe: an org whose commits carry no @domain address proves no format.
        const githubOrg = ghSocial || (/^[A-Za-z0-9-]{2,39}$/.test(companyForNamed.replace(/\s+/g, "")) ? companyForNamed.replace(/\s+/g, "") : "");
        const named = [];
        for (const person of namedIn) {
          named.push(
            await lookupNamed(person, { company: companyForNamed, domain: domainForNamed, githubOrg, li, people, warnings, trace }),
          );
        }
        people = [...named, ...people.filter((p) => !named.some((n) => samePerson(n.name, p.name)))];
        spent += COST.named * namedIn.length;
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
        const got = await readReviews(nameForBlock, domainForBlock, addressForBlock);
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
        const got = await readAds(nameForBlock, domainForBlock);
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
          out.tech = got.result ?? got;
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
          out.news = got.result ?? got;
          for (const w of got.warnings ?? []) warnings.push(w);
          trace.push({ key, cached: false, ms: Date.now() - t0 });
        }
        blocksRun.push(block);
      } catch (e) {
        skippedBlocks.push({ block, reason: String(e?.message ?? e).slice(0, 160) });
      }
    }
  };
  if (budgetUsd === null) await Promise.all(include.map(runBlock));
  else for (const block of include) await runBlock(block);
  const rank = (b) => include.indexOf(b);
  blocksRun.sort((a, b) => rank(a) - rank(b));

  return {
    ...out,
    included: blocksRun,
    skippedBlocks,
    missing: [...new Set(missing)],
    spent: { usd: Number(spent.toFixed(5)), estimated: true },
    paid: { mode: paid, used: false },
    trace,
    warnings,
  };
}

const planned = unknownBlocks.filter((b) => PLANNED.includes(b));
const nonsense = unknownBlocks.filter((b) => !PLANNED.includes(b));
if (nonsense.length) {
  throw new Error(`Unknown include block(s): ${nonsense.join(", ")}. Available now: ${BLOCKS.join(", ")}.`);
}
// Planned blocks are named in the result instead of failing the call.
const notYet = planned.map((block) => ({ block, reason: "not available yet" }));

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
          r.skippedBlocks.push(...notYet);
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
result.skippedBlocks.push(...notYet);
return result;
