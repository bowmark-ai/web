// Recipe: find-local-business-contacts
//
// Finds who owns a brand-new small local business (a restaurant, shop or salon that
// often has no website or LinkedIn page yet) and a phone for it, from public records
// first: the city's own license, inspection and permit data, then its map listing.
// Each source is chosen from where the business is (state and city), and each later
// step reads what the earlier ones found.
//
// Input (the `input` global). `company` and `address` are required:
//   company     string   the name on its sign or license, e.g. "Windy City Gyros"
//   address     string   its street address, e.g. "225 W Pershing Rd"
//   town        string?  its city, e.g. "Chicago"
//   region      string?  its state, two letters or spelled out, e.g. "IL"
//   postalCode  string?  its ZIP code
//
// Run it through the recipe endpoint:
//   POST https://api.bowmark.ai/v1/recipes/find-local-business-contacts
//   { "company": "Windy City Gyros", "address": "225 W Pershing Rd", "town": "Chicago", "region": "IL" }
//
// What comes back (any field may be null; nothing is guessed):
//   owner   { name, title, confidence, contactType, source, flags }
//   phone   { number, confidence, contactType, source, flags }
//   email   { address, confidence, contactType, source, flags }
//   others  every other person or phone the sources named, so a human can overrule the pick
//   trace   one line per source: ran, skipped or failed, and why
//
// Confidence: "high" or "medium" only when the record is tied to THIS business by both its
// name and its street address and names the person's role; otherwise "low" with a flag.
// Flags name the trap a value might be: "previous-tenant" (same address, other name),
// "same-name-elsewhere" (same name, other address), "shared-phone" (a chain's head-office line),
// "several-owners", "not-yet-issued".

const text = (v) => (typeof v === "string" ? v.trim() : "");
const company = text(input.company);
const address = text(input.address);
if (!company || !address)
  throw new Error('input.company and input.address are required, e.g. { "company": "Windy City Gyros", "address": "225 W Pershing Rd", "town": "Chicago", "region": "IL" }');
const town = text(input.town).toLowerCase();
const STATES = { illinois: "IL", "new york": "NY", california: "CA", washington: "WA", texas: "TX", florida: "FL" };
const regionRaw = text(input.region);
const state = (STATES[regionRaw.toLowerCase()] ?? regionRaw).toUpperCase();

const trace = [];
const step = (source, status, why) => trace.push({ source, status, why });

// ---- matching helpers -------------------------------------------------------------------
const STOP = new Set(["inc", "llc", "corp", "corporation", "co", "company", "ltd", "the", "and", "of", "restaurant", "dba"]);
const fold = (s) =>
  String(s ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['\u2019]/g, "");
const words = (s) =>
  fold(s)
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9 ]+/g, " ")
    .split(/\s+/)
    .filter((w) => w && !STOP.has(w));
