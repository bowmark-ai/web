// Recipe: business-filings
//
// What do public records say about a business's legal standing? Finds its registered entity (legal
// name, where it is registered, active or not, when it formed, registered agent, previous names)
// from the open company registers, and, when it is publicly traded, its latest SEC filings and
// headline reported numbers. No model call and no paid vendor.
//
// Input (the `input` global):
//   company  string?  the business's name, e.g. "HubSpot" (or known.name)
//   state    string?  a US state ("DE", "Illinois") or country code ("gb") to pick the registered
//                     entity among same-named ones; default: the address in `known`, else the
//                     best-known match
//   forms    string[]? SEC form types to list, default ["10-K","10-Q","8-K"]
//   limit    number?  filings to list, default 5, max 20
//   known    object?  a resolve-business result; its name and address fill gaps
//
// Run it:
//   POST https://api.bowmark.ai/v1/recipes/business-filings
//   { "company": "HubSpot" }
//
// What comes back:
//   entity      { legalName, jurisdiction, jurisdictionCode, companyNumber, status, active,
//               companyType, formed, registeredAddress, agent, previousNames, officersListed,
//               officers: [{ name, title }] (from the state's own filing, US states only), url }
//               or null. With a US `state`, a company too new for the open registers is read from
//               that state's filing
//   candidates  other registered entities with the same name (other states or countries), when the
//               registered one could not be told from them by `state`
//   sec         { public: true, cik, ticker, name, filings: [...], annual: { revenue,
//               netIncome, ... } } for a company listed with the SEC, else { public: false }
//   missing     "entity" when no register holds it, "formed" when the register hides the date,
//               "officers" when no state filing named them: the open registers list only how many. Not being
//               listed with the SEC is an answer (sec.public false), never a gap
//   failed      sources that did not answer; a retry may help
//   warnings

const text = (v) => (typeof v === "string" ? v.trim() : "");
const known = input && typeof input.known === "object" && input.known && !Array.isArray(input.known) ? input.known : {};
const basics = typeof known.basics === "object" && known.basics ? known.basics : known;
const pick = (...vs) => vs.map((v) => (typeof v === "object" && v ? v.value : v)).map(text).find(Boolean) ?? "";
const company = pick(input?.company, basics.name, basics.company, known.name, known.company);
if (!company) throw new Error("business-filings needs a company name");
const addrText = (a) => (typeof a === "object" && a ? [a.full, a.value, a.state, a.region].map(text).join(" ") : text(a));
const stateIn = pick(input?.state, addrText(basics.address) || addrText(known.address));
const limitIn = Number(input?.limit);
const limit = Number.isFinite(limitIn) && limitIn >= 1 ? Math.min(20, Math.floor(limitIn)) : 5;
const forms = Array.isArray(input?.forms) && input.forms.length ? input.forms.map(text).filter(Boolean).slice(0, 10) : ["10-K", "10-Q", "8-K"];

const US_STATES = {
  alabama: "al", alaska: "ak", arizona: "az", arkansas: "ar", california: "ca", colorado: "co", connecticut: "ct",
  delaware: "de", florida: "fl", georgia: "ga", hawaii: "hi", idaho: "id", illinois: "il", indiana: "in", iowa: "ia",
  kansas: "ks", kentucky: "ky", louisiana: "la", maine: "me", maryland: "md", massachusetts: "ma", michigan: "mi",
  minnesota: "mn", mississippi: "ms", missouri: "mo", montana: "mt", nebraska: "ne", nevada: "nv",
  "new hampshire": "nh", "new jersey": "nj", "new mexico": "nm", "new york": "ny", "north carolina": "nc",
  "north dakota": "nd", ohio: "oh", oklahoma: "ok", oregon: "or", pennsylvania: "pa", "rhode island": "ri",
  "south carolina": "sc", "south dakota": "sd", tennessee: "tn", texas: "tx", utah: "ut", vermont: "vt",
  virginia: "va", washington: "wa", "west virginia": "wv", wisconsin: "wi", wyoming: "wy", "district of columbia": "dc",
};
// "DE", "Delaware", "us_de", "Chicago, IL 60601" -> "us_de"; a two-letter country code stays; else "".
const jurisdictionOf = (s) => {
  const t = text(s).toLowerCase();
  if (!t) return "";
  if (/^us[_-][a-z]{2}$/.test(t)) return t.replace("-", "_");
  if (US_STATES[t]) return `us_${US_STATES[t]}`;
  // The two letters before the ZIP win: "Kansas City, MO" is Missouri, "Washington St, Boston, MA" is not Washington.
  const abbr = t.match(/,\s*([a-z]{2})(?:\s+\d{5}(?:-\d{4})?)?(?:,\s*(?:usa|us|united states))?\s*$/) ?? t.match(/^([a-z]{2})$/);
  if (abbr && Object.values(US_STATES).includes(abbr[1])) return `us_${abbr[1]}`;
  // A state spelled out: the last one named, longest first so "West Virginia" is not "Virginia".
  const names = Object.keys(US_STATES).sort((a, b) => b.length - a.length).join("|");
  const named = [...t.matchAll(new RegExp(`\\b(${names})\\b`, "g"))].pop();
  if (named) return `us_${US_STATES[named[1]]}`;
  return "";
};
const stateCode = jurisdictionOf(stateIn);
const countryIn = !stateCode && /^[a-z]{2}$/i.test(stateIn) ? stateIn.toLowerCase() : "";

// Accents folded, legal suffixes and "the" dropped, so "HUBSPOT, INC." equals "HubSpot".
const norm = (s) =>
  text(s)
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/['’`]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/(^| )(inc|incorporated|llc|ltd|limited|corp|corporation|co|company|plc|the)(?= |$)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
const sameName = (a, b) => {
  const x = norm(a);
  const y = norm(b);
  return Boolean(x && y && x === y);
};
const why = (err) => String(err?.message ?? err).split(". ")[0];

const warnings = [];
const failed = [];
const missing = ["officers"];

const [regRes, secRes] = await Promise.allSettled([
  bowmark.providers.opencorporates.findCompanies({ query: company, limit: 20 }),
  bowmark.providers.sec_edgar.findCompany({ query: company, limit: 10 }),
]);

// ── The registered entity ───────────────────────────────────────────────────────────────────
let entity = null;
let candidates = [];
if (regRes.status === "fulfilled") {
  const rows = Array.isArray(regRes.value?.companies) ? regRes.value.companies : [];
  const named = rows.filter((r) => r && sameName(r.name, company));
  const inPlace = named.filter((r) => {
    const j = text(r.jurisdictionCode).toLowerCase();
    return (stateCode && j === stateCode) || (countryIn && j === countryIn);
  });
  const active = (r) => /^active$/i.test(text(r.status));
  let chosen = null;
  if (inPlace.length) {
    chosen = inPlace.find(active) ?? inPlace[0];
  } else if (named.length === 1) {
    chosen = named[0];
  } else if (named.length > 1) {
    // Several same-named entities and nothing to pick by: the US parent (a US state register)
    // that is active is the usual answer, but say it was a guess.
    const us = named.filter((r) => /^us_/.test(text(r.jurisdictionCode)) && active(r));
    if (us.length === 1) {
      chosen = us[0];
      warnings.push(`${named.length} registered entities are named ${company}; chose the one registered in ${us[0].jurisdictionCode}. Pass state to pick another.`);
    } else {
      warnings.push(`${named.length} registered entities are named ${company} and none could be picked; pass state (e.g. "DE") to choose.`);
    }
  }
  if (stateIn && !inPlace.length && named.length) {
    warnings.push(`No entity named ${company} is registered in ${stateIn}; showing the closest match.`);
  }
  candidates = named
    .filter((r) => r !== chosen)
    .slice(0, 10)
    .map((r) => ({ name: text(r.name), jurisdictionCode: text(r.jurisdictionCode) || null, companyNumber: text(r.companyNumber) || null, status: text(r.status) || null, url: text(r.opencorporatesUrl) || null }));
  if (chosen) {
    let rec = null;
    try {
      rec = await bowmark.providers.opencorporates.getCompany({ jurisdictionCode: chosen.jurisdictionCode, companyNumber: chosen.companyNumber });
    } catch (err) {
      warnings.push(`The registry record did not answer: ${why(err)}; showing the register listing only.`);
    }
    const r = rec && typeof rec === "object" ? rec : {};
    const status = text(r.status) || text(chosen.status) || null;
    entity = {
      legalName: text(r.name) || text(chosen.name),
      jurisdiction: text(r.jurisdiction) || null,
      jurisdictionCode: text(chosen.jurisdictionCode) || null,
      companyNumber: text(chosen.companyNumber) || null,
      status,
      active: status ? /^(active|good standing|in good standing)$/i.test(status) : null,
      companyType: text(r.companyType) || null,
      formed: text(r.incorporationDate) || null,
      registeredAddress: text(r.registeredAddress) || text(chosen.legalAddress) || null,
      agent: text(r.agentName) ? { name: text(r.agentName), address: text(r.agentAddress) || null } : null,
      previousNames: Array.isArray(r.previousNames) ? r.previousNames : [],
      officersListed: typeof r.officersAvailable === "number" ? r.officersAvailable : null,
      url: text(chosen.opencorporatesUrl) || text(r.url) || null,
    };
    if (!entity.formed) missing.push("formed");
  } else {
    missing.push("entity");
  }
} else {
  failed.push("registry");
  warnings.push(`The company registers did not answer: ${why(regRes.reason)}.`);
}

// ── The state's own filing ─────────────────────────────────────────────────────────────────
// The open registers above trail by months; a state's filing is there the week a company forms, and
// names its people. Asked only when the caller's state says where to look.
const usState = /^us_[a-z]{2}$/.test(stateCode) ? stateCode.slice(3).toUpperCase() : "";
if (usState && (!entity || entity.jurisdictionCode === stateCode)) {
  const base = company.replace(/[\s,.]+$/, "");
  const tries = /\b(llc|inc|corp|corporation|company|co|ltd|lp|llp|pllc)$/i.test(base.replace(/\./g, "")) ? [base] : [`${base} LLC`, `${base} Inc`, base];
  try {
    for (const name of tries) {
      const got = await bowmark.providers.bizapedia_com.lookupEntity({ name, state: usState });
      const e = got?.found ? got.entity : null;
      if (!e || !sameName(e.name, company)) continue;
      // A same-named filing of another number is another company, so it adds no people to this one.
      if (entity && entity.companyNumber && e.fileNumber && entity.companyNumber !== e.fileNumber) break;
      const officers = (e.people ?? []).filter((x) => x.role !== "Registered Agent").map((x) => ({ name: x.name, title: x.role ?? null }));
      const status = text(e.status) || entity?.status || null;
      entity = {
        legalName: entity?.legalName || text(e.name),
        jurisdiction: entity?.jurisdiction ?? Object.keys(US_STATES).find((k) => US_STATES[k] === usState.toLowerCase())?.replace(/\b\w/g, (c) => c.toUpperCase()) ?? null,
        jurisdictionCode: stateCode,
        companyNumber: entity?.companyNumber ?? e.fileNumber ?? null,
        status,
        active: status ? /^(active|good standing|in good standing)$/i.test(status) : null,
        companyType: entity?.companyType ?? null,
        formed: entity?.formed ?? e.foundingDate ?? null,
        registeredAddress: entity?.registeredAddress ?? e.address ?? null,
        agent: entity?.agent ?? (e.registeredAgent ? { name: e.registeredAgent.name, address: e.registeredAgent.address ?? null } : null),
        previousNames: entity?.previousNames ?? [],
        officersListed: officers.length || (entity?.officersListed ?? null),
        officers,
        url: entity?.url ?? e.url ?? null,
      };
      for (const [field, value] of [["entity", true], ["formed", entity.formed], ["officers", officers.length]]) {
        if (value && missing.includes(field)) missing.splice(missing.indexOf(field), 1);
      }
      break;
    }
  } catch (err) {
    failed.push("state-filing");
    warnings.push(`The ${usState} filing lookup did not answer: ${why(err)}.`);
  }
}

// ── SEC: public, or not ─────────────────────────────────────────────────────────────────────
let sec = { public: false };
if (secRes.status === "fulfilled") {
  const rows = Array.isArray(secRes.value) ? secRes.value : [];
  const hit = rows.find((r) => sameName(r.name, company)) ?? null;
  if (hit) {
    sec = { public: true, cik: hit.cik, ticker: hit.ticker || null, name: hit.name, filings: [], annual: null };
    const [filRes, factRes] = await Promise.allSettled([
      bowmark.providers.sec_edgar.listFilings({ company: hit.cik, forms, limit }),
      bowmark.providers.sec_edgar.companyFacts({ company: hit.cik }),
    ]);
    if (filRes.status === "fulfilled") {
      sec.filings = (filRes.value?.filings ?? []).slice(0, limit).map((f) => ({
        form: f.form, filed: f.filingDate, period: f.reportDate ?? null, url: f.url,
      }));
    } else {
      failed.push("sec-filings");
      warnings.push(`SEC filings did not answer: ${why(filRes.reason)}.`);
    }
    if (factRes.status === "fulfilled") {
      const annual = {};
      for (const f of factRes.value?.facts ?? []) {
        const a = f?.latestAnnual;
        if (a) annual[f.key] = { value: a.value, unit: a.unit, fiscalYear: a.fiscalYear ?? null, periodEnd: a.periodEnd, form: a.form };
      }
      sec.annual = Object.keys(annual).length ? annual : null;
    } else {
      failed.push("sec-facts");
      warnings.push(`SEC reported numbers did not answer: ${why(factRes.reason)}.`);
    }
  }
} else {
  failed.push("sec");
  warnings.push(`SEC EDGAR did not answer: ${why(secRes.reason)}.`);
}

return { company, entity, candidates, sec, missing, failed, warnings };
