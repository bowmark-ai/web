// Recipe: find-socials
//
// Lists public social accounts for a business or a person. For a business it reads
// the profiles linked on its own homepage. For a person pass profile URLs you already
// know (LinkedIn, X). Follower counts and last-post dates are null until a platform
// read is wired; share links never become handles.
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

if (person?.name) {
  return await bowmark.business.findSocials({ person });
}

const company = text(input.company);
const domain = text(input.domain);
const address = text(input.address);
if (!company && !domain && !address && !known?.basics) {
  throw new Error(
    'Give a business (company, domain or address), a person.name, or known.basics, e.g. { "domain": "hubspot.com" }',
  );
}

return await bowmark.business.findSocials({
  ...(company ? { company } : {}),
  ...(domain ? { domain } : {}),
  ...(address ? { address } : {}),
  ...(known ? { known } : {}),
});