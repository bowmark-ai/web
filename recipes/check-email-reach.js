// Recipe: check-email-reach
//
// Says whether mail to an address can plausibly arrive: who runs the domain's mail
// (Google, Microsoft, ...), whether the address is generic (info@), named, or on a
// personal provider. It asks DNS only: no mailbox is probed and no paid verifier is
// called, so `acceptAll` is always "unknown" and `status: deliverable-likely` means
// "the domain has a mail host", not "this mailbox exists".
//
// Input (the `input` global). Give an email or a domain:
//   email   string?  e.g. "dharmesh@hubspot.com"
//   domain  string?  e.g. "hubspot.com"
//
// Run it:
//   POST https://api.bowmark.ai/v1/recipes/check-email-reach
//   { "email": "dharmesh@hubspot.com" }

const text = (v) => (typeof v === "string" ? v.trim() : "");
const email = text(input.email);
const domain = text(input.domain);
if (!email && !domain) throw new Error("check-email-reach needs an email or a domain");
return await bowmark.business.checkEmailReach({ ...(email ? { email } : {}), ...(domain ? { domain } : {}) });
