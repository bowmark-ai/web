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
