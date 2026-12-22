// Recipe: business-ads
//
// Is a business advertising, where, and since when? Reads Google's Ads Transparency Center
// (ads pointing at its website) and Meta's public Ad Library (ads run by its Facebook Page),
// logged out. No key, no model call. Each platform answers on its own: one that cannot be asked
// or finds nothing is named in `skipped` / `missing`, never silently left out.
//
// What each platform needs:
//   google  domain (ads are matched on the site they point at, so a namesake cannot match)
//   meta    company (the Page is chosen by name, and confirmed by a domain on its ad links when
//           you give one; a Page that only looks like the name is dropped)
//
// Input (the `input` global):
//   company    string?    e.g. "HubSpot"
//   domain     string?    e.g. "hubspot.com"
//   platforms  string[]?  any of google, meta (default both)
//   samples    number?    ads shown per platform, default 3, 0 for counts only, max 10
//   known      object?    a resolve-business result; its name and domain fill gaps
//
// Run it:
//   POST https://api.bowmark.ai/v1/recipes/business-ads
//   { "company": "HubSpot", "domain": "hubspot.com" }
//
// What comes back:
//   advertising  { running, since, lastSeen, platforms }  running = any ad live now;
//                since = the earliest start date seen (a lower bound, see sinceIsSampled)
//   platforms    [{ platform, advertiser, url, adCount, activeAds, since, sinceIsSampled,
//                   lastSeen, samples: [{ url, format, text, firstShown, lastShown, active }] }]
//   skipped      [{ platform, reason }] not asked (not enough input)
//   missing      platforms asked that list no ads for this business
//   failed       platforms that did not answer (retry may help)
//   warnings

