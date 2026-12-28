// Recipe: resolve-business
//
// Resolves the canonical basics of one business from its own site: name, domain,
// address, phone, LinkedIn page and the social profiles the site publishes.
// `known` lets a composing recipe hand those facts forward without looking them up again.
//
// Input (the `input` global). Give at least one of company, domain or address:
//   company  string?  the business's name, e.g. "HubSpot"
//   domain   string?  its website, e.g. "hubspot.com"
//   address  string?  its street address
//   town     string?  its city, e.g. "Aurora, IL": finds the branch's phone when the site shows none
//   known    object?  a previous resolve-business result
//
// Run it through the recipe endpoint:
//   POST https://api.bowmark.ai/v1/recipes/resolve-business
//   { "company": "HubSpot", "domain": "hubspot.com" }

const text = (value) => (typeof value === "string" ? value.trim() : "");
const company = text(input.company);
const domain = text(input.domain);
const address = text(input.address);
const town = text(input.town);
const known = input.known && typeof input.known === "object" ? input.known : null;

if (known?.basics && typeof known.basics === "object") {
  const basics = known.basics;
  const missing = ["name", "domain", "phone", "address", "linkedin"].filter(
    (field) => basics[field] == null,
  );
  return {
    basics,
    missing,
    trace: [],
    warnings: Array.isArray(known.warnings) ? known.warnings : [],
  };
}

if (!company && !domain && !address) {
  throw new Error(
    'Give at least one of input.company, input.domain or input.address, e.g. { "domain": "hubspot.com" }',
  );
}

return await bowmark.business.resolve({
  ...(company ? { company } : {}),
  ...(domain ? { domain } : {}),
  ...(address ? { address } : {}),
  ...(town ? { town } : {}),
});