// Same business name: every word of the shorter name appears in the longer one, AND the
// shorter one carries most of the longer ("Taqueria" is not "Taqueria El Sol").
const sameName = (a, b) => {
  const x = [...new Set(words(a))], y = [...new Set(words(b))];
  if (!x.length || !y.length) return false;
  const [s, l] = x.length <= y.length ? [x, y] : [y, x];
  const longer = new Set(l);
  return s.every((w) => longer.has(w)) && (s.length === l.length || (s.length >= 2 && s.length / l.length >= 0.6));
};
// Same street address: house number (first of a range) and first street word, ignoring direction.
const DIR = new Set(["n", "s", "e", "w", "north", "south", "east", "west"]);
// A unit, suite or building number before the street is dropped; a direction is kept, and two
// addresses differ when both name a direction and they disagree (100 E Randolph != 100 W Randolph).
const PREFIX = new Set(["avenue", "ave", "st", "saint", "mount", "mt", "fort", "ft"]);
const addrParts = (a) => {
  const t = fold(a).replace(/[.,#]/g, " ").replace(/\b(suite|ste|unit|apt|bldg|building|fl|floor|rm|room)\s+\S+/g, " ").split(/\s+/).filter(Boolean);
  const i = t.findIndex((x) => /^\d+/.test(x));
  if (i < 0) return null;
  const range = t[i].match(/^(\d+)(?:-(\d+))?/);
  const lo = parseInt(range[1], 10), hi = range[2] ? parseInt(range[2], 10) : lo;
  const rest = t.slice(i + 1);
  const dir = DIR.has(rest[0]) ? rest[0][0] : "";
  const r = dir ? rest.slice(1) : rest;
  let street = (r[0] ?? "").replace(/^(\d+)(st|nd|rd|th)$/, "$1");
  if (PREFIX.has(street) && r[1]) street = `${street} ${r[1]}`;
  return { lo, hi: hi >= lo ? hi : lo, dir, street };
};
const addrKey = (a) => { const p = addrParts(a); return p ? `${p.lo}|${p.street}` : ""; };
const sameAddress = (a, b) => {
  const x = addrParts(a), y = addrParts(b);
  if (!x || !y || !x.street || x.street !== y.street) return false;
  if (x.dir && y.dir && x.dir !== y.dir) return false;
  return x.lo <= y.hi && y.lo <= x.hi;
};
const phoneDigits = (s) => String(s ?? "").replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
const validPhone = (s) => /^[2-9]\d{2}[2-9]\d{6}$/.test(phoneDigits(s));
const sql = (s) => String(s).replace(/'/g, "''");
const parts = addrParts(address);
const houseNumber = parts ? String(parts.lo) : "";
const streetWord = (parts?.street.split(" ").pop() ?? "").toUpperCase();
const zip = text(input.postalCode).slice(0, 5);

let owner = null, phone = null;
const email = null;
const others = [];
const pickPhone = (p) => {
  if (!phone || (p.confidence === "high" && phone.confidence !== "high")) {
    if (phone) others.push({ kind: "phone", ...phone });
    phone = p;
  } else others.push({ kind: "phone", ...p });
};

// ---- Chicago: inspections -> license -> the city's own list of business owners ---------
const isChicago = state === "IL" && (town === "chicago" || (!town && /^606/.test(zip)));
if (isChicago && houseNumber) {
  // The city portal answers 503 now and then under load; ask again up to twice.
  const C = {
    queryDataset: async (args) => {
      for (let i = 0; ; i++) {
        try {
          return await bowmark.providers.data_cityofchicago.queryDataset(args);
        } catch (e) {
          if (i >= 2 || !/\b(5\d\d|timed? ?out)\b/i.test(String(e?.message ?? e))) throw e;
        }
      }
    },
  };
  try {
    const ins = await C.queryDataset({
      datasetId: "4ijn-s7e5",
      select: "license_, dba_name, aka_name, address, inspection_date",
      where: `upper(address) like '${sql(houseNumber)}%${sql(streetWord)}%'`,
      order: "inspection_date DESC",
      limit: 20,
    });
    const atAddress = ins.rows.filter((r) => sameAddress(r.address, address));
    const mine = atAddress.filter((r) => sameName(r.dba_name, company) || sameName(r.aka_name, company));
    const before = atAddress.filter((r) => !mine.includes(r)).map((r) => r.dba_name);
    if (!mine.length) step("chicago-inspections", "no-match", `${atAddress.length} inspections at the address, none under this name`);
    else {
      // The NEWEST inspection under this name carries the current license; an older license under
      // the same name may be a previous owner's (a sale that kept the name).
      const current = mine[0].license_;
      const licenses = /^\d+$/.test(current ?? "") && current !== "0" ? [current] : [];
      step("chicago-inspections", "ok", `license ${licenses.join(", ") || "none"}; earlier names at this address: ${[...new Set(before)].slice(0, 3).join(", ") || "none"}`);
      if (licenses.length) {
        const lic = await C.queryDataset({
          datasetId: "r5kz-chrr",
          select: "account_number, legal_name, doing_business_as_name, address, license_start_date",
          where: `license_number = ${licenses[0]}`,
          order: "license_start_date DESC",
          limit: 5,
        });
        const row = lic.rows.find((r) => sameAddress(r.address, address));
        if (!row) step("chicago-licenses", "not-yet-issued", "the license is not in the city's issued-license list yet (new openings lag days to weeks)");
        else {
          step("chicago-licenses", "ok", `legal name ${row.legal_name}`);
          const own = await C.queryDataset({ datasetId: "ezma-pppn", filters: { account_number: row.account_number }, limit: 20 });
          const RANK = ["SOLE PROPRIETOR", "OWNER", "MANAGING MEMBER", "MEMBER", "PRESIDENT", "CEO", "MANAGER", "PARTNER", "DIRECTOR", "SECRETARY", "TREASURER", "VICE PRESIDENT"];
          const rank = (t) => { const i = RANK.findIndex((x) => String(t ?? "").toUpperCase().includes(x)); return i < 0 ? 99 : i; };
          const ENTITY = /\b(llc|inc|corp|corporation|company|co|ltd|lp|llp|trust|holdings)\b/i;
          const seen = new Set();
          const people = own.rows
            .map((r) => ({ name: [r.owner_first_name, r.owner_middle_initial, r.owner_last_name].filter(Boolean).join(" ").replace(/\s+/g, " ").trim(), title: r.owner_title ?? "" }))
            .filter((p) => p.name && !/agent/i.test(p.title) && !ENTITY.test(p.name))
            .filter((p) => !seen.has(p.name.toUpperCase()) && seen.add(p.name.toUpperCase()))
            .sort((a, b) => rank(a.title) - rank(b.title));
          step("chicago-owners", people.length ? "ok" : "empty", `${people.length} people on the license account`);
          if (people.length) {
            const [top, ...rest] = people;
            owner = {
              name: top.name,
              title: top.title,
              confidence: rank(top.title) < 99 ? "high" : "low",
              contactType: "personal",
              source: `City of Chicago business owners, license account ${row.account_number} (${row.legal_name})`,
              flags: [...(rest.length ? ["several-owners"] : []), ...(rank(top.title) < 99 ? [] : ["role-unclear"])],
            };
            for (const p of rest) others.push({ kind: "owner", ...p, source: owner.source });
          }
        }
      }
    }
  } catch (e) {
    step("chicago-open-data", "failed", String(e?.message ?? e).slice(0, 160));
  }
} else step("chicago-open-data", "skipped", isChicago ? "no house number in the address" : "not in Chicago");

// ---- New York City: the restaurant permit record carries the phone the owner gave -------
const BOROUGHS = { "new york": "", "new york city": "", nyc: "", manhattan: "Manhattan", brooklyn: "Brooklyn", queens: "Queens", bronx: "Bronx", "the bronx": "Bronx", "staten island": "Staten Island" };
const isNyc = state === "NY" && town in BOROUGHS;
if (isNyc && houseNumber) {
  try {
    const num = address.match(/\d[\d-]*/)?.[0] ?? "";
    const where = [`building='${sql(num)}'`, `upper(street) like '%${sql(streetWord)}%'`];
    if (/^\d{5}$/.test(zip)) where.push(`zipcode='${zip}'`);
    if (BOROUGHS[town]) where.push(`boro='${BOROUGHS[town]}'`);
    const url = `https://data.cityofnewyork.us/resource/43nn-pn8j.json?$select=camis,dba,building,street,phone,inspection_date&$where=${encodeURIComponent(where.join(" AND "))}&$limit=200`;
    const page = await bowmark.read.page(url);
    const body = String(page?.content ?? "").replace(/^```\w*\n?|```\s*$/g, "");
    const rows = JSON.parse(body.slice(body.indexOf("["), body.lastIndexOf("]") + 1) || "[]");
    const atAddress = rows.filter((r) => sameAddress(`${r.building} ${r.street}`, address));
    const mine = atAddress.filter((r) => sameName(r.dba, company)).sort((a, b) => String(b.inspection_date).localeCompare(String(a.inspection_date)))[0];
    if (!mine) step("nyc-restaurant-permits", "no-match", `${atAddress.length} records at the address, none under this name`);
    else if (!validPhone(mine.phone)) step("nyc-restaurant-permits", "ok", "matched, but its phone is blank or malformed");
    else {
      // A chain files one head-office line on every location's permit: a phone seen at 3 or more
      // different street addresses is a shared line, not this storefront's.
      let shared = false;
      try {
        const u = `https://data.cityofnewyork.us/resource/43nn-pn8j.json?$select=building,street&$where=${encodeURIComponent(`phone='${phoneDigits(mine.phone)}'`)}&$group=building,street&$limit=10`;
        const pg = await bowmark.read.page(u);
        const b = String(pg?.content ?? "").replace(/^```\w*\n?|```\s*$/g, "");
        const same = JSON.parse(b.slice(b.indexOf("["), b.lastIndexOf("]") + 1) || "[]");
        shared = new Set(same.map((r) => addrKey(`${r.building} ${r.street}`))).size >= 3;
      } catch {}
      step("nyc-restaurant-permits", "ok", `permit ${mine.camis}${shared ? "; its phone is on permits at 3 or more addresses (a chain's shared line)" : ""}`);
      pickPhone({ number: phoneDigits(mine.phone), confidence: shared ? "low" : "high", contactType: "business", source: `NYC restaurant permit ${mine.camis}`, flags: shared ? ["shared-phone"] : [] });
    }
  } catch (e) {
    step("nyc-restaurant-permits", "failed", String(e?.message ?? e).slice(0, 160));
  }
} else step("nyc-restaurant-permits", "skipped", isNyc ? "no house number in the address" : "not in New York City");

// ---- Every city: its map listing, only when the listing sits at the same address ---------
try {
  const hits = await bowmark.providers.google_maps.searchPlaces({ query: `${company} ${address} ${input.town ?? ""} ${state}`.trim() });
  if (!Array.isArray(hits)) throw new Error("map search returned no list");
  const list = hits.slice(0, 5);
  // A listing in another state or ZIP is another place, even when the street name and number match.
  const inPlace = (a) => {
    const m = String(a ?? "").match(/,\s*([A-Z]{2})\s+(\d{5})/);
    if (!m) return true;
    if (state.length === 2 && m[1] !== state) return false;
    return !zip || m[2].slice(0, 3) === zip.slice(0, 3);
  };
  const here = list.filter((p) => sameAddress(p.address, address) && inPlace(p.address));
  const mine = here.find((p) => sameName(p.name, company));
  if (mine && validPhone(mine.phone)) {
    step("map-listing", "ok", `listing "${mine.name}"`);
    pickPhone({ number: phoneDigits(mine.phone), confidence: "medium", contactType: "business", source: `Map listing "${mine.name}" at ${mine.address}`, flags: [] });
  } else if (here.length) {
    const p = here[0];
    step("map-listing", "other-name", `the listing at this address is "${p.name}", not this business`);
    if (validPhone(p.phone)) others.push({ kind: "phone", number: phoneDigits(p.phone), confidence: "low", contactType: "business", source: `Map listing "${p.name}"`, flags: ["previous-tenant"] });
  } else {
    step("map-listing", "no-match", `${list.length} listings, none at this address`);
    for (const p of list.filter((x) => sameName(x.name, company) && validPhone(x.phone)).slice(0, 2))
      others.push({ kind: "phone", number: phoneDigits(p.phone), confidence: "low", contactType: "business", source: `Map listing "${p.name}" at ${p.address}`, flags: ["same-name-elsewhere"] });
  }
} catch (e) {
  step("map-listing", "failed", String(e?.message ?? e).slice(0, 160));
}

// ---- Illinois: the Secretary of State register, for a business the city has no owner for yet ----
// A new LLC lists its managers, a new corporation often only its registered agent (usually the
// owner). "medium" needs the filing to match THIS business by name AND street address (the
// principal office or the agent's address); a same-name filing elsewhere stays "low".
if (!owner && state === "IL") {
  try {
    const search = await bowmark.providers.ilsos_gov.searchEntities({ name: company.replace(/[.,]/g, "").slice(0, 30).trim(), details: 3 });
    const filings = (search.details ?? []).filter((e) => sameName(e.name, company) || (e.assumedNames ?? []).some((a) => sameName(a.name, company)));
    if (!filings.length) step("illinois-sos", "no-match", `${search.entities.length} entities named like it, none read as this business`);
    else {
      const addrHit = (e) => [e.principalAddress, e.agent?.address].some((a) => a && sameAddress(a, address));
      const rankE = (e) => (addrHit(e) ? 0 : 2) + (/^ACTIVE/i.test(e.status) ? 0 : 1);
      const best = [...filings].sort((a, b) => rankE(a) - rankE(b))[0];
      const people = [
        ...best.managers.map((m) => ({ name: m.name, title: "Manager" })),
        ...best.officers.map((o) => ({ name: o.name, title: o.title ?? "Officer" })),
        ...(best.agent ? [{ name: best.agent.name, title: "Registered agent" }] : []),
      ].filter((p) => p.name && !/\b(llc|inc|corp|corporation|company|ltd|lp|llp|trust|holdings|registered agent|service)\b/i.test(p.name));
      const seen = new Set();
      const uniq = people.filter((p) => !seen.has(p.name.toUpperCase()) && seen.add(p.name.toUpperCase()));
      step("illinois-sos", uniq.length ? "ok" : "empty", `file ${best.fileNumber} (${best.status}); address ${addrHit(best) ? "matches" : "does not match"}; ${uniq.length} people`);
      if (uniq.length) {
        const [top, ...rest] = uniq;
        const anchored = addrHit(best) && /^ACTIVE/i.test(best.status);
        owner = {
          name: top.name,
          title: top.title,
          confidence: anchored && top.title !== "Registered agent" ? "medium" : "low",
          contactType: "personal",
          source: `Illinois Secretary of State, file ${best.fileNumber} (${best.name})`,
          flags: [...(addrHit(best) ? [] : ["same-name-elsewhere"]), ...(top.title === "Registered agent" ? ["role-unclear"] : []), ...(rest.length ? ["several-owners"] : [])],
        };
        for (const p of rest) others.push({ kind: "owner", ...p, source: owner.source });
      }
    }
  } catch (e) {
    step("illinois-sos", "failed", String(e?.message ?? e).slice(0, 160));
  }
} else if (state === "IL") step("illinois-sos", "skipped", "the city records already named an owner");
// ---- New York: the Department of State's corporation and LLC filings (open data) ----
// The filing names a "service of process" contact, NOT an owner: for a small new business it is usually
// the person who filed, but it can be a lawyer, an accountant or a registered-agent company. So it is
// "low" unless the filing's address is this business's street address, then "medium"; and always
// flagged "service-of-process-contact". Only a person's name is kept (no entity or agent-company names).
if (!owner && state === "NY") {
  try {
    const stem = company.replace(/[.,'"]/g, "").toUpperCase().slice(0, 30).trim();
    const res = await bowmark.providers.data_ny_gov.queryDataset({
      datasetId: "n9v6-gdp6",
      where: `upper(current_entity_name) like '${stem.replace(/'/g, "''")}%'`,
      order: "initial_dos_filing_date DESC",
      limit: 10,
    });
    const filings = (res.rows ?? []).filter((r) => sameName(r.current_entity_name ?? "", company));
    if (!filings.length) step("new-york-dos", "no-match", `${(res.rows ?? []).length} entities named like it, none read as this business`);
    else {
      const addrOf = (r) => [r.dos_process_address_1, r.dos_process_city, r.dos_process_state].filter(Boolean).join(", ");
      const addrHit = (r) => !!r.dos_process_address_1 && sameAddress(addrOf(r), address);
      const isPerson = (n) => !!n && !/\b(llc|inc|corp|corporation|company|co|ltd|lp|llp|trust|holdings|agents?|registered|service|c\/o|united states|attn)\b/i.test(n) && !sameName(n, company);
      const best = [...filings].sort((a, b) => (addrHit(a) ? 0 : 1) - (addrHit(b) ? 0 : 1))[0];
      const filedMs = Date.parse(best.initial_dos_filing_date ?? "");
      const recent = Number.isFinite(filedMs) && Date.now() - filedMs < 400 * 864e5;
      if (!recent && !addrHit(best)) step("new-york-dos", "stale", `DOS ${best.dos_id} was filed ${String(best.initial_dos_filing_date ?? "").slice(0, 10)}, long before this opening, at another address: probably a different business with a similar name`);
      else if (!isPerson(best.dos_process_name)) step("new-york-dos", "empty", `DOS ${best.dos_id}: the service contact is an entity or agent company, not a person`);
      else {
        step("new-york-dos", "ok", `DOS ${best.dos_id} filed ${String(best.initial_dos_filing_date ?? "").slice(0, 10)}; service address ${addrHit(best) ? "matches" : "does not match"}`);
        owner = {
          name: best.dos_process_name.trim(),
          title: "Service-of-process contact",
          confidence: addrHit(best) && filings.length === 1 ? "medium" : "low",
          contactType: "personal",
          source: `New York Department of State, DOS ID ${best.dos_id} (${best.current_entity_name})`,
          flags: ["service-of-process-contact", ...(addrHit(best) ? [] : ["address-not-this-business"]), ...(filings.length > 1 ? ["several-filings-same-name"] : [])],
        };
      }
    }
  } catch (e) {
    step("new-york-dos", "failed", String(e?.message ?? e).slice(0, 160));
  }
} else if (state === "NY") step("new-york-dos", "skipped", "the city records already named an owner");
if (!owner && state !== "IL" && state !== "NY") step("state-registry", "skipped", `no registry route for ${state || "this state"} yet`);

return { company, address, state, owner, phone, email, others, trace };