const text = (v) => (typeof v === "string" ? v.trim() : "");
const known = input && typeof input.known === "object" && input.known && !Array.isArray(input.known) ? input.known : {};
const pick = (...vs) => vs.map(text).find(Boolean) ?? "";
const company = pick(input?.company, input?.name, known.name, known.company);
const bare = (s) =>
  text(s)
    .replace(/^(https?:)?\/\//i, "")
    .replace(/^www\./i, "")
    .replace(/[/?#].*$/, "")
    .replace(/:\d+$/, "")
    .toLowerCase();
const domain = bare(pick(input?.domain, known.domain, known.website));
if (!company && !domain) throw new Error("business-ads needs a company or a domain");

const ALL = ["google", "meta"];
const rawPlatforms = typeof input?.platforms === "string" ? [input.platforms] : Array.isArray(input?.platforms) ? input.platforms : [];
const named = rawPlatforms.map((s) => text(s).toLowerCase()).filter(Boolean);
const asked = named.length ? named : ALL;
const bad = asked.filter((p) => !ALL.includes(p));
if (bad.length) throw new Error(`business-ads platforms must be among ${ALL.join(", ")}; got ${bad.join(", ")}`);
const wanted = ALL.filter((p) => asked.includes(p));
const samplesN = Number.isFinite(input?.samples) ? Math.min(10, Math.max(0, Math.floor(input.samples))) : 3;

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
const sameName = (a, b) => {
  const x = norm(a);
  const y = norm(b);
  return !!x && !!y && x === y;
};
const hostOf = (u) => {
  try {
    return new URL(u).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return "";
  }
};
const onDomain = (host, d) => !!host && !!d && (host === d || host.endsWith(`.${d}`));
const iso = (d) => {
  const t = typeof d === "string" ? Date.parse(d) : Number.NaN;
  return Number.isNaN(t) ? null : new Date(t).toISOString().slice(0, 10);
};
const minDate = (xs) => xs.filter(Boolean).sort()[0] ?? null;
const maxDate = (xs) => xs.filter(Boolean).sort().slice(-1)[0] ?? null;

const warnings = [];
const skipped = [];
const missing = [];
const failed = [];
const platforms = [];

async function google() {
  if (!domain) return void skipped.push({ platform: "google", reason: "needs a domain: Google ads are matched on the site they point at" });
  let r;
  try {
    r = await bowmark.providers.google_ads_transparency.getAds({ domain, limit: 20 });
  } catch (e) {
    failed.push("google");
    warnings.push(`google: ${String(e?.message ?? e).slice(0, 160)}`);
    return;
  }
  // Keep only ads that really point at this site.
  const ads = (r.ads ?? []).filter((a) => !a.domain || onDomain(String(a.domain).toLowerCase(), domain));
  if (!ads.length) return void missing.push("google");
  const names = [...new Set(ads.map((a) => a.advertiserName).filter(Boolean))];
  const est = r.totalEstimate;
  platforms.push({
    platform: "google",
    advertiser: names[0] ?? null,
    ...(names.length > 1 ? { otherAdvertisers: names.slice(1, 5) } : {}),
    url: `https://adstransparency.google.com/?domain=${encodeURIComponent(domain)}`,
    adCount: est ? { min: est.min, max: est.max } : { min: ads.length, max: ads.length },
    // Google lists most-recent-first and shows no active flag: "live" = shown in the last 7 days.
    activeAds: null,
    since: minDate(ads.map((a) => iso(a.firstShown))),
    sinceIsSampled: !!r.coverage?.partial,
    lastSeen: maxDate(ads.map((a) => iso(a.lastShown))),
    samples: ads.slice(0, samplesN).map((a) => ({
      url: a.url,
      format: a.format ?? null,
      text: null,
      firstShown: iso(a.firstShown),
      lastShown: iso(a.lastShown),
      active: a.lastShown ? Date.now() - Date.parse(a.lastShown) < 7 * 86_400_000 : null,
    })),
  });
}

async function meta() {
  if (!company) return void skipped.push({ platform: "meta", reason: "needs a company name: the Facebook Page is chosen by name" });
  let found;
  try {
    found = await bowmark.providers.facebook.searchAdLibrary({ query: company, limit: 30 });
  } catch (e) {
    failed.push("meta");
    warnings.push(`meta: ${String(e?.message ?? e).slice(0, 160)}`);
    return;
  }
  // A Page whose name equals the company's; with a domain, one of its ads must link there too.
  const mine = (found.ads ?? []).filter((a) => sameName(a.pageName, company));
  const sure = domain ? mine.filter((a) => onDomain(hostOf(a.linkUrl ?? ""), domain) || onDomain(String(a.caption ?? "").toLowerCase(), domain)) : mine;
  const chosen = sure[0] ?? (domain ? undefined : mine[0]);
  if (!chosen?.pageId) {
    if (mine.length && domain) warnings.push("meta: a Page named like this business runs ads, but none link to its domain, so it was not taken as the same business");
    return void missing.push("meta");
  }
  let page;
  try {
    page = await bowmark.providers.facebook.listPageAds({ pageId: chosen.pageId, status: "all", limit: Math.max(samplesN, 10) });
  } catch (e) {
    failed.push("meta");
    warnings.push(`meta: ${String(e?.message ?? e).slice(0, 160)}`);
    return;
  }
  const ads = page.ads ?? [];
  platforms.push({
    platform: "meta",
    advertiser: page.pageName ?? chosen.pageName ?? null,
    url: chosen.pageUrl ?? `https://www.facebook.com/ads/library/?view_all_page_id=${chosen.pageId}`,
    adCount: page.totalAds ?? null,
    activeAds: page.activeAds ?? null,
    since: minDate(ads.map((a) => iso(a.startDate))),
    sinceIsSampled: !!page.coverage?.partial || (page.totalAds ?? 0) > ads.length,
    lastSeen: ads.some((a) => a.isActive) ? iso(new Date().toISOString()) : maxDate(ads.map((a) => iso(a.endDate ?? a.startDate))),
    samples: ads.slice(0, samplesN).map((a) => ({
      url: a.adUrl ?? null,
      format: a.mediaType ?? null,
      text: text(a.headline || a.body).slice(0, 200) || null,
      firstShown: iso(a.startDate),
      lastShown: a.isActive ? null : iso(a.endDate),
      active: !!a.isActive,
    })),
  });
}

await Promise.all(wanted.map((p) => (p === "google" ? google() : meta())));
platforms.sort((a, b) => ALL.indexOf(a.platform) - ALL.indexOf(b.platform));

const running = platforms.some((p) => (p.activeAds ?? 0) > 0 || p.samples.some((s) => s.active));
return {
  company: company || null,
  domain: domain || null,
  advertising: {
    running: platforms.length ? running : null,
    since: minDate(platforms.map((p) => p.since)),
    lastSeen: maxDate(platforms.map((p) => p.lastSeen)),
    platforms: platforms.map((p) => p.platform),
  },
  platforms,
  skipped,
  missing: [...missing, ...(platforms.length ? [] : ["ads"])].filter((v, i, a) => a.indexOf(v) === i),
  failed,
  warnings,
};
