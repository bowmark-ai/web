// Recipe: business-tech-signals
//
// What a business's own site says about how it is built and run: its platform (Shopify,
// WordPress, ...), analytics and widgets, public API docs, an integrations page, a Zapier
// link, an advertised AI feature, domain age and the first Internet Archive snapshot. It
// reads the homepage with a plain fetch and two public record lookups; no vendor is paid.
// Engineers, last release and funding come from other sources and show up in `missing`.
//
// Input (the `input` global):
//   domain  string  e.g. "hubspot.com"
//
// Run it:
//   POST https://api.bowmark.ai/v1/recipes/business-tech-signals
//   { "domain": "hubspot.com" }

const domain = typeof input.domain === "string" ? input.domain.trim() : "";
if (!domain) throw new Error("business-tech-signals needs a domain");
return await bowmark.business.techSignals({ domain });
