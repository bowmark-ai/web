// Recipe: business-news
//
// What the press said about a business in the last 12 months: headline, source, date and a
// kind (funding, launch, award, acquisition, hiring, other). Reads Google News' public RSS
// feed with a plain fetch; no key, no vendor paid. Headlines that do not name the business
// are dropped.
//
// Input (the `input` global):
//   name    string  e.g. "HubSpot"
//   months  number  optional, default 12, max 24
//   limit   number  optional, default 12, max 50
//
// Run it:
//   POST https://api.bowmark.ai/v1/recipes/business-news
//   { "name": "HubSpot" }

const name = typeof input.name === "string" ? input.name.trim() : "";
if (!name) throw new Error("business-news needs a name");
return await bowmark.business.news({
  name,
  ...(typeof input.domain === "string" ? { domain: input.domain } : {}),
  ...(typeof input.months === "number" ? { months: input.months } : {}),
  ...(typeof input.limit === "number" ? { limit: input.limit } : {}),
});
