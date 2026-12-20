// Recipe: find-socials
//
// Lists public social accounts for a business or a person. For a business it reads
// the profiles linked on its own homepage. For a person pass profile URLs you already
// know (LinkedIn, X). Follower counts are read for Facebook, Instagram, TikTok and
// YouTube; the last-post date for Instagram. Anything a read cannot give stays null
// (never guessed); share links never become handles.
//
// Input (the `input` global):
//   company   string?   business name, e.g. "HubSpot"
//   domain    string?   business site, e.g. "hubspot.com"
//   address   string?   street address when there is no website
//   person    object?   { name, company?, linkedin?, x? } — person mode
//   known     object?   previous resolve-business basics to reuse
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
const enrichRow = async (row) => {
  if (!row.handle) return row;
  try {
    if (row.network === "facebook") {
      const r = await bowmark.providers.facebook.getPageInfo({ handle: row.handle });
      return { ...row, followers: r?.followerCount ?? null };
    }
    if (row.network === "tiktok") {
      const r = await bowmark.providers.tiktok.getProfile({ username: row.handle });
      return { ...row, followers: r?.followerCount ?? null };
    }
    if (row.network === "instagram") {
      const r = await bowmark.providers.instagram.getProfile({ username: row.handle });
      const times = (r?.latestPosts ?? []).map((p) => Date.parse(p.postedAt)).filter(Number.isFinite);
      const last = times.length ? new Date(Math.max(...times)).toISOString() : null;
      return {
        ...row,
        followers: r?.followerCount ?? null,
        lastPostAt: last,
        active: last ? Date.now() - Date.parse(last) < 90 * 864e5 : null,
      };
    }
    if (row.network === "youtube") {
      const r = await bowmark.providers.youtube.getChannel({ channel: row.url });
      return { ...row, followers: parseCount(r?.subscriberCountText) };
    }
  } catch (_e) {
    // leave the row's nulls: the read is a bonus, never a reason to fail the recipe
  }
  return row;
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

return await withReads(
  await bowmark.business.findSocials({
    ...(company ? { company } : {}),
    ...(domain ? { domain } : {}),
    ...(address ? { address } : {}),
    ...(known ? { known } : {}),
  }),
);
