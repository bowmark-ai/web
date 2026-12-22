// Recipe: business-pricing
//
// What does a business charge? Reads the business's own public pricing page (a plain page read,
// no login, no key, no model call) and lists each plan it can tell apart: name, headline price,
// currency, billing period and unit. Tries /pricing, then /plans and /prices, and stops at the
// first page that shows at least one price. A page that shows no price (a "contact us" page, a
// quote form, a brochure site) comes back with `plans: []` and "pricing" in `missing`, never an
// invented number.
//
// Input (the `input` global):
//   domain  string?  e.g. "hubspot.com"
//   url     string?  the exact pricing page, when you know it (skips the guesses)
//   known   object?  a resolve-business result; its domain fills a gap
//
// Run it:
//   POST https://api.bowmark.ai/v1/recipes/business-pricing
//   { "domain": "hubspot.com" }
//
// What comes back:
//   pricing   { found, url, currency, lowest, free, contactOnly }
//   plans     [{ name, price, amount, currency, period, unit, note }]  "Free" has amount 0;
//             "Custom" / "Contact sales" has amount null and note "contact sales"
//   tried     [{ url, status }]  every page asked
//   missing   ["pricing"] when no plan with a price or a contact-only tier was found
//   warnings

const text = (v) => (typeof v === "string" ? v.trim() : "");
const known = input && typeof input.known === "object" && input.known && !Array.isArray(input.known) ? input.known : {};
const bare = (s) =>
  text(s)
    .replace(/^(https?:)?\/\//i, "")
    .replace(/^www\./i, "")
    .replace(/[/?#].*$/, "")
    .replace(/:\d+$/, "")
    .toLowerCase();
const domain = bare(text(input?.domain) || text(known.domain) || text(known.website));
const givenUrl = text(input?.url);
if (!domain && !givenUrl) throw new Error("business-pricing needs a domain or a url");
const host = domain || bare(givenUrl);
if (givenUrl && !/^https?:\/\//i.test(givenUrl)) throw new Error("business-pricing url must start with http:// or https://");

const candidates = givenUrl
  ? [givenUrl]
  : ["pricing", "plans", "prices"].map((p) => `https://www.${host}/${p}`);

const SYMBOLS = { "$": "USD", "€": "EUR", "£": "GBP" };
const PRICE = /(^|[^\w])(US\$|CA\$|A\$|\$|€|£)\s?(\d{1,3}(?:,\d{3})+|\d+)(\.\d{1,2})?/;
const PERIOD = /(?:\/|\bper\b|\ba\b)\s*(mo(?:nth)?|yr|year|week|day|hour|hr)\b|\b(monthly|annually|yearly|billed (?:monthly|annually|yearly))\b/i;
const UNIT = /(?:\/|\bper\b)\s*(?:mo(?:nth)?|yr|year)?\s*(?:\/|\bper\b)?\s*(seat|user|member|agent|contact|location|employee)\b|\b(per|\/)\s*(seat|user|member|agent|contact|location|employee)\b/i;
const FREE = /^\W*(free|\$0|0)\W*(forever|plan|trial)?\W*$/i;
const CONTACT = /^\W*(custom|contact (?:us|sales)|talk to sales|get a quote|request a quote|let'?s talk)\b/i;
const strip = (s) =>
  s
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`#>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const periodOf = (s) => {
  const m = s.match(PERIOD);
  const w = (m?.[1] ?? m?.[2] ?? "").toLowerCase();
  if (!w) return null;
  if (/^mo|monthly/.test(w) || /monthly/.test(w)) return "month";
  if (/^y|annual/.test(w) || /annual|yearly/.test(w)) return "year";
  if (/^w/.test(w)) return "week";
  if (/^d/.test(w)) return "day";
  return "hour";
};

// The price as written: from the symbol to the end of its period/unit words, never into a second
// price or a button label, and never cut mid-word.
const headline = (line, m) => {
  let t = line.slice(m.index + m[1].length);
  const second = t.slice(m[0].length - m[1].length).search(PRICE);
  if (second >= 0) t = t.slice(0, m[0].length - m[1].length + second).replace(/\s+[A-Z][a-z]+$/, "");
  t = t.replace(/(\d)(per|a)\b/i, "$1 $2").replace(/\s+(Learn|Get|Talk|Buy|Start|Try|See|Contact)\b.*$/i, "").trim();
  if (t.length > 40) t = t.slice(0, 40).replace(/\s+\S*$/, "");
  return t;
};

// Walk the markdown: a heading starts a plan; the first price (or Free / Contact) within the next
// few text lines is its headline price.
function parse(md) {
  const lines = md.split("\n");
  const plans = [];
  const seen = new Set();
  for (let i = 0; i < lines.length; i++) {
    const h = lines[i].match(/^\s{0,3}#{2,4}\s+(.+?)\s*#*\s*$/);
    if (!h) continue;
    const name = strip(h[1]);
    if (!name || name.length > 60 || PRICE.test(name) && name.length < 3) continue;
    let looked = 0;
    for (let j = i + 1; j < lines.length && looked < 8; j++) {
      if (/^\s{0,3}#{1,4}\s/.test(lines[j])) break;
      const line = strip(lines[j]);
      if (!line) continue;
      looked++;
      const m = line.match(PRICE);
      let plan = null;
      if (m) {
        const sym = m[2].replace(/^(US|CA|A)/, "");
        const amount = Number(`${m[3].replace(/,/g, "")}${m[4] ?? ""}`);
        if (!Number.isFinite(amount)) continue;
        plan = {
          name,
          price: headline(line, m),
          amount,
          currency: m[2].startsWith("CA") ? "CAD" : m[2].startsWith("A$") ? "AUD" : SYMBOLS[sym] ?? null,
          period: periodOf(line),
          unit: (line.match(UNIT)?.[1] ?? line.match(UNIT)?.[3] ?? "").toLowerCase() || null,
          note: null,
        };
      } else if (FREE.test(line)) {
        plan = { name, price: "Free", amount: 0, currency: null, period: null, unit: null, note: null };
      } else if (CONTACT.test(line)) {
        plan = { name, price: line.slice(0, 40), amount: null, currency: null, period: null, unit: null, note: "contact sales" };
      }
      if (plan) {
        const key = `${plan.name}|${plan.price}`;
        if (!seen.has(key)) {
          seen.add(key);
          plans.push(plan);
        }
        break;
      }
    }
  }
  return plans;
}

const warnings = [];
const tried = [];
let found = null;
for (const url of candidates) {
  let page;
  try {
    page = await bowmark.read.page(url);
  } catch (e) {
    tried.push({ url, status: "failed" });
    warnings.push(`${url}: ${String(e?.message ?? e).slice(0, 120)}`);
    continue;
  }
  if (!page?.ok || !text(page.content)) {
    tried.push({ url, status: page?.needsLogin ? "needs-login" : "no-page" });
    continue;
  }
  const plans = parse(String(page.content));
  const priced = plans.some((p) => p.amount !== null && p.amount > 0);
  tried.push({ url, status: plans.length ? (priced ? "priced" : "no-price") : "no-plans" });
  if (priced) {
    found = { url: page.url || url, plans };
    break;
  }
  if (!found && plans.length) found = { url: page.url || url, plans };
}

const plans = found?.plans ?? [];
const priced = plans.filter((p) => p.amount !== null && p.amount > 0);
const currencies = [...new Set(priced.map((p) => p.currency).filter(Boolean))];
if (currencies.length > 1) warnings.push(`plans quote more than one currency: ${currencies.join(", ")}`);
const lowest = priced.length ? priced.reduce((a, b) => (b.amount < a.amount ? b : a)) : null;
return {
  domain: host || null,
  pricing: {
    found: plans.length > 0,
    url: found?.url ?? null,
    currency: currencies[0] ?? null,
    lowest: lowest ? { plan: lowest.name, price: lowest.price, amount: lowest.amount } : null,
    free: plans.some((p) => p.amount === 0),
    contactOnly: plans.length > 0 && !priced.length && !plans.some((p) => p.amount === 0),
  },
  plans,
  tried,
  missing: plans.length ? [] : ["pricing"],
  warnings,
};
