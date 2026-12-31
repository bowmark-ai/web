// Recipe: find-local-business-contacts
//
// Finds who owns a brand-new small local business (a restaurant, shop or salon that
// often has no website or LinkedIn page yet) and a phone for it, from public records
// first: the city's own license, inspection and permit data (in Florida, the state's restaurant
// plan reviews and licenses), the company's state filing
// (every state), then its map listing.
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
//   phone   { number, confidence, contactType, source, flags, revalidation }
//           revalidation { lineType, publishedByBusiness, activity, reassignment }: offline checks only;
//           activity and reassignment read "not-checked" (they need a paid lookup this recipe never makes)
//   email   { address, confidence, contactType, source, flags }
//   entityEdges  DBA/trade-name -> legal-name links, including stale or ambiguous aliases
//           "named-by-web-page": no register names an owner, a news story, profile or its own site does
//   others  every other person or phone the sources named, so a human can overrule the pick
//   trace   one line per source: ran, skipped or failed, and why
//
// Confidence: "high" or "medium" only when the record is tied to THIS business, by its name and
// street address, or by the full legal name a record at the address gives, and names the person;
// otherwise "low" with a flag. Three flags say a "medium" owner was tied another way than by address:
// "filing-address-elsewhere" (the company's filing sits at another address, often the owner's home),
// "matched-by-name-only" (the only company of exactly this name, new and in this town) and
// "only-registration-at-address" (the address's one open city registration, and new).
// Flags name the trap a value might be: "previous-tenant" (same address, other name),
// "same-name-elsewhere" (same name, other address), "shared-phone" (a chain's head-office line),
// "state-contact-number" (the contact number on a state license; a map listing's number wins), "out-of-state-number", "permit-filer-phone" (one number on permits for unrelated businesses), "several-businesses" (a person who
// holds licenses for three or more), "many-locations" (a chain's
// officer), "files-for-many" (a lawyer, accountant or filing clerk), "several-owners", "not-yet-issued", "franchisor-entity" (the brand's own company, not this storefront's operator).
// "listing-other-food-word" (the listing at this address leads with the same name but sells under another food word).
// "stockholder-not-manager" (a shareholder on a California alcohol license, a lead, not the person who runs it).

const text = (v) => (typeof v === "string" ? v.trim() : "");
const company = text(input.company);
const address = text(input.address);
if (!company || !address)
  throw new Error('input.company and input.address are required, e.g. { "company": "Windy City Gyros", "address": "225 W Pershing Rd", "town": "Chicago", "region": "IL" }');
const givenTown = ((t) => (t === "la" ? "los angeles" : t))(text(input.town).toLowerCase().replace(/,.*$/, "").trim());
const STATES = { alabama: "AL", alaska: "AK", arizona: "AZ", arkansas: "AR", california: "CA", colorado: "CO", connecticut: "CT", delaware: "DE", "district of columbia": "DC", florida: "FL", georgia: "GA", hawaii: "HI", idaho: "ID", illinois: "IL", indiana: "IN", iowa: "IA", kansas: "KS", kentucky: "KY", louisiana: "LA", maine: "ME", maryland: "MD", massachusetts: "MA", michigan: "MI", minnesota: "MN", mississippi: "MS", missouri: "MO", montana: "MT", nebraska: "NE", nevada: "NV", "new hampshire": "NH", "new jersey": "NJ", "new mexico": "NM", "new york": "NY", "north carolina": "NC", "north dakota": "ND", ohio: "OH", oklahoma: "OK", oregon: "OR", pennsylvania: "PA", "rhode island": "RI", "south carolina": "SC", "south dakota": "SD", tennessee: "TN", texas: "TX", utah: "UT", vermont: "VT", virginia: "VA", washington: "WA", "west virginia": "WV", wisconsin: "WI", wyoming: "WY" };
const regionRaw = text(input.region);
const state = (STATES[regionRaw.toLowerCase()] ?? regionRaw).toUpperCase();
// Many lists give a Chicago neighbourhood as the town; city records and state filings say "Chicago". Names that are also
// larger Illinois towns (Chatham, Norwood, Riverdale) are left as given, and a ZIP outside 606 keeps the town as given.
const CHICAGO_AREAS = new Set(("albany park,andersonville,archer heights,armour square,ashburn,auburn gresham,austin,avalon park,avondale,back of the yards,belmont cragin,beverly,boystown,bridgeport,brighton park,bronzeville,bucktown,burnside,calumet heights,chicago lawn,chinatown,dunning,east garfield park,east side,edgewater,edison park,englewood,forest glen,fuller park,gage park,garfield ridge,gold coast,grand boulevard,greater grand crossing,hegewisch,hermosa,humboldt park,hyde park,irving park,jefferson park,kenwood,lake view,lakeview,lincoln park,lincoln square,little village,logan square,loop,the loop,lower west side,magnificent mile,mckinley park,montclare,morgan park,mount greenwood,near north side,near south side,near west side,new city,north center,north lawndale,north park,o'hare,old town,pilsen,portage park,pullman,river north,rogers park,roscoe village,roseland,south chicago,south deering,south lawndale,south loop,south shore,streeterville,ukrainian village,uptown,washington heights,west englewood,west garfield park,west lawn,west loop,west pullman,west ridge,west rogers park,west town,wicker park,woodlawn,wrigleyville").split(","));
const givenZip = String(input.postalCode ?? "").trim();
const town = state === "IL" && CHICAGO_AREAS.has(givenTown) && (!givenZip || givenZip.startsWith("606")) ? "chicago" : givenTown;

const trace = [];
const runStartedMs = Date.now();
const step = (source, status, why) => trace.push({ source, status, why });

// ---- lookup ledger: every page read and map search is recorded, and a cap stops the next one ---
// Planning prices (USD list price per call, round numbers near the measured median of $0.0010 per
// business): they decide when to stop, they are not the bill. `maxCostUsd` (input, default and
// ceiling $0.10) is the most one business may plan to spend; the lookup that would pass it is not
// made and `budget.stopReason` says so. Each call keeps its source host, what it followed (`role`),
// the check that judges it (`validator`) and its charge. Nothing is cached across calls, so
// `cacheAgeSec` is always null.
const PRICE = { page: 0.001, maps: 0.002, search: 0.001 };
const capUsd = Math.min(0.1, Number(input.maxCostUsd) > 0 ? Number(input.maxCostUsd) : 0.1);
const ledger = { calls: [], plannedUsd: 0, stopReason: null };
const spend = async (kind, target, run) => {
  const charge = PRICE[kind];
  let host = String(target);
  try {
    host = new URL(target).host;
  } catch {}
  if (ledger.plannedUsd + charge > capUsd + 1e-9) {
    ledger.stopReason = `cap $${capUsd} reached before ${kind} lookup on ${host}`;
    throw new Error(`budget cap $${capUsd} reached; ${kind} lookup on ${host} not made`);
  }
  ledger.plannedUsd += charge;
  ledger.calls.push({
    n: ledger.calls.length + 1,
    kind,
    source: host,
    role: trace.length ? `after ${trace[trace.length - 1].source}` : "first lookup",
    validator: kind === "page" ? "sodaRows / content parse" : "name and address match",
    chargeUsd: charge,
    capUsd,
    cacheAgeSec: null,
  });
  return run();
};
const readPage = (url, opts) => spend("page", url, () => bowmark.read.page(url, opts));
// read.page parses a JSON body into `json`; `content` can carry rendered tables after the fenced copy.
const jsonBody = (page) => page?.json ?? JSON.parse(String(page?.content ?? "").replace(/^```\w*\n?|```[\s\S]*$/g, "").trim() || "{}");
const entityEdges = [];
const legalOnRecord = []; // full company names a current record gives this business, even when they read like its trade name
const addEntityEdge = ({ dba, legalName, source, status = "current", flags = [], closed = false }) => {
  const alias = text(dba), legal = text(legalName);
  if (legal && status === "current" && !closed && !flags.length && legalKey(legal)) legalOnRecord.push(legal);
  if (!alias || !legal || sameName(alias, legal)) return;
  const edge = { dba: alias, legalName: legal, source, status, flags };
  if (!entityEdges.some((e) => fold(e.dba) === fold(alias) && fold(e.legalName) === fold(legal) && e.source === source && e.status === status)) entityEdges.push(edge);
};

// ---- source sentinel: a public feed that changes shape fails CLOSED -----------------------
// Socrata answers a renamed or dropped column with an error OBJECT, not a list; parsing that as "no
// rows" would read as "no such business" for every lookup, silently. So a body that is not a list
// throws, and `need` names the columns every record carries (the name and address ones): rows with
// none of them mean the schema moved. The route's step then reads "failed", never "no-match".
const sodaRows = (page, need = []) => {
  const b = page?.json != null ? JSON.stringify(page.json) : String(page?.content ?? "").replace(/^```\w*\n?|```[\s\S]*$/g, "").trim();
  if (b.startsWith("{")) {
    let msg = "";
    try { msg = String(JSON.parse(b).message ?? "").slice(0, 100); } catch { /* not JSON */ }
    throw new Error(`source returned an error, not rows${msg ? `: ${msg}` : ""}`);
  }
  if (!b.includes("[")) throw new Error("source did not return a list of rows");
  const rows = JSON.parse(b.slice(b.indexOf("["), b.lastIndexOf("]") + 1));
  if (!Array.isArray(rows)) throw new Error("source did not return a list of rows");
  const gone = rows.length ? need.filter((c) => !rows.some((r) => r && r[c] != null)) : [];
  if (gone.length) throw new Error(`source schema changed: no row carries ${gone.join(", ")}`);
  return rows;
};

// ---- matching helpers -------------------------------------------------------------------
const STOP = new Set(["inc", "llc", "corp", "corporation", "co", "company", "ltd", "the", "and", "y", "of", "restaurant", "restaurante", "dba"]);
// Accents come off by splitting the letter from its mark; these letters have no mark to split. A map
// listing prints "Đồng Hương" where the city's license says "DONG HUONG".
const PLAIN_LETTER = { \u0111: "d", \u00f0: "d", \u00f8: "o", \u0142: "l", \u0131: "i", \u00df: "ss", \u00e6: "ae", \u0153: "oe", \u00fe: "th" };
const fold = (s) =>
  String(s ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[\u0111\u00f0\u00f8\u0142\u0131\u00df\u00e6\u0153\u00fe]/g, (c) => PLAIN_LETTER[c])
    .replace(/['\u2018\u2019\u02bc`]/g, "");
// Texas writes one farm or ranch road many ways ("RM 620", "Ranch Road 620", "Farm to Market 1960"): all
// read as "fm 620", only right after the house number. "Morton Ranch Rd" is a street, "Dr Rm 4" a room,
// and outside Texas "RR 2" is a rural route.
const farmRoads = (s) =>
  state !== "TX"
    ? fold(s)
    : fold(s).replace(/((?:^|,)\s*\d[\w-]*\s+(?:(?:n|s|e|w|ne|nw|se|sw|north|south|east|west)\b\.?\s+)?)(?:(?:r\.?\s?[mr]|f\.?\s?m)(?![a-z])\.?(?:[\s-]+(?:road|rd)\b)?|(?:farm|ranch)[\s-]+(?:to|2)[\s-]+market(?:[\s-]+(?:road|rd)\b)?|(?:farm|ranch)[\s-]+(?:road|rd)\b)\.?[\s-]*(?=\d)/g, "$1fm ");
const words = (s) =>
  fold(s)
    .replace(/&/g, " and ")
    // "L.L.C." spelled with points is still a legal ending, not three letters of the name.
    .replace(/\b(p\.\s?)?l\.\s?l\.\s?c\b\.?/g, " ")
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
// One company, however its record spells it: "Mr. Jingles Christmas Trees Corporation" is "MR JINGLES
// CHRISTMAS TREES CORP". A state never registers two live companies under one full legal name, so a
// city record at this address and a state filing with the same key are the same company. Only a name
// that carries its company form ("LLC", "INC") has a key; a trade name has none.
const legalKey = (n) => {
  const k = fold(n)
    .replace(/&/g, " and ")
    .replace(/\bl\.?\s?l\.?\s?c\b\.?|\blimited liability (company|co)\b/g, " llc ")
    .replace(/\bl\.\s?p\.|\blimited partnership\b/g, " lp ")
    .replace(/\bincorporated\b/g, " inc ")
    .replace(/\bcorporation\b/g, " corp ")
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return /\S (llc|inc|corp|lp|llp|ltd|pllc|pc)$/.test(k) ? k : "";
};
// A new company that carries exactly this business's name, company form aside ("TIKIM" / "TIKIM LLC"), and
// is the only one that does. Checked against New York's liquor applications, which print both names
// (500 trade names, 2026-12-25): 21 of the 23 such companies were the operator's own. The name needs a
// word of its own: "Pizza House LLC" proves nothing.
const ownName = (n) => words(n).some((w) => w.length >= 5 && !TRADE.has(w) && !LOOSE_FILLER.has(w) && !BUSINESS_WORDS.test(w) && !/^\d/.test(w));
const wholeName = (a, b) => !!words(a).length && words(a).join(" ") === words(b).join(" ") && ownName(a);
const sameLegal = (a, b) => !!legalKey(a) && legalKey(a) === legalKey(b);
// "ROMAINE EMPIRE INC FARMER'S FRIDGE", "Norflo Holding Corp. DBA Norman's": the filed company and the name on
// the door in one string. Without a "dba" the rest must read as a name of its own, never a branch
// tail ("ALDI INC STORE 14", "HOST INTERNATIONAL INC-GOOSE ISLAND T3"), so a digit or a place word ends it.
const splitName = (n) => {
  const s = text(n);
  const said = /^(.{3,}?)[\s,/(-]+d\s?[./]?\s?b\s?[./]?\s?a\b[\s.:/-]*(.{3,})$/i.exec(s);
  const run = said ?? /^(.{2,}?[\s,]+(?:l\.?l\.?c|inc|corp|corporation|incorporated)\b\.?)[\s,/-]+(.{3,})$/i.exec(s);
  if (!run) return null;
  const legal = run[1].replace(/[\s,/(-]+$/, ""), brand = run[2].replace(/[\s)]+$/, "");
  const here = new Set([...words(town), state.toLowerCase()]); // "LOCKSMITH PLUS INC SEATTLE WA" ends on its town
  if (!ownName(words(brand).filter((w) => !here.has(w)).join(" ")) || /^(fka|formerly)\b/i.test(brand) || sameName(legal, brand)) return null;
  // A guess: "COMPASS GROUP USA INC SPACE NEEDLE" is a caterer inside someone else's venue, "MONSTERS INC COMEDY
  // CLUB" is one name. It is only looked for when the whole name finds no site, and only a legal page proves it.
  if (!said && (/\d|[()]/.test(brand) || /^(of|and|or|at|no|co|company|corporation|ltd|store|booth|div|division|a)\b/i.test(brand) || words(brand).length < 2)) return null;
  return { legal, brand, said: !!said };
};
// A listing ALREADY at this address names this business on a looser test: drop filler, the street,
// the town and a branch tail ("Zhongzhong Noodles - Bronx"), fold plurals and possessives, then every
// word of the shorter name must sit in the longer one and one of them must be a real name word, not a
// trade word. Benchmark run7 (2026-12-22): "MR POLLO - LAWRENCE" at 4477 W Lawrence = "Mr.Pollo
// Express", "STABLEFORD BARRINGTON LLC" on Barrington Ave = "Stableford", "BUJIO INC" = "Bujio Cake &
// Cafe". Never used off the address: a looser name across town is a namesake.
const LOOSE_FILLER = new Set(["by", "at", "group", "holdings", "enterprise", "enterprises", "ventures", "lp", "llp", "pllc", "pc", "corp", "incorporated", "bronx", "brooklyn", "queens", "manhattan"]);
// Trade words, articles and venue names never carry a match on their own: a medical building holds
// three "... Dental"s, a mall's own listing is not its tenant (adversarial pass, 2026-12-22).
const TRADE = new Set(("market marketplace cafe kitchen store shop grill deli bar studio salon spa laundromat laundry food pizza taco " +
  "taqueria express mart bakery coffee house noodle chicken burger sushi nail beauty barber auto service center fitness law office " +
  "new big best super golden royal city dental dentist pharmacy drug liquor wine beer wellness medical health clinic care tea boba " +
  "wing grocery smoke vape tobacco pho ramen thai chinese mexican indian italian halal donut bagel juice smoothie cleaner dry tailor " +
  "florist flower gym yoga pilate martial art tattoo smile family home insurance tax realty bank loan cell phone repair tire wash " +
  "pet vet animal daycare learning academy school tutoring church restaurant cuisine eatery bistro lounge pub tavern brewery " +
  "hotel inn suite mall plaza galleria westfield hilton marriott hyatt sheraton square tower building one usa american international " +
  "los las el la le de del da di san santa st saint mr mrs").split(" "));
// One trade word written two ways ("Pizzeria Naples" / "Naples Pizza"). An article INSIDE a name is what
// a listing swaps ("Hacienda De Pena" / "Hacienda Los Peña"); a leading one is the name ("El Sol").
const TRADE_FORM = new Map([["pizzeria", "pizza"], ["taqueria", "taco"]]);
const ARTICLES = new Set(["el", "la", "los", "las", "de", "del"]);
const beforeTagline = (s) => String(s ?? "").split(/\s+[-|\u2013\u2014]\s+/)[0];
const looseWords = (s, drop) => {
  const all = words(beforeTagline(s)).map((x) => (x.length > 3 ? x.replace(/s$/, "") : x)).map((x) => TRADE_FORM.get(x) ?? x);
  const inner = (i) => i > 0 && i < all.length - 1 && ARTICLES.has(all[i]) && !ARTICLES.has(all[i - 1]);
  const keep = (x) => !LOOSE_FILLER.has(x) && !drop.has(x);
  return { all: new Set(all.filter(keep)), core: [...new Set(all.filter((x, i) => keep(x) && !inner(i)))] };
};
const distinct = (w) => w.filter((x) => x.length >= 3 && !TRADE.has(x) && !/^\d+$/.test(x));
// The same name spelled a little differently: spaces moved ("GREENLAKE" / "Green Lake"), or a slip inside a
// word ("KENBEDY" / "Kennedy"). Every word has to agree, and numbers exactly. Measured 2026-12-25 on 337,617
// pairs of a New York or Seattle license and a map record at one address, a shared phone proving the pair:
// scoring words by rarity and accepting partial agreement found more, but 9 to 20% of the extra was wrong.
const oneSlip = (a, b) => {
  if (a === b) return true;
  if (a.length < 5 || b.length < 5 || /\d/.test(a + b) || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  const x = a.slice(i), y = b.slice(i);
  return x.slice(1) === y || x === y.slice(1) || x.slice(1) === y.slice(1) || (x[0] === y[1] && x[1] === y[0] && x.slice(2) === y.slice(2));
};
const sameSpelling = (a, b) => {
  const x = words(a), y = words(b);
  if (x.join("").length < 4 || !y.length) return false;
  return x.join("") === y.join("") || (x.length === y.length && x.every((w, i) => oneSlip(w, y[i])));
};
const sameNameHere = (listing, company, address, town) => {
  if (sameName(listing, company) || sameSpelling(listing, company)) return true;
  // "FH JerkGOD | Austin" is "FH Jerk God" with a space moved. "Hilton | Starbucks" is not the Hilton.
  const head = words(beforeTagline(listing)), own = words(company);
  if (head.length !== own.length && head.join("").length >= 6 && head.join("") === own.join("")) return true;
  const street = addrParts(address)?.street ?? "";
  const drop = new Set([...street.split(" "), ...words(town)].filter(Boolean).map((x) => (x.length > 3 ? x.replace(/s$/, "") : x)));
  const p = looseWords(listing, drop), q = looseWords(company, drop);
  const x = p.core, y = q.core;
  if (!x.length || !y.length) return false;
  const [s, longer] = x.length <= y.length ? [x, q.all] : [y, p.all];
  // Both names must LEAD with the same real name word ("Bujio" / "Bujio Cake & Cafe"), not merely share one.
  const dx = distinct(x), dy = distinct(y);
  return s.every((w) => longer.has(w)) && dx.length > 0 && dx[0] === dy[0];
};
// One food shop under two trade words ("Lex Chinese Food" / "Lex Wok Chinese Kitchen", "Omar's Wholesale Foods" /
// "Omar's Wholesale Meat Distribution"): both lead with the same word, every other word is a food or filler word,
// and they share at least one of them. For a map listing at this address only. Measured 2026-12-30 on New York's
// 86,542 food and shop licenses against the map records at their addresses: 68 pairs, 32 with the same phone and none of
// the rest a different business by eye.
// Without the shared word it was wrong ("Whitepoint Diner" / "Whitepoint Pizza"), and so was any trade
// ("Glendale Pizza" / "Glendale Dental"). It is weaker than a same-name listing: the phone fills only a gap
// (see "the listing under another food word"), because a tenant can follow another in the same line of food.
const unplural = (x) => (x.length > 3 ? x.replace(/s$/, "") : x);
const FOOD_WORD = new Set(("market marketplace cafe kitchen grill deli bar food pizza taco bakery coffee noodle chicken burger sushi tea boba wing " +
  "grocery pho ramen thai chinese mexican indian italian halal donut bagel juice smoothie restaurant cuisine eatery bistro lounge pub brewery " +
  "tavern meat fish seafood produce wok steak steakhouse bbq barbecue diner buffet dessert gelato creamery bakeshop pastry catering caterer " +
  "sandwich salad soup dumpling sub wrap falafel gyro kebab kabob kabab shawarma fried curry empanada arepa crepe waffle breakfast brunch gourmet " +
  "japanese korean vietnamese greek mediterranean spanish dominican cuban peruvian colombian jamaican caribbean african ethiopian turkish " +
  "french latin asian szechuan sichuan cantonese hibachi izakaya rotisserie poultry butcher delicatessen supermarket minimart").split(" "));
const FOOD_FILLER = new Set("house shop store new best super express company service the wholesale distribution distributor supply american international big royal golden".split(" "));
// A diet, a cuisine or a neighbourhood is no shop's own name: "Kosher Deli Market" is not "Kosher Pizza Market".
const NO_LEAD = new Set(("kosher vegan vegetarian fresh organic natural healthy hot sweet spicy happy lucky fast quick corner local downtown uptown midtown " +
  "afghan persian pakistani lebanese israeli arab arabic russian polish ukrainian german irish british hawaiian filipino malaysian indonesian nepali " +
  "tibetan bangladeshi bengali moroccan egyptian yemeni southern soul cajun creole haitian brazilian salvadoran ecuadorian venezuelan argentine " +
  "harlem chelsea soho tribeca astoria flushing jamaica bushwick williamsburg greenpoint ridgewood sunnyside woodside elmhurst bayside flatbush " +
  "bensonhurst brighton canarsie glendale maspeth corona inwood tremont fordham riverdale park lake river side north south east west central main").split(" "));
const sameFoodShop = (listing, company, address, town) => {
  const drop = new Set([...(addrParts(address)?.street ?? "").split(" "), ...words(town)].filter(Boolean).map(unplural));
  const [x, y] = [listing, company].map((n) => looseWords(n, drop).core.filter((w) => !/^\d+$/.test(w)));
  // "Union Deli Grocery 1" is not "Union Deli Grocery 2".
  const [m, n] = [listing, company].map((v) => words(v).filter((w) => /^\d+$/.test(w) && !drop.has(w)).join(" "));
  if (m && n && m !== n) return false;
  const kind = (w) => FOOD_WORD.has(w) || (w.length >= 6 && [...FOOD_WORD].some((f) => oneSlip(w, f)));
  if (!x.length || x[0] !== y[0] || x[0].length < 3 || TRADE.has(x[0]) || kind(x[0]) || FOOD_FILLER.has(x[0]) || NO_LEAD.has(x[0]) || CHICAGO_AREAS.has(x[0])) return false;
  const [a, b] = [x.slice(1), y.slice(1)];
  return a.some(kind) && b.some(kind) && [...a, ...b].every((w) => kind(w) || FOOD_FILLER.has(w)) && a.some((w) => b.includes(w));
};
// Same street address: house number (first of a range) and first street word, ignoring direction.
// Two-letter directions (Miami's "NE 2nd Ave", Seattle's "NE 45th St") are directions too, never the street.
const DIR = { n: "n", s: "s", e: "e", w: "w", north: "n", south: "s", east: "e", west: "w", ne: "ne", nw: "nw", se: "se", sw: "sw", northeast: "ne", northwest: "nw", southeast: "se", southwest: "sw" };
// A unit, suite or building number before the street is dropped; a direction is kept, and two
// addresses differ when both name a direction and they disagree (100 E Randolph != 100 W Randolph).
const PREFIX = new Set(["avenue", "ave", "st", "saint", "mount", "mt", "fort", "ft"]);
// "560 Fourth Ave" is the state's "560 4TH AVE".
const ORDINAL_WORDS = { first: "1", second: "2", third: "3", fourth: "4", fifth: "5", sixth: "6", seventh: "7", eighth: "8", ninth: "9", tenth: "10", eleventh: "11", twelfth: "12" };
const addrParts = (a) => {
  // New York's records spell 6th Ave "Avenue of the Americas".
  const t = farmRoads(a).replace(/\b(avenue|ave\.?) of (the )?americas\b/i, "6th ave").replace(/[.,#]/g, " ").replace(/\b(suite|ste|unit|apt|bldg|building|fl|floor|rm|room)\s+\S+/g, " ").split(/\s+/).filter(Boolean);
  const i = t.findIndex((x) => /^\d+/.test(x));
  if (i < 0) return null;
  const range = t[i].match(/^(\d+)(?:-(\d+))?/);
  const lo = parseInt(range[1], 10), hi = range[2] ? parseInt(range[2], 10) : lo;
  // "1425 1/4 W Jefferson": the fraction belongs to the house number, not the street.
  const rest = t.slice(i + 1 + (/^\d+\/\d+$/.test(t[i + 1] ?? "") ? 1 : 0));
  // "1200 South St" and DC's "700 E St NW" name a street after a direction word; "N St Clair St" does not.
  const endsAtType = /^(st|street|ave|avenue)$/.test(rest[1] ?? "") && /^(ne|nw|se|sw)?$/.test(rest[2] ?? "");
  const dir = endsAtType ? "" : (DIR[rest[0]] ?? "");
  const r = dir ? rest.slice(1) : rest;
  // "US Highway 41", "State Route 59" and "Hwy 41 N" are named by their number, however the road is written.
  const road = r.join(" ").match(/^(?:(?:us|state|county|old|highway|hwy|hy|route|rte|rt|road|rd|sr|cr|fm|sh)\s+)+(\d+)\b/) ?? r.join(" ").match(/^[a-z]{2}\s+(?:(?:highway|hwy|route|rte|rt)\s+(\d+)|(\d+)\s+(?:highway|hwy))\b/);
  if (road) return { lo, hi: hi >= lo ? hi : lo, dir, street: `hwy ${road[1] ?? road[2]}` };
  let street = (ORDINAL_WORDS[r[0]] ?? r[0] ?? "").replace(/^(\d+)(st|nd|rd|th)$/, "$1");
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
// No area code is N11 or has a 9 in the middle (kept for future expansion): "296-..." is a typo.
const validPhone = (s) => /^(?![2-9]11)[2-9][0-8]\d[2-9]\d{6}$/.test(phoneDigits(s));
const sql = (s) => String(s).replace(/'/g, "''");
const parts = addrParts(address);
const houseNumber = parts ? String(parts.lo) : "";
const streetWord = (parts?.street.split(" ").pop() ?? "").toUpperCase();
const zip = String(input.postalCode ?? "").trim().slice(0, 5);
// A New York query on 6th Ave has to ask for both of its names.
const nycStreet = (col) => streetWord === "6" ? `(upper(${col}) like '%6%' OR upper(${col}) like '%AMERICAS%')` : `upper(${col}) like '%${sql(streetWord)}%'`;
// ---- a state filing, as Bizapedia prints it ----
// Every state words "in force" its own way ("Active", "Goodstanding", "In Existence", "A - ACTIVE").
// "ACTIVE - NOT IN GOOD STANDING" and "Delinquent" owe a report or a fee; the company still runs.
const liveFiling = (st) => !!text(st) && !/inactive|(not|non)[ -]active|dissol|revok|cancel|withdr|terminat|forfeit|expired|suspend|merged|void|closed|ceased|dead|defunct|\bended|convert|consolidat|surrender|annul|abandon|lapsed|struck|relinquish|retired|reject|reserved/i.test(st);
// "100 Main St" stands in every town: the filing has to name this ZIP or this town too.
const inTownOf = (a) => (!!zip && new RegExp(`\\b${zip}\\b`).test(a ?? "")) || (!!town && fold(a).includes(`, ${town},`)) || (!zip && !town);
const filedHere = (a) => !!a && sameAddress(a, address) && inTownOf(a);
// Who a filing names is only its preparer when the one person on it is an agent in some other office suite,
// or, in Ohio (whose form prints whoever signed it), is not the person named as agent.
const onlyPreparer = (e, named) => {
  const agent = e?.registeredAgent;
  if (named.length !== 1 || !agent) return false;
  const key = (n) => fold(n).replace(/[^a-z ]+/g, " ").split(/\s+/).filter((w) => w.length > 1);
  const a = key(agent.name), p = key(named[0].name);
  const same = p.filter((w) => a.includes(w)).length >= 2;
  if (same) return !filedHere(agent.address) && !filedHere(e.address) && /\b(suite|ste)\b/i.test(agent.address ?? "");
  return state === "OH" && personShape(agent.name) && !agentOffice(agent.name, agent.address);
};
const NEW_FILING_MS = 400 * 864e5;
// A company this old with a store away from its filing address is big enough that the first officer listed is
// not who runs the store (Publix 1921, QuikTrip 1958).
const oldFiling = (e) => !(Date.now() - Date.parse(e?.foundingDate ?? "") < 10 * 365 * 864e5);
const newFiling = (e) => Date.now() - Date.parse(e?.foundingDate ?? "") < NEW_FILING_MS;
// The people a filing names, the registered agent left out. A member who is also the agent comes first when
// the agent sits at the store. Elsewhere the filing's own order stands: one lawyer was "member" and agent
// of three Vermont stores, each with its real owner listed before him (2026-12-25).
const filedPeople = (e) => {
  const key = (n) => fold(n).replace(/[^a-z ]+/g, " ").split(/\s+/).filter((w) => w.length > 1).sort().join(" ");
  const agent = key(e?.registeredAgent?.name);
  const list = (e?.people ?? []).filter((x) => x.role !== "Registered Agent" && personShape(x.name) && !agentOffice(x.name, x.address));
  if (!filedHere(e?.registeredAgent?.address)) return list;
  return [...list.filter((x) => key(x.name) === agent), ...list.filter((x) => key(x.name) !== agent)];
};

const ENTITY_WORDS = /\b(llc|l\.l\.c|inc|incorporated|corp|corporation|company|co|ltd|lp|llp|lllp|pc|apc|pllc|plc|trust|holdings|group|partners|enterprises?|foundation|association|ventures|capital|industries|entertainment|studios|systems|technologies|brands|hospitality|restaurants?|church|ministries|clinic|dds|dmd|md)\b/i;
const BUSINESS_WORDS = /\b(filings?|compliance|petroleum|oil|fuels?|lounge|pub|tavern|pizzeria|taqueria|slice|noodles?|ramen|burgers?|chicken|wine|spirits|tax|retail|vending|services?|care|studio|shop|store|market|cafe|caf[eé]|restaurant|grill|kitchen|bar|center|centre|salon|spa|tackle|trees?|laundr\w*|home|homes|auto|repair|cleaning|construction|design|consulting|realty|properties|investments?|investors?|attached|fund|food|foods|bakery|deli|pizza|tacos?|thai|sushi|wellness|beauty|grocery|groceries|mart|supply|liquor|coffee|tea|nails?|barber\w*|express|international|global|solutions|management|productions?|media|music|art|arts|fitness|gym|transport\w*|trucking|logistics|the|and|of|&)\b/i;
// A professional credential after the name is whoever filed it (a lawyer), not who runs the shop.
const lawyerSigned = (n) => String(n ?? "").trim().split(/\s+/).slice(1).some((x) => /^(j\.?d|esq|esquire|attorney|atty)\.?$/i.test(x));
// Common given names, for the one lead whose only evidence is how the name reads.
const GIVEN_NAMES = new Set(("aaron abdul abdullah abraham adam adrian adriana ahmad ahmed aisha alan albert alberto alejandra alejandro alex alexander alexandra alexis alfonso alfredo ali alice alicia allan allen alvaro amanda amir amit amy ana anastasia andre andrea andres andrew andy angela angelica anil anita ann anna anne anthony antonio ariel armando arthur arturo ashley ashok ayesha barbara beatriz benjamin bernard beth betty beverly bilal blanca bob bobby bonnie boris brandon brenda brian brittany bruce bryan byron caitlin carl carla carlos carmen carol carolina caroline cassandra catherine cecilia cesar charles charlie charlotte chen cheryl chris christian christina christine christopher cindy claire claudia cody colin connor cristian cristina cynthia daisy damian dan daniel daniela danielle danny darius darren dave david dawn dean deborah debra deepak denise dennis derek diana diane diego dimitri dolores dominic dominique donald donna dora doris dorothy douglas duc dustin dylan eddie edgar edith edward edwin eileen elaine eleanor elena eli elias elijah elisa elizabeth ellen elsa emily emma emmanuel enrique eric erica erik erika erin ernesto esther ethan eugene eva evan evelyn fabian fatima felicia felipe felix fernando francesca francisco frank franklin fred gabriel gabriela gary gaurav gene geoffrey george gerald gerardo gilbert gina giovanni gladys glenn gloria gonzalo gordon greg gregory guadalupe guillermo gustavo hamza hannah harold harry hassan hector heidi helen henry herbert hiroshi howard hugo hui hussein ian ibrahim ignacio igor imran ines irene irina isaac isabel isabella ismael ivan jack jackie jacob jacqueline jaime james jamie jane janet janice jasmine jason javier jay jean jeanette jeff jeffrey jenna jennifer jenny jeremy jerome jerry jesse jessica jesus jhon jill jim jimmy joan joanna joanne joaquin jodi joe joel john johnny jonathan jordan jorge jose joseph josephine joshua josue juan juana judith judy julia julian julie julio jun justin karen karina karl kate katherine kathleen kathryn kathy katie kayla keith kelly ken kenneth kevin khaled khalid kim kimberly kiran krishna kristen kristin kristina kyle lakisha lamar lan larry latoya laura lauren lawrence leah lee lei leonard leonardo leslie leticia li liam lidia lillian lin linda lisa liz lorena lorraine louis louise lourdes lucas lucia lucy luis luisa luz lydia lynn mahmoud manish manuel marc marcela marcia marco marcos marcus margaret maria mariah mariana maribel marie marilyn mario marisa marisol marjorie mark marlene marta martha martin marvin mary mateo matthew maureen mauricio max maxine mayra megan mehmet melanie melinda melissa mercedes michael micheal michele michelle miguel mike milagros miriam mitchell mohamed mohammad mohammed mohit monica monique muhammad mustafa nadia nancy naomi natalia natalie natasha nathan neha neil nelson nicholas nick nicole nikhil nikita nina noah noel noemi nora norma norman octavio olga oliver olivia omar oscar pablo pamela paola parveen pat patricia patrick paul paula pedro peggy peng penny peter philip phillip pierre ping pooja pradeep prakash priscilla priya qiang rachel rafael rahul raj rajesh ralph ramesh ramiro ramon randall randy raquel raul ravi ray raymond rebecca reginald rene ricardo richard rick rigoberto rita robert roberta roberto robin rocio rodolfo rodrigo roger rohit roland rolando roman ron ronald ronnie roxana roy ruben rudy russell ruth ryan sabrina sadia said sally salma salvador sam samantha samir samuel sandeep sandra sanjay santiago santos sara sarah sasha saul scott sean sebastian sergei sergio seth shaun shawn sheila sherry shirley sofia sonia sonya sophia sophie stacey stacy stanley stefan stephanie stephen steve steven sue suleiman sunil suresh susan susana suzanne sylvia syed tamara tammy tanya tara tatiana teresa terrence terry thelma theodore theresa thomas tiffany tim timothy tina todd tom tomas tommy tony tracey tracy travis trevor tyler tyrone ursula valentina valerie vanessa vera veronica vicente vicki victor victoria vijay vikram vince vincent vinod virginia vivian vladimir walter wanda wayne wendy wesley william willie wilson ximena xiomara yadira yang yasmin yesenia ying yolanda yusuf yvette yvonne zachary zainab zoe").split(" "));
const personShape = (n) => {
  const t = String(n ?? "").trim();
  if (!t || ENTITY_WORDS.test(t) || BUSINESS_WORDS.test(t) || /\d|\b(owners|unknown|various)\b/i.test(t)) return false;
  const w = t.split(/\s+/);
  if (w.some((x) => /['\u2019]s$/i.test(x))) return false;
  if (lawyerSigned(t)) return false;
  return w.length >= 2 && w.length <= 4 && w.every((x) => /^[A-Za-z][A-Za-z'\u2019.-]*$/.test(x));
};
const hasInitialOrSuffix = (n) => String(n ?? "").trim().split(/\s+/).slice(1).some((x) => /^[A-Za-z]\.?$/.test(x) || /^(jr|sr|ii|iii|iv)\.?$/i.test(x));

let owner = null, phone = null;
let email = null;
// A privacy, legal or automated mailbox reaches nobody who runs the business, whichever record or page gave it.
const NOT_A_CONTACT = /^(dpo|gdpr|ccpa|privacy|data[._-]?(protection|privacy)|legal|compliance|dmca|abuse|postmaster|unsubscribe|no[._-]?reply|do[._-]?not[._-]?reply)([._-]?(officer|office|team|requests?|notices?|policy|dept|department|inquiries))?(\+[^@]*)?@/i;
const others = [];
const registrantsHere = []; // people a city record registers at this exact address in their own name
const ilLegalHere = []; // full legal names a Chicago record puts at this address, for the state filing below
// A state never registers two live companies under one full legal name, so a company the city records here under that name
// is the one in the state filing, wherever it filed from. A new company only: an old one's officers may be a chain's head office.
const cityPutsHere = (name, founded) => newFiling({ foundingDate: founded }) && ilLegalHere.some((n) => sameLegal(n, name));
// A phone the owner gave a city office (license, permit) outranks a map listing's, which may be a
// chain's or an old tenant's. But a permit filer's
// line (on 3 or more addresses under other names), or a chain's office line, loses to the listing at this address. When two disagree the winner is kept but flagged and capped at medium.
// A number on a New York permit or application, a Florida one or an Illinois liquor license is whoever filed it: of 19 businesses
// whose own site printed one of the two, 17 printed their listing's and 1 the filed one (2026-12-29).
const applicantLine = (p) => /^(NYC restaurant permit|NYC DCWP|Florida restaurant)/.test(p.source ?? "") || (p.flags ?? []).includes("license-filed");
const publishedHere = (p) => (p.flags ?? []).includes("listing-same-name") && p.confidence !== "low";
// A same-name listing that is temporarily closed, prints a toll-free line, or is not a food or drink business (a
// laundromat sharing the restaurant's words) does not displace the number filed for the restaurant.
const FOOD_PLACE = /restaurant|food|caf[eé]|coffee|\bbar\b|\bpub\b|bakery|deli|pizz|grill|kitchen|grocer|market|liquor|wine|brew|dessert|ice cream|\btea\b|juice|diner|bistro|steak|sushi|taco|sandwich|burger|chicken|seafood|noodle|bagel|donut|cater/i;
const speaksForIt = (p) => p.businessStatus !== "temporarily_closed" && !/^8(00|33|44|55|66|77|88)/.test(phoneDigits(p.phone)) && (!p.categories?.length || p.categories.some((c) => FOOD_PLACE.test(c)));
const fromMap = (p) => /^Map listing/.test(p.source ?? "");
// A state license's contact number is sometimes a corporate or agent line: a map listing's number keeps the place.
const stateLine = (p) => (p.flags ?? []).includes("state-contact-number");
// The same holds for a filed number from outside the list's own area codes (a chain's head office),
// when the listing's number is a local one.
const outbid = (filed, map) => stateLine(filed) || ((filed.flags ?? []).includes("out-of-area-number") && cityFeeds.some((f) => f.local?.test(phoneDigits(map.number))));
// A number one source found on 3 or more addresses is a chain's line whoever else prints it.
const sharedLines = new Set();
const pickPhone = (found) => {
  let p = found;
  const flagged = (p.flags ?? []).includes("shared-phone");
  if (flagged) sharedLines.add(phoneDigits(p.number));
  else if (sharedLines.has(phoneDigits(p.number))) p = { ...p, confidence: "low", flags: [...(p.flags ?? []), "shared-phone"] };
  const better = !phone || (fromMap(p) && outbid(phone, p) && p.confidence !== "low") || (/permit-filer-phone|shared-phone/.test((phone.flags ?? []).join()) && phone.confidence === "low" && p.confidence !== "low") || ((phone.flags ?? []).includes("permit-filer-phone") && p.confidence !== "low") || (publishedHere(p) && applicantLine(phone) && p.number !== phone.number) || (fromMap(phone) && !fromMap(p) && !(publishedHere(phone) && applicantLine(p) && p.number !== phone.number) && !outbid(p, phone) && p.confidence !== "low") || (fromMap(phone) === fromMap(p) && p.confidence === "high" && phone.confidence !== "high");
  const [win, lose] = better ? [p, phone] : [phone, p];
  if (lose) {
    others.push({ kind: "phone", ...lose });
    if (win.confidence !== "low" && lose.confidence !== "low" && phoneDigits(win.number) !== phoneDigits(lose.number)) {
      win.flags = [...new Set([...(win.flags ?? []), "sources-disagree"])];
      if (win.confidence === "high") win.confidence = "medium";
    }
  }
  phone = win;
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
    // Recent inspections only: a company young enough to tie cannot be on an older one.
    for (const r of mine.filter((r) => newFiling({ foundingDate: r.inspection_date }))) for (const n of [r.dba_name, r.aka_name]) if (legalKey(n)) ilLegalHere.push(n);
    const licenses = [];
    if (!mine.length) step("chicago-inspections", "no-match", `${atAddress.length} inspections at the address, none under this name`);
    else {
      // The NEWEST inspection under this name carries the current license; an older license under
      // the same name may be a previous owner's (a sale that kept the name).
      const current = mine[0].license_;
      if (/^\d+$/.test(current ?? "") && current !== "0") licenses.push(current);
      step("chicago-inspections", "ok", `license ${licenses.join(", ") || "none"}; earlier names at this address: ${[...new Set(before)].slice(0, 3).join(", ") || "none"}`);
      for (const old of [...new Set(before)].filter(Boolean).slice(0, 3))
        addEntityEdge({ dba: old, legalName: company, source: "City of Chicago inspections at this address", status: "stale", flags: ["previous-tenant"] });
    }
    const licenseQuery = (where) => C.queryDataset({
      datasetId: "r5kz-chrr",
      select: "account_number, legal_name, doing_business_as_name, address, license_number, license_start_date",
      where,
      order: "license_start_date DESC",
      limit: 50,
    });
    let row = licenses.length ? (await licenseQuery(`license_number = ${licenses[0]}`)).rows.find((r) => sameAddress(r.address, address)) : null;
    // A new place is often licensed before any inspection names it, so the list is also read by address.
    row ??= (await licenseQuery(`upper(address) like '${sql(houseNumber)}%${sql(streetWord)}%'`)).rows
      .find((r) => sameAddress(r.address, address) && [r.doing_business_as_name, r.legal_name].some((n) => sameName(n, company)));
    if (!row && licenses.length) step("chicago-licenses", "not-yet-issued", "the license is not in the city's issued-license list yet (new openings lag days to weeks)");
    else if (!row) step("chicago-licenses", "no-match", "no license at the address under this name");
    else {
      step("chicago-licenses", "ok", `legal name ${row.legal_name}`);
      addEntityEdge({ dba: row.doing_business_as_name || company, legalName: row.legal_name, source: `City of Chicago business license ${row.license_number}` });
      const own = await C.queryDataset({ datasetId: "ezma-pppn", filters: { account_number: row.account_number }, limit: 20 });
      const RANK = ["SOLE PROPRIETOR", "OWNER", "MANAGING MEMBER", "MEMBER", "PRESIDENT", "CEO", "SHAREHOLDER", "STOCKHOLDER", "MANAGER", "PARTNER", "DIRECTOR", "SECRETARY", "TREASURER", "VICE PRESIDENT"];
      const rank = (t) => { const i = RANK.findIndex((x) => String(t ?? "").toUpperCase().includes(x)); return i < 0 ? 99 : i; };
      const ENTITY = /\b(llc|inc|corp|corporation|company|co|ltd|lp|llp|lllp|trust|holdings|investments?|investors|fund)\b/i;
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
  } catch (e) {
    step("chicago-open-data", "failed", String(e?.message ?? e).slice(0, 160));
  }
} else step("chicago-open-data", "skipped", isChicago ? "no house number in the address" : "not in Chicago");

// ---- New York City: the restaurant permit record carries the phone the owner gave -------
const BOROUGHS = { "new york": "", "new york city": "", nyc: "", manhattan: "Manhattan", brooklyn: "Brooklyn", queens: "Queens", bronx: "Bronx", "the bronx": "Bronx", "staten island": "Staten Island" };
// A Queens postal address names its neighbourhood ("Flushing", "Bayside"), so the ZIP says it is the city too.
const ZIP_BOROUGH = { 100: "Manhattan", 101: "Manhattan", 102: "Manhattan", 103: "Staten Island", 104: "Bronx", 111: "Queens", 112: "Brooklyn", 113: "Queens", 114: "Queens", 116: "Queens" };
const boro = state !== "NY" ? undefined : town in BOROUGHS ? BOROUGHS[town] : ZIP_BOROUGH[zip.slice(0, 3)];
const isNyc = boro !== undefined;
let permitPerson = null;
const nyLegalHere = []; // full legal names a city or state record puts at this address, for the state filing below
let nyPermitsHere = []; // restaurant permits at this address, whatever name they are filed under
if (isNyc && houseNumber) {
  try {
    const num = address.match(/\d[\d-]*/)?.[0] ?? "";
    const where = [`building='${sql(num)}'`, nycStreet("street")];
    if (/^\d{5}$/.test(zip)) where.push(`zipcode='${zip}'`);
    if (boro) where.push(`boro='${boro}'`);
    const url = `https://data.cityofnewyork.us/resource/43nn-pn8j.json?$select=camis,dba,building,street,phone,inspection_date&$where=${encodeURIComponent(where.join(" AND "))}&$limit=200`;
    const page = await readPage(url);
    const rows = sodaRows(page, ["dba", "building", "street"]);
    const atAddress = rows.filter((r) => sameAddress(`${r.building} ${r.street}`, address));
    const mine = atAddress.filter((r) => sameName(r.dba, company)).sort((a, b) => String(b.inspection_date).localeCompare(String(a.inspection_date)))[0];
    nyPermitsHere = atAddress;
    if (mine && legalKey(mine.dba)) nyLegalHere.push(mine.dba);
    if (!mine) step("nyc-restaurant-permits", "no-match", `${atAddress.length} records at the address, none under this name`);
    else if (!validPhone(mine.phone)) step("nyc-restaurant-permits", "ok", "matched, but its phone is blank or malformed");
    else {
      // A chain files one head-office line on every location's permit: a phone seen at 3 or more
      // different street addresses is a shared line, not this storefront's.
      // When those addresses run under other names, it is whoever files permits for them.
      let shared = false, filer = false;
      try {
        const u = `https://data.cityofnewyork.us/resource/43nn-pn8j.json?$select=dba,building,street&$where=${encodeURIComponent(`phone='${phoneDigits(mine.phone)}'`)}&$group=dba,building,street&$limit=30`;
        const pg = await readPage(u);
        const same = sodaRows(pg);
        shared = new Set(same.map((r) => addrKey(`${r.building} ${r.street}`))).size >= 3;
        filer = shared && new Set(same.filter((r) => !sameName(r.dba, company)).map((r) => fold(r.dba))).size >= 2;
      } catch {}
      // inspection_date 1900-01-01 is the feed's "not yet inspected" sentinel: an application on file
      // before opening. The phone is the applicant's own (who may be an expediter, not the owner),
      // so it is kept, flagged, and never read as an inspection date.
      const preOpening = /^1900-01-01/.test(String(mine.inspection_date ?? ""));
      const flags = [...(shared ? ["shared-phone"] : []), ...(filer ? ["permit-filer-phone"] : []), ...(preOpening ? ["pre-opening"] : [])];
      step("nyc-restaurant-permits", "ok", `permit ${mine.camis}${preOpening ? " (not yet inspected: a pre-opening application)" : ""}${shared ? "; its phone is on permits at 3 or more addresses (a chain's shared line)" : ""}`);
      pickPhone({ number: phoneDigits(mine.phone), confidence: shared ? "low" : "high", contactType: "business", source: `NYC restaurant permit ${mine.camis}`, flags });
      // A permit under a person-shaped name (no LLC on the sign) is usually the applicant sole proprietor.
      const permitName = text(mine.dba) || company;
      // But a shop name of two plain words reads the same ("No Fork", "Ten Degrees"): of 60 such permits about
      // 4 were people (2026-12-25). So it is a lead of last resort, used only when no other source names anyone,
      // only when it opens with a given name, and never when it says what is sold ("Joe Pizza").
      const shopName =
        words(permitName).some((w) => TRADE.has(w) || FOOD_WORD.has(w) || NO_LEAD.has(w)) ||
        /\b(theatre|hall|campus|sweets|cakes|chocolates?|chocolatier|bagels|empanadas|luncheonette|patisserie|trattoria|ristorante|gastropub|cocina|caters|brothers|avenue|street|manor|emporium)\b/i.test(permitName);
      if (!owner && !shopName && GIVEN_NAMES.has(words(permitName)[0]) && personShape(company) && sameName(permitName, company) && personShape(permitName)) {
        permitPerson = {
          name: company,
          title: "Permit applicant (sole proprietor)",
          confidence: "low",
          contactType: "personal",
          source: `NYC restaurant permit ${mine.camis}`,
          flags: [...flags, "permit-applicant-not-inspected-owner", "name-may-be-business"],
        };
      }
    }
  } catch (e) {
    step("nyc-restaurant-permits", "failed", String(e?.message ?? e).slice(0, 160));
  }
} else step("nyc-restaurant-permits", "skipped", isNyc ? "no house number in the address" : "not in New York City");

// ---- New York City: a DCWP license application at this address (ptev-4hud) ------------------
// The feed publishes the business name, premises address, status and a contact phone, and NO
// applicant name, so it can give a phone and an opening signal but never an owner. The phone is
// whoever filed the application (possibly an expediter), so it is medium confidence at best, and a
// number on applications at 3 or more addresses is a shared line (low). A withdrawn, denied or
// stale application, another business at the address, or the same name elsewhere is no match.
if (isNyc && houseNumber) {
  try {
    const num = address.match(/\d[\d-]*/)?.[0] ?? "";
    const since = new Date(Date.now() - 240 * 864e5).toISOString().slice(0, 10);
    const where = [`building_number='${sql(num)}'`, nycStreet("street"), `submission_date >= '${since}'`];
    if (boro) where.push(`borough='${boro}'`);
    const url = `https://data.cityofnewyork.us/resource/ptev-4hud.json?$select=application_id,business_name,application_type,status,submission_date,contact_phone,building_number,street&$where=${encodeURIComponent(where.join(" AND "))}&$order=submission_date DESC&$limit=100`;
    const page = await readPage(url);
    const rows = sodaRows(page, ["business_name", "building_number", "street"]);
    const atAddress = rows.filter((r) => sameAddress(`${r.building_number} ${r.street}`, address));
    const mine = atAddress.filter((r) => sameName(r.business_name, company) && !/withdraw|denied|reject|cancel|revok/i.test(String(r.status ?? "")))[0];
    if (!mine) step("nyc-dcwp-applications", "no-match", `${atAddress.length} application(s) at the address in 240 days, none live under this name`);
    else if (!validPhone(mine.contact_phone)) {
      step("nyc-dcwp-applications", "ok", `application ${mine.application_id} (${mine.application_type ?? "type unknown"}, ${mine.status ?? "status unknown"}); its phone is blank or malformed`);
      others.push({ kind: "opening-signal", name: mine.business_name, title: "DCWP license application (no applicant name published)", source: `NYC DCWP application ${mine.application_id}`, flags: ["application-not-proof-of-opening"] });
    } else {
      let shared = false;
      try {
        const u = `https://data.cityofnewyork.us/resource/ptev-4hud.json?$select=building_number,street&$where=${encodeURIComponent(`contact_phone='${phoneDigits(mine.contact_phone)}'`)}&$group=building_number,street&$limit=10`;
        shared = new Set(sodaRows(await readPage(u)).map((r) => addrKey(`${r.building_number} ${r.street}`))).size >= 3;
      } catch {}
      step("nyc-dcwp-applications", "ok", `application ${mine.application_id} (${mine.application_type ?? "type unknown"}, ${mine.status ?? "status unknown"}); the feed names no applicant${shared ? "; its phone is on applications at 3 or more addresses (a shared line)" : ""}`);
      pickPhone({ number: phoneDigits(mine.contact_phone), confidence: shared ? "low" : "medium", contactType: "business", source: `NYC DCWP license application ${mine.application_id}`, flags: ["applicant-phone", ...(shared ? ["shared-phone"] : [])] });
    }
  } catch (e) {
    step("nyc-dcwp-applications", "failed", String(e?.message ?? e).slice(0, 160));
  }
} else step("nyc-dcwp-applications", "skipped", isNyc ? "no house number in the address" : "not in New York City");

// ---- New York City: a recent DOB NOW sign filing corroborates a fit-out in progress --------
// A sign filing (data.cityofnewyork.us w9ak-ipjd, sign='YES') at this address in the last 120 days
// says a storefront is being fitted out. The roles are NOT the business's owner: `owner_*` is the
// PROPERTY owner (usually the landlord), the applicant is an architect or engineer, and the filing
// representative is an expediter. Each is published under its own role and flagged; none becomes
// `owner` or a phone. A description that is not a sign install (repair, removal) is ignored.
if (isNyc && houseNumber) {
  try {
    const num = address.match(/\d[\d-]*/)?.[0] ?? "";
    const since = new Date(Date.now() - 120 * 864e5).toISOString().slice(0, 10);
    const where = [`sign='YES'`, `house_no='${sql(num)}'`, nycStreet("street_name"), `filing_date >= '${since}'`];
    if (boro) where.push(`borough='${boro}'`);
    const url = `https://data.cityofnewyork.us/resource/w9ak-ipjd.json?$select=job_filing_number,house_no,street_name,borough,filing_date,filing_status,job_description,owner_first_name,owner_last_name,owner_s_business_name,applicant_business_name,filing_representative_business_name&$where=${encodeURIComponent(where.join(" AND "))}&$order=filing_date DESC&$limit=20`;
    const page = await readPage(url);
    const rows = sodaRows(page, ["house_no", "street_name"]);
    const REMOVE = /\b(remov|demol|repair|relocat|decommission)/i;
    const live = rows.filter((r) => sameAddress(`${r.house_no} ${r.street_name}`, address) && !REMOVE.test(String(r.job_description ?? "")) && !/withdraw|disapprov|revok|cancel/i.test(String(r.filing_status ?? "")));
    if (!live.length) step("nyc-sign-permits", "no-match", `${rows.length} sign filing(s) in 120 days on this street number, none usable at this address`);
    else {
      const r = live[0];
      const src = `NYC DOB NOW sign filing ${r.job_filing_number}`;
      step("nyc-sign-permits", "ok", `sign filing ${r.job_filing_number} dated ${String(r.filing_date).slice(0, 10)}: a fit-out is under way; the filing names a property owner and a design professional, not the business owner`);
      others.push({ kind: "opening-signal", name: r.applicant_business_name || "(applicant not named)", title: "Sign-permit applicant (design professional, not the owner)", source: src, flags: ["sign-permit-not-proof-of-opening", "contractor-or-applicant"] });
      const po = [r.owner_first_name, r.owner_last_name].filter(Boolean).join(" ").trim() || (r.owner_s_business_name && !/not applicable/i.test(r.owner_s_business_name) ? r.owner_s_business_name : "");
      if (po) others.push({ kind: "opening-signal", name: po, title: "Property owner on the sign filing (usually the landlord, not the business owner)", source: src, flags: ["property-owner-not-business-owner"] });
      if (r.filing_representative_business_name) others.push({ kind: "opening-signal", name: r.filing_representative_business_name, title: "Filing representative (permit expediter)", source: src, flags: ["contractor-or-applicant"] });
    }
  } catch (e) {
    step("nyc-sign-permits", "failed", String(e?.message ?? e).slice(0, 160));
  }
} else step("nyc-sign-permits", "skipped", isNyc ? "no house number in the address" : "not in New York City");

// ---- Los Angeles (city): the business tax registration names the registrant -------------
// Every business in the city registers for its tax account under its LEGAL name, with the trade
// name as `dba_name`. A sole proprietor's legal name is the person, so a registration under this
// name at this address whose legal name is a person's names the owner. A company legal name is
// kept as an entity lead. A legal name that is the business name itself and only LOOKS like a
// person ("Sacco", "Arko Iris") stays "low" unless it carries an initial or a suffix
// ("Danny K Bahng", "Warren Haywood II").
// A registered-agent SERVICE or a mail drop is never the owner, and its address is never the business's.
// Names: the big commercial agents and any "<x> registered agent(s)" / law or accounting office. Addresses:
// a PO box, a mailbox store ("PMB 123", "#123" at a UPS Store) or "c/o". An agent flagged here is dropped.
const AGENT_SERVICE = /\b(registered agents?|agent services?|corporation (system|service)s?|corp(oration)? service company|ct corporation|incorp services|legalzoom|northwest registered|harvard business services|cogency global|national registered agents|zenbusiness|legalinc|paracorp|business filings|united states corporation agents|corporate creations|attorneys?|law (office|firm)s?|esq|cpa|accounting|c\/o)\b/i;
const MAIL_DROP = /\b(p\.?\s?o\.?\s?box|pmb\s*\d+|mailbox|ups store|postnet|c\/o)\b/i;
const agentOffice = (name, addr) => AGENT_SERVICE.test(String(name ?? "")) || MAIL_DROP.test(String(addr ?? "")) || MAIL_DROP.test(String(name ?? ""));
const isLaCity = state === "CA" && town === "los angeles";
let laEntityRegistrant = null;
let laOnlyOne = false; // matched as the address's only registration, not by name
let laMailZip = "";
let laMailing = ""; // where the city sends that company's tax mail
if (isLaCity && houseNumber) {
  try {
    const where = `upper(street_address) like '${sql(houseNumber)} %${sql(streetWord)}%' AND location_end_date IS NULL`;
    const url = `https://data.lacity.org/resource/r4uk-afju.json?$select=location_account,business_name,dba_name,street_address,city,zip_code,mailing_address,mailing_zip_code,location_start_date&$where=${encodeURIComponent(where)}&$order=location_start_date DESC&$limit=200`;
    const page = await readPage(url);
    const rows = sodaRows(page, ["street_address"]);
    // The registrations include businesses in other cities (Torrance, Gardena): the ZIP, or with no ZIP
    // the city, has to agree.
    const inTown = (r) => (zip ? String(r.zip_code ?? "").slice(0, 5) === zip : fold(r.city ?? "") === town);
    const atAddress = rows.filter((r) => sameAddress(r.street_address, address) && inTown(r));
    for (const r of atAddress)
      if (personShape(r.business_name)) registrantsHere.push({ name: String(r.business_name).trim(), source: `City of Los Angeles business tax registration ${r.location_account}` });
    let mine = atAddress.filter((r) => sameName(r.dba_name ?? "", company) || sameName(r.business_name ?? "", company));
    // The full legal name was given: a sister company at the address ("3981 Meier Ground Owner LP") is not it.
    if (mine.some((r) => sameLegal(r.business_name, company))) mine = mine.filter((r) => sameLegal(r.business_name, company));
    // The city seldom prints the trade name, so "SACCO" is on file as "SACCO HOSPITALITY, INC". A COMPANY
    // that registered here in the last 180 days and leads with this business's own name word is it, when
    // it is the only one. A person's name never matches this way.
    if (!mine.length) {
      const drop = new Set([...(parts?.street ?? "").split(" "), ...words(town)]);
      const lead = (n) => { const w = words(n).filter((x) => !drop.has(x))[0] ?? ""; return w.length >= 5 && !TRADE.has(w) && !LOOSE_FILLER.has(w) && !BUSINESS_WORDS.test(w) && !/^\d/.test(w) ? w : ""; };
      const fresh = (r) => { const ms = Date.now() - Date.parse(r.location_start_date ?? ""); return ms < 180 * 864e5; };
      const kin = lead(company) ? atAddress.filter((r) => legalKey(r.business_name) && fresh(r) && lead(r.business_name) === lead(company)) : [];
      if (new Set(kin.map((r) => legalKey(r.business_name))).size === 1) mine = kin;
      // Nine registrations in ten show no trade name, so an unlike name says nothing. When the address has
      // ONE open registration and it is this new, it is this business's: against the health department's
      // owners of record, 21 of 23 such registrants were the owner (2026-12-25). Never for a unit address,
      // where the neighbours may simply not be registered.
      else if (atAddress.length === 1 && rows.length < 200 && fresh(atAddress[0]) && !/\b(suite|ste|unit|space|apt|rm|room|fl|floor)\b|#/i.test(farmRoads(address)) && !text(atAddress[0].dba_name)) {
        mine = atAddress;
        laOnlyOne = true;
      }
    }
    if (!mine.length) step("la-business-tax", "no-match", `${atAddress.length} open registrations at the address, none under this name`);
    else {
      const legalNames = [...new Map(mine.map((r) => String(r.business_name ?? "").trim()).filter(Boolean).map((n) => [legalKey(n) || n, n])).values()];
      const ambiguousAlias = legalNames.length > 1;
      for (const candidate of mine)
        addEntityEdge({ dba: candidate.dba_name || company, legalName: candidate.business_name, source: `City of Los Angeles business tax registration ${candidate.location_account}`, status: ambiguousAlias ? "ambiguous" : "current", flags: ambiguousAlias ? ["ambiguous-alias"] : [] });
      const r = mine[0];
      const legal = String(r.business_name ?? "").trim();
      const hasDba = !!r.dba_name && !sameName(r.dba_name, legal);
      const strongPerson = personShape(legal) && (hasDba || laOnlyOne || hasInitialOrSuffix(legal));
      if (ambiguousAlias) {
        step("la-business-tax", "ambiguous", `${mine.length} current registrations map this DBA to ${legalNames.length} legal names; refusing an owner`);
        for (const name of legalNames) others.push({ kind: "entity", name, title: "Ambiguous current registrant", source: "City of Los Angeles business tax registrations", flags: ["ambiguous-alias"] });
      } else if (personShape(legal)) {
        step("la-business-tax", "ok", `account ${r.location_account}: registered to ${legal}${hasDba ? ` doing business as ${r.dba_name}` : ""}${laOnlyOne ? "; the only open registration at this address, and new" : ""}`);
        owner = {
          name: legal,
          title: "Sole proprietor (city tax registration)",
          confidence: strongPerson ? "medium" : "low",
          contactType: "personal",
          source: `City of Los Angeles business tax registration ${r.location_account}`,
          flags: strongPerson ? (laOnlyOne ? ["only-registration-at-address"] : []) : ["name-may-be-business"],
        };
      } else {
        laEntityRegistrant = legal || "an unnamed entity";
        laMailing = text(r.mailing_address);
        laMailZip = text(r.mailing_zip_code).slice(0, 5);
        step("la-business-tax", "entity-only", `account ${r.location_account}: registered to ${legal || "an unnamed entity"}`);
        if (legal && !sameName(legal, company)) others.push({ kind: "entity", name: legal, title: "Registered business", source: `City of Los Angeles business tax registration ${r.location_account}` });
      }
    }
  } catch (e) {
    step("la-business-tax", "failed", String(e?.message ?? e).slice(0, 160));
  }
} else step("la-business-tax", "skipped", isLaCity ? "no house number in the address" : "not in the City of Los Angeles");

// ---- Seattle: the business license names its ownership type, legal name and a phone ----------
// The city's license record says outright whether the business is a sole proprietorship, so its
// legal name ("CERVINO JON", filed last name first) IS the owner: "high". An LLC or corporation is
// an entity lead. The license phone is the one the applicant gave the city: "high", unless the same
// number is on licenses at 3 or more addresses (a chain's or a registered agent's shared line).
const isSeattle = state === "WA" && town === "seattle";
let waEntity = null; // { ubi, legal, src }: an LLC or corporation the city license names, for the state register below
if (isSeattle && houseNumber) {
  try {
    const soql = (where, select, extra = "") =>
      readPage(`https://data.seattle.gov/resource/wnbq-64tb.json?$select=${select}&$where=${encodeURIComponent(where)}${extra}`)
        .then((pg) => sodaRows(pg));
    const rows = await soql(
      `upper(street_address) like '${sql(houseNumber)} %${sql(streetWord)}%'`,
      "city_account_number,business_legal_name,trade_name,ownership_type,ubi,business_phone,street_address,zip,license_start_date",
      "&$order=license_start_date DESC&$limit=50",
    );
    const atAddress = rows.filter((r) => sameAddress(r.street_address, address) && (!zip || String(r.zip ?? "").slice(0, 5) === zip));
    const mine = atAddress.filter((r) => sameName(r.trade_name ?? "", company) || sameName(r.business_legal_name ?? "", company));
    if (!mine.length) step("seattle-licenses", "no-match", `${atAddress.length} licenses at the address, none under this name`);
    else {
      const r = mine[0];
      const legal = String(r.business_legal_name ?? "").trim();
      const sole = /sole proprietor/i.test(r.ownership_type ?? "");
      const src = `City of Seattle business license ${r.city_account_number}`;
      addEntityEdge({ dba: r.trade_name || company, legalName: legal, source: src });
      step("seattle-licenses", "ok", `license ${r.city_account_number}: ${r.ownership_type ?? "ownership not stated"}, legal name ${legal}${r.ubi ? `, UBI ${r.ubi}` : ""}`);
      if (sole && personShape(legal)) {
        // Filed last name first: "CERVINO JON" -> "JON CERVINO".
        const w = legal.split(/\s+/);
        owner = { name: [...w.slice(1), w[0]].join(" "), title: "Sole proprietor", confidence: "high", contactType: "personal", source: src, flags: [] };
      } else if (sole) {
        owner = { name: legal, title: "Sole proprietor", confidence: "low", contactType: "personal", source: src, flags: ["name-may-be-business"] };
      } else if (legal && !sameName(legal, company)) others.push({ kind: "entity", name: legal, title: r.ownership_type ?? "Registered business", source: src });
      const ubiDigits = String(r.ubi ?? "").replace(/\D/g, "");
      if (/llc|corporation|\bcorp\b|pllc|incorporated/i.test(r.ownership_type ?? "") && ubiDigits.length >= 9) waEntity = { ubi: ubiDigits.slice(0, 9), legal, src };
      if (validPhone(r.business_phone)) {
        let shared = false;
        try {
          const same = await soql(`business_phone='${sql(phoneDigits(r.business_phone))}'`, "street_address", "&$group=street_address&$limit=10");
          shared = new Set(same.map((x) => addrKey(x.street_address))).size >= 3;
        } catch {}
        pickPhone({ number: phoneDigits(r.business_phone), confidence: shared ? "low" : "high", contactType: sole ? "personal" : "business", source: src, flags: shared ? ["shared-phone"] : [] });
      }
    }
  } catch (e) {
    step("seattle-licenses", "failed", String(e?.message ?? e).slice(0, 160));
  }
} else step("seattle-licenses", "skipped", isSeattle ? "no house number in the address" : "not in Seattle");

// ---- New Orleans: the city's occupational license names the license holder and a phone -------
// data.nola.gov hjcd-grvu: `ownername` is the licence holder, cut at 30 characters (an entity
// "CORE LAB SERVICES, LLC DBA COR" or a person). An entity is a lead, never an owner. A person-shaped
// holder with no entity suffix is "medium": the field says who holds the licence, not who runs it.
const isNola = state === "LA" && town === "new orleans";
if (isNola && houseNumber) {
  try {
    const where = `upper(address) like '${sql(houseNumber)} %${sql(streetWord)}%'`;
    const rows = sodaRows(await readPage(`https://data.nola.gov/resource/hjcd-grvu.json?$select=businessname,ownername,businesstype,businesslicensenumber,address,zip,phonenumber,businessstartdate&$where=${encodeURIComponent(where)}&$order=businessstartdate DESC&$limit=50`));
    const atAddress = rows.filter((r) => sameAddress(r.address, address) && (!zip || String(r.zip ?? "").slice(0, 5) === zip));
    const mine = atAddress.filter((r) => sameName(r.businessname ?? "", company) || sameName(r.ownername ?? "", company));
    if (!mine.length) step("nola-licenses", "no-match", `${atAddress.length} licenses at the address, none under this name`);
    else {
      const r = mine[0];
      const holder = String(r.ownername ?? "").trim();
      const src = `City of New Orleans occupational license ${r.businesslicensenumber}`;
      step("nola-licenses", "ok", `license ${r.businesslicensenumber}: holder ${holder || "not stated"}, started ${String(r.businessstartdate ?? "").slice(0, 10)}`);
      const entity = /\b(llc|l\.l\.c|inc|corp|co|ltd|lp|llp|pllc|dba|company|group|holdings)\b/i.test(holder);
      if (holder && !entity && personShape(holder)) {
        owner = { name: holder, title: "License holder", confidence: "medium", contactType: "personal", source: src, flags: [] };
      } else if (holder && !sameName(holder, company)) others.push({ kind: "entity", name: holder, title: "License holder", source: src });
      if (validPhone(r.phonenumber)) {
        let shared = false;
        try {
          const same = sodaRows(await readPage(`https://data.nola.gov/resource/hjcd-grvu.json?$select=address&$where=${encodeURIComponent(`phonenumber='${sql(r.phonenumber)}'`)}&$group=address&$limit=10`));
          shared = new Set(same.map((x) => addrKey(x.address))).size >= 3;
        } catch {}
        pickPhone({ number: phoneDigits(r.phonenumber), confidence: shared ? "low" : "high", contactType: entity ? "business" : "personal", source: src, flags: shared ? ["shared-phone"] : [] });
      }
    }
  } catch (e) {
    step("nola-licenses", "failed", String(e?.message ?? e).slice(0, 160));
  }
} else step("nola-licenses", "skipped", isNola ? "no house number in the address" : "not in New Orleans");

// ---- Orlando: the city's business tax receipt names the owner on file and a phone ---------------
// data.cityoforlando.net 7388-4re5: `business_owner_name` is usually the entity ("CGW US LLC"), sometimes
// a person; `phone` is the number the owner gave the city (some are the owner's own out-of-area cell).
// An entity is a lead, never an owner; a person-shaped owner with no entity suffix is "medium".
const isOrlando = state === "FL" && town === "orlando";
if (isOrlando && houseNumber) {
  try {
    const where = `upper(business_address) like '${sql(houseNumber)} %${sql(streetWord)}%'`;
    const rows = sodaRows(await readPage(`https://data.cityoforlando.net/resource/7388-4re5.json?$select=business_name,business_owner_name,business_address,phone,business_email,license_status,case_number,business_open_date,license_type&$where=${encodeURIComponent(where)}&$order=business_open_date DESC&$limit=50`));
    const atAddress = rows.filter((r) => sameAddress(String(r.business_address ?? "").replace(/,.*$/, ""), address));
    const mine = atAddress.filter((r) => sameName(r.business_name ?? "", company) || sameName(r.business_owner_name ?? "", company));
    if (!mine.length) step("orlando-tax-receipts", "no-match", `${atAddress.length} business tax receipts at the address, none under this name`);
    else {
      // An open receipt beats a closed one (a closed one at the address may be the last tenant's); the
      // business's own receipt beats a staff member's ("DANIEL BATISTA/BRENNAN MANNA ..."); newest dated first.
      const open = (x) => /open/i.test(x.license_status ?? "");
      const rank = (x) => (open(x) ? 0 : 2) + (String(x.business_name ?? "").includes("/") ? 1 : 0);
      const date = (x) => String(x.business_open_date ?? "");
      const r = [...mine].sort((a, b) => rank(a) - rank(b) || date(b).localeCompare(date(a)))[0];
      // A firm files one receipt per staff member at one address, each with its own line: when the open
      // receipts disagree on the phone, none of them is THE business's number.
      const cleanPhone = (v) => String(v ?? "").replace(/\s*(x|ext\.?)\s*\d+$/i, "");
      const openPhones = new Set(mine.filter(open).map((x) => cleanPhone(x.phone)).filter(validPhone).map(phoneDigits));
      const closed = !/open/i.test(r.license_status ?? "");
      const holder = String(r.business_owner_name ?? "").trim();
      const src = `City of Orlando business tax receipt ${r.case_number}`;
      step("orlando-tax-receipts", "ok", `receipt ${r.case_number} (${r.license_status ?? "status unknown"}): owner ${holder || "not stated"}, opened ${String(r.business_open_date ?? "").slice(0, 10)}`);
      const entity = ENTITY_WORDS.test(holder) || /\b(dba|group|holdings)\b/i.test(holder);
      if (holder && !entity && personShape(holder) && !sameName(holder, company)) {
        const cand = { name: holder, title: "Owner on the business tax receipt", confidence: closed ? "low" : "medium", contactType: "personal", source: src, flags: closed ? ["receipt-closed"] : [] };
        if (!owner || (owner.confidence === "low" && cand.confidence !== "low")) {
          if (owner) others.push({ kind: "owner", ...owner });
          owner = cand;
        } else others.push({ kind: "owner", ...cand });
      } else if (holder && !sameName(holder, company)) {
        others.push({ kind: "entity", name: holder, title: "Owner on the business tax receipt", source: src });
        addEntityEdge({ dba: r.business_name, legalName: holder, source: src, closed });
      }
      // The email the business gave the city (about 12% of receipts carry one). Same exact name + address
      // match as the phone; staff-per-person receipts ("A B/FIRM") share the firm's inbox, so it is the
      // business's own only when the receipt is open. Closed: "low". Formation-service inboxes are dropped.
      const receiptEmail = String(r.business_email ?? "").trim().toLowerCase();
      if (!email && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(receiptEmail) && !NOT_A_CONTACT.test(receiptEmail) && !/registeredagent|incfile|bizee|legalzoom|zenbusiness|bizfilings|corpnet|filing|compliance/.test(receiptEmail)) {
        email = { address: receiptEmail, confidence: closed ? "low" : "medium", contactType: /@(gmail|yahoo|hotmail|outlook|icloud|aol|live|msn|comcast)\./.test(receiptEmail) ? "personal" : "business", source: `${src}: the email the business gave the city`, flags: ["city-license", ...(closed ? ["receipt-closed"] : [])] };
      }
      const filed = cleanPhone(r.phone);
      if (validPhone(filed)) {
        let shared = openPhones.size > 1;
        if (!shared) try {
          const same = sodaRows(await readPage(`https://data.cityoforlando.net/resource/7388-4re5.json?$select=business_address&$where=${encodeURIComponent(`phone='${sql(r.phone)}'`)}&$limit=20`));
          shared = new Set(same.map((x) => addrKey(String(x.business_address ?? "").replace(/,.*$/, "")))).size >= 3;
        } catch {}
        const personal = !!holder && !entity && personShape(holder);
        pickPhone({ number: phoneDigits(filed), confidence: shared || closed ? "low" : "high", contactType: personal ? "personal" : "business", source: src, flags: [...(openPhones.size > 1 ? ["several-phones-on-file"] : shared ? ["shared-phone"] : []), ...(closed ? ["receipt-closed"] : [])] });
      }
    }
  } catch (e) {
    step("orlando-tax-receipts", "failed", String(e?.message ?? e).slice(0, 160));
  }
} else step("orlando-tax-receipts", "skipped", isOrlando ? "no house number in the address" : "not in Orlando");

// A Florida licensee field often holds a second sign name instead of a person ("Pronto Pups", "Golden
// Scoop"). No word here is a surname, so a "Vanessa Sweet" or a "Scott Link" still counts.
const TRADE_NAME = /\b(scoops?|pups?|snacks?|sweets|s'?mores?|smoothies?|paradise|frooty|casa|nonna|taquitos?|tacos?|taqueria|loco|catering|dreams|bagels?|cuppa|farmer|nation|flea|hotel|entrees?|uncle|frenchy|creamery|bakeshop|eats|bites|treats|delights?|empanadas?|arepas?|cuisine|flavou?rs?|truck|wings|bbq|seafood|juice|bro|bros|italian|caribbean)\b/i;

// ---- Florida: the restaurant division's plan reviews and new licenses, statewide -------------
// A plan review carries the applicant's phone and email before the place opens; a new license names
// the licensee. Applications are often filed by permit expediters, so a number or mailbox listed for
// three or more addresses is a filer's, not this business's.
if (state === "FL" && houseNumber) {
  try {
    const florida = (fn, args) => spend("page", "https://www2.myfloridalicense.com/", () => bowmark.providers.myfloridalicense_com[fn](args));
    const [licensed, planned] = await Promise.all(["newRestaurants", "planReviews"].map((fn) => florida(fn, { address, limit: 50 })));
    const here = [...licensed.map((r) => ({ ...r, list: "license" })), ...planned.map((r) => ({ ...r, list: "plan-review permit application" }))].filter((r) => (zip && r.zip === zip) || (town && fold(r.city) === town) || (!zip && !town));
    const mine = here.filter((r) => sameName(r.name, company) || sameName(r.legalName ?? "", company));
    if (!mine.length) step("florida-restaurant-records", "no-match", `${here.length} plan review(s) or license(s) at the address, none under this name`);
    else {
      const src = (r) => `Florida restaurant ${r.list}${r.date ? ` dated ${r.date}` : ""}`;
      step("florida-restaurant-records", "ok", `${mine.length} record(s) for this name at this address`);
      for (const r of mine) {
        const holder = String(r.legalName ?? "").trim();
        // The company's own full legal name is what ties its state filing to this address.
        if (!holder || (sameName(holder, company) && !legalKey(holder))) continue;
        if (!ENTITY_WORDS.test(holder) && personShape(holder) && !TRADE_NAME.test(holder) && !sameName(holder, company)) {
          const cand = { name: holder, title: r.list === "license" ? "Licensee on the restaurant license" : "Applicant on the kitchen plan review", confidence: "medium", contactType: "personal", source: src(r), flags: [] };
          if (!owner || owner.confidence === "low") {
            if (owner) others.push({ kind: "owner", ...owner });
            owner = cand;
          } else if (!sameName(owner.name, holder)) others.push({ kind: "owner", ...cand });
        } else {
          addEntityEdge({ dba: r.name, legalName: holder, source: src(r) });
          // The licensee company is the one whose state filing names the owner.
          if (legalKey(holder)) others.push({ kind: "entity", name: holder, title: "Company on the restaurant record", source: src(r) });
        }
      }
      // How many addresses list this number or mailbox in either file.
      const spread = async (contact) => {
        const rows = (await Promise.all(["newRestaurants", "planReviews"].map((fn) => florida(fn, { contact, limit: 50 })))).flat();
        return new Set(rows.map((x) => `${addrKey(x.address)}|${x.zip}`)).size;
      };
      const newest = [...mine].sort((a, b) => String(b.date ?? "").localeCompare(String(a.date ?? "")));
      const filed = newest.flatMap((r) => [r.contactPhone, r.phone].map((n) => ({ n, r }))).find((x) => x.n && validPhone(x.n));
      if (filed) {
        const shared = (await spread(filed.n)) >= 3;
        pickPhone({ number: phoneDigits(filed.n), confidence: shared ? "low" : "high", contactType: "business", source: src(filed.r), flags: shared ? ["permit-filer-phone"] : [] });
      }
      // The licensee company's own page at the Division of Corporations names its managers and officers.
      const companyName = newest.map((r) => String(r.legalName ?? "").trim()).find((n) => legalKey(n));
      if (companyName && (!owner || owner.confidence === "low")) {
        try {
          const found = await readPage(`https://search.sunbiz.org/Inquiry/CorporationSearch/SearchResults?inquiryType=EntityName&searchNameOrder=${encodeURIComponent(companyName.toUpperCase().replace(/[^A-Z0-9]/g, ""))}&searchTerm=${encodeURIComponent(companyName)}`, { format: "html" });
          const unescape = (t) => t.replace(/&#39;/g, "'").replace(/&amp;/g, "&").replace(/&quot;/g, '"');
          const hit = [...String(found.content).matchAll(/href="(\/Inquiry\/CorporationSearch\/SearchResultDetail[^"]+)"[^>]*>([^<]+)</g)].find((m) => legalKey(unescape(m[2])) === legalKey(companyName));
          if (!hit) step("florida-corporation", "no-match", `no company named exactly ${companyName}`);
          else {
            const detail = String((await readPage(`https://search.sunbiz.org${unescape(hit[1])}`)).content);
            const people = [...detail.matchAll(/Title\s+([A-Z][A-Z ,/&.-]*?)\s*\n\s*\n\s*([A-Z][A-Z'. -]*), ([A-Z][A-Z'. -]*?)\s*\n/g)]
              .map((m) => ({ title: m[1].trim(), name: `${m[3]} ${m[2]}`.replace(/\s+/g, " ").trim() }))
              .filter((x) => personShape(x.name) && !agentOffice(x.name, ""));
            const unique = people.filter((x, i) => people.findIndex((y) => y.name === x.name) === i);
            step("florida-corporation", unique.length ? "ok" : "empty", `${companyName}: ${unique.length} person(s) named`);
            if (unique.length) {
              const src = `Florida Division of Corporations filing of ${companyName}`;
              if (owner) others.push({ kind: "owner", ...owner });
              owner = { name: unique[0].name, title: `${unique[0].title} (state company filing)`, confidence: "medium", contactType: "personal", source: src, flags: unique.length > 1 ? ["several-owners"] : [] };
              for (const x of unique.slice(1)) others.push({ kind: "person", name: x.name, title: x.title, source: src });
            }
          }
        } catch (e) {
          step("florida-corporation", "failed", String(e?.message ?? e).slice(0, 160));
        }
      }
      const mailed = newest.flatMap((r) => [r.contactEmail, r.email].map((a) => ({ a, r }))).find((x) => x.a && !NOT_A_CONTACT.test(x.a) && !/permit|expedit|filing|architect|consult|drafting|registeredagent/.test(x.a));
      if (!email && mailed && (await spread(mailed.a)) < 3) {
        email = { address: mailed.a, confidence: "medium", contactType: /@(gmail|yahoo|hotmail|outlook|icloud|aol|live|msn|comcast)\./.test(mailed.a) ? "personal" : "business", source: `${src(mailed.r)}: the email on the application`, flags: ["state-application"] };
      }
    }
  } catch (e) {
    step("florida-restaurant-records", "failed", String(e?.message ?? e).slice(0, 160));
  }
} else step("florida-restaurant-records", "skipped", state === "FL" ? "no house number in the address" : "not in Florida");

// ---- Boston: the Licensing Board's alcohol licenses name the licensee, a manager and a phone ----
// data.boston.gov "Section 12 Licenses (Alcohol)": `applicant` is the licensee (usually the entity),
// `manager` the person the board has on file to run the premises, `day_phone` a number the owner gave
// the board. A named manager is "medium": the board records who runs the bar, not who owns it.
const isBoston = state === "MA" && /^(boston|east boston|dorchester|roxbury|south boston|charlestown|jamaica plain|brighton|allston|hyde park|roslindale|west roxbury|mattapan)$/.test(town);
if (isBoston && houseNumber && streetWord) {
  try {
    const q = `SELECT business_name,dba_name,applicant,manager,day_phone,address,zip,status,license_num,expires FROM "aab353c1-c797-4053-a3fc-e893f5ccf547" WHERE address ILIKE '%${sql(streetWord)}%' AND status = 'Active' LIMIT 200`;
    const page = await readPage(`https://data.boston.gov/api/3/action/datastore_search_sql?sql=${encodeURIComponent(q)}`);
    const body = jsonBody(page);
    if (!body?.success || !Array.isArray(body?.result?.records)) throw new Error("source did not return records");
    const rows = body.result.records;
    const atAddress = rows.filter((r) => sameAddress(r.address, address) && (!zip || String(r.zip ?? "").slice(0, 5) === zip));
    const mine = atAddress.filter((r) => [r.business_name, r.dba_name, r.applicant].some((n) => n && sameName(String(n), company)));
    if (!mine.length) step("boston-licenses", "no-match", `${atAddress.length} alcohol licenses at the address, none under this name`);
    else {
      const r = mine[0];
      const src = `City of Boston Licensing Board alcohol license ${r.license_num}`;
      const manager = String(r.manager ?? "").trim();
      const licensee = String(r.applicant ?? "").trim();
      step("boston-licenses", "ok", `license ${r.license_num}: licensee ${licensee || "not stated"}, manager ${manager || "not stated"}`);
      if (manager && personShape(manager)) {
        owner = { name: manager, title: "Manager on the alcohol license", confidence: "medium", contactType: "personal", source: src, flags: [] };
      }
      if (licensee && !sameName(licensee, company)) {
        if (personShape(licensee) && !owner) owner = { name: licensee, title: "Licensee", confidence: "medium", contactType: "personal", source: src, flags: [] };
        else others.push({ kind: "entity", name: licensee, title: "Licensee", source: src });
      }
      if (validPhone(r.day_phone)) pickPhone({ number: phoneDigits(r.day_phone), confidence: "high", contactType: "business", source: src, flags: [] });
    }
  } catch (e) {
    step("boston-licenses", "failed", String(e?.message ?? e).slice(0, 160));
  }
} else step("boston-licenses", "skipped", isBoston ? "no house number in the address" : "not in Boston");

// ---- San Francisco: the Treasurer's registered business locations name the owner of record ---------
// data.sf.gov g8m3-pdis: `ownership_name` is who holds the registration (an entity, or a sole
// proprietor filed surname first: "Chow Edward V"), `dba_name` the trade name. No phone. A location
// with an end date is closed, so it only reaches "low" (it may be the last tenant's).
const isSanFrancisco = state === "CA" && town === "san francisco";
if (isSanFrancisco && houseNumber) {
  try {
    const where = `upper(full_business_address) like '${sql(houseNumber)} %${sql(streetWord)}%'`;
    const rows = sodaRows(await readPage(`https://data.sf.gov/resource/g8m3-pdis.json?$select=ownership_name,dba_name,full_business_address,business_zip,certificate_number,dba_start_date,dba_end_date,location_end_date&$where=${encodeURIComponent(where)}&$order=dba_start_date DESC&$limit=100`));
    const atAddress = rows.filter((r) => sameAddress(String(r.full_business_address ?? ""), address));
    const mine = atAddress.filter((r) => sameName(r.dba_name ?? "", company) || sameName(r.ownership_name ?? "", company));
    if (!mine.length) step("sf-registered-business", "no-match", `${atAddress.length} registered businesses at the address, none under this name`);
    else {
      const closedRow = (x) => !!(x.dba_end_date || x.location_end_date);
      const r = [...mine].sort((a, b) => Number(closedRow(a)) - Number(closedRow(b)) || String(b.dba_start_date ?? "").localeCompare(String(a.dba_start_date ?? "")))[0];
      const closed = closedRow(r);
      const holder = String(r.ownership_name ?? "").trim();
      const src = `City of San Francisco registered business certificate ${r.certificate_number}`;
      step("sf-registered-business", "ok", `certificate ${r.certificate_number} (${closed ? "closed" : "open"}): owner ${holder || "not stated"}, started ${String(r.dba_start_date ?? "").slice(0, 10)}`);
      const entity = ENTITY_WORDS.test(holder) || /\b(dba|group|holdings|apts?)\b/i.test(holder);
      if (holder && !sameName(holder, company)) {
        if (!entity && personShape(holder)) {
          const cand = { name: holder, title: "Owner on the business registration (filed surname first)", confidence: closed ? "low" : "medium", contactType: "personal", source: src, flags: closed ? ["registration-closed"] : [] };
          if (!owner || (owner.confidence === "low" && cand.confidence !== "low")) {
            if (owner) others.push({ kind: "owner", ...owner });
            owner = cand;
          } else others.push({ kind: "owner", ...cand });
        } else {
          others.push({ kind: "entity", name: holder, title: "Owner on the business registration", source: src });
          addEntityEdge({ dba: r.dba_name, legalName: holder, source: src, closed });
        }
      }
    }
  } catch (e) {
    step("sf-registered-business", "failed", String(e?.message ?? e).slice(0, 160));
  }
} else step("sf-registered-business", "skipped", isSanFrancisco ? "no house number in the address" : "not in San Francisco");

// ---- Philadelphia: the commercial activity license names the person who filed it --------------
// OpenDataPhilly business_licenses (Carto, phl.carto.com): `legalname` is the filer (an entity or an
// individual), `ownercontact1name`/`ownercontact2name` the people the filer named on the license
// (about 8 in 10 recent food licenses have one). No phone. A license that is not Active (expired,
// revoked) may be the last tenant's, so it only reaches "low". An entity is a lead, never an owner.
const isPhiladelphia = state === "PA" && town === "philadelphia";
if (isPhiladelphia && houseNumber && streetWord) {
  try {
    // A numbered street is stored with its suffix ("63RD"), which the parsed street word drops.
    const like = /^\d+$/.test(streetWord) ? ` ${streetWord}__ ` : streetWord;
    const q = `SELECT address,zip,licensetype,licensenum,licensestatus,initialissuedate,mostrecentissuedate,legalname,legalentitytype,business_name,ownercontact1name,ownercontact2name FROM business_licenses WHERE upper(address) LIKE '%${sql(like)}%'${/^\d{5}$/.test(zip) ? ` AND zip LIKE '${zip}%'` : ""} ORDER BY mostrecentissuedate DESC LIMIT 200`;
    const page = await readPage(`https://phl.carto.com/api/v2/sql?q=${encodeURIComponent(q)}`);
    const body = jsonBody(page);
    if (!Array.isArray(body?.rows)) throw new Error(`source returned no rows list${body?.error ? `: ${JSON.stringify(body.error).slice(0, 100)}` : ""}`);
    const atAddress = body.rows.filter((r) => sameAddress(String(r.address ?? ""), address));
    const mine = atAddress.filter((r) => sameName(r.business_name ?? "", company) || sameName(r.legalname ?? "", company));
    if (!mine.length) step("philadelphia-licenses", "no-match", `${atAddress.length} licenses at the address, none under this name`);
    else {
      const activeRow = (x) => /^active$/i.test(String(x.licensestatus ?? ""));
      const r = [...mine].sort((a, b) => Number(!activeRow(a)) - Number(!activeRow(b)) || String(b.mostrecentissuedate ?? "").localeCompare(String(a.mostrecentissuedate ?? "")))[0];
      const closed = !activeRow(r);
      const src = `City of Philadelphia business license ${r.licensenum}`;
      const filer = String(r.legalname ?? "").trim();
      const people = [r.ownercontact1name, r.ownercontact2name].map((n) => String(n ?? "").replace(/\s+/g, " ").trim()).filter(Boolean);
      step("philadelphia-licenses", "ok", `license ${r.licensenum} (${r.licensestatus ?? "status unknown"}): filed by ${filer || "not stated"}${people.length ? `, contact ${people[0]}` : ""}`);
      const asOwner = (name, title) => {
        const cand = { name, title, confidence: closed ? "low" : "medium", contactType: "personal", source: src, flags: closed ? ["license-not-active"] : [] };
        if (!owner || (owner.confidence === "low" && cand.confidence !== "low")) {
          if (owner) others.push({ kind: "owner", ...owner });
          owner = cand;
        } else others.push({ kind: "owner", ...cand });
      };
      const filerIsEntity = ENTITY_WORDS.test(filer) || String(r.legalentitytype ?? "").toLowerCase() === "company";
      if (!filerIsEntity && filer && personShape(filer) && !sameName(filer, company)) asOwner(filer, "Individual who holds the business license");
      else if (filer && filerIsEntity && !sameName(filer, company)) {
        others.push({ kind: "entity", name: filer, title: "Filer of the business license", source: src });
        addEntityEdge({ dba: r.business_name, legalName: filer, source: src, closed });
      }
      for (const p of people) {
        if (personShape(p) && !sameName(p, company)) asOwner(p, "Person named on the business license");
        else if (p && !personShape(p)) others.push({ kind: "entity", name: p, title: "Named on the business license", source: src });
      }
    }
  } catch (e) {
    step("philadelphia-licenses", "failed", String(e?.message ?? e).slice(0, 160));
  }
} else step("philadelphia-licenses", "skipped", isPhiladelphia ? "no house number and street in the address" : "not in Philadelphia");

// ---- Washington DC: the basic business license names the owner or the filer -----------------------
// opendata.dc.gov "Basic Business Licenses": a sole proprietor's row carries the owner's name; a
// company's carries its registered agent. The agent is "medium" only when the license bills to this
// storefront (a small operator filing for themselves), else "low". No phone. The quadrant is part of
// the street: "406 H St NE" and "406 H St NW" are different places.
const isDc = state === "DC";
if (isDc && houseNumber && streetWord) {
  try {
    const street1 = (a) => String(a ?? "").replace(/\./g, "").split(/,\s*washington/i)[0];
    const quadrant = (a) => /\b(NE|NW|SE|SW)\b/i.exec(street1(a))?.[1].toUpperCase() ?? "";
    // "1747 Pennsylvania Ave NW, Suite 1000" is a law office, not the ground-floor business.
    const unit = (a) => street1(a).split(",").slice(1).join("").replace(/\b(suite|ste|unit)\b/gi, "").replace(/[^a-z0-9]/gi, "").toLowerCase();
    const NOT_A_FILER = /\b(registered|agents?|resigned|compliance|filings?|services?|legal|corporate|rent)\b/i;
    const here = (a) => sameAddress(String(a ?? ""), address) && (!quadrant(a) || !quadrant(address) || quadrant(a) === quadrant(address));
    // A lettered street ("920 I St") is one character, so it has to match as a whole word.
    const like = (pattern) => `UPPER(PREMISEADDRESS) LIKE '${pattern}'`;
    const num = sql(houseNumber), road = sql(streetWord);
    const street = /^[A-Z]$/.test(streetWord) ? `(${like(`${num} ${road} %`)} OR ${like(`${num} % ${road} %`)})` : like(`${num} %${road}%`);
    const where = `${street} AND LICENSESTATUS='Active'`;
    const q = new URLSearchParams({ where, outFields: "CUSTOMERNUMBER,ENTITYNAME,ENTITYTRADENAME,PREMISEADDRESS,BILLINGADDRESS,BUSINESSOWNERFIRSTNAME,BUSINESSOWNERLASTNAME,AGENTFIRSTNAME,AGENTLASTNAME,AGENTENTITY,INITIALISSUEDATE", orderByFields: "INITIALISSUEDATE DESC", resultRecordCount: "200", returnGeometry: "false", f: "json" });
    const page = await readPage(`https://maps2.dcgis.dc.gov/dcgis/rest/services/FEEDS/DCRA/FeatureServer/0/query?${q}`);
    const body = jsonBody(page);
    if (body?.error || !Array.isArray(body?.features)) throw new Error(`source did not return features${body?.error?.message ? `: ${body.error.message}` : ""}`);
    const atAddress = body.features.map((f) => f.attributes ?? {}).filter((r) => here(r.PREMISEADDRESS));
    const clean = (v) => (/^n\/a$/i.test(text(v)) ? "" : text(v));
    const mine = atAddress.filter((r) => [clean(r.ENTITYTRADENAME), clean(r.ENTITYNAME)].some((n) => n && sameNameHere(n, company, address, town)));
    const holders = new Set(mine.map((r) => fold(clean(r.ENTITYNAME)) || r.CUSTOMERNUMBER));
    if (!mine.length) step("dc-business-license", "no-match", `${atAddress.length} active licenses at the address, none under this name`);
    else if (holders.size > 1) step("dc-business-license", "ambiguous", "several license holders trade under this name at the address; refusing to pick one");
    else {
      const r = mine[0];
      const src = `District of Columbia basic business license, customer ${r.CUSTOMERNUMBER}`;
      const entity = clean(r.ENTITYNAME);
      const personal = (first, last) => [first, last].map(text).filter(Boolean).join(" ").toLowerCase().replace(/(^|[\s-]|\bo')([a-z])/g, (_, a, b) => a + b.toUpperCase());
      const named = mine.map((x) => personal(x.BUSINESSOWNERFIRSTNAME, x.BUSINESSOWNERLASTNAME)).find(personShape);
      const agentRow = mine.find((x) => text(x.AGENTLASTNAME) && (!text(x.AGENTENTITY) || personShape(x.AGENTENTITY)) && !NOT_A_FILER.test(`${x.AGENTFIRSTNAME} ${x.AGENTLASTNAME} ${text(x.AGENTENTITY)}`));
      const agent = agentRow ? personal(agentRow.AGENTFIRSTNAME, agentRow.AGENTLASTNAME) : "";
      step("dc-business-license", "ok", `customer ${r.CUSTOMERNUMBER}: ${entity || "no entity"}${named ? `, owner ${named}` : agent ? `, agent ${agent}` : ", no person named"}`);
      if (entity && !sameName(entity, company)) {
        others.push({ kind: "entity", name: entity, title: "License holder", source: src });
        addEntityEdge({ dba: clean(r.ENTITYTRADENAME) || company, legalName: entity, source: src });
      }
      let cand = named ? { name: named, title: "Owner on the business license", confidence: "medium", contactType: "personal", source: src, flags: [] } : null;
      if (!cand && agent && personShape(agent)) {
        const billing = String(agentRow.BILLINGADDRESS ?? "");
        const atStorefront = here(billing) && /washington/i.test(billing) && (!unit(billing) || unit(billing) === unit(agentRow.PREMISEADDRESS));
        cand = { name: agent, title: "Registered agent", confidence: atStorefront ? "medium" : "low", contactType: "personal", source: src, flags: ["registry-filer"] };
        if (atStorefront) {
          // A person filing for many companies is a filer for hire, not this storefront's operator.
          try {
            const upper = (v) => sql(text(v).toUpperCase());
            const list = new URLSearchParams({ where: `UPPER(AGENTFIRSTNAME)='${upper(agentRow.AGENTFIRSTNAME)}' AND UPPER(AGENTLASTNAME)='${upper(agentRow.AGENTLASTNAME)}'`, outFields: "ENTITYNAME", returnDistinctValues: "true", returnGeometry: "false", resultRecordCount: "200", f: "json" });
            const served = jsonBody(await readPage(`https://maps2.dcgis.dc.gov/dcgis/rest/services/FEEDS/DCRA/FeatureServer/0/query?${list}`))?.features;
            // The same company is spelled several ways ("SERG-DC L.L.C.", "SERG-DC LLC").
            const companies = new Set((served ?? []).map((f) => words(String(f.attributes?.ENTITYNAME ?? "").replace(/\./g, "")).join(" ")));
            if (!Array.isArray(served) || companies.size > 8) cand = { ...cand, confidence: "low", flags: ["registry-filer", "files-for-several-companies"] };
          } catch {
            cand = { ...cand, confidence: "low", flags: ["registry-filer", "filer-reach-unchecked"] };
          }
        }
      }
      if (cand) {
        if (!owner || (owner.confidence === "low" && cand.confidence !== "low")) {
          if (owner) others.push({ kind: "owner", ...owner });
          owner = cand;
        } else others.push({ kind: "owner", ...cand });
      }
    }
  } catch (e) {
    step("dc-business-license", "failed", String(e?.message ?? e).slice(0, 160));
  }
} else step("dc-business-license", "skipped", isDc ? "no house number and street in the address" : "not in Washington DC");

// ---- City license feeds: one reader, one row of config per city --------------------------------
// Each feed answers the same question from the city's own license list: who is named on the license
// at this street number under this name, and which phone is filed with it. Columns differ, so each
// city only says where they are. A company as "owner" is an entity lead, never a person.
const ARC = "https://services1.arcgis.com";
// "SHEA, JAMES L, JR" and "BORROMEO, SALVADOR III" are people; "LAND, P.C." and "PARK OFFICE 5" are not.
const NAME_SUFFIX = /^(jr|sr|ii|iii|iv)\.?$/i;
const NOT_A_PERSON = /\b(p\.?\s?c|pllc|p\.a|limited|bldg|building|office|plaza|park|center|centre|associates|assoc|partnership)\b/i;
const flipName = (raw) => {
  let t = text(raw).replace(/\s+/g, " ");
  if (NOT_A_PERSON.test(t) || ENTITY_WORDS.test(t)) return "";
  // "MILLER PRES", "ATANAS IVANOV QUAL": a role typed after the name.
  t = t.replace(/[\s,]+(qual(ifier)?|pres(ident)?|v\.?p|ceo|cfo|p\.?a|owner|mgr|manager)\.?$/i, "");
  const suffix = [];
  const main = t.split(/\s*,\s*/).map((part) => part.split(" ").filter((w) => !NAME_SUFFIX.test(w) || !suffix.push(w)).join(" ")).filter(Boolean);
  t = (main.length === 2 ? [main[1], main[0]] : main).concat(suffix).join(" ");
  return t.toLowerCase().replace(/(^|[\s'-])([a-z])/g, (_, a, b) => a + b.toUpperCase()).replace(/\b(Ii|Iii|Iv)\b/g, (x) => x.toUpperCase());
};
// A license names a business exactly: the same words, give or take what kind of place it is. A looser
// rule credited booth tenants, event vendors and a sister company ("Desert Oasis II").
const PLACE_KIND = /^(restaurant|bar|grill|lounge|kitchen|cafe|shop|store|salon|llc|inc|co|corp|company|ltd|the|and)$/;
// A store number ("#5159"), a plural ("Halal Meats") and a split word ("Super Market") are spelling, not name.
const plainName = (n) => words(text(n).replace(/#\s*\d+/g, " ").replace(/(\S\s+)\d{3,}\s*$/, "$1")).map((w) => (w.length > 3 ? w.replace(/s$/, "") : w));
const licensedName = (name, company) => {
  const x = plainName(name), y = plainName(company);
  if (!x.length || !y.length) return false;
  if (x.join("") === y.join("") && x.some((w) => !PLACE_KIND.test(w))) return true;
  if (sameSpelling(name, company)) return true;
  return x.every((w) => y.includes(w) || PLACE_KIND.test(w)) && y.every((w) => x.includes(w) || PLACE_KIND.test(w)) && x.some((w) => y.includes(w) && !PLACE_KIND.test(w));
};
const BOSS_ROLE = /^(owner|managing member|member|president|pres|manager|sole)$/i;
const sodaQuery = (dataset, where, select) => `${dataset}.json?${new URLSearchParams({ $select: select, $where: where, $limit: "1000" })}`;
const sodaList = (body) => (Array.isArray(body) ? body : null);
const arcQuery = (layer, where, outFields) => `${layer}/query?${new URLSearchParams({ where, outFields, returnGeometry: "false", resultRecordCount: "1000", f: "json" })}`;
// Each feed writes phones its own way, and some write them several ways: match the digits, not the marks.
const phoneLike = (column, n) => `${column} like '%${n.slice(0, 3)}%${n.slice(3, 6)}%${n.slice(6)}%'`;
const CIN_FIELDS = "distinct license_no,business_name,address,postal_code,phone_number,license_status";
const CIN_CURRENT = "license_no like 'CIN-HEFD%' AND license_status='Issued'";
const SD_FOOD = "https://internal-sandiegocounty.data.socrata.com/resource/r2v4-ba3x";
const SD_FIELDS = "record_id,record_open_date,record_name,address,zip,permit_owner_full_name,permit_owner_business_phone,permit_owner_email";
const MO_LIQUOR = "https://data.mo.gov/resource/yyhn-562y";
const MO_FIELDS = "distinct primary_license,licensee,dbaname,street_number,street,zipcode,phone_number,assoc,name";
const TX_FIELDS = "license_number,business_name,business_address_line1,business_city_state_zip,business_telephone,owner_name,license_expiration_date_mmddccyy";
const dueDate = (mdy) => Date.parse(String(mdy ?? "").replace(/^(\d\d)\/(\d\d)\/(\d{4})$/, "$3-$1-$2")) || 0;
const NY_FOOD = "https://data.ny.gov/resource/d6dy-3h7r";
const NY_FOOD_FIELDS = "distinct owner_name,trade_name,street,zipcode,inspection_date";
const MD_FOOD = "https://data.montgomerycountymd.gov/resource/dkrp-gr48";
const MD_FOOD_FIELDS = "distinct registration_number,business_name,owner,address,zip,status,inspection_start_date";
const NORFOLK = "https://data.norfolk.gov/resource/dpi6-sct5";
const NORFOLK_FIELDS = "trading_as_name,primary_owner,location_address,business_opened_date";
const VENTURA = "https://services.arcgis.com/dBVj4EXO3IdRPOqb/arcgis/rest/services/OpenData_PSI_BusinessLicenses/FeatureServer/0";
const VENTURA_FIELDS = "ACCTNO,STATUSDESC,COMPNAME,DBA,ADDRESS,ZIPCODE,BUSPHONE,MAINEMAIL,DATESTART";
const CHESAPEAKE = "https://services1.arcgis.com/OAphVRUvJVpBRovs/arcgis/rest/services/Business_Licenses/FeatureServer/1";
const CHESAPEAKE_FIELDS = "ACCOUNTNUMBER,TRADENAME,ADDRESS,ZIPCODE,PHONE,OUTDATE,STARTDATE";
const MIAMI_DADE_TOWNS = /^(miami|miami beach|hialeah|hialeah gardens|homestead|florida city|doral|coral gables|north miami|north miami beach|miami lakes|miami gardens|miami springs|miami shores|cutler bay|palmetto bay|pinecrest|south miami|west miami|key biscayne|sweetwater|surfside|aventura|sunny isles beach|bal harbour|bay harbor islands|golden beach|north bay village|opa-locka|opa locka|medley|virginia gardens|el portal|biscayne park|kendall|westchester|brickell|coconut grove|little havana|wynwood|little river|edgewater)$/;
const isMiamiDade = state === "FL" && (MIAMI_DADE_TOWNS.test(town) || /^33(01[0-8]|03[0-5]|039|05[4-6]|1\d\d)$/.test(zip));
const MIAMI_TAX = "https://gis.miamidade.gov/arcgis/rest/services/BusinessTracker/MapServer/0";
const MIAMI_TAX_FIELDS = "ACCOUNTNO,BUSNAME,OWNERNAME,BUSADDR,ZIPCODE,PHONENO,EMAIL,BUSSDATE,ACCSTATUS";
const TAMPA = "https://arcgis.tampagov.net/arcgis/rest/services/Planning/AlcoholBeverage/FeatureServer/0";
const TAMPA_FIELDS = "APP_NUM,HISTORY_ACTION,BUS_NAME,BUS_OWNER_NAME,PERMIT_ADDR,PERMIT_ZIP,BUS_PHONE,BUS_OWN_PHONE,BUS_OWN_EMAIL,ORD_LTR_DT,CREATEDATE";
const COLUMBUS = "https://maps2.columbus.gov/arcgis/rest/services/Schemas/Health/MapServer/3";
const COLUMBUS_FIELDS = "RECORD_ID,BUSINESS_NAME,SITE_ADDRESS,ZIP,PHONE,PERMIT_ENTERED_DATE,PERMIT_TO_DATE";
const isChildCare = /\b(child\w*|kids?|kiddie\w*|day\s?care|montessori|pre-?school|nursery|early|learning|head start|tots?|toddlers?|infants?|kinder\w*|academy|school|tiny|little)\b/i.test(company);
const TX_CARE = "https://data.texas.gov/resource/bc5r-88dy";
const TX_CARE_FIELDS = "operation_number,operation_name,address_line,zipcode,phone_number,email_address,administrator_director_name,issuance_date";
const PA_CARE = "https://data.pa.gov/resource/ajn5-kaxt";
const PA_CARE_FIELDS = "mpi_id,facility_name,legal_entity_name,facility_address,facility_zip_code,facility_phone,facility_email";
const NY_CARE = "https://data.ny.gov/resource/cb42-qumz";
const NY_CARE_FIELDS = "facility_id,facility_name,provider_name,facility_status,facility_opened_date,street_number,street_name,zip_code,phone_number";
const CT_CARE = "https://data.ct.gov/resource/h8mr-dn95";
const CT_CARE_FIELDS = "licensenumber,name,address2,zipcode,phone,status,firsteffectivedate";
const isBroward = state === "FL" && (/^(333|3344[123])/.test(zip) || /^330(04|08|09|19|2\d|6\d|7[1-7])/.test(zip) || (!zip && /^(fort lauderdale|hollywood|pembroke pines|miramar|coral springs|pompano beach|davie|plantation|sunrise|weston|deerfield beach|tamarac|lauderhill|margate|coconut creek|oakland park|hallandale beach|cooper city|dania beach|parkland)$/.test(town)));
const BROWARD = "https://services.arcgis.com/JMAJrTsHNLrSsWf5/arcgis/rest/services/BrowardLocalTaxBusinessesEmailPhone/FeatureServer/0";
const BROWARD_FIELDS = "Account__,Business_Name,DBA_Name,Owner_Name,Business_Address_Line_1,Business_Zip,Business_Phone,Business_Email,Owner_Email,Account_Status,Business_Start_Date";
const MIAMI_USE = (list) => `https://services.arcgis.com/8Pc9XBTAsYuxx9Ny/arcgis/rest/services/${list}/FeatureServer/0`;
const MIAMI_USE_FIELDS = "CERTIFICATE_NUM,CORPORATION_NAME,DBA,BUSINESS_ADDRESS,BUSINESS_ZIPCODE,PHONE1,PERMIT_ISSUED_DATE";
const SAC = "https://services5.arcgis.com/54falWtcpty3V47Z/arcgis/rest/services/account_data_with_header_NEW/FeatureServer/0";
const SAC_FIELDS = "Account_Number,Business_Name,Current_License_Status,Business_Start_Date,Location_Street_Number,Location_Direction,Location_Street_Name,Location_Street_Type,Location_Zip_code,Primary_Phone_number,Principal_Owner_First_name,Principal_Owner_Last_Name";
const isHealthCare = /\b(health\w*|hospice|care\w*|clinic\w*|medical|dialysis|surgery|surgical|nursing|rehab\w*|post[- ]?acute|convalescent|palliative|hospital|therapy|adhc)\b/i.test(company);
const CA_HEALTH_FIELDS = `"FACID","FACNAME","BUSINESS_NAME","ADDRESS","ZIP","CONTACT_PHONE_NUMBER","CONTACT_EMAIL","FACADMIN","INITIAL_LICENSE_DATE"`;
const caHealth = (where) => `https://data.chhs.ca.gov/api/3/action/datastore_search_sql?sql=${encodeURIComponent(`SELECT ${CA_HEALTH_FIELDS} FROM "f0ae5731-fef8-417f-839d-54a0ed3a126e" WHERE "FAC_STATUS_TYPE_CODE"='OPEN' AND ${where} LIMIT 200`)}`;
const CA_OR_TOLL_FREE = /^(2(09|13|79)|3(10|23|41|50|57|69)|4(08|15|24|42)|5(10|30|59|62)|6(19|26|28|50|57|61|69)|7(07|14|38|47|52|60)|8(00|05|18|20|31|33|37|40|44|55|58|66|77|88)|9(09|16|25|49|51))/;
const HEALTH_WORDS = /^(health|healthcare|care|home|hospice|medical|center|centre|clinic|service|services|community|nursing|hospital|family|for|the|and)$/i;
const rowSuite = (a) => (/(?:\b(?:suite|ste|unit)\b\.?|#)\s*#?\s*([a-z0-9-]+)/i.exec(a ?? "")?.[1] ?? "").toLowerCase();
const CITY_FEEDS = [
  {
    // City of Las Vegas business licenses: one row per person, "DUMITRU, RADU GABRIEL - Member".
    here: state === "NV" && /^(las vegas|north las vegas|henderson)$/.test(town),
    city: "Las Vegas",
    local: /^(702|725)/,
    url: `${ARC}/F1v0ufATbBQScMtY/arcgis/rest/services/Business_Licenses_OpenData/FeatureServer/0`,
    where: (num, street) => `UPPER(Address) LIKE '${num} %${street}%'`,
    fields: "Business_Name,Address,Zip_Code,Phone,License__,Status,Owner_and_Owner_Title",
    row: (a) => {
      const [who, role = ""] = String(a.Owner_and_Owner_Title ?? "").split(/\s+-\s+(?=[^-]*$)/);
      return { trade: a.Business_Name, legal: who, address: a.Address, zip: a.Zip_Code, phone: a.Phone, open: /^(active|issued|temp active|pending)$/i.test(a.Status ?? ""), person: flipName(who), title: role.trim(), strong: BOSS_ROLE.test(role.trim()), id: a.License__ };
    },
    phoneWhere: (n) => `Phone='(${n.slice(0, 3)})${n.slice(3, 6)}-${n.slice(6)}'`,
  },
  {
    // Virginia Beach business licenses: Owner_Name is "CHLAN, KEVIN A" for a sole owner, else the company.
    here: state === "VA" && town === "virginia beach",
    city: "Virginia Beach",
    local: /^(757|948)/,
    url: "https://services2.arcgis.com/CyVvlIiUfRBmMQuu/arcgis/rest/services/Business_Licenses_view/FeatureServer/0",
    where: (num, street) => `UPPER(Business_Address) LIKE '${num} %${street}%'`,
    fields: "Trade_Name,Owner_Name,Business_Address,Business_ZipCode,Telephone",
    row: (a) => {
      const holder = text(a.Owner_Name);
      return { trade: a.Trade_Name, legal: holder, address: a.Business_Address, zip: a.Business_ZipCode, phone: a.Telephone, open: true, person: holder.includes(",") && !ENTITY_WORDS.test(holder) ? flipName(holder) : "", title: "Sole owner on the business license", strong: true, id: "" };
    },
    phoneWhere: (n) => `Telephone='${n.slice(0, 3)}-${n.slice(3, 6)}-${n.slice(6)}'`,
  },
  {
    // Baltimore liquor licenses: the natural person(s) holding the license. No phone.
    here: state === "MD" && town === "baltimore",
    city: "Baltimore",
    local: /^(410|443|667)/,
    url: `${ARC}/UWYHeuuJISiGmgXx/arcgis/rest/services/LIquor_Licenses/FeatureServer/0`,
    where: (num, street) => `AddrStreet LIKE '${num}%${street}%' AND LicenseYear >= ${new Date().getFullYear() - 1}`,
    fields: "TradeName,CorpName,AddrStreet,AddrZip,LicenseNumber,LicenseStatus,LicenseeFirstName,LicenseeLastName",
    row: (a) => ({ trade: a.TradeName, legal: a.CorpName, address: a.AddrStreet, zip: a.AddrZip, phone: "", open: !/closed|transferred/i.test(a.LicenseStatus ?? ""), person: flipName(`${text(a.LicenseeFirstName)} ${text(a.LicenseeLastName)}`), title: "Liquor licensee", strong: true, id: a.LicenseNumber }),
  },
  {
    // Nashville beer permits: the permit holder's name. No phone.
    here: state === "TN" && town === "nashville",
    city: "Nashville",
    local: /^(615|629)/,
    url: "https://services2.arcgis.com/HdTo6HJqh92wn4D8/arcgis/rest/services/Beer_Permit_Locations_Feature_Layer_view/FeatureServer/0",
    where: (num, street) => `UPPER(Address) LIKE '${num}%${street}%'`,
    fields: "Permit__,Status,Business_Name,Business_Owner,Address,ZIP",
    row: (a) => ({ trade: a.Business_Name, legal: a.Business_Owner, address: a.Address, zip: a.ZIP, phone: "", open: /issued/i.test(a.Status ?? ""), person: flipName(a.Business_Owner), title: "Beer permit owner", strong: true, id: a.Permit__ }),
  },
  {
    // Milwaukee liquor licenses (CKAN): "ALPESH B PATEL, Agt" is the company's appointed agent. No phone.
    here: state === "WI" && town === "milwaukee",
    city: "Milwaukee",
    local: /^(414)/,
    request: (num) => `https://data.milwaukee.gov/api/3/action/datastore_search?${new URLSearchParams({ resource_id: "45c027b5-fa66-4de2-aa7e-d9314292093d", filters: JSON.stringify({ HOUSE_NR: num }), limit: "200" })}`,
    records: (body) => body?.result?.records,
    row: (a) => ({ trade: a.TRADE_NAME, legal: a.CORP_NAME, address: [a.HOUSE_NR, a.SDIR, a.STREET, a.STTYPE].filter(Boolean).join(" "), zip: "", phone: "", open: String(a.EXP_DATE ?? "") >= new Date().toISOString().slice(0, 10), person: flipName(String(a.LICENSEE ?? "").replace(/,\s*agt\.?\s*$/i, "")), title: /agt/i.test(a.LICENSEE ?? "") ? "Agent on the liquor license" : "Liquor licensee", strong: true, id: "" }),
  },
  {
    // San Diego County food permits, every city in the county: the permit owner with the phone and email
    // they gave the county (96% of open permits carry an email, 2026-12-25).
    here: state === "CA" && (/^(919|920|921)/.test(zip) || (!zip && /^(san diego|chula vista|oceanside|escondido|carlsbad|el cajon|vista|san marcos|encinitas|la mesa|national city|santee|poway|imperial beach|coronado|del mar|solana beach|lemon grove)$/.test(town))),
    city: "San Diego County",
    local: /^(619|858|760|442)/,
    county: true, // its ZIPs are sometimes a neighbour's; the number, street and name still agree
    label: "San Diego County food permit",
    request: (num, street) => sodaQuery(SD_FOOD, `active_permit=true AND upper(address) like '${num} %${street}%'`, SD_FIELDS),
    records: sodaList,
    row: (a) => ({ trade: a.record_name, legal: a.permit_owner_full_name, address: a.address, zip: a.zip, phone: a.permit_owner_business_phone, email: a.permit_owner_email, open: true, person: flipName(a.permit_owner_full_name), title: "Owner on the food permit", strong: true, id: a.record_id, since: a.record_open_date }),
    sharing: (column, value) => sodaQuery(SD_FOOD, `active_permit=true AND ${{ phone: phoneLike("permit_owner_business_phone", value), email: `upper(permit_owner_email)='${sql(value.toUpperCase())}'`, person: `upper(permit_owner_full_name)='${sql(value.toUpperCase())}'` }[column]}`, SD_FIELDS),
  },
  {
    // Santa Clara County food businesses (San Jose and its neighbours): the phone the business gave the county.
    here: state === "CA" && /^(san jose|santa clara|sunnyvale|mountain view|milpitas|palo alto|cupertino|campbell|gilroy|morgan hill|los gatos|los altos|los altos hills|saratoga|monte sereno|san martin|stanford|alviso)$/.test(town),
    city: "Santa Clara County",
    local: /^(408|669|650)/,
    county: true,
    label: "Santa Clara County food business record",
    request: (num, street) => sodaQuery("https://data.sccgov.org/resource/vuw7-jmjk", `upper(address) like '${num} %${street}%'`, "business_id,name,address,postal_code,phone_number"),
    records: sodaList,
    row: (a) => ({ trade: a.name, legal: "", address: a.address, zip: a.postal_code, phone: a.phone_number, open: true, person: "", title: "", strong: false, id: a.business_id }),
    sharing: (column, value) => column === "phone" && sodaQuery("https://data.sccgov.org/resource/vuw7-jmjk", phoneLike("phone_number", value), "business_id,name,address,postal_code,phone_number"),
  },
  {
    // Cincinnati food safety licenses: the phone on the license. Only the current system's "CIN-HEFD" records:
    // the retired FSO/RFE ones still read as licensed years after the shop closed.
    here: state === "OH" && town === "cincinnati",
    city: "Cincinnati",
    local: /^(513|283)/,
    label: "Cincinnati food license",
    request: (num, street) => sodaQuery("https://data.cincinnati-oh.gov/resource/rg6p-b3h3", `upper(address) like '${num} %${street}%' AND ${CIN_CURRENT}`, CIN_FIELDS),
    records: sodaList,
    row: (a) => ({ trade: a.business_name, legal: "", address: a.address, zip: a.postal_code, phone: a.phone_number, open: true, person: "", title: "", strong: false, id: a.license_no, since: a.license_no }),
    sharing: (column, value) => column === "phone" && sodaQuery("https://data.cincinnati-oh.gov/resource/rg6p-b3h3", phoneLike("phone_number", value), CIN_FIELDS),
  },
  {
    // Missouri liquor licenses, the whole state: the managing officer by name and the store's phone. The
    // officer's own number is in the feed too and is left out: it is a private line, not the business's.
    here: state === "MO",
    city: "Missouri",
    label: "Missouri liquor license",
    request: (num, street) => sodaQuery(MO_LIQUOR, `street_number='${num}' AND upper(street) like '%${street}%'`, MO_FIELDS),
    records: sodaList,
    row: (a) => ({ trade: a.dbaname, legal: a.licensee, address: `${text(a.street_number)} ${text(a.street)}`, zip: a.zipcode, phone: a.phone_number, open: true, person: /^(mgr|own|part)$/i.test(a.assoc ?? "") ? flipName(a.name) : "", holder: a.name, title: /^(own|part)$/i.test(a.assoc ?? "") ? "Owner on the liquor license" : "Managing officer on the liquor license", strong: true, id: a.primary_license, since: String(a.primary_license ?? "").padStart(9, "0") }),
    sharing: (column, value) => sodaQuery(MO_LIQUOR, column === "phone" ? `phone_number='${value}'` : `upper(name)='${sql(value.toUpperCase())}'`, MO_FIELDS),
  },
  {
    // Texas salon, barber and spa licenses, the whole state: the shop's phone. The owner column repeats the
    // shop's name ("HEY, ALEXA"), so it names nobody.
    here: state === "TX",
    city: "Texas",
    label: "Texas salon license",
    request: (num, street) => sodaQuery("https://data.texas.gov/resource/7358-krk7", `license_type like '%Establishment%' AND upper(business_address_line1) like '${num} %${street}%'`, TX_FIELDS),
    records: sodaList,
    row: (a) => ({ trade: a.business_name, legal: a.owner_name, address: a.business_address_line1, zip: String(a.business_city_state_zip ?? "").match(/\b(\d{5})(-\d{4})?\s*$/)?.[1] ?? "", phone: a.business_telephone, open: dueDate(a.license_expiration_date_mmddccyy) >= Date.now(), person: "", title: "", strong: false, id: a.license_number, since: String(a.license_number ?? "").padStart(9, "0") }),
    sharing: (column, value) => column === "phone" && sodaQuery("https://data.texas.gov/resource/7358-krk7", `license_type like '%Establishment%' AND business_telephone='${value}'`, TX_FIELDS),
  },
  {
    // Broward County local business tax (Fort Lauderdale, Hollywood, Pompano Beach...): owner, phone, email.
    here: isBroward,
    city: "Broward County",
    local: /^(954|754)/,
    label: "Broward County business tax account",
    url: BROWARD,
    where: (num, street) => `Business_Address_Line_1 LIKE '${num} %${street}%'`,
    fields: BROWARD_FIELDS,
    row: (a) => ({ trade: text(a.DBA_Name) || a.Business_Name, legal: a.Business_Name, address: a.Business_Address_Line_1, zip: a.Business_Zip, phone: a.Business_Phone, email: text(a.Business_Email) || a.Owner_Email, open: !/closed|inactive|void/i.test(a.Account_Status ?? ""), person: flipName(a.Owner_Name), holder: a.Owner_Name, title: "Owner on the business tax account", strong: true, id: a.Account__, since: a.Business_Start_Date }),
    sharing: (column, value) => arcQuery(BROWARD, { phone: phoneLike("Business_Phone", value), email: `Business_Email='${sql(value.toUpperCase())}'`, person: `Owner_Name='${sql(value.toUpperCase())}'` }[column], BROWARD_FIELDS),
  },
  {
    // Miami-Dade County's own map of local business tax accounts, every city in the county: the phone and
    // email filed with the account. The person in charge is read by the county receipt step further down.
    here: isMiamiDade && !isBroward,
    city: "Miami-Dade County",
    label: "Miami-Dade business tax account",
    local: /^(305|786|645)/,
    url: MIAMI_TAX,
    where: (num, street) => `UPPER(BUSADDR) LIKE '${num} %${street}%' AND ACCSTATUS='Active'`,
    fields: MIAMI_TAX_FIELDS,
    row: (a) => ({ trade: a.BUSNAME, legal: String(a.OWNERNAME ?? "").split(/\s+C\/O\s+/i)[0], address: a.BUSADDR, zip: a.ZIPCODE, phone: a.PHONENO, email: a.EMAIL, open: a.ACCSTATUS === "Active", person: "", title: "", strong: false, id: a.ACCOUNTNO, since: a.BUSSDATE }),
    sharing: (column, value) => column !== "person" && arcQuery(MIAMI_TAX, `${column === "phone" ? phoneLike("PHONENO", value) : `UPPER(EMAIL)='${sql(value.toUpperCase())}'`} AND ACCSTATUS='Active'`, MIAMI_TAX_FIELDS),
  },
  {
    // City of Tampa alcohol sales permits (shops, bars, restaurants that sell drink): the holder, the
    // business phone and the holder's email. The second name column ("C/O NAME") is often a lawyer or an
    // accountant, so it is not read.
    here: state === "FL" && town === "tampa",
    city: "Tampa",
    local: /^(813|656|727)/,
    label: "Tampa alcohol sales permit",
    url: TAMPA,
    where: (num, street) => `UPPER(PERMIT_ADDR) LIKE '${num} %${street}%' AND HISTORY_ACTION='Active'`,
    fields: TAMPA_FIELDS,
    row: (a) => {
      const holder = text(a.BUS_OWNER_NAME);
      const sole = holder && !ENTITY_WORDS.test(holder) ? flipName(holder) : "";
      return { trade: a.BUS_NAME, legal: holder, address: a.PERMIT_ADDR, zip: a.PERMIT_ZIP, phone: a.BUS_PHONE, email: a.BUS_OWN_EMAIL, open: a.HISTORY_ACTION === "Active", person: sole, title: "Holder of the alcohol permit", strong: true, id: /^[A-Z]+\d/.test(a.APP_NUM ?? "") ? a.APP_NUM : "", since: a.ORD_LTR_DT || a.CREATEDATE };
    },
    // The holder's own-phone column often carries a filer's line: count it when asking who else uses a number.
    sharing: (column, value) => column !== "person" && arcQuery(TAMPA, `${column === "phone" ? `(${phoneLike("BUS_PHONE", value)} OR ${phoneLike("BUS_OWN_PHONE", value)})` : `UPPER(BUS_OWN_EMAIL)='${sql(value.toUpperCase())}'`} AND HISTORY_ACTION='Active'`, TAMPA_FIELDS),
  },
  {
    // Columbus Public Health's inspected restaurants and markets: the phone on the food license.
    here: state === "OH" && town === "columbus",
    city: "Columbus",
    local: /^(614|380|740)/,
    label: "Columbus food license",
    url: COLUMBUS,
    where: (num, street) => `UPPER(SITE_ADDRESS) LIKE '${num} %${street}%'`,
    fields: COLUMBUS_FIELDS,
    row: (a) => ({ trade: a.BUSINESS_NAME, legal: a.BUSINESS_NAME, address: a.SITE_ADDRESS, zip: a.ZIP, phone: a.PHONE, open: !a.PERMIT_TO_DATE || a.PERMIT_TO_DATE > Date.now(), person: "", title: "", strong: false, id: a.RECORD_ID, since: a.PERMIT_ENTERED_DATE }),
    sharing: (column, value) => column === "phone" && arcQuery(COLUMBUS, phoneLike("PHONE", value), COLUMBUS_FIELDS),
  },
  // Miami-Dade certificates of use, one list for its cities and one for the rest of the county: the phone
  // the applicant gave for this address.
  ...["CertificateOfUseMunic_gdb", "CertificateOfUseUnincorp_gdb"].map((list) => ({
    here: state === "FL" && !isBroward && /^(331|3301|3303|3305)/.test(zip),
    city: "Miami-Dade County",
    label: "Miami-Dade certificate of use",
    local: /^(305|786|645)/,
    url: MIAMI_USE(list),
    where: (num, street) => `BUSINESS_ADDRESS LIKE '${num} %${street}%'`,
    fields: MIAMI_USE_FIELDS,
    row: (a) => {
      const [legal, dba] = text(a.CORPORATION_NAME).split(/\.?\s*\bdba\b:?\s*/i);
      return { trade: text(a.DBA) || dba || legal, legal, address: a.BUSINESS_ADDRESS, zip: a.BUSINESS_ZIPCODE, phone: a.PHONE1, open: true, person: "", title: "", strong: false, id: a.CERTIFICATE_NUM, since: a.PERMIT_ISSUED_DATE };
    },
    sharing: (column, value) => column === "phone" && arcQuery(MIAMI_USE(list), phoneLike("PHONE1", value), MIAMI_USE_FIELDS),
  })),
  {
    // Sacramento business operation tax: the principal owner and the phone on the account.
    here: state === "CA" && town === "sacramento",
    city: "Sacramento",
    local: /^(916|279)/,
    label: "Sacramento business tax account",
    url: SAC,
    where: (num, street) => `Location_Street_Number='${num}' AND UPPER(Location_Street_Name) LIKE '%${street}%'`,
    fields: SAC_FIELDS,
    row: (a) => ({ trade: a.Business_Name, legal: a.Principal_Owner_First_name ? "" : a.Principal_Owner_Last_Name, address: [a.Location_Street_Number, a.Location_Direction, a.Location_Street_Name, a.Location_Street_Type].filter(Boolean).join(" "), zip: a.Location_Zip_code, phone: a.Primary_Phone_number, open: /active|current|issued|pending/i.test(a.Current_License_Status ?? "") && !/inactive/i.test(a.Current_License_Status ?? ""), person: a.Principal_Owner_First_name ? flipName(`${text(a.Principal_Owner_First_name)} ${text(a.Principal_Owner_Last_Name)}`) : "", holder: `${text(a.Principal_Owner_First_name)}|${text(a.Principal_Owner_Last_Name)}`, title: "Principal owner on the business tax account", strong: true, id: a.Account_Number, since: a.Business_Start_Date }),
    sharing: (column, value) => arcQuery(SAC, column === "phone" ? phoneLike("Primary_Phone_number", value) : `Principal_Owner_First_name='${sql(value.split("|")[0])}' AND Principal_Owner_Last_Name='${sql(value.split("|")[1] ?? "")}'`, SAC_FIELDS),
  },
  {
    // New York State's food store licenses, the city included: the company behind the sign ("1235 FOODS LLC"),
    // which the state's company list then resolves. A sole owner is a person here.
    here: state === "NY",
    city: "New York food store",
    label: "New York food store license",
    request: (num, street) => sodaQuery(NY_FOOD, `upper(street) like '${num} %${street}%'`, NY_FOOD_FIELDS),
    records: sodaList,
    row: (a) => ({ trade: a.trade_name, legal: a.owner_name, address: a.street, zip: a.zipcode, phone: "", open: true, person: flipName(a.owner_name), title: "Owner on the food store license", strong: true, id: a.owner_name, since: a.inspection_date }),
    sharing: (column, value) => column === "person" && sodaQuery(NY_FOOD, `upper(owner_name)='${sql(value.toUpperCase())}'`, NY_FOOD_FIELDS),
  },
  {
    // Montgomery County, Maryland (Silver Spring, Rockville, Bethesda): the company or person licensed for food.
    here: state === "MD" && /^(208|209)/.test(zip),
    city: "Montgomery County",
    local: /^(301|240|227)/,
    county: true,
    label: "Montgomery County food license",
    request: (num, street) => sodaQuery(MD_FOOD, `upper(address) like '${num} %${street}%'`, MD_FOOD_FIELDS),
    records: sodaList,
    row: (a) => ({ trade: a.business_name, legal: a.owner, address: a.address, zip: a.zip, phone: "", open: !/closed|out of business/i.test(a.status ?? ""), person: flipName(a.owner), title: "Owner on the food license", strong: true, id: a.registration_number, since: a.inspection_start_date }),
    sharing: (column, value) => column === "person" && sodaQuery(MD_FOOD, `upper(owner)='${sql(value.toUpperCase())}'`, MD_FOOD_FIELDS),
  },
  {
    // Norfolk business licenses, every trade: "ADAMS, AMBER M" is a sole owner, anything else the company.
    here: state === "VA" && town === "norfolk",
    city: "Norfolk",
    local: /^(757|948)/,
    request: (num, street) => sodaQuery(NORFOLK, `upper(location_address) like '${num} %${street}%'`, NORFOLK_FIELDS),
    records: sodaList,
    row: (a) => ({ trade: a.trading_as_name, legal: a.primary_owner, address: a.location_address, zip: text(a.location_address).match(/(\d{5})$/)?.[1] ?? "", phone: "", open: true, person: text(a.primary_owner).includes(",") ? flipName(a.primary_owner) : "", title: "Sole owner on the business license", strong: true, id: "", since: a.business_opened_date }),
    sharing: (column, value) => column === "person" && sodaQuery(NORFOLK, `upper(primary_owner)='${sql(value.toUpperCase())}'`, NORFOLK_FIELDS),
  },
  {
    // Ventura business licenses, every trade: phone and email.
    here: state === "CA" && town === "ventura",
    city: "Ventura",
    local: /^(805|820|818|747)/,
    url: VENTURA,
    where: (num, street) => `UPPER(ADDRESS) LIKE '${num} %${street}%'`,
    fields: VENTURA_FIELDS,
    row: (a) => ({ trade: a.DBA, legal: a.COMPNAME, address: a.ADDRESS, zip: a.ZIPCODE, phone: a.BUSPHONE, email: a.MAINEMAIL, open: /licensed|active|pending/i.test(a.STATUSDESC ?? ""), person: text(a.COMPNAME).includes(",") ? flipName(a.COMPNAME) : "", title: "Sole owner on the business license", strong: true, id: a.ACCTNO, since: a.DATESTART }),
    sharing: (column, value) => arcQuery(VENTURA, { phone: phoneLike("BUSPHONE", value), email: `UPPER(MAINEMAIL)='${sql(value.toUpperCase())}'`, person: `UPPER(COMPNAME)='${sql(value.toUpperCase())}'` }[column], VENTURA_FIELDS),
  },
  {
    // Chesapeake, Virginia business licenses, every trade: the phone.
    here: state === "VA" && town === "chesapeake",
    city: "Chesapeake",
    local: /^(757|948)/,
    url: CHESAPEAKE,
    where: (num, street) => `UPPER(ADDRESS) LIKE '${num} %${street}%'`,
    fields: CHESAPEAKE_FIELDS,
    row: (a) => ({ trade: a.TRADENAME, legal: "", address: a.ADDRESS, zip: a.ZIPCODE, phone: a.PHONE, open: /^0001/.test(a.OUTDATE ?? "0001"), person: "", title: "", strong: false, id: a.ACCOUNTNUMBER, since: a.STARTDATE }),
    sharing: (column, value) => column === "phone" && arcQuery(CHESAPEAKE, phoneLike("PHONE", value), CHESAPEAKE_FIELDS),
  },
  {
    // California's licensed health facilities (home health, hospice, clinics, nursing homes): the phone,
    // email, administrator and legal company on the state license. Asked only for a health-care name.
    here: isHealthCare && state === "CA",
    city: "California health facility",
    phoneFlags: ["state-contact-number"],
    // One company licenses several facilities, often at one address, and consultants file for them.
    facility: { areaCodes: CA_OR_TOLL_FREE, genericWords: HEALTH_WORDS },
    label: "California health facility license",
    request: (num, street) => caHealth(`upper("ADDRESS") LIKE '${num} %${street}%'`),
    records: (body) => body?.result?.records,
    row: (a) => ({ trade: a.FACNAME, legal: a.BUSINESS_NAME, address: a.ADDRESS, zip: a.ZIP, phone: a.CONTACT_PHONE_NUMBER, email: a.CONTACT_EMAIL, open: true, person: "", admin: flipName(a.FACADMIN), holder: a.BUSINESS_NAME, title: "", strong: false, id: a.FACID, since: a.INITIAL_LICENSE_DATE }),
    sharing: (column, value) => column !== "person" && caHealth(column === "phone" ? phoneLike('"CONTACT_PHONE_NUMBER"', value) : `upper("CONTACT_EMAIL")='${sql(value.toUpperCase())}'`),
  },
  // State child care licenses: the center's phone, its email in Texas and Pennsylvania, its director in Texas.
  // Asked only for a name that reads like a child care center's.
  {
    here: isChildCare && state === "TX",
    city: "Texas child care",
    label: "Texas child care license",
    request: (num, street) => sodaQuery(TX_CARE, `upper(address_line) like '${num} %${street}%' AND operation_status='Y'`, TX_CARE_FIELDS),
    records: sodaList,
    row: (a) => ({ trade: a.operation_name, legal: "", address: a.address_line, zip: a.zipcode, phone: a.phone_number, email: a.email_address, open: true, person: flipName(a.administrator_director_name), holder: a.administrator_director_name, title: "Director on the child care license", strong: true, id: a.operation_number, since: a.issuance_date }),
    sharing: (column, value) => sodaQuery(TX_CARE, `operation_status='Y' AND ${{ phone: `phone_number='${value}'`, email: `upper(email_address)='${sql(value.toUpperCase())}'`, person: `upper(administrator_director_name)='${sql(value.toUpperCase())}'` }[column]}`, TX_CARE_FIELDS),
  },
  {
    here: isChildCare && state === "PA",
    city: "Pennsylvania child care",
    label: "Pennsylvania child care listing",
    request: (num, street) => sodaQuery(PA_CARE, `upper(facility_address) like '${num} %${street}%'`, PA_CARE_FIELDS),
    records: sodaList,
    row: (a) => ({ trade: a.facility_name, legal: a.legal_entity_name, address: a.facility_address, zip: a.facility_zip_code, phone: a.facility_phone, email: a.facility_email, open: true, person: "", title: "", strong: false, id: a.mpi_id }),
    sharing: (column, value) => column !== "person" && sodaQuery(PA_CARE, column === "phone" ? phoneLike("facility_phone", value) : `upper(facility_email)='${sql(value.toUpperCase())}'`, PA_CARE_FIELDS),
  },
  {
    here: isChildCare && state === "NY",
    city: "New York child care",
    label: "New York child care license",
    request: (num, street) => sodaQuery(NY_CARE, `street_number='${num}' AND upper(street_name) like '%${street}%'`, NY_CARE_FIELDS),
    records: sodaList,
    row: (a) => ({ trade: a.facility_name, legal: "", address: `${text(a.street_number)} ${text(a.street_name)}`, zip: a.zip_code, phone: a.phone_number, open: /^(license|registration)/i.test(a.facility_status ?? ""), person: flipName(a.provider_name), holder: a.provider_name, title: "Named on the child care license", strong: false, id: a.facility_id, since: a.facility_opened_date }),
    sharing: (column, value) => column === "phone" && sodaQuery(NY_CARE, phoneLike("phone_number", value), NY_CARE_FIELDS),
  },
  {
    here: isChildCare && state === "CT",
    city: "Connecticut child care",
    label: "Connecticut child care license",
    request: (num, street) => sodaQuery(CT_CARE, `upper(address2) like '${num} %${street}%' AND status='ACTIVE'`, CT_CARE_FIELDS),
    records: sodaList,
    row: (a) => ({ trade: a.name, legal: "", address: a.address2, zip: a.zipcode, phone: a.phone, open: true, person: "", title: "", strong: false, id: a.licensenumber, since: a.firsteffectivedate }),
    sharing: (column, value) => column === "phone" && sodaQuery(CT_CARE, `${phoneLike("phone", value)} AND status='ACTIVE'`, CT_CARE_FIELDS),
  },
];
const cityFeeds = CITY_FEEDS.filter((f) => f.here);
// "Third Ave" and "3rd Ave", "O'Hara Dr" and "OHARA DR": ask for the street the ways a clerk types it.
const ordinalWord = Object.keys(ORDINAL_WORDS).find((w) => ORDINAL_WORDS[w] === streetWord);
const streetSpellings = [...new Set([sql(streetWord), ...(ordinalWord ? [ordinalWord.toUpperCase()] : []), ...(/\bO['\u2019]\w/i.test(address) && /^O/.test(streetWord) ? [`O%${streetWord.slice(1)}`] : [])])];
for (const cityFeed of houseNumber && streetWord ? cityFeeds : []) {
  try {
    const query = async (url) => {
      const body = jsonBody(await readPage(url));
      const records = cityFeed.records ? cityFeed.records(body) : body?.features?.map((f) => f.attributes ?? {});
      if (body?.error || !Array.isArray(records)) throw new Error(`source did not return rows${body?.error?.message ? `: ${body.error.message}` : ""}`);
      return records.map((r) => cityFeed.row(r));
    };
    const rows = (await Promise.all(streetSpellings.map((street) => query(cityFeed.request ? cityFeed.request(sql(houseNumber), street) : arcQuery(cityFeed.url, cityFeed.where(sql(houseNumber), street), cityFeed.fields))))).flat().filter((r) => sameAddress(String(r.address ?? ""), address) && (!zip || !r.zip || String(r.zip).slice(0, 5) === zip || (cityFeed.county && String(r.zip).slice(0, 3) === zip.slice(0, 3))));
    let mine = rows.filter((r) => r.open && [r.trade, r.legal].some((n) => licensedName(n, company)));
    if (cityFeed.facility) {
      // A facility of this name beats a sister facility that only shares the company's name; so does this suite.
      const named = mine.filter((r) => licensedName(r.trade, company));
      if (named.length) mine = named;
      const suite = mine.filter((r) => rowSuite(address) && rowSuite(r.address) === rowSuite(address));
      if (suite.length) mine = suite;
    }
    // A shop sold under its old name has two records, often both open. Only the newest holder's count.
    if (mine.some((r) => r.since)) {
      const age = (r) => (typeof r.since === "number" ? new Date(r.since).toISOString() : String(r.since ?? ""));
      const newest = [...mine].sort((a, b) => age(b).localeCompare(age(a)))[0];
      const who = (r) => fold(r.holder || r.legal);
      mine = [newest, ...mine.filter((r) => r !== newest && (r.id === newest.id || (who(r) && who(r) === who(newest))))];
    }
    if (!mine.length) step("city-license-feed", "no-match", `${rows.length} ${cityFeed.city} license rows at the address, none open under this name`);
    else {
      const src = `${cityFeed.label ?? `City of ${cityFeed.city} license`}${mine[0].id ? ` ${mine[0].id}` : ""}`;
      // One office can file for many businesses, at one address or across several: a number, a mailbox or
      // a name it shares with three of them says who filed, not who runs this one.
      const sharedBy = async (column, value) => {
        const url = cityFeed.sharing ? cityFeed.sharing(column, value) : column === "phone" && cityFeed.phoneWhere ? arcQuery(cityFeed.url, cityFeed.phoneWhere(value), cityFeed.fields) : "";
        if (!url) return false;
        try {
          const filers = await query(url);
          return new Set(filers.map((r) => addrKey(r.address))).size >= 3 || new Set(filers.map((r) => fold(r.trade))).size >= 3;
        } catch {
          // Not knowing is not a clean answer: treat it as shared, and say so.
          unchecked = true;
          return true;
        }
      };
      let unchecked = false;
      // An account that repeats the shop's own name as its owner ("ANDIAS FROZEN YOGURT") names nobody.
      const shopName = (r) => words(r.person).every((w) => words(`${r.trade} ${company}`).includes(w));
      const people = mine.filter((r) => r.person && personShape(r.person) && !shopName(r) && !agentOffice(r.person, "")).sort((a, b) => Number(b.strong) - Number(a.strong)).filter((r, i, all) => all.findIndex((x) => fold(x.person) === fold(r.person)) === i);
      const entity = mine.map((r) => text(r.legal)).find((n) => n && ENTITY_WORDS.test(n));
      if (entity && !sameName(entity, company)) {
        addEntityEdge({ dba: mine[0].trade, legalName: entity, source: src, closed: !mine.some((r) => r.open && text(r.legal) === entity) });
        others.push({ kind: "entity", name: entity, title: "License holder", source: src });
        if (state === "NY" && legalKey(entity)) nyLegalHere.push(entity);
      }
      // An administrator runs the facility and may not own it: listed, never claimed as the owner.
      for (const admin of new Set(mine.map((r) => r.admin).filter((n) => n && personShape(n)))) others.push({ kind: "person", name: admin, title: "Administrator on the state health license", source: src, flags: ["role-unclear"] });
      const [top, ...rest] = people;
      if (top) {
        const many = !!cityFeed.sharing && (await sharedBy("person", text(top.holder || top.legal)));
        const cand = { name: top.person, title: top.title || "Person on the license", confidence: top.strong && !many ? "medium" : "low", contactType: "personal", source: src, flags: [...(top.strong ? [] : ["role-unclear"]), ...(many ? ["several-businesses"] : []), ...(rest.length ? ["several-owners"] : [])] };
        if (!owner || (owner.confidence === "low" && cand.confidence !== "low")) {
          if (owner) others.push({ kind: "owner", ...owner });
          owner = cand;
        } else others.push({ kind: "owner", ...cand });
        for (const r of rest) others.push({ kind: "owner", name: r.person, title: r.title || "Person on the license", source: src });
      }
      const mailbox = mine.map((r) => text(r.email).toLowerCase()).find((e) => /^[^@\s,;]+@[^@\s,;]+\.[a-z]{2,}$/.test(e) && !NOT_A_CONTACT.test(e));
      // A bookkeeper's or permit runner's mailbox is not the business's.
      const filersMailbox = !!mailbox && (/account|bookkeep|\bcpa|cpa\b|tax|permit|expedit|filing|licens|architect|legal|law\b|law(group|firm|office)/.test(mailbox.split("@")[1]) || /^(ap|corp\w*|headquarters|hq)@|account|bookkeep|\btax(es)?[^a-z]|tax(es)?@|licens|permit|legal|compliance|payable|tax\w{0,4}serv/.test(mailbox) || (!/cpa|account|consult|planning|law|tax|contab/i.test(company) && /cpa|contador|contab|consult|planning|lawyer|lawfirm|law@|lecense|kpmg|cscglobal|gray-?robinson/.test(mailbox)));
      // A row filed with a lawyer's, accountant's or tax outsourcer's mailbox may carry their phone too.
      const filedForThem = (!!cityFeed.facility && filersMailbox) || (!/cpa|account|law|tax|contab/i.test(company) && /cpa|account|bookkeep|contador|lawyer|lawfirm|law@|lecense|taxdept|@(cscglobal|kpmg|avalara|gray-?robinson)\./.test(mailbox ?? ""));
      const filed = mine.map((r) => phoneDigits(r.phone)).find((n) => validPhone(n));
      if (filed) {
        const shared = await sharedBy("phone", filed);
        const away = !!cityFeed.facility && !cityFeed.facility.areaCodes.test(filed);
        const far = !!cityFeed.local && !cityFeed.local.test(filed);
        pickPhone({ number: filed, confidence: shared || filedForThem || away ? "low" : "medium", contactType: "business", source: src, flags: [...(cityFeed.phoneFlags ?? []), ...(away ? ["out-of-state-number"] : []), ...(far ? ["out-of-area-number"] : []), ...(shared ? ["shared-phone"] : filedForThem ? ["permit-filer-phone"] : [])] });
      }
      let mailNote = "";
      if (mailbox && !email) {
        const filer = filersMailbox || (await sharedBy("email", mailbox));
        mailNote = filer ? "; the email filed belongs to a filer for others" : "; email filed";
        if (!filer) {
          const free = /@(gmail|yahoo|hotmail|outlook|icloud|aol|live|msn|comcast|me|ymail|att|sbcglobal|cox)\./.test(mailbox);
          // A company domain that shares nothing with the business's names may be anyone's who filed.
          const domain = mailbox.split("@")[1].replace(/[^a-z0-9.]/g, "").split(".")[0];
          const unrelated = !free && !mine.flatMap((r) => [company, r.trade, r.legal]).flatMap((n) => words(n)).some((w) => w.length > 2 && !PLACE_KIND.test(w) && !cityFeed.facility?.genericWords.test(w) && domain.includes(w.slice(0, 5)));
          email = { address: mailbox, confidence: unrelated ? "low" : "medium", contactType: free ? "personal" : "business", source: `${src}: the email filed with it`, flags: free ? ["free-mailbox"] : unrelated ? ["unrelated-domain"] : [] };
        }
      }
      step("city-license-feed", "ok", `${mine.length} license row(s) under this name; ${people.length} named person(s)${filed ? "; phone filed" : ""}${mailNote}${unchecked ? "; could not check who else files with it" : ""}`);
    }
  } catch (e) {
    step("city-license-feed", "failed", String(e?.message ?? e).slice(0, 160));
  }
}
if (!cityFeeds.length || !houseNumber || !streetWord) step("city-license-feed", "skipped", cityFeeds.length ? "no house number in the address" : "no license feed wired for this city");

// ---- Miami-Dade County: the local business tax receipt names the entity and the person in charge ----
// Every business in the county (and each of its cities) holds a county Local Business Tax receipt.
// OWNERNAME reads "<ENTITY> C/O <PERSON> <ROLE>" (e.g. "ONYX FAMILY LLC C/O YITSY JULIET ENDRES MARTINEZ MGR"):
// the person is who the county has on file for that entity, so with a role and a name+address match
// it is "medium". No phone in this source. A sole proprietor reads "<LAST> <FIRST> ..." with no C/O,
// so its order is unknown and it stays out of `owner`.
const COUNTY_ROLES = { MGR: "Manager", MGHR: "Manager", MNG: "Manager", MGRM: "Managing member", MGMB: "Managing member", AMBR: "Managing member", MBR: "Member", MEM: "Member", PRES: "President", P: "President", VP: "Vice president", CEO: "Chief executive", OWNER: "Owner", OWN: "Owner", DIR: "Director", SEC: "Secretary", TREAS: "Treasurer", AUTH: "Authorized person", AP: "Authorized person" };
// "TOSSITUP INC C/O JEFFREY S FORT JR PRES" -> { entity: "TOSSITUP INC", person: "Jeffrey S Fort Jr", title: "President" }
const countyOwner = (raw) => {
  const [entity, careOf] = String(raw ?? "").replace(/\s+/g, " ").trim().split(/\s+C\/O\s+/i);
  if (!careOf) return { entity: text(entity), person: "", title: "" };
  const w = careOf.split(" ");
  const role = COUNTY_ROLES[w[w.length - 1].replace(/[.,]/g, "").toUpperCase()];
  const name = (role ? w.slice(0, -1) : w).join(" ").replace(/[.,]/g, "").replace(/^(attn|attention)\s+/i, "");
  // An office, a filing agent or a professional suffix is not the person who runs the business.
  if (/\b(dept|department|accounting|tax|network|agents?|services?|registered|esq|cpa|ra|trustee|pa|p a|office)\b/i.test(name)) return { entity: text(entity), person: "", title: "", careOf };
  const cased = name.toLowerCase().replace(/(^|[\s'-])([a-z])/g, (_, a, b) => a + b.toUpperCase()).replace(/\b(Ii|Iii|Iv)$/, (m) => m.toUpperCase());
  return { entity: text(entity), person: personShape(cased) ? cased : "", title: role ?? "", careOf };
};
if (isMiamiDade && houseNumber) {
  try {
    // House number, then the street's first word at a word start, with or without a direction between
    // ("8222 NE 2nd Ave", "2921 Biscayne Blvd"); the exact street (2ND, not 22ND) is settled by
    // sameAddress on the rows that come back.
    const streetTok = sql(String(parts?.street ?? "").split(" ")[0].toUpperCase());
    const num = sql(houseNumber);
    const where = `(BUSADDR LIKE '${num} ${streetTok}%' OR BUSADDR LIKE '${num} % ${streetTok}%')${zip ? ` AND ZIPCODE LIKE '${sql(zip)}%'` : ""} AND ACCSTATUS = 'Active'`;
    const q = new URLSearchParams({ where, outFields: "BUSNAME,OWNERNAME,BUSADDR,BUSCITY,ZIPCODE,ACCOUNTNO,NEWBUS,BUSSDATE,OCCDESC", returnGeometry: "false", resultRecordCount: "100", f: "json" });
    const page = await readPage(`https://services.arcgis.com/8Pc9XBTAsYuxx9Ny/arcgis/rest/services/Local_Business_Tax_Feature_Layer_View/FeatureServer/0/query?${q}`);
    const body = jsonBody(page);
    if (body?.error || !Array.isArray(body?.features)) throw new Error(`source did not return features${body?.error?.message ? `: ${body.error.message}` : ""}`);
    const rows = body.features.map((f) => f.attributes ?? {}).filter((r) => sameAddress(r.BUSADDR, address));
    const capped = body.exceededTransferLimit ? " (the county returned only its first 100 matches; add a ZIP to narrow it)" : "";
    // A franchisee files under the brand's store name ("JIMMY JOHNS GOURMET SANDWICHES #3032",
    // "SUBWAY 60051"): the name, its store number dropped, plus only store words. Anything wider
    // names a neighbour ("Saks" is not "Cafe at Saks", "Regal" is not "Regal Nails").
    const STORE_WORD = /^(gourmet|sandwich|sandwiches|donuts|restaurants?|store|franchise)$/;
    const storeName = (busname) => {
      const want = words(company), got = words(String(busname ?? "").replace(/(\bpc\s*)?#\s*\d+|\b\d{3,}\b/gi, " "));
      return want.length > 0 && want.every((w, i) => got[i] === w) && got.slice(want.length).every((w) => STORE_WORD.test(w));
    };
    const mine = rows.filter((r) => [r.BUSNAME, countyOwner(r.OWNERNAME).entity].some((n) => n && sameName(n, company)) || storeName(r.BUSNAME));
    if (!mine.length) step("miami-dade-tax-receipt", "no-match", `${rows.length} county business tax receipts at the address, none under this name${capped}`);
    else {
      // The newest receipt first: a business re-registered at the same address keeps the old account too.
      const r = [...mine].sort((a, b) => (b.BUSSDATE ?? 0) - (a.BUSSDATE ?? 0))[0];
      const o = countyOwner(r.OWNERNAME);
      const src = `Miami-Dade County local business tax receipt, account ${r.ACCOUNTNO}`;
      step("miami-dade-tax-receipt", "ok", `account ${r.ACCOUNTNO}: entity ${o.entity || "not stated"}, in care of ${o.person || o.careOf || "nobody named"}`);
      if (o.entity && !sameName(o.entity, r.BUSNAME ?? "")) addEntityEdge({ dba: r.BUSNAME, legalName: o.entity, source: src });
      if (o.entity && !personShape(o.entity) && !sameName(o.entity, company)) others.push({ kind: "entity", name: o.entity, title: "Receipt holder", source: src });
      if (o.person) {
        const cand = { name: o.person, title: o.title || "Person in care of the receipt", confidence: o.title ? "medium" : "low", contactType: "personal", source: src, flags: [...(o.title ? [] : ["role-unclear"]), ...(mine.length > 1 ? ["several-receipts"] : [])] };
        if (!owner || (owner.confidence === "low" && cand.confidence !== "low")) {
          if (owner) others.push({ kind: "owner", ...owner });
          owner = cand;
        } else others.push({ kind: "owner", ...cand });
      }
    }
  } catch (e) {
    step("miami-dade-tax-receipt", "failed", String(e?.message ?? e).slice(0, 160));
  }
} else step("miami-dade-tax-receipt", "skipped", isMiamiDade ? "no house number in the address" : "not in Miami-Dade County");

// ---- Texas: the Comptroller's sales-tax permits name the taxpayer behind every outlet -----------
// data.texas.gov jrea-zgmq, one row per outlet, any town in the state. A sole owner (IS) or couple
// (PI) is the taxpayer themselves. A company's officers come from its franchise-tax account, joined
// on the taxpayer number the permit row carries, never by name. A company too new to have filed a
// public information report lists no officers: its registered agent is only a lead unless the
// registered office is this storefront. No phone in either source.
const isTexas = state === "TX";
const TX_AGENT = /\b(registered|agents?|corporate|service|filings?|legalzoom|llc|inc)\b/i;
// sameAddress ignores suites and reads "FM 1960" and "FM 2920" as one street ("fm"): an airport
// concourse or a highway needs both to agree before a permit is this storefront's.
const suiteOf = (s) => (/(?:\b(?:suite|ste|unit|spc|space|apt)\b\.?\s*#?|#)\s*([a-z0-9-]+)/i.exec(String(s ?? ""))?.[1] ?? "").replace(/-/g, "").toLowerCase();
const roadOf = (s) => /\b(?:fm|sh|us|ih|cr|county road|state highway|highway|hwy|loop|spur|interstate)\s*(\d+)/.exec(farmRoads(s))?.[1] ?? "";
const samePremises = (other) => [suiteOf, roadOf].every((of) => !of(address) || !of(other) || of(address) === of(other));
const titled = (s) => String(s ?? "").replace(/\s+/g, " ").trim().toLowerCase().replace(/(^|[\s-]|\bo')([a-z])/g, (_, a, b) => a + b.toUpperCase());
if (isTexas && houseNumber && streetWord && (/^\d{5}$/.test(zip) || town)) {
  try {
    const place = /^\d{5}$/.test(zip) ? `outlet_zip_code='${zip}'` : `upper(outlet_city)='${sql(town.toUpperCase())}'`;
    const where = `${place} AND upper(outlet_address) like '${sql(houseNumber)} %${sql(streetWord)}%'`;
    const rows = sodaRows(await readPage(`https://data.texas.gov/resource/jrea-zgmq.json?$select=taxpayer_number,taxpayer_name,taxpayer_organization_type,taxpayer_state,outlet_name,outlet_address,outlet_city,outlet_zip_code,outlet_permit_issue_date&$where=${encodeURIComponent(where)}&$order=outlet_permit_issue_date DESC&$limit=100`), ["taxpayer_name", "outlet_address"]);
    const atAddress = rows.filter((r) => sameAddress(String(r.outlet_address ?? ""), address) && samePremises(r.outlet_address));
    const mine = atAddress.filter((r) => sameNameHere(r.outlet_name ?? "", company, address, town) || sameName(r.taxpayer_name ?? "", company));
    if (!mine.length) step("texas-sales-tax-permit", "no-match", `${atAddress.length} sales-tax permits at the address, none under this name`);
    else if (new Set(mine.map((x) => x.taxpayer_number)).size > 1) {
      // The table lists active permits only, so two holders of one name here are both trading
      // (airport and food-hall operators): picking either one is a guess.
      for (const x of mine.slice(0, 4)) others.push({ kind: "entity", name: String(x.taxpayer_name ?? ""), title: "Sales-tax permit holder", source: `Texas Comptroller sales tax permit, taxpayer ${x.taxpayer_number}` });
      step("texas-sales-tax-permit", "ambiguous", "several different permit holders trade under this name at the address; refusing to pick one");
    } else {
      const r = mine[0];
      const flags = [];
      const src = `Texas Comptroller sales tax permit, taxpayer ${r.taxpayer_number}`;
      const holder = String(r.taxpayer_name ?? "").replace(/\s+/g, " ").trim();
      const individual = /^(IS|PI)$/.test(String(r.taxpayer_organization_type ?? ""));
      step("texas-sales-tax-permit", "ok", `${individual ? "sole owner" : "company"} ${holder || "not stated"}, permit issued ${String(r.outlet_permit_issue_date ?? "").slice(0, 10)}`);
      const offer = (cand) => {
        if (!owner || (owner.confidence === "low" && cand.confidence !== "low")) {
          if (owner) others.push({ kind: "owner", ...owner });
          owner = cand;
        } else others.push({ kind: "owner", ...cand });
      };
      if (individual) {
        const [first, ...rest] = holder.split(/\s+AND\s+/i).map(titled).filter(personShape);
        if (first) offer({ name: first, title: rest.length ? "Partner who holds the sales-tax permit" : "Sole owner on the sales-tax permit", confidence: "medium", contactType: "personal", source: src, flags: [...flags, ...(rest.length ? ["several-owners"] : [])] });
        for (const p of rest) others.push({ kind: "owner", name: p, title: "Partner who holds the sales-tax permit", confidence: "medium", contactType: "personal", source: src, flags: [] });
      } else if (holder) {
        others.push({ kind: "entity", name: holder, title: "Sales-tax permit holder", source: src });
        addEntityEdge({ dba: r.outlet_name, legalName: holder, source: src });
        if (!owner || owner.confidence === "low") {
          // Officers are the people running a storefront only for a small Texas operator. A chain's
          // are head office (Starbucks, In-N-Out, Sweetgreen): out-of-state mail, or many outlets.
          let local = false;
          try {
            if (String(r.taxpayer_state ?? "").toUpperCase() !== "TX") step("texas-officer-report", "skipped", "the permit holder's mailing address is outside Texas: its officers are head office, not this location");
            else {
              const [size] = sodaRows(await readPage(`https://data.texas.gov/resource/jrea-zgmq.json?$select=max(outlet_number::number) as last_outlet&$where=${encodeURIComponent(`taxpayer_number='${sql(r.taxpayer_number)}'`)}`), ["last_outlet"]);
              local = Number(size?.last_outlet) <= 20;
              if (!local) step("texas-officer-report", "skipped", `the permit holder has numbered ${size?.last_outlet ?? "an unknown number of"} outlets: its officers are head office, not this location`);
            }
          } catch (e) {
            step("texas-officer-report", "failed", String(e?.message ?? e).slice(0, 160));
          }
          if (local) try {
            const { account } = await spend("page", "https://comptroller.texas.gov", () => bowmark.providers.tx_comptroller.franchiseTaxStatus({ taxpayerId: String(r.taxpayer_number) }));
            // Never write "franchise" here: the franchise graph below reads `source` for franchisor markers.
            const acct = `Texas Comptroller officer report, taxpayer ${r.taxpayer_number} (${account?.name ?? holder})`;
            const active = /^active/i.test(account?.rightToTransactTX ?? "");
            const dead = active || !account?.rightToTransactTX ? [] : ["entity-not-active"];
            const RANK = [/owner/i, /^(president|chief exec|ceo)/i, /^managing/i, /manag/i, /member/i, /partner/i, /director/i];
            const rankOf = (t) => { const i = RANK.findIndex((re) => re.test(t ?? "")); return i < 0 ? RANK.length : i; };
            const latest = Math.max(0, ...(account?.officers ?? []).map((o) => Number(o.year) || 0));
            const people = (account?.officers ?? [])
              .filter((o) => (Number(o.year) || 0) === latest && personShape(o.name) && !ENTITY_WORDS.test(o.name))
              .sort((a, b) => rankOf(a.title) - rankOf(b.title));
            const officers = people.filter((o, i) => people.findIndex((q) => fold(q.name) === fold(o.name)) === i);
            const agent = String(account?.registeredAgent ?? "").trim();
            const agentPerson = agent && !TX_AGENT.test(agent) && personShape(agent) ? titled(agent) : "";
            step("texas-officer-report", officers.length ? "ok" : "empty", officers.length ? `${officers.length} officer(s) on the ${latest} report` : `no officer on file${agentPerson ? `; registered agent ${agentPerson}` : ""}`);
            const officerTitle = (o) => titled(o.title).replace(/^Managing M$/, "Managing member").replace(/^General Pa$/, "General partner") || "Officer";
            const [top, ...rest] = officers;
            if (top) {
              offer({ name: titled(top.name), title: officerTitle(top), confidence: active ? "medium" : "low", contactType: "personal", source: acct, entityName: account?.name ?? holder, flags: [...flags, ...dead, ...(rest.length ? ["several-owners"] : [])] });
              for (const o of rest) others.push({ kind: "owner", name: titled(o.name), title: officerTitle(o), confidence: active ? "medium" : "low", contactType: "personal", source: acct, flags: [] });
            } else if (agentPerson) {
              // The same number and street in another city, or another suite, is a lawyer's office.
              const office = String(account?.registeredOfficeAddress ?? "");
              const here = sameAddress(office, address) && samePremises(office) && (!suiteOf(office) || suiteOf(address) === suiteOf(office)) && (zip ? office.includes(zip) : office.toLowerCase().includes(town));
              offer({ name: agentPerson, title: "Registered agent", confidence: here && active ? "medium" : "low", contactType: "personal", source: acct, entityName: account?.name ?? holder, flags: [...flags, ...dead, "registry-filer"] });
            }
          } catch (e) {
            step("texas-officer-report", "failed", String(e?.message ?? e).slice(0, 160));
          }
        }
      }
    }
  } catch (e) {
    step("texas-sales-tax-permit", "failed", String(e?.message ?? e).slice(0, 160));
  }
} else step("texas-sales-tax-permit", "skipped", isTexas ? "needs a house number, street and a ZIP or town" : "not in Texas");

// ---- Washington: the Secretary of State's filing for the license's UBI names the governors ----
// The city license carries the entity's UBI, so the filing is matched exactly, never by name. A
// governor is a control role on that exact entity: "medium". A brand-new LLC often has no governor
// on file yet, only who executed the formation, often a lawyer or a filing service's clerk: always
// "low". The office email and phone are what the filer gave the state; they reach "medium" only
// when an individual governor is on file AND the email is free-mail or on a domain carrying the
// business's own name (else it may be the lawyer's or accountant's inbox). Formation-service inboxes
// are dropped. Entity governors stay entity leads.
if (waEntity && !owner) {
  try {
    const b = await bowmark.providers.sos_wa_gov.getBusiness({ ubi: waEntity.ubi });
    if (!b) step("washington-sos", "empty", `UBI ${waEntity.ubi} is not in the corporations register (a sole proprietor's is not filed there)`);
    else {
      const src = `Washington Secretary of State, UBI ${b.ubi} (${b.name})`;
      const PRO = /\b(llc|l\.?l\.?c|inc|corp|corporation|company|co|ltd|lp|llp|pllc|ps|pc|plc|group|law|legal|attorneys?|cpa|services?|agents?|registered|trust|holdings|partners)\b/i;
      const people = (b.people ?? []).filter((p) => p.kind === "individual" && !PRO.test(p.name) && !lawyerSigned(p.name));
      const governors = people.filter((p) => p.role === "governor");
      const entityGovernors = (b.people ?? []).filter((p) => p.role === "governor" && (p.kind === "entity" || PRO.test(p.name)));
      const agent = b.registeredAgent;
      const agentPerson = agent && agent.kind === "individual" && !PRO.test(agent.name) ? agent.name : null;
      const filer = people.find((p) => p.role === "filer");
      const active = /^active/i.test(b.status ?? "");
      step("washington-sos", governors.length || filer ? "ok" : "empty", `UBI ${b.ubi} ${b.status ?? ""} formed ${b.formedDate ?? "?"}; ${governors.length} governor(s)${entityGovernors.length ? `, ${entityGovernors.length} entity governor(s)` : ""}${filer ? `, filer ${filer.name}` : ""}${b.email ? "; filing email present" : ""}${b.phone ? "; filing phone present" : ""}`);
      if (governors.length) {
        const [top, ...rest] = governors;
        owner = { name: top.name, title: "Governor (state LLC/corporation filing)", confidence: active ? "medium" : "low", contactType: "personal", source: src, flags: [...(rest.length ? ["several-owners"] : []), ...(active ? [] : ["entity-not-active"])] };
        for (const p of rest) others.push({ kind: "owner", name: p.name, title: "Governor", confidence: active ? "medium" : "low", contactType: "personal", source: src, flags: [] });
      } else if (filer) {
        owner = { name: filer.name, title: "Formation filer", confidence: "low", contactType: "personal", source: src, flags: ["no-governor-on-file", "role-unclear"] };
      }
      for (const g of entityGovernors) others.push({ kind: "entity", name: g.name, title: "Governor (an organisation)", confidence: "low", contactType: "business", source: src, flags: ["entity-governor"] });
      if (agentPerson && (!owner || !sameName(agentPerson, owner.name))) others.push({ kind: "owner", name: agentPerson, title: "Registered agent", confidence: "low", contactType: "personal", source: src, flags: ["role-unclear"] });
      const FORMATION = /registeredagent|registered-agent|incfile|bizee|legalzoom|northwestregistered|zenbusiness|bizfilings|corpnet|swyft|doola|stripe|harborcompliance|incauthority|mycorporation|firstbase|cscglobal|cogency|ctcorporation|wolterskluwer|filing|compliance/i;
      const FREE = /@(gmail|yahoo|hotmail|outlook|icloud|me|aol|live|msn|comcast|proton(mail)?)\./i;
      const nameWords = [...words(company), ...words(b.name)].filter((w) => w.length >= 4);
      const ownDomain = (e) => { const d = fold(e.split("@")[1] ?? "").replace(/[^a-z0-9]/g, ""); return nameWords.some((w) => d.includes(w)); };
      if (b.email && !email && !FORMATION.test(b.email) && !NOT_A_CONTACT.test(b.email)) {
        const free = FREE.test(b.email);
        const trusted = governors.length > 0 && active && (free || ownDomain(b.email));
        email = { address: b.email, confidence: trusted ? "medium" : "low", contactType: free ? "personal" : "business", source: `${src}: the principal-office email the filer gave the state`, flags: ["registry-filer", ...(trusted ? [] : ["may-be-filers-inbox"])] };
      }
      if (validPhone(b.phone)) {
        const n = phoneDigits(b.phone);
        const p = { number: n, confidence: governors.length && active ? "medium" : "low", contactType: "business", source: `${src}: the principal-office phone the filer gave the state`, flags: ["registry-filer", ...(governors.length ? [] : ["may-be-filers-phone"])] };
        if (!phone) pickPhone(p);
        else if (phoneDigits(phone.number) !== n) others.push({ kind: "phone", ...p, confidence: "low" });
      }
    }
  } catch (e) {
    step("washington-sos", "failed", String(e?.message ?? e).slice(0, 160));
  }
} else if (state === "WA") step("washington-sos", "skipped", waEntity ? "the city records already named an owner" : "no LLC or corporation UBI from a city license");

// ---- Chicago, New York City, Los Angeles, Seattle: a recent fit-out building permit corroborates an opening ----
// A building permit for tenant work (an interior build-out, a change of use, a tenant improvement, a
// restaurant or store renovation) at this address in the last year says a storefront is being fitted
// out. It is opening EVIDENCE only, never the owner or a phone: a permit's "owner" is often the
// property owner, and its other names are contractors, architects and expediters; each keeps its role
// and a flag. Upkeep (masonry, roofs, electrical repair, scaffolds, residential flats) says nothing
// about a new tenant and is ignored, as are cancelled, revoked and expired permits. A permit is
// credited to THIS business only when (a) its unit agrees with the address's unit, (b) it names no
// other tenant (in brackets, in quotes, or "for <name> restaurant"), (c) it is not a landlord's prep of
// a vacant space, and (d) either it names this business (a permit contact, or the name's own words in
// its description), or the address has at most two such permits. A busy building's permits with no
// name stay unattributed. Chicago data.cityofchicago.org ydr8-5enu; NYC DOB NOW w9ak-ipjd (non-sign
// filings: signs are the step above); LA data.lacity.org pi9x-tg5x; Seattle data.seattle.gov 76t5-zqzr.
const FITOUT_WORK = /\b(tenant|build-?out|fit-?out|interior (alteration|renovation|remodel|non-structural)|change (of|in) use|storefront|signs?\b|new (restaurant|cafe|bakery|retail|store|salon)|use of land|kitchen hood|commercial kitchen|restaurant|bakery|eating (and|&) drinking|renovation of (an? )?(exist\w* )?(store|shop)|retail space)/i;
const UPKEEP_WORK = /\b(tuckpoint|masonry|re-?roof|roofing|solar|line voltage|low voltage|electrical work\. repair|bathroom|fire alarm|sprinkler|standpipe|elevator|boiler|parking|re-?strip|clock tower|demolish|demolition|wrecking|scaffold|sidewalk shed|hoist|facade|awning|porch|deck|fence|garage|residential|dwelling|apartment)/i;
const DEAD_PERMIT = /cancel|revok|expired|suspend|withdraw|denied|disapprov|refund/i;
// Permit vocabulary and place words never count as a business's own name ("Interior Define", "Pacific Place").
const PERMIT_WORDS = /^(interior|exterior|retail|tenant|space|suite|floor|level|building|construct\w*|install\w*|provide|existing|proposed|alteration|renovation|remodel|revision|define|place|plaza|center|centre|tower|square|mall|market|first|second|ground|commercial|office|structural|plans?|permit|street|avenue|boulevard|north|south|east|west|new|future|pop|up|e-?plan|self|cert|spr|stfi|typ|occupancy|non-structural|nonstructural|build|buildout|work|works|change|conversion|story|storey|mixed|portion|partial|accessory|existing)$/;
const unitOf = (s) => {
  const f = farmRoads(s);
  const kw = f.match(/\b(?:suite|ste|unit|space|apt|rm|room)\s*#?\s*([a-z]?-?\d+[a-z]?)\b/);
  const hash = kw ? null : f.match(/(?<!permit\s*|no\.?\s*|number\s*|application\s*|violation\s*)#\s*([a-z]?-?\d+[a-z]?)\b/);
  const m = kw ?? hash;
  return m ? m[1].replace(/-/g, "").replace(/^([a-z]?)0+/, "$1") : "";
};
const myUnit = unitOf(address);
const fitoutCity =
  state === "IL" && (town === "chicago" || (!town && /^606/.test(zip))) ? "chicago"
  : isNyc ? "nyc"
  : state === "CA" && town === "los angeles" ? "la"
  : state === "WA" && town === "seattle" ? "seattle"
  : "";
if (fitoutCity && houseNumber) {
  try {
    const since = new Date(Date.now() - 365 * 864e5).toISOString().slice(0, 10);
    let permits = []; // { id, date, kind, desc, addr, contacts: [{ name, role }] }
    if (fitoutCity === "chicago") {
      const dir = (parts?.dir ?? "").toUpperCase();
      const where = [`street_number='${sql(houseNumber)}'`, `upper(street_name) like '${sql(streetWord)}%'`, `issue_date >= '${since}'`];
      if (dir) where.push(`street_direction='${dir}'`);
      let res;
      for (let i = 0; ; i++) {
        try {
          res = await bowmark.providers.data_cityofchicago.queryDataset({ datasetId: "ydr8-5enu", select: "permit_,permit_type,permit_status,issue_date,work_description,street_number,street_direction,street_name,contact_1_type,contact_1_name,contact_2_type,contact_2_name,contact_3_type,contact_3_name", where: where.join(" AND "), order: "issue_date DESC", limit: 40 });
          break;
        } catch (e) {
          if (i >= 1 || !/\b(5\d\d|timed? ?out|rate-?limit)/i.test(String(e?.message ?? e))) throw e;
        }
      }
      if (!Array.isArray(res?.rows)) throw new Error("source did not return a list of rows");
      const rows = res.rows;
      if (rows.length && !rows.some((r) => r.street_number != null && r.work_description != null)) throw new Error("source schema changed: no row carries street_number and work_description");
      permits = rows
        .filter((r) => !DEAD_PERMIT.test(String(r.permit_status ?? "")))
        .map((r) => ({
          id: `Chicago building permit ${r.permit_ ?? "(no number)"}`,
          date: String(r.issue_date ?? "").slice(0, 10),
          kind: String(r.permit_type ?? ""),
          desc: String(r.work_description ?? ""),
          addr: `${r.street_number} ${r.street_direction ?? ""} ${r.street_name ?? ""}`,
          contacts: [1, 2, 3].map((n) => ({ name: text(r[`contact_${n}_name`]).replace(/\*+$/, ""), role: text(r[`contact_${n}_type`]) })).filter((c) => c.name),
          upkeep: /express permit/i.test(String(r.permit_type ?? "")),
        }));
    } else if (fitoutCity === "nyc") {
      // `owner_*` on a DOB filing is the PROPERTY owner, usually the landlord.
      const num = address.match(/\d[\d-]*[a-z]?/i)?.[0] ?? "";
      const where = [`sign='NO'`, `house_no='${sql(num.toUpperCase())}'`, nycStreet("street_name"), `filing_date >= '${since}'`];
      if (boro) where.push(`borough='${boro}'`);
      const rows = sodaRows(await readPage(`https://data.cityofnewyork.us/resource/w9ak-ipjd.json?$select=job_filing_number,house_no,street_name,borough,filing_date,filing_status,job_type,job_description,owner_first_name,owner_last_name,owner_s_business_name,applicant_business_name,filing_representative_business_name&$where=${encodeURIComponent(where.join(" AND "))}&$order=filing_date DESC&$limit=40`), ["house_no", "street_name"]);
      const real = (s) => { const t = text(s); return t && !/^(not applicable|n\/?a|pr|none)$/i.test(t) ? t : ""; };
      permits = rows
        .filter((r) => !DEAD_PERMIT.test(String(r.filing_status ?? "")))
        .map((r) => ({
          id: `NYC DOB NOW job filing ${r.job_filing_number ?? "(no number)"}`,
          date: String(r.filing_date ?? "").slice(0, 10),
          kind: String(r.job_type ?? ""),
          desc: String(r.job_description ?? ""),
          addr: `${r.house_no} ${r.street_name}`,
          contacts: [
            { name: real([r.owner_first_name, r.owner_last_name].filter(Boolean).join(" ")), role: "OWNER" },
            { name: real(r.owner_s_business_name), role: "OWNER" },
            { name: real(r.applicant_business_name), role: "APPLICANT" },
            { name: real(r.filing_representative_business_name), role: "FILING REPRESENTATIVE" },
          ].filter((c) => c.name),
        }));
    } else if (fitoutCity === "la") {
      const where = `upper(primary_address) like '${sql(houseNumber)} %${sql(streetWord)}%' AND issue_date >= '${since}' AND permit_sub_type not like '%Family%'`;
      const rows = sodaRows(await readPage(`https://data.lacity.org/resource/pi9x-tg5x.json?$select=permit_nbr,issue_date,permit_type,permit_sub_type,status_desc,work_desc,primary_address&$where=${encodeURIComponent(where)}&$order=issue_date DESC&$limit=40`), ["primary_address"]);
      permits = rows
        .filter((r) => !DEAD_PERMIT.test(String(r.status_desc ?? "")) && !/intent to revoke/i.test(String(r.status_desc ?? "")))
        .map((r) => ({ id: `Los Angeles building permit ${r.permit_nbr ?? "(no number)"}`, date: String(r.issue_date ?? "").slice(0, 10), kind: `${r.permit_type ?? ""} ${r.permit_sub_type ?? ""}`, desc: String(r.work_desc ?? ""), addr: String(r.primary_address ?? ""), contacts: [] }));
    } else {
      const where = `upper(originaladdress1) like '${sql(houseNumber)} %${sql(streetWord)}%' AND applieddate >= '${since}' AND permitclassmapped = 'Non-Residential'`;
      const rows = sodaRows(await readPage(`https://data.seattle.gov/resource/76t5-zqzr.json?$select=permitnum,applieddate,permittypemapped,description,originaladdress1,statuscurrent,contractorcompanyname&$where=${encodeURIComponent(where)}&$order=applieddate DESC&$limit=40`), ["originaladdress1"]);
      permits = rows
        .filter((r) => !DEAD_PERMIT.test(String(r.statuscurrent ?? "")))
        .map((r) => ({ id: `Seattle building permit ${r.permitnum ?? "(no number)"}`, date: String(r.applieddate ?? "").slice(0, 10), kind: String(r.permittypemapped ?? ""), desc: String(r.description ?? ""), addr: String(r.originaladdress1 ?? ""), contacts: r.contractorcompanyname ? [{ name: text(r.contractorcompanyname), role: "CONTRACTOR" }] : [] }));
    }
    // The name's own words: generic, business, permit and place words never count.
    const placeWords = new Set(words(`${address} ${town ?? ""}`));
    const stem = (w) => (w.length > 4 && w.endsWith("s") ? w.slice(0, -1) : w);
    const distinct = (s) => [...new Set(words(s).map(stem).filter((w) => w.length >= 4 && !BUSINESS_WORDS.test(w) && !ENTITY_WORDS.test(w) && !PERMIT_WORDS.test(w) && !placeWords.has(w) && !/^\d/.test(w)))];
    const ownWords = distinct(company);
    // Named in the description: every own word when there are one or two, at least two when there are more.
    const descNamesMe = (d) => {
      if (!ownWords.length) return false;
      const got = new Set(words(d).map(stem));
      const hits = ownWords.filter((w) => got.has(w)).length;
      return ownWords.length <= 2 ? hits >= 1 : hits >= 2;
    };
    // A tenant the permit names that is not this business: in brackets ("(Wells Fargo)", "[FIFA]"), in quotes
    // ("SIGN READING 'STARBUCKS COFFEE'"), or "for (new) <name> restaurant|store|…".
    const namedTenant = (d) => {
      const cands = [
        ...[...String(d).matchAll(/[[(]([^\])]{2,40})[\])]/g)].map((m) => m[1]),
        ...[...String(d).matchAll(/["'‘“]([^"'’”]{3,40})["'’”]/g)].map((m) => m[1]),
        ...[...fold(d).matchAll(/\bfor (?:the |an? )?(?:new |future |proposed )?([a-z0-9&' -]{3,40}?) (?:restaurant|cafe|store|shop|bakery|bar|salon|market|boutique|tenant|location|studio|gym)\b/g)].map((m) => m[1]),
      ];
      for (const t of cands) {
        if (!distinct(t).length) continue; // only generic words: "(non-structural)", "(A-2 occupancy)"
        if (!sameName(t, company) && !descNamesMe(t) && !distinct(t).some((w) => ownWords.includes(w))) return t.trim();
      }
      return "";
    };
    const atAddr = permits.filter((p) => sameAddress(p.addr, address));
    // "No change in use" is the opposite of a change of use.
    const work = (p) => `${p.kind} ${p.desc}`.replace(/\bno change (of|in) (use|occupancy)\b/gi, " ");
    const fitouts = atAddr.filter((p) => FITOUT_WORK.test(work(p)) && !(UPKEEP_WORK.test(p.desc) && !/\b(tenant|build-?out|fit-?out|change (of|in) use|restaurant|bakery|eating|store)\b/i.test(work(p))));
    const usable = [], rivals = [];
    for (const p of fitouts) {
      const u = unitOf(p.desc) || unitOf(p.addr);
      const contactNamed = p.contacts.some((c) => sameName(c.name, company));
      const named = contactNamed || descNamesMe(p.desc);
      const other = namedTenant(p.desc);
      if (myUnit && u && u !== myUnit && !contactNamed) continue; // another suite
      if (other && !contactNamed) { rivals.push({ ...p, other }); continue; }
      // Landlord work on an empty space ("prepare vacant retail tenant Suite 300 ... for pop-up FIFA market") is for
      // whoever comes next, not this business.
      if (!contactNamed && /\b(vacant|spec (suite|space)|white ?box|demising|pop-?up|shell space)\b/i.test(p.desc)) continue;
      if (myUnit && !u && !named) continue; // a building-wide permit says nothing about this suite
      usable.push({ ...p, named });
    }
    // One job is often several filings (plumbing, then the renovation itself): count distinct work, not rows.
    const jobs = new Set(usable.map((p) => fold(p.desc).replace(/[^a-z0-9 ]+/g, " ").replace(/\b(plumbing|mechanical|hvac|electrical|structural|work|filed|filing|herewith|proposed|in conjunction with|associated with)\b/g, " ").replace(/\s+/g, " ").trim().slice(0, 60)));
    const pick = usable.find((p) => p.named) ?? (jobs.size <= 2 ? usable[0] : null);
    if (pick) {
      const how = pick.named ? "names this business" : "names no business; at most two fit-out permits at this address";
      step("fit-out-permits", "ok", `${pick.id} dated ${pick.date}: ${pick.desc.slice(0, 90).trim()}; ${how}`);
      others.push({ kind: "opening-signal", name: pick.named ? company : "(operator not named)", title: "Fit-out building permit at this address (an opening under way, not proof it is open)", source: pick.id, flags: ["fit-out-permit-not-proof-of-opening", ...(pick.named ? ["operator-named"] : ["operator-not-named"])] });
      for (const c of pick.contacts.slice(0, 3)) {
        const isOwner = /owner/i.test(c.role);
        const role = isOwner ? "Owner on the building permit (often the property owner, not the business owner)" : `${c.role ? c.role.toLowerCase().replace(/^\w/, (x) => x.toUpperCase()) : "Contact"} on the building permit (not the business owner)`;
        others.push({ kind: "opening-signal", name: c.name, title: role, source: pick.id, flags: isOwner ? ["permit-owner-not-confirmed-business-owner"] : ["contractor-or-applicant"] });
      }
    } else if (usable.length) {
      step("fit-out-permits", "busy-address", `${jobs.size} separate fit-outs (${usable.length} permits) at this address in a year, none naming this business: not credited to it`);
    } else if (rivals.length) {
      step("fit-out-permits", "other-operator", `fit-out permit ${rivals[0].id} at this address is for ${rivals[0].other}, not this business`);
      for (const r of rivals.slice(0, 2)) others.push({ kind: "opening-signal", name: r.other, title: "Fit-out permit at this address for another tenant", source: r.id, flags: ["different-operator-at-address"] });
    } else step("fit-out-permits", "no-match", `${atAddr.length} permit(s) at this address in a year, none a tenant fit-out${myUnit ? ` for unit ${myUnit}` : ""}`);
  } catch (e) {
    step("fit-out-permits", "failed", String(e?.message ?? e).slice(0, 160));
  }
} else if (fitoutCity) step("fit-out-permits", "skipped", "no house number in the address");

// ---- Every city: its map listing, only when the listing sits at the same address ---------
let listingSite = null;
let foodListing = null; // the one listing here under another food word: its phone fills a gap at the end
let mapPoint = null; // where the listing at this address sits, for the open-data lookup below
try {
  const hits = await spend("maps", "maps.google", () => bowmark.providers.google_maps.searchPlaces({ query: `${company} ${address} ${input.town ?? ""} ${state}`.trim() }));
  if (!Array.isArray(hits)) throw new Error("map search returned no list");
  const list = hits.slice(0, 5);
  // A listing in another state or ZIP is another place, even when the street name and number match.
  const inPlace = (a) => {
    const m = String(a ?? "").match(/,\s*([A-Z]{2})\s+(\d{5})/);
    if (!m) return true;
    if (state.length === 2 && m[1] !== state) return false;
    return !zip || m[2].slice(0, 3) === zip.slice(0, 3);
  };
  // A listing Google marks permanently closed is an earlier business, its number included.
  const here = list.filter((p) => p.businessStatus !== "closed" && sameAddress(p.address, address) && inPlace(p.address));
  // A loose name counts only when exactly one listing at the address passes it: two means a shared building.
  const loose = here.filter((p) => sameNameHere(p.name, company, address, town));
  const only = (hits) => (new Set(hits.map((p) => fold(p.name))).size === 1 ? hits[0] : undefined);
  // "Sweet Pineapple (opening as YOUK)": the name on the door is the one in brackets.
  const doorName = /\((?:re)?opening as ([^()]{2,})\)/i.exec(company)?.[1] ?? "";
  const mine = here.find((p) => sameName(p.name, company) || (doorName && sameName(p.name, doorName))) ?? only(loose);
  if (!mine) foodListing = only(here.filter((p) => validPhone(p.phone) && speaksForIt(p) && sameFoodShop(p.name, company, address, town))) ?? null;
  if (mine?.website) listingSite = { url: mine.website, listing: mine.name };
  mapPoint = (mine ?? here[0])?.coordinates ?? null;
  if (mine) {
    // The listing is this business (same name, same address) even when it prints no phone: its
    // site still feeds website-email. 18 benchmark rows read "other-name" for the same name (2026-12-22).
    const ph = validPhone(mine.phone);
    step("map-listing", "ok", ph ? `listing "${mine.name}"` : `listing "${mine.name}" matches; it prints no usable phone${mine.website ? "" : " or site"}`);
    if (ph) pickPhone({ number: phoneDigits(mine.phone), confidence: "medium", contactType: "business", source: `Map listing "${mine.name}" at ${mine.address}`, flags: speaksForIt(mine) ? ["listing-same-name"] : [] });
  } else if (foodListing) {
    step("map-listing", "other-food-word", `the listing at this address is "${foodListing.name}": the same lead name under another food word; its phone is used only when no other source has one`);
  } else if (here.length) {
    const p = here[0];
    step("map-listing", "other-name", `the listing at this address is "${p.name}", not this business`);
    if (validPhone(p.phone)) others.push({ kind: "phone", number: phoneDigits(p.phone), confidence: "low", contactType: "business", source: `Map listing "${p.name}"`, flags: ["previous-tenant"] });
  } else {
    step("map-listing", "no-match", `${list.length} listings, none at this address`);
    for (const p of list.filter((x) => x.businessStatus !== "closed" && sameName(x.name, company) && validPhone(x.phone)).slice(0, 2))
      others.push({ kind: "phone", number: phoneDigits(p.phone), confidence: "low", contactType: "business", source: `Map listing "${p.name}" at ${p.address}`, flags: ["same-name-elsewhere"] });
  }
} catch (e) {
  step("map-listing", "failed", String(e?.message ?? e).slice(0, 160));
}

// ---- Every city: Overture Maps' open places, tied by street address and name ------------------
// A free monthly dataset with phones, emails, websites and Facebook pages. Measured 2026-12-25 on
// the benchmark: 7 of 100 new businesses are in it under this name at this address (new ones are
// slow to appear), and every phone it shared with another source agreed. One ~200 KB read, no wall. A place counts only at this street address under this
// business's name, and only from a record the business's own public page stands behind ("meta"): a
// data broker's record at the same address linked another company's site. It fills a missing phone,
// never replaces one; its email and website are used below only when nothing better was found.
let openPlace = null;
if ((!email || !phone || phone.confidence === "low") && parts?.street && Date.now() - runStartedMs < 45000) {
  try {
    let point = mapPoint;
    if (!point) {
      const oneLine = [address, input.town, [state, zip].filter(Boolean).join(" ")].filter(Boolean).join(", ");
      const geo = await spend("page", "https://geocoding.geo.census.gov", () => bowmark.providers.census.geocodeAddress({ address: oneLine }));
      point = geo ? { lat: geo.latitude, lng: geo.longitude } : null;
    }
    if (!point) step("overture-places", "no-match", "the address could not be placed on a map");
    else {
      // The house number as written ("135-15" in Queens is one door, not the block), and asked of the
      // provider: a Midtown block holds thousands of places.
      const numberOf = (a) => /^\s*(\d+(?:-\d+)?)\b/.exec(a ?? "")?.[1] ?? "";
      const res = await spend("page", "https://overturemaps.org", () => bowmark.providers.overturemaps.placesNear({ latitude: point.lat, longitude: point.lng, radiusMeters: 250, limit: 200, houseNumber: numberOf(address) }));
      const atAddress = (res?.places ?? []).filter((p) => p.name && (p.sources ?? []).includes("meta") && p.operatingStatus !== "permanently_closed" && sameAddress(p.address, address) && numberOf(p.address) === numberOf(address) &&
        (!zip || !p.postcode || p.postcode.slice(0, 3) === zip.slice(0, 3)) && (state.length !== 2 || !p.region || p.region.endsWith(state)));
      // Stricter than the map listing's test, because this data is noisier: the same words, else one
      // name opening with the whole of the other (two words or more). The same words win.
      const nameOf = (n) => fold(n).replace(/['’]/g, "").split(/[^a-z0-9]+/).filter((w) => w && !/^(llc|inc|corp|co|ltd|the|and|dba)$/.test(w));
      const wanted = nameOf(company);
      const exact = atAddress.filter((p) => wanted.length && nameOf(p.name).join(" ") === wanted.join(" "));
      const mine = exact.length ? exact : atAddress.filter((p) => {
        const [short, long] = [nameOf(p.name), wanted].sort((a, b) => a.length - b.length);
        return short.length >= 2 && short.every((w, i) => long[i] === w);
      });
      if (!mine.length) step("overture-places", "no-match", `${atAddress.length} open-data place(s) with a business page at the address, none under this name`);
      // Two different names passing the loose test means a shared building: neither is taken.
      else if (!exact.length && new Set(mine.map((p) => fold(p.name))).size > 1) step("overture-places", "ambiguous", "several places at the address could be this business; none is taken");
      else {
        // Not a mistyped free mailbox, and not a head office's desk for complaints or job seekers.
        const mailbox = (e) => /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(e) && !NOT_A_CONTACT.test(e) &&
          !/@(gamil|gmil|gmai|gmial|gmal|gmall|gmaill|gmali|gnail|gemail|gmsil|hotmial|hotmai|yaho|yahooo)\.|@gmail\.(?!com$)|@(yahoo|hotmail|outlook|aol|icloud)\.co$/.test(e) &&
          !/^(customerservice|customercare|customer\.service|guestservices|guestrelations|support|feedback|corporate|careers|jobs|hr|press|media|webmaster)@/.test(e);
        const listed = mine.flatMap((p) => p.phones ?? []).find(validPhone);
        const lead = wanted.find((w) => w.length >= 3);
        const sites = mine.flatMap((p) => p.websites ?? []);
        // A store-locator link is a chain's: its page's mail goes to a head office, not this shop.
        const chain = sites.some((u) => /store-?locator|\/(stores?|locations?)\//i.test(String(u)));
        openPlace = {
          name: mine[0].name,
          email: chain ? null : mine.flatMap((p) => p.emails ?? []).map((e) => String(e).trim().toLowerCase()).find(mailbox) ?? null,
          // Pages link all sorts of sites; only one whose domain opens on the business's own name is read.
          website: chain ? null : sites.find((u) => lead && String(u).toLowerCase().replace(/^https?:\/\/(www\.)?/, "").split(/[/?#]/)[0].replace(/[^a-z0-9]/g, "").includes(lead)) ?? null,
        };
        step("overture-places", "ok", `"${openPlace.name}" at this address${listed ? "; lists a phone" : ""}${openPlace.email ? "; lists an email" : ""}${openPlace.website ? "; links a site" : ""}`);
        if (listed && (!phone || phone.confidence === "low")) {
          if (phone) others.push({ kind: "phone", ...phone });
          phone = { number: phoneDigits(listed), confidence: "medium", contactType: "business", source: `Overture Maps "${openPlace.name}" at this street address`, flags: ["open-data-listing"] };
        }
      }
    }
  } catch (e) {
    step("overture-places", "failed", String(e?.message ?? e).slice(0, 160));
  }
}

// ---- Illinois: the Secretary of State register, independently checks the city's owner --------
// A new LLC lists its managers, a new corporation often only its registered agent (usually the
// owner). "medium" needs the filing to match THIS business by name AND street address (the
// principal office or the agent's address); a same-name filing elsewhere stays "low".
// ---- Every city: a public email on the business's own homepage ------------------------------
// Only the website of the listing at THIS address with THIS name, read once with a plain fetch
// (business.resolve, no paid page read). A delivery, booking, link-in-bio or social page is not
// the business's own site. The address must be on that site's domain or a free mailbox.
const NOT_OWN_SITE = /(^|\.)(facebook|instagram|tiktok|x|twitter|linktr|linkin|doordash|ubereats|grubhub|toasttab|square|squareup|clover|yelp|opentable|resy|tock|exploretock|chownow|menufy|slicelife|beyondmenu|seamless|google|business\.site|wixsite|sites\.google)\.(com|ee|bio|site|io)$/i;
// The map listing's site, else the one the open-data record at this address links.
const hostOf = (u) => String(u ?? "").replace(/^https?:\/\//i, "").split(/[/?#]/)[0].replace(/^www\./i, "").toLowerCase();
// "acme.com homepage", or "acme.com/privacy-policy" when another page of the site names the email.
const mailPage = (r, host) => {
  const at = String(r?.basics?.emailPage ?? "").replace(/^https?:\/\/(www\.)?/i, "").replace(/\/$/, "");
  return at.includes("/") ? at : `${host} homepage`;
};
const ownSite = !!listingSite && !NOT_OWN_SITE.test(hostOf(listingSite.url));
const site = !ownSite && openPlace?.website && !NOT_OWN_SITE.test(hostOf(openPlace.website))
  ? { url: openPlace.website, by: `the Overture Maps record "${openPlace.name}"` }
  : listingSite && { url: listingSite.url, by: `the map listing "${listingSite.listing}"` };
if ((!email || !phone || phone.confidence === "low") && site) {
  const host = String(site.url).replace(/^https?:\/\//i, "").split(/[/?#]/)[0].replace(/^www\./i, "").toLowerCase();
  if (!host || NOT_OWN_SITE.test(host)) step("website-email", "skipped", `${site.by} links ${host || "no site"}, not the business's own site`);
  else {
    try {
      // A record links this site and the caller never named it: parked or silent is not a shortfall.
      const r = await bowmark.business.resolve({ domain: host, domainIsGuess: true });
      const found = email ? null : (r?.basics?.email ?? null);
      // A new place's listing often links a site before it prints a number ("Cowloon", 2026-12-30).
      const printed = validPhone(r?.basics?.phone) && (!phone || phone.confidence === "low") ? phoneDigits(r.basics.phone) : "";
      if (!email) step("website-email", found ? "ok" : "no-match", found ? mailPage(r, host) : `${host} names no email of its own`);
      if (printed) {
        step("website-phone", "ok", `${host} homepage prints a number`);
        pickPhone({ number: printed, confidence: "medium", contactType: "business", source: `${host} homepage (the site ${site.by} links)`, flags: ["own-site"] });
      }
      if (found) {
        const free = !found.endsWith(`@${host}`) && !found.endsWith(`.${host}`);
        email = { address: found, confidence: "medium", contactType: "business", source: `${mailPage(r, host)} (the site ${site.by} links)`, flags: free ? ["free-mailbox"] : [] };
      }
    } catch (e) {
      step("website-email", "failed", String(e?.message ?? e).slice(0, 160));
    }
  }
}

// The open-data record's own email, when the business's homepage gave none.
if (!email && openPlace?.email) {
  const free = /@(gmail|yahoo|hotmail|outlook|aol|icloud)\./.test(openPlace.email);
  email = { address: openPlace.email, confidence: "medium", contactType: "business", source: `Overture Maps "${openPlace.name}" at this street address`, flags: free ? ["free-mailbox", "open-data-listing"] : ["open-data-listing"] };
}

// ---- Every city: the business's own site from a web search, when no map listing linked one ----
// Most new openings have no map listing yet (68 of 100 benchmark rows, 2026-12-22), but some
// already run a site. Measured on the 87 benchmark rows with no email (2026-12-22): 17 had a
// name-matching domain, 3 printed the address, 1 gave a phone no other source had; 14 were
// namesakes, chains or dead domains and were refused. Its emails were the ones the listing route
// already reads, so this step is mostly a phone and an email for a business with no listing. One web search for the name and town; a result counts only when its domain
// carries every distinctive word of the name ("miamiskitchencafe.com" for Miami Kitchen Cafe) and
// is not a directory, delivery or social page. Its homepage is read once (plain fetch) and must
// PRINT this street address: a same-name business elsewhere in the city (the Manhattan costume
// store's abracadabranyc.com for a new Brooklyn food stand "Abracadabra") prints another one and is
// never credited. Then its email, and its phone when no other source gave one.
const SITE_NAME_SKIP = new Set(["the", "and", "llc", "inc", "corp", "co", "ltd", "of", "dba"]);
const DIRECTORY_SITE = /(^|\.)(yelp|mapquest|yellowpages|bbb|tripadvisor|trip|wanderlog|city-data|chispections|cleanplatechicago|gutcheckchicago|pourwire|bizapedia|opencorporates|linkedin|indeed|reddit|waze|apple|yahoo|birdeye|nyctourism|theinfatuation|postmates|ezcater|dishdiner|scrapetable|chicagobusinessinfo|snapchat|menupages|allmenus|zmenu|restaurantji|foursquare|nextdoor|groupon|manta|dnb|zoominfo|buzzfile|whitepages|openpayrolls|unicourt|nyc|lacounty|cityofchicago|gov)\.(com|org|net|gov|us|biz|io)$/i;
const listingHost = listingSite ? String(listingSite.url).replace(/^https?:\/\//i, "").split(/[/?#]/)[0].replace(/^www\./i, "").toLowerCase() : "";
const listingOwnSite = !!listingHost && !NOT_OWN_SITE.test(listingHost);
// "WINDY CITY GYROS" and "PAPER RICE" have a person's shape too, so shape alone never skips the search:
// only a middle initial or suffix, or a record naming that same person, says the name is a person's.
const ownerIsName = !!owner && sameName(owner.name, company) && !(owner.flags ?? []).includes("name-may-be-business");
const personalName = personShape(company) && (hasInitialOrSuffix(company) || ownerIsName);
const nameParts = splitName(company);
const siteName = nameParts?.said ? nameParts.brand : company; // what its own domain would carry
let legalLeads = []; // [host, name it matches]: like-named sites a legal page may still tie
let siteLeads = []; // like-named sites that did not print this address: the owner's name may still tie one
if (!email && !listingOwnSite && !personalName) {
  const nameKeys = [...new Set(fold(siteName).replace(/&/g, " ").split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !SITE_NAME_SKIP.has(w)))];
  const keyLetters = nameKeys.join("").length;
  if (!nameKeys.length || keyLetters < 5) step("own-site-search", "skipped", "the name has too few distinctive letters to tell its own site from another's");
  else {
    try {
      const where = [town || "", state].filter(Boolean).join(" ");
      const hostsNamed = (results, keys) => {
        const hosts = [];
        for (const r of results ?? []) {
          const host = String(r.link ?? r.url ?? "").replace(/^https?:\/\//i, "").split(/[/?#]/)[0].replace(/^www\./i, "").toLowerCase();
          if (!host || hosts.includes(host) || NOT_OWN_SITE.test(host) || DIRECTORY_SITE.test(host) || /\.(gov|edu)$/.test(host)) continue;
          const label = host.split(".").slice(0, -1).join("").replace(/[^a-z0-9]/g, "");
          if (keys.every((w) => label.includes(w))) hosts.push(host);
        }
        return hosts;
      };
      const search = (name) => spend("search", "search.web", () => bowmark.search.web(`${name} ${where}`.trim(), { limit: 10 }));
      const res = await search(siteName);
      const hosts = hostsNamed(res?.results, nameKeys);
      // A site weeks old is often not in the search yet: the name itself as a .com is tried too, when
      // public DNS says that domain exists (reading one that does not hangs or marks the run partial).
      const guess = `${fold(siteName).replace(/&/g, " and ").replace(/\b(llc|inc|corp|corporation|incorporated|ltd|co)\b\.?\s*$/, "").replace(/[^a-z0-9]+/g, "")}.com`;
      if (guess.length >= 12 && guess.length <= 40 && !hosts.includes(guess)) {
        const dns = await readPage(`https://dns.google/resolve?name=${guess}&type=A`).catch(() => null);
        let rec = dns?.json;
        try { rec ??= JSON.parse(String(dns?.content ?? "").replace(/^\s*```(json)?|```\s*$/g, "")); } catch {}
        if (rec?.Status === 0 && (rec.Answer ?? []).length) hosts.splice(2, hosts.length, guess);
      }
      legalLeads = hosts.slice(0, 3).map((h) => [h, siteName]);
      if (!hosts.length && nameParts && !nameParts.said) {
        const { brand } = nameParts;
        const keys = [...new Set(fold(brand).replace(/&/g, " ").split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !SITE_NAME_SKIP.has(w)))];
        const more = keys.join("").length >= 5 ? await search(brand).catch(() => null) : null;
        legalLeads = hostsNamed(more?.results, keys).slice(0, 2).map((h) => [h, brand]);
      }
      if (!hosts.length) step("own-site-search", "no-match", `${(res?.results ?? []).length} results, no site whose domain carries the name`);
      else {
        let confirmed = null, elsewhere = [];
        // The town and ZIP ride along so a same-street address in another city is refused.
        const checkAddress = [address, [town, zip].filter(Boolean).join(" ")].filter(Boolean).join(", ");
        // The number the business gave the city, or its listing at this address, proves the site as well.
        const knownPhone = phone && phone.confidence !== "low" ? phoneDigits(phone.number) : "";
        for (const host of hosts.slice(0, 3)) {
          if (Date.now() - runStartedMs > 45000) break; // a dead site can take 20 s to say so
          // Nobody gave this address: it came from the name, so one that is parked or silent is not a shortfall.
          const r = await bowmark.business.resolve({ domain: host, checkAddress, domainIsGuess: true }).catch(() => null);
          if (houseNumber && r && r.basics?.addressOnSite == null) legalLeads = legalLeads.filter(([h]) => h !== host); // no page came back
          if (r?.basics?.addressOnSite) { confirmed = { host, basics: r.basics, by: "address" }; break; }
          if (knownPhone && phoneDigits(r?.basics?.phone) === knownPhone) { confirmed = { host, basics: r.basics, by: "phone" }; break; }
          elsewhere.push(host);
          if (r?.basics?.addressOnSite === false) siteLeads.push(host); // read, and another address or none printed
        }
        if (!confirmed) step("own-site-search", "unconfirmed", `${elsewhere.join(", ")} does not print ${address} on its homepage: possibly a same-name business elsewhere, not credited`);
        else {
          const { host, basics, by } = confirmed;
          const found = basics.email ?? null;
          step("own-site-search", "ok", `${host} prints this ${by}${found ? " and names an email" : ", no email on its site"}${basics.phone ? "; homepage phone present" : ""}`);
          if (found) {
            const free = !found.endsWith(`@${host}`) && !found.endsWith(`.${host}`);
            email = { address: found, confidence: "medium", contactType: "business", source: `${mailPage(confirmed, host)} (the site prints this ${by})`, flags: free ? ["free-mailbox", "own-site-search"] : ["own-site-search"] };
          }
          if (basics.phone && validPhone(basics.phone) && !phone)
            pickPhone({ number: phoneDigits(basics.phone), confidence: "medium", contactType: "business", source: `${host} homepage (it prints this ${by})`, flags: ["own-site-search"] });
        }
      }
    } catch (e) {
      step("own-site-search", "failed", String(e?.message ?? e).slice(0, 160));
    }
  }
} else if (!email && listingOwnSite) step("own-site-search", "skipped", "the map listing already linked the business's site");
else if (!email) step("own-site-search", "skipped", "the name reads as a person's, not a business's");

// ---- Illinois: a liquor license names the owners and the licensee's phone -----------------
if (state === "IL" && houseNumber && !(owner && phone)) {
  try {
    const short = company.replace(/\b(llc|inc|corp)\b\.?/gi, "").replace(/[.,]/g, "").trim().split(/\s+/);
    const licenseSearch = async (name) => (await bowmark.providers.ilcc_illinois_gov.searchLicenses({ name, limit: 200 })).licenses ?? [];
    const here = (l) => sameAddress(l.address ?? "", address) && (!zip || !l.zip || l.zip === zip || fold(l.city).trim() === town) && [l.name, l.legalName].some((n) => n && licensedName(n, company));
    // The search matches part of the name, so a long name that misses is asked again by its first word.
    let found = await licenseSearch(short.slice(0, 3).join(" "));
    if (!found.some(here) && short.length > 1 && short[0].length >= 4) found = await licenseSearch(short[0]);
    const mine = found.filter(here).sort((a, b) => Number(/active/i.test(b.status ?? "")) - Number(/active/i.test(a.status ?? "")) || String(b.issuedDate ?? "").localeCompare(String(a.issuedDate ?? "")))[0];
    if (!mine) step("illinois-liquor-license", "no-match", "no Illinois liquor license under this name at this address");
    else {
      const source = `Illinois liquor license ${mine.licenseNumber} (${mine.legalName ?? mine.name})`;
      const RANK = ["OWNER", "MANAGING MEMBER", "LLC MEMBER", "PRESIDENT", "CEO", "SHAREHOLDER", "STOCKHOLDER", "GENERAL PARTNER", "PARTNER", "LLC MANAGER", "MANAGER", "MEMBER", "OFFICER", "SECRETARY", "TREASURER", "VICE PRESIDENT", "DIRECTOR"];
      const rank = (t) => { const i = RANK.findIndex((x) => String(t ?? "").toUpperCase().includes(x)); return i < 0 ? 99 : i; };
      const people = mine.owners.filter((o) => o.person && personShape(o.name)).sort((a, b) => rank(a.title) - rank(b.title) || (b.percent ?? 0) - (a.percent ?? 0));
      if (mine.legalName) addEntityEdge({ dba: mine.name, legalName: mine.legalName, source });
      step("illinois-liquor-license", "ok", `issued ${mine.issuedDate ?? "(no date)"}; ${people.length} named person(s)${mine.phone ? "; licensee phone" : ""}`);
      if (people.length) {
        const [top, ...rest] = people;
        const pick = { name: top.name, title: top.title ?? "Owner or officer (liquor license)", confidence: rank(top.title) < 99 ? "high" : "low", contactType: "personal", source, flags: rest.length ? ["several-owners"] : [] };
        if (owner) others.push({ kind: "owner", ...pick });
        else owner = pick;
        for (const p of rest) others.push({ kind: "owner", name: p.name, title: p.title, source });
      }
      if (validPhone(mine.phone)) {
        // A number on licenses at 3 or more addresses is a chain's office, not this place.
        const shared = new Set(found.filter((l) => l.phone === mine.phone).map((l) => `${l.address}|${l.city}`)).size > 2;
        pickPhone({ number: mine.phone, confidence: shared ? "low" : "medium", contactType: "business", source: `${source}: the licensee's phone`, flags: ["license-filed", ...(shared ? ["shared-phone"] : [])] });
      }
    }
  } catch (e) {
    step("illinois-liquor-license", "failed", String(e?.message ?? e).slice(0, 160));
  }
}

// Bizapedia's copy of the Illinois filing is read first: one plain page read (~5 s), where the SOS
// search needs a browser past a bot wall (25-77 s, and it failed on 15 of 25 Chicago rows on
// 2026-12-22). It needs the exact registered name, so it tries the city's legal name, then the
// sign name as is and with LLC / Inc. A filing with a named person settles it and the SOS search
// is skipped; anything else falls through to the SOS search, which also finds assumed names.
let ilFiled = false;
if (state === "IL" && !agentOffice(company, "")) {
  const cityLegal = entityEdges.find((e) => /City of Chicago business license/.test(e.source))?.legalName;
  const tries = [cityLegal, company, `${company} LLC`, `${company} Inc`].filter(Boolean).map((n) => n.replace(/\s+/g, " ").trim()).filter((n, i, a) => a.findIndex((m) => m.toLowerCase() === n.toLowerCase()) === i);
  try {
    const found = await Promise.all(tries.map((n) => bowmark.providers.bizapedia_com.lookupEntity({ name: n, state: "IL" }).then((r) => (r?.found && sameName(r.entity.name, n) ? r.entity : null)).catch(() => null)));
    const ents = found.filter(Boolean).filter((e, i, a) => a.findIndex((x) => (x.fileNumber ?? x.name) === (e.fileNumber ?? e.name)) === i);
    const hitOf = (e) => filedHere(e.address);
    const rankOf = (e) => (hitOf(e) ? 0 : cityPutsHere(e.name, e.foundingDate) ? 1 : 2);
    const ent = [...ents].sort((a, b) => rankOf(a) - rankOf(b))[0];
    const named = filedPeople(ent);
    if (!ent) step("illinois-filing", "no-match", `no Illinois filing under ${tries.length} exact name(s); the SOS search runs`);
    else if (!named.length) step("illinois-filing", "agent-only", `${ent.name}: no member, manager or officer named; the SOS search runs`);
    else {
      const hit = hitOf(ent);
      const tied = !hit && cityPutsHere(ent.name, ent.foundingDate);
      const active = liveFiling(ent.status);
      const src = `Illinois filing ${ent.fileNumber ?? "(no number)"} (${ent.name}) via Bizapedia`;
      // The city's license names this exact company, or it is the only one of this name, formed in the
      // last 400 days with its agent in this town.
      const only = !hit && !tied && !ent.address && active && ents.length === 1 && ((!!cityLegal && sameLegal(cityLegal, ent.name) && newFiling(ent)) || (wholeName(ent.name, company) && newFiling(ent) && inTownOf(ent.registeredAgent?.address)));
      step("illinois-filing", "ok", `${ent.status ?? "status unknown"}; filing address ${ent.address ? (hit ? "matches" : "does not match") : "not listed"}; ${named.length} named person(s)${ents.length > 1 ? `; ${ents.length} filings tried` : ""}`);
      // The SOS search is skipped only when it could add nothing: this filing is the business's, or a
      // city record already named the owner (then this is corroboration only).
      ilFiled = hit || tied || only || !!owner;
      const pick = { name: named[0].name, title: named[0].role ?? "Member, manager or officer (state filing)", confidence: ((hit || tied) && active) || only ? "medium" : "low", contactType: "personal", source: src, flags: [...(hit ? [] : tied ? ["filing-address-elsewhere"] : only ? ["filing-address-elsewhere", ...(cityLegal && sameLegal(cityLegal, ent.name) ? [] : ["matched-by-name-only"])] : ["address-not-this-business"]), ...(active ? [] : ["entity-not-active"]), ...(named.length > 1 ? ["several-owners"] : []), ...(ents.length > 1 ? ["several-filings-same-name"] : [])] };
      if (owner) others.push({ kind: "owner", ...pick });
      else owner = pick;
      // A filing refused for its address names no rival either: "The Bagelers, LLC" (dissolved, elsewhere) hid Bagels on Logan's owner.
      for (const x of named.slice(1)) others.push({ kind: "owner", name: x.name, title: x.role ?? "Member, manager or officer", source: src, ...(hit || tied || only ? {} : { flags: ["address-not-this-business"] }) });
    }
  } catch (e) {
    step("illinois-filing", "failed", String(e?.message ?? e).slice(0, 160));
  }
}
if (state === "IL" && ilFiled) step("illinois-sos", "skipped", "the Illinois filing already named a person at this address, or a city record named the owner");
// A run is killed at ~82 s with nothing returned, and the SOS search takes p50 53 s, max 69 s (prod,
// 2026-12-25). It gets only the time left before second 68 and is skipped when that is too little to
// answer in (chi-002, chi-008 were killed with it still running).
const ilSosBudgetMs = Math.min(68000, 68000 - (Date.now() - runStartedMs));
const ilSosLate = state === "IL" && !ilFiled && ilSosBudgetMs < 25000;
if (ilSosLate) step("illinois-sos", "skipped", `${Math.round((Date.now() - runStartedMs) / 1000)} s into the run: the search could not finish before the run ceiling, so the answer so far is returned`);
// The Illinois search below can use up the run, so the web search for a named owner starts beside it.
const webOwnerQuery = `"${company}" ${isNyc ? "New York" : titled(town)} owner`;
const webOwnerAsked = state === "IL" && !ilFiled && !ilSosLate && !owner && town
  ? spend("search", "search.web", () => bowmark.search.web(webOwnerQuery, { limit: 10 })).catch((e) => ({ failed: e }))
  : null;
if (state === "IL" && !ilFiled && !ilSosLate) {
  try {
    // The provider owns one deadline across browser acquisition, search, retry and detail reads;
    // recipe scripts run in the sandbox and cannot add their own timers.
    const search = await bowmark.providers.ilsos_gov.searchEntities({ name: company.replace(/[.,]/g, "").slice(0, 30).trim(), details: 2, budgetMs: ilSosBudgetMs });
    const filings = (search.details ?? []).filter((e) => sameName(e.name, company) || (e.assumedNames ?? []).some((a) => sameName(a.name, company)));
    if (!filings.length) step("illinois-sos", "no-match", `${search.entities.length} entities named like it, none read as this business`);
    else {
      const addrHit = (e) => [e.principalAddress, e.agent?.address].some((a) => a && sameAddress(a, address));
      const tiedHere = (e) => !addrHit(e) && cityPutsHere(e.name, e.filedDate);
      const rankE = (e) => (addrHit(e) ? 0 : tiedHere(e) ? 2 : 4) + (/^ACTIVE/i.test(e.status) ? 0 : 1);
      const ranked = [...filings].sort((a, b) => rankE(a) - rankE(b) || String(a.fileNumber).localeCompare(String(b.fileNumber)));
      const best = ranked[0];
      const tied = ranked.filter((e) => rankE(e) === rankE(best));
      for (const alias of best.assumedNames ?? [])
        addEntityEdge({ dba: alias.name, legalName: best.name, source: `Illinois Secretary of State, file ${best.fileNumber}`, status: /active/i.test(alias.status ?? "active") ? "current" : "stale", flags: /active/i.test(alias.status ?? "active") ? [] : ["old-name"] });
      const people = [
        ...best.managers.map((m) => ({ name: m.name, title: "Manager" })),
        ...best.officers.map((o) => ({ name: o.name, title: o.title ?? "Officer" })),
        ...(best.agent && !agentOffice(best.agent.name, best.agent.address) ? [{ name: best.agent.name, title: "Registered agent" }] : []),
      ].filter((p) => p.name && !/\b(llc|inc|corp|corporation|company|ltd|lp|llp|trust|holdings|registered agent|service)\b/i.test(p.name))
        // The Secretary of State files people as "LAST, FIRST".
        .map((p) => ({ ...p, name: p.name.replace(/^([^,]+),\s*((?!(?:jr|sr|ii|iii|iv)\.?$)[^,]+)$/i, "$2 $1") }));
      const seen = new Set();
      const uniq = people.filter((p) => !seen.has(p.name.toUpperCase()) && seen.add(p.name.toUpperCase()));
      step("illinois-sos", uniq.length ? "ok" : "empty", `file ${best.fileNumber} (${best.status}); address ${addrHit(best) ? "matches" : "does not match"}; ${uniq.length} people${best.agent && agentOffice(best.agent.name, best.agent.address) ? "; registered-agent service dropped" : ""}`);
      if (uniq.length) {
        const [top, ...rest] = uniq;
        // The city's tie names the company, so it fills an empty owner; only a filing at this address replaces a city record's
        // owner, and a tie never makes the registered agent (often an accountant) the owner.
        const byName = tiedHere(best) && top.title !== "Registered agent";
        const atHere = addrHit(best) && /^ACTIVE/i.test(best.status);
        const anchored = atHere || (byName && /^ACTIVE/i.test(best.status));
        // A city record's owner stays; a filing only takes its place when the filing is at this address.
        const kept = owner && !atHere && owner.confidence !== "low" ? owner : null;
        if (owner && !kept) others.push({ kind: "owner", ...owner });
        owner = {
          name: top.name,
          title: top.title,
          confidence: anchored && top.title !== "Registered agent" ? "medium" : "low",
          contactType: "personal",
          source: `Illinois Secretary of State, file ${best.fileNumber} (${best.name})`,
          flags: [...(addrHit(best) ? [] : byName ? ["filing-address-elsewhere"] : ["same-name-elsewhere"]), ...(/^ACTIVE/i.test(best.status) ? [] : ["entity-not-active"]), ...(tied.length > 1 ? ["several-filings-same-name"] : []), ...(top.title === "Registered agent" ? ["role-unclear"] : []), ...(rest.length ? ["several-owners"] : [])],
        };
        for (const p of rest) others.push({ kind: "owner", ...p, source: owner.source });
        for (const filing of tied.slice(1)) {
          const rival = [...(filing.managers ?? []), ...(filing.officers ?? [])][0];
          if (rival?.name) others.push({ kind: "owner", name: rival.name, title: rival.title ?? "Controller", source: `Illinois Secretary of State, file ${filing.fileNumber} (${filing.name})`, flags: ["several-filings-same-name"] });
        }
        if (kept) {
          // Everyone on a filing that is not this business's carries its doubt.
          for (const o of others) if (o.source === owner.source) o.flags = owner.flags;
          others.push({ kind: "owner", ...owner });
          owner = kept;
        }
      }
    }
  } catch (e) {
    step("illinois-sos", "failed", String(e?.message ?? e).slice(0, 160));
  }
}
// ---- New York: the Department of State's corporation and LLC filings (open data) ----
// ---- New York State Liquor Authority: a pending application corroborates an opening -------
// The application (data.ny.gov f8i8-k2gm) names the premises, a legal entity and a trade name, but
// NO person and no phone. So it is opening EVIDENCE only: it never becomes the owner or a phone. A
// different operator at the same address is kept as a separate lead flagged as a possible previous
// or competing tenant; withdrawn or denied applications are ignored; the same name at another
// address is never matched, because the query is by premises address.
if (state === "NY" && houseNumber) {
  try {
    const num = address.match(/\d[\d-]*/)?.[0] ?? "";
    const res = await bowmark.providers.data_ny_gov.queryDataset({
      datasetId: "f8i8-k2gm",
      where: `actual_address_of_premises like '${sql(num)} %' AND upper(actual_address_of_premises) like '%${sql(streetWord)}%'`,
      limit: 20,
    });
    const DEAD = /withdraw|denied|deni|expired|abandon|cancel|revok|surrender|closed/i;
    const atAddress = (res.rows ?? []).filter((r) => sameAddress(String(r.actual_address_of_premises ?? ""), address) && !DEAD.test(String(r.status ?? "")));
    const mine = atAddress.filter((r) => sameNameHere(r.dba ?? "", company, address, town) || sameName(r.legalname ?? "", company));
    // A legal name often shares only the trade name's one distinctive word ("Sushi Nagi" is run by
    // "Nagi Group Inc"): that is a possible same operator, never a previous tenant and never a match.
    // Generic words, the street and town of the address itself ("Bedford Pub" vs "Bedford Ave Liquors"),
    // plurals and ordinals never count: the shared word has to be the name's own.
    const GENERIC = /^(group|holdings?|hospitality|enterprises?|ventures?|partners|associates|plus|nyc|new|york|brooklyn|queens|bronx|manhattan|harlem|bagel|burger|wing|chicken|noodle|ramen|dumpling|pizzeria|taqueria|trattoria|cocina|steakhouse|seafood|kosher|halal|gyro|hibachi|kebab|juice|smoothie|donut|lounge|tavern|bistro|cuisine|eatery|diner|house|garden|golden|royal|best|famous|original|fresh|little|corner|street|avenue|grand|lucky|dragon|china|peking|sichuan|szechuan|social|club|wine|spirits|villa|palace|kingdom|king|queen|star|spicy|sweet|shack|brick|oven|village|taste|mama|papa|asian|chinese|mexican|italian|indian|korean|japanese|caribbean|dominican|latina?|thai|hotel|station|\d+(st|nd|rd|th)?)$/;
    const placeWords = new Set(words(`${address} ${town ?? ""}`));
    const stem = (w) => (w.length > 4 && w.endsWith("s") ? w.slice(0, -1) : w);
    const distinct = (s) => new Set(words(s).map(stem).filter((w) => w.length >= 4 && !GENERIC.test(w) && !BUSINESS_WORDS.test(w) && !placeWords.has(w) && !placeWords.has(`${w}s`)));
    const ownWords = distinct(company);
    const sharesWord = (r) => [...distinct(`${r.legalname ?? ""} ${r.dba ?? ""}`)].some((w) => ownWords.has(w));
    const kin = atAddress.filter((r) => !mine.includes(r) && sharesWord(r));
    const rivals = atAddress.filter((r) => !mine.includes(r) && !kin.includes(r));
    const src = (r) => `NY State Liquor Authority application ${r.application_id}`;
    if (mine.length) {
      const r = mine[0];
      if (legalKey(r.legalname)) nyLegalHere.push(r.legalname);
      step("new-york-liquor-application", "ok", `application ${r.application_id} (${r.status ?? "status not stated"}) for ${r.legalname ?? "an unnamed entity"} at this address: a pending opening, no person named`);
      others.push({ kind: "opening-signal", name: r.legalname ?? r.dba ?? company, title: "Liquor-license applicant (legal entity, not a person)", source: src(r), flags: ["application-not-proof-of-opening"] });
      // The restaurant permit is often filed under that company ("NINETYNINESECOND LLC" for Il Gigante).
      const permit = nyPermitsHere.filter((x) => sameLegal(x.dba, r.legalname) && validPhone(x.phone)).sort((a, b) => String(b.inspection_date).localeCompare(String(a.inspection_date)))[0];
      if (permit && (!phone || phone.confidence === "low")) {
        let shared = false;
        try {
          const u = `https://data.cityofnewyork.us/resource/43nn-pn8j.json?$select=dba,building,street&$where=${encodeURIComponent(`phone='${phoneDigits(permit.phone)}'`)}&$group=dba,building,street&$limit=30`;
          shared = new Set(sodaRows(await readPage(u)).map((x) => addrKey(`${x.building} ${x.street}`))).size >= 3;
        } catch {}
        step("nyc-restaurant-permits", "ok", `permit ${permit.camis} is filed under ${permit.dba}, the company on this liquor application${shared ? "; its phone is on permits at 3 or more addresses" : ""}`);
        pickPhone({ number: phoneDigits(permit.phone), confidence: shared ? "low" : "medium", contactType: "business", source: `NYC restaurant permit ${permit.camis} (${permit.dba}, the company on the liquor application for this name)`, flags: ["filed-under-legal-name", ...(shared ? ["shared-phone"] : [])] });
      }
    } else if (kin.length) {
      const r = kin[0];
      step("new-york-liquor-application", "possible-same-operator", `application ${r.application_id} for ${r.legalname || r.dba || "an unnamed entity"} at this address shares a distinctive word with this name: possibly the same operator's legal entity, not confirmed`);
      others.push({ kind: "opening-signal", name: r.legalname || r.dba || "", title: "Liquor-license applicant at this address, possibly this business's legal entity", source: src(r), flags: ["application-not-proof-of-opening", "possible-same-operator", "name-not-confirmed"] });
    } else if (rivals.length) {
      step("new-york-liquor-application", "other-operator", `${rivals.length} pending application(s) at this address, none under this name: a possible previous or competing tenant`);
    } else step("new-york-liquor-application", "no-match", "no pending liquor application at this address");
    for (const r of rivals.slice(0, 2)) others.push({ kind: "opening-signal", name: r.dba ?? r.legalname ?? "", title: "Liquor-license applicant at this address under another name", source: src(r), flags: ["previous-tenant", "different-operator-at-address"] });
  } catch (e) {
    step("new-york-liquor-application", "failed", String(e?.message ?? e).slice(0, 160));
  }
} else if (state === "NY") step("new-york-liquor-application", "skipped", "no house number in the address");

// ---- New York State Liquor Authority: the principals on a license or pending application ----
// LAMP (lamp.sla.ny.gov), the Authority's own map, publishes each premises' PRINCIPALS by name: bars,
// restaurants, liquor stores and grocers selling beer. Only a record at this street address AND under
// this business's trade or legal name counts; a pending application wins over an older license.
if (state === "NY" && !owner && houseNumber) {
  try {
    const num = address.match(/\d[\d-]*/)?.[0] ?? "";
    const lamp = (layer, where, extra) =>
      readPage(`https://services8.arcgis.com/kHNnQD79LvY0XnKy/arcgis/rest/services/${layer}/FeatureServer/0/query?${new URLSearchParams({ where, returnGeometry: "false", f: "json", ...extra })}`).then((page) => {
        const body = jsonBody(page);
        if (body?.error || !Array.isArray(body?.features)) throw new Error(`source did not return records${body?.error?.message ? `: ${body.error.message}` : ""}`);
        return body;
      });
    const where = `PremiseAddress1 LIKE '${sql(num)} %' AND UPPER(PremiseAddress1) LIKE '%${sql(streetWord)}%'${zip ? ` AND PremiseZIP LIKE '${sql(zip)}%'` : ""}`;
    // The newest record of each layer first: an operator who left can still have a license on file.
    const [pending, active] = await Promise.all([["PendingLicensesV3", "ReceivedDate"], ["ActiveLicensesV3", "Lic_Original_Date"]].map(async ([layer, dated]) => {
      const body = await lamp(layer, where, { outFields: `PremiseName,PremiseDBA,PremiseAddress1,PremiseCity,Principals,Description,${dated}`, resultRecordCount: "100" });
      return body.features.map((f) => ({ ...(f.attributes ?? {}), layer })).sort((a, b) => Number(b[dated] ?? 0) - Number(a[dated] ?? 0));
    }));
    // Without a ZIP the same street address stands in many towns, so the town has to agree.
    const atAddress = [...pending, ...active].filter((r) => sameAddress(r.PremiseAddress1 ?? "", address) && (zip || fold(r.PremiseCity).trim() === town));
    // At this street address the sign name may run longer than the asked one ("Lungi Bar & Restaurant").
    const named = atAddress.filter((r) => [r.PremiseDBA, r.PremiseName].some((n) => n && sameNameHere(n, company, address, town)) || nyLegalHere.some((n) => sameLegal(n, r.PremiseName)));
    const mine = atAddress.filter((r) => named.some((n) => n === r || sameLegal(n.PremiseName, r.PremiseName)));
    // "LAST, FIRST MIDDLE;...". A principal can also be a company (often written "NAME, ENTITY") or a
    // trust ("... TRUS, ..."), neither of which is a person.
    const principals = (raw) =>
      text(raw).split(";").flatMap((entry) => {
        const [last, first, ...more] = entry.split(",").map((x) => x.replace(/\s+/g, " ").trim());
        if (!last || !first || more.length || /\d/.test(entry) || ENTITY_WORDS.test(entry) || /\b(entity|trus|tru|hold|ll|limited|family|vehicle|fund|children|irr|irrv|tr|int|estate|sas|societe|etal|associes|consulting|owners|unknown|various)\b|&|\bs\.a\./i.test(entry)) return [];
        const bare = (n) => n.split(" ").filter((w) => !NAME_SUFFIX.test(w));
        const suffix = `${first} ${last}`.split(" ").find((w) => NAME_SUFFIX.test(w));
        if (!bare(first).length || !bare(last).length) return [];
        return [[...bare(first), ...bare(last), ...(suffix ? [suffix] : [])].join(" ").toLowerCase().replace(/(^|[\s'-])([a-z])/g, (_, a, b) => a + b.toUpperCase()).replace(/\b(Ii|Iii|Iv)$/, (x) => x.toUpperCase())];
      });
    // A members' club's principals are its elected officers, not owners.
    const rec = mine.find((r) => !/^(?!night |bottle ).*\bclub$/i.test(text(r.Description)) && principals(r.Principals).length);
    if (!mine.length) step("new-york-liquor-principals", "no-match", `${atAddress.length} liquor license record(s) at this address, none under this name`);
    else if (!rec) {
      for (const r of mine) if (legalKey(r.PremiseName)) nyLegalHere.push(r.PremiseName);
      step("new-york-liquor-principals", "empty", "the license record under this name lists no owner by name (a company, a trust or a club)");
    } else {
      // One company, or one sign name (chains often form a company per store), licensed at more than 2
      // premises is a chain: the person listed does not run this one.
      const brand = (n) => text(n).toUpperCase().replace(/#\s*\d+|\b\d{3,}\b/g, " ").trim();
      const names = [["PremiseName", brand(rec.PremiseName)], ["PremiseDBA", brand(rec.PremiseDBA)]].filter(([, n]) => words(n).length);
      const like = (n) => `${sql(n.replace(/[^A-Z0-9]+/g, "%").replace(/^%|%$/g, ""))}%`;
      const licensed = names.length ? (await lamp("ActiveLicensesV3", names.map(([f, n]) => `UPPER(${f}) LIKE '${like(n)}'`).join(" OR "), { outFields: "PremiseName,PremiseDBA,PremiseAddress1,PremiseCity", resultRecordCount: "200" })).features.map((f) => f.attributes ?? {}) : [];
      const chain = names.some(([f, n]) => new Set(licensed.filter((r) => words(brand(r[f])).join(" ") === words(n).join(" ")).map((r) => `${addrKey(r.PremiseAddress1)}|${fold(r.PremiseCity)}`)).size > 2);
      const people = [...new Set(principals(rec.Principals))];
      const src = `NY State Liquor Authority ${rec.layer === "PendingLicensesV3" ? "pending license application" : "active license"} (${rec.PremiseName})`;
      step("new-york-liquor-principals", "ok", `${people.length} principal(s) on the ${rec.layer === "PendingLicensesV3" ? "pending application" : "license"} at this address under this name${chain ? "; the company holds licenses at several premises" : ""}`);
      if (legalKey(rec.PremiseName) && !sameName(rec.PremiseName, company)) addEntityEdge({ dba: rec.PremiseDBA || company, legalName: rec.PremiseName, source: src });
      owner = { name: people[0], title: "Principal on the liquor license (owner or officer)", confidence: chain ? "low" : "medium", contactType: "personal", source: src, flags: [...(people.length > 1 ? ["several-owners"] : []), ...(chain ? ["many-locations"] : [])] };
      for (const name of people.slice(1, 6)) others.push({ kind: "owner", name, title: "Principal on the liquor license", source: src });
    }
  } catch (e) {
    step("new-york-liquor-principals", "failed", String(e?.message ?? e).slice(0, 160));
  }
} else if (state === "NY") step("new-york-liquor-principals", "skipped", owner ? "another source already named an owner" : "no house number in the address");

// The filing names a "service of process" contact, NOT an owner: for a small new business it is usually
// the person who filed, but it can be a lawyer, an accountant or a registered-agent company. So it is
// "low" unless the filing's address is this business's street address, then "medium"; and always
// flagged "service-of-process-contact". Only a person's name is kept (no entity or agent-company names).
if (!owner && state === "NY") {
  try {
    const byName = async (name) => {
      // The state keeps the filer's punctuation ("LALY'S SNACK BAR CORP."), so a mark matches anything.
      const stem = name.replace(/[.,'"\u2019&%_-]+/g, "%").toUpperCase().slice(0, 30).trim();
      const res = await bowmark.providers.data_ny_gov.queryDataset({
        datasetId: "n9v6-gdp6",
        where: `upper(current_entity_name) like '${sql(stem)}%'`,
        order: "initial_dos_filing_date DESC",
        limit: 10,
      });
      return res.rows ?? [];
    };
    let rows = await byName(company);
    let filings = rows.filter((r) => sameName(r.current_entity_name ?? "", company));
    // The trade name is not the company's: ask again under the legal name a record at this address gives.
    // Name-only matches are dropped then: they are often the company that ran the place before.
    const onRecordHere = (r) => nyLegalHere.some((n) => sameLegal(n, r.current_entity_name));
    const otherLegal = filings.some(onRecordHere) ? "" : (nyLegalHere.find((n) => !sameLegal(n, company)) ?? "");
    if (otherLegal) {
      rows = await byName(otherLegal);
      filings = rows.filter((r) => sameLegal(r.current_entity_name, otherLegal));
    }
    // A record at this address gives the full legal name: only that company is this business.
    if (filings.some(onRecordHere)) filings = filings.filter(onRecordHere);
    if (!filings.length) step("new-york-dos", "no-match", `${rows.length} entities named like it, none read as this business`);
    else {
      const addrOf = (r) => [r.dos_process_address_1, r.dos_process_city, r.dos_process_state].filter(Boolean).join(", ");
      const addrHit = (r) => !!r.dos_process_address_1 && sameAddress(addrOf(r), address);
      // The field holds whatever the filer typed: "JANE DOE, MEMBER", "A SMITH &amp; B SMITH", "SMITH, JOHN",
      // but also "ASPIRE TAX", "TRINI LAW, P.C." and "RETAIL". Take the first part that is a person's name.
      const NOT_NAME = /\b(tax(es)?|law|legal|retail|wines?|spirits|associates|attn|agents?|registered|united states|solutions|network|same|principal office)\b|c\/o|\bp\.?c\.?$/i;
      const personOf = (raw, at) => {
        const t = text(raw).replace(/&(amp;)+/gi, "&").replace(/\s+/g, " ");
        if (!t || NOT_NAME.test(t) || ENTITY_WORDS.test(t.replace(/[,-]\s*(managing )?(member|manager|president|owner|ceo)\.?$/i, "")) || agentOffice(t, at)) return "";
        const flip = t.match(/^([A-Za-z'\u2019-]+),\s*([A-Za-z'\u2019-]+(?: [A-Za-z]\.?)?)$/);
        if (flip && !/^(member|manager|president|owner|ceo)$/i.test(flip[2])) return `${flip[2]} ${flip[1]}`;
        return t.split(/\s*(?:,|\/|;|&| and | - )\s*/i).find((x) => personShape(x) && !sameName(x, company)) ?? "";
      };
      const best = [...filings].sort((a, b) => (addrHit(a) ? 0 : 1) - (addrHit(b) ? 0 : 1))[0];
      const filed = String(best.initial_dos_filing_date ?? "").slice(0, 10);
      const filedMs = Date.parse(best.initial_dos_filing_date ?? "");
      const recent = Number.isFinite(filedMs) && Date.now() - filedMs < 400 * 864e5;
      const hit = addrHit(best), named = onRecordHere(best);
      const only = !hit && !named && recent && rows.length < 10 && filings.length === 1 && wholeName(best.current_entity_name, company);
      if (!recent && !hit) step("new-york-dos", "stale", `DOS ${best.dos_id} was filed ${filed}, long before this opening, at another address: probably a different business with a similar name`);
      else {
        // Who the filing names, best first: the service contact, the registered agent, and (when both are
        // the company itself) whoever signed the formation papers, which the state prints for about 2 months.
        // An accountant or a filing clerk signs for many companies, so a person who does is not the owner.
        const many = async (id, where) => Number((await bowmark.providers.data_ny_gov.queryDataset({ datasetId: id, select: "count(*) as n", where, limit: 1 })).rows?.[0]?.n ?? NaN);
        const up = (x) => sql(text(x).toUpperCase());
        let who = null;
        // A lawyer often signs without "Esq." on one filing and with it on another in the same town.
        const lawyer = async (name, city) => {
          const w = name.toUpperCase().replace(/[^A-Z ]+/g, " ").split(/\s+/).filter((x) => x.length > 1);
          if (w.length < 2 || !text(city)) return false;
          return (await many("n9v6-gdp6", `upper(dos_process_city)='${up(city)}' AND upper(dos_process_name) like '%${sql(w[0])}%${sql(w[w.length - 1])}%' AND (upper(dos_process_name) like '%ESQ%' OR upper(dos_process_name) like '% LAW%' OR upper(dos_process_name) like '%CPA%' OR upper(dos_process_name) like '%ATTORNEY%')`)) > 0;
        };
        const contact = personOf(best.dos_process_name, best.dos_process_address_1);
        const agentName = personOf(best.registered_agent_name, best.registered_agent_address_1);
        if (contact) {
          who = { name: contact, title: "Service-of-process contact", flag: "service-of-process-contact" };
          if (!hit && (named || only)) who.n = await many("n9v6-gdp6", `upper(dos_process_name)='${up(best.dos_process_name)}' AND upper(dos_process_address_1)='${up(best.dos_process_address_1)}'`);
          if (!hit && (named || only) && (await lawyer(contact, best.dos_process_city))) who.n = NaN;
        } else if (agentName) {
          who = { name: agentName, title: "Registered agent named on the filing", flag: "registered-agent-contact" };
          who.n = await many("n9v6-gdp6", `upper(registered_agent_name)='${up(best.registered_agent_name)}'`);
        } else if (recent && (hit || named)) {
          const f = (await bowmark.providers.data_ny_gov.queryDataset({ datasetId: "k4vb-judh", where: `dos_id='${sql(best.dos_id)}' AND filing_type in('ARTICLES OF ORGANIZATION','CERTIFICATE OF INCORPORATION')`, limit: 1 })).rows?.[0];
          // One-time filers share the service contact's address on 89% of new filings; an office suite is a preparer's.
          const filer = personOf(f?.filer_name, f?.filer_addr1);
          if (filer && !/\b(suite|ste|floor|fl|office)\b/i.test(text(f.filer_addr1))) {
            who = { name: filer, title: "Person who filed the company's formation papers", flag: "registry-filer" };
            who.n = await many("k4vb-judh", `upper(filer_name)='${up(f.filer_name)}'`);
          }
        }
        if (!who) step("new-york-dos", "empty", `DOS ${best.dos_id}: the service contact is an entity or agent company, not a person`);
        else {
          const forHire = who.n !== undefined && !(who.n <= 3);
          step("new-york-dos", "ok", `DOS ${best.dos_id} filed ${filed}; service address ${hit ? "matches" : "does not match"}${named ? "; a record at this address names this exact company" : only ? "; the only company of this exact name, formed in the last 400 days" : ""}${forHire ? `; ${who.name} is ${who.n > 3 ? `on ${who.n} filings` : "a lawyer or accountant on other filings"}, so probably files for others` : ""}`);
          owner = {
            name: who.name,
            title: who.title,
            confidence: (hit || named || only) && filings.length === 1 && !forHire ? "medium" : "low",
            contactType: "personal",
            source: `New York Department of State, DOS ID ${best.dos_id} (${best.current_entity_name})`,
            flags: [who.flag, ...(hit ? [] : named ? ["filing-address-elsewhere"] : only ? ["filing-address-elsewhere", "matched-by-name-only"] : ["address-not-this-business"]), ...(forHire ? ["files-for-many"] : []), ...(filings.length > 1 ? ["several-filings-same-name"] : [])],
          };
        }
      }
    }
  } catch (e) {
    step("new-york-dos", "failed", String(e?.message ?? e).slice(0, 160));
  }
} else if (state === "NY") step("new-york-dos", "skipped", "an earlier record already named an owner");
if (permitPerson && !owner) owner = permitPerson;
// ---- Pennsylvania: active registrations with governors/officers (open data) ----
// The dataset repeats a filing once per party. An Organizer formed the entity but is not proof of
// current control. Governor, member, general-partner, president and officer roles are owner leads
// only when one exact-name filing is anchored to this storefront address. Commercial registered
// offices and the dataset's mass-shared filing addresses are never location anchors.
if ((!owner || owner.confidence === "low") && state === "PA") {
  try {
    const stem = company.replace(/[^A-Za-z0-9& ]+/g, " ").replace(/\s+/g, " ").trim().toUpperCase().slice(0, 48);
    const res = await bowmark.providers.data_pa_gov.queryDataset({
      datasetId: "xvd7-5r2c",
      where: `upper(business_name_source_) like '${stem.replace(/'/g, "''")}%'`,
      order: "creationdate DESC, filing_number ASC",
      limit: 50,
    });
    const rows = (res.rows ?? []).filter((r) => sameName(r.business_name_source_ ?? r.business_name ?? "", company));
    const filings = [...new Set(rows.map((r) => r.filing_number).filter(Boolean))];
    const rowAddress = (r) => [r.address_line1, r.address_line2, r.city, r.state, r.zip].filter(Boolean).join(", ");
    const partyName = (r) => [r.first_name, r.middle_name, r.last_name].filter(Boolean).join(" ").trim();
    const massOffice = (r) => /\bc\/?o\b|commercial registered office|\b600 n(?:orth)? 2nd\b|\b5235 n(?:orth)? front\b|\b502 w(?:est)? 7th\b/i.test(rowAddress(r)) || agentOffice(partyName(r), rowAddress(r));
    const samePlace = (r) => {
      const rowTown = fold(r.city ?? "");
      const rowZip = String(r.zip ?? "").slice(0, 5);
      return sameAddress(rowAddress(r), address) && (!town || !rowTown || rowTown === town) && (!zip || !rowZip || rowZip === zip);
    };
    const controlRole = (role) => /\b(governor|member|manager|general partner|president|officer|chief executive|owner)\b/i.test(role ?? "");
    for (const r of rows.filter((x) => massOffice(x) && controlRole(x.party_type) && (x.first_name || x.last_name)))
      others.push({ kind: "owner", name: partyName(r), title: r.party_type, source: `Pennsylvania Department of State, filing ${r.filing_number}`, flags: ["shared-address"] });
    let here = rows.filter((r) => !massOffice(r) && samePlace(r));
    let sharedAddress = false;
    if (here.length) {
      const line = String(here[0].address_line1 ?? "");
      const reuse = await bowmark.providers.data_pa_gov.queryDataset({
        datasetId: "xvd7-5r2c",
        select: "address_line1, count(*) as reuse_count",
        where: `address_line1 = '${line.replace(/'/g, "''")}'`,
        group: "address_line1",
        limit: 1,
      });
      if (Number(reuse.rows?.[0]?.reuse_count ?? 0) >= 20) {
        sharedAddress = true;
        for (const r of here.filter((x) => controlRole(x.party_type) && (x.first_name || x.last_name)))
          others.push({ kind: "owner", name: partyName(r), title: r.party_type, source: `Pennsylvania Department of State, filing ${r.filing_number}`, flags: ["shared-address"] });
        here = [];
      }
    }
    const people = here.filter((r) => controlRole(r.party_type) && (r.first_name || r.last_name)).map((r) => ({
      name: partyName(r),
      title: r.party_type,
      filing: r.filing_number,
    }));
    if (!rows.length) step("pennsylvania-register", "no-match", `${(res.rows ?? []).length} rows shared the name prefix, none were this entity`);
    else if (filings.length !== 1) step("pennsylvania-register", "ambiguous", `${filings.length} exact-name filings; no unique entity selected`);
    else if (!here.length) step("pennsylvania-register", "unanchored", `${rows.length} party rows for filing ${filings[0]}, but its address did not uniquely match this storefront${sharedAddress ? " (shared-address)" : ""}`);
    else if (!people.length) step("pennsylvania-register", "role-only", `filing ${filings[0]} matched the address, but listed only non-control roles such as ${[...new Set(here.map((r) => r.party_type).filter(Boolean))].join(", ") || "unknown"}`);
    else {
      const uniq = people.filter((p, i, all) => all.findIndex((q) => fold(q.name) === fold(p.name) && q.title === p.title) === i);
      const [top, ...rest] = uniq;
      step("pennsylvania-register", "ok", `filing ${top.filing} matched this address; ${uniq.length} control-role person(s)`);
      if (owner) others.push({ kind: "owner", ...owner });
      owner = {
        name: top.name,
        title: top.title,
        confidence: "medium",
        contactType: "personal",
        source: `Pennsylvania Department of State, filing ${top.filing} (${rows[0].business_name_source_ ?? rows[0].business_name})`,
        flags: [...(rest.length ? ["several-owners"] : [])],
      };
      for (const p of rest) others.push({ kind: "owner", name: p.name, title: p.title, source: owner.source });
    }
  } catch (e) {
    step("pennsylvania-register", "failed", String(e?.message ?? e).slice(0, 160));
  }
} else if (state === "PA") step("pennsylvania-register", "skipped", "another source already named a medium-confidence owner");
// ---- Los Angeles County: fictitious business name (DBA) filings ----
// California's state register does not list owners, but a DBA filing names its registrant. Only a
// filing under THIS name at THIS street number counts: an "Individual" registrant is the person who
// runs it ("medium"), a company registrant is only a lead (kept in `others`). A same-name filing at
// another address is another place ("same-name-elsewhere", "low"). A filing over 5 years old has
// lapsed (California DBAs expire after 5), so it may be a previous owner's.
const LA_ZIP = /^(90[0-9]|91[0-8]|935)/;
let countyRegistrant = ""; // the one company whose DBA filing puts this name at this address
const isLaCounty = state === "CA" && (town === "los angeles" || LA_ZIP.test(zip));
if ((!owner || owner.confidence === "low") && isLaCounty) {
  try {
    const stem = company.replace(/[^A-Za-z0-9& ]+/g, " ").replace(/\s+/g, " ").trim().toUpperCase().slice(0, 40);
    const res = await bowmark.providers.la_county_fbn.searchFilings({ businessName: stem, limit: 50 });
    // An abandonment or withdrawal names the person who gave the name UP: never a lead.
    const named = (res.filings ?? []).filter((f) => sameName(f.businessName, company) && !/abandon|withdraw/i.test(f.filingType ?? ""));
    // The filings cover the whole county: the same street number and name in another of its cities is
    // another place, so the city (or, with no town given, the ZIP) has to agree too.
    const sameTown = (f) => (town && f.city ? fold(f.city) === town : !zip || !f.zip || String(f.zip).slice(0, 5) === zip);
    const here = named.filter((f) => f.address && sameAddress(f.address, address) && sameTown(f));
    if (!here.length) {
      step("la-county-dba", "no-match", `${named.length} DBA filings under this name, none at this street address`);
      for (const f of named.filter((x) => /individual/i.test(x.ownerType ?? "") && x.registeredOwner).slice(0, 2))
        others.push({ kind: "owner", name: f.registeredOwner, title: "DBA registrant", confidence: "low", contactType: "personal", source: `LA County DBA filing ${f.filingNumber} at ${f.address}`, flags: ["same-name-elsewhere"] });
    } else {
      here.sort((a, b) => String(b.filedOn ?? "").localeCompare(String(a.filedOn ?? "")));
      const people = here.filter((f) => /individual/i.test(f.ownerType ?? "") && f.registeredOwner);
      const companies = here.filter((f) => !/individual/i.test(f.ownerType ?? "") && f.registeredOwner);
      for (const f of companies.slice(0, 2)) if (!others.some((o) => o.kind === "entity" && sameName(o.name, f.registeredOwner))) others.push({ kind: "entity", name: f.registeredOwner, title: f.ownerType ?? "Registrant", source: `LA County DBA filing ${f.filingNumber}` });
      const names = [...new Set(people.map((f) => f.registeredOwner.trim().toUpperCase()))];
      step("la-county-dba", people.length ? "ok" : "entity-only", `${here.length} filing(s) at the address; ${people.length ? `${names.length} individual registrant(s)` : `registrant is ${companies[0]?.registeredOwner ?? "unnamed"}`}`);
      const registrants = new Set(companies.map((f) => legalKey(f.registeredOwner)));
      if (!people.length && !laEntityRegistrant && registrants.size === 1 && legalKey(companies[0].registeredOwner) && Date.now() - Date.parse(companies[0].filedOn ?? "") < 5 * 365 * 864e5) countyRegistrant = companies[0].registeredOwner.trim();
      if (people.length) {
        if (owner) others.push({ kind: "owner", ...owner });
        const top = people[0];
        const filedMs = Date.parse(top.filedOn ?? "");
        const lapsed = Number.isFinite(filedMs) && Date.now() - filedMs > 5 * 365 * 864e5;
        // A newer company filing under the name, or a city registration held by a company, means the
        // business may have been sold or incorporated since: the individual may be the previous owner.
        const newerCompany = companies.some((f) => String(f.filedOn ?? "") > String(top.filedOn ?? ""));
        const sold = newerCompany || !!laEntityRegistrant;
        owner = {
          name: top.registeredOwner.trim(),
          title: "DBA registrant",
          confidence: lapsed || sold ? "low" : "medium",
          contactType: "personal",
          source: `Los Angeles County DBA filing ${top.filingNumber}, filed ${top.filedOn ?? "undated"} (${top.businessName})`,
          flags: [...(names.length > 1 ? ["several-owners"] : []), ...(lapsed ? ["lapsed-filing"] : []), ...(sold ? ["possible-previous-owner"] : [])],
        };
        for (const n of names.slice(1)) others.push({ kind: "owner", name: n, title: "DBA registrant", source: owner.source });
      }
    }
  } catch (e) {
    step("la-county-dba", "failed", String(e?.message ?? e).slice(0, 160));
  }
} else if (isLaCounty) step("la-county-dba", "skipped", "the city records already named an owner");
// ---- California: the state alcohol license (ABC) names an LLC's managers and a corporation's officers ----
// Any place that sells alcohol (restaurant, bar, market) holds a state license; its public record lists
// the licensee and, for a company, its officers ("OFFICER: CHOI, HSIAO YING (MANAGER)") and members.
// Only a license at THIS street number whose business or licensee name is this business (or the legal
// name the city registration gave) counts. A withdrawn, cancelled, revoked or surrendered license is
// someone else's past, never read. An officer is "medium"; a stockholder is only a lead.
const ABC_DEAD = /CANCEL|WTHDRN|WITHDR|REVOK|AUTREV|SURREND|EXPIR/i;
// One license number can carry several types, "47-(ACTIVE), 77-(CANCEL)": dead only when all are.
const abcDead = (status) => String(status).split(",").every((t) => ABC_DEAD.test(t));
const abcPerson = (raw) => {
  // "CHOI, HSIAO YING" (last, first) -> "Hsiao Ying Choi"; a company ("STABLEFORD INC.") stays as it is.
  const t = text(raw).replace(/\s+/g, " ");
  const m = t.match(/^([^,]+),\s*([^,]+)$/);
  if (!m || ENTITY_WORDS.test(t)) return { person: "", entity: t };
  const cased = `${m[2]} ${m[1]}`.toLowerCase().replace(/(^|[\s'-])([a-z])/g, (_, a, b) => a + b.toUpperCase());
  return personShape(cased) ? { person: cased, entity: "" } : { person: "", entity: t };
};
const ABC_ROLES = /(president|chief executive|ceo|manag|member|partner|owner|director|secretary|treasurer|officer)/i;
if (state === "CA" && houseNumber && streetWord && town && (!owner || owner.confidence === "low")) {
  try {
    // The search matches the street as the state wrote it: "2055 S BARRINGTON" finds the license and
    // "2055 BARRINGTON" does not (measured 2026-12-22), so the direction goes in when the address has one.
    const base = "https://www.abc.ca.gov/licensing/license-lookup/single-license/";
    const list = await readPage(`${base}?RPTTYPE=13&ADDRESS=${encodeURIComponent([houseNumber, parts?.dir?.toUpperCase(), streetWord].filter(Boolean).join(" ")).replace(/%20/g, "+")}&CITY=${encodeURIComponent(town.toUpperCase()).replace(/%20/g, "+")}`);
    const body = String(list?.content ?? "");
    // A single match lands straight on the license page; several are a table of
    // | [number](link) | licensee | business | address | status |.
    let licenses = [];
    if (/License Number:\s*\d+/.test(body) && !/\|\s*License Number\s*\|/.test(body)) {
      const num = body.match(/License Number:\s*(\d+)/)[1];
      const sec = (h) => (body.split(new RegExp(`##\\s*${h}\\s*\\n`))[1] ?? "").split(/\n\s*\n/)[0].trim();
      licenses = [{ number: num, licensee: (body.match(/\*\*Licensee\*\*:\s*(.+)/) ?? [])[1] ?? "", business: sec("Business Name"), address: sec("Business Address").replace(/\s*,.*$/, ""), status: [...body.matchAll(/License Type Status:\s*(\S+)/g)].map((m) => m[1]).join(", "), page: body }];
    } else if (/\|\s*License Number\s*\|/.test(body)) {
      for (const line of body.split("\n")) {
        const c = line.split("|").map((x) => x.trim());
        const num = (c[1] ?? "").match(/^\[?\s*(\d+)\s*\]?/);
        if (!num) continue;
        licenses.push({ number: num[1], licensee: c[2] ?? "", business: c[3] ?? "", address: (c[4] ?? "").replace(/,.*$/, ""), status: c[5] ?? "" });
      }
    } else if (!/No license found/i.test(body)) throw new Error("license lookup page changed: neither a license, a list nor 'No license found'");
    const legal = laEntityRegistrant && laEntityRegistrant !== "an unnamed entity" ? laEntityRegistrant : "";
    const mine = licenses.filter((l) => sameAddress(l.address, address) && !abcDead(l.status) && (sameName(l.business, company) || sameName(l.licensee, company) || (legal && sameName(l.licensee, legal))));
    // During a sale the seller's license and the buyer's pending one sit at the same address under one
    // name; numbers are issued in order, so the newest license is the one the business runs on now.
    mine.sort((a, b) => Number(b.number) - Number(a.number));
    if (!mine.length) step("ca-abc-license", "no-match", `${licenses.length} alcohol license(s) at this street number, none current under this name`);
    else {
      const l = mine[0];
      const src = `California ABC license ${l.number} (${l.business || l.licensee})`;
      const holder = abcPerson(l.licensee);
      const officers = [], holders = [];
      if (holder.person) officers.push({ name: holder.person, title: "Licensee" });
      else {
        const page = l.page ?? String((await readPage(`${base}?RPTTYPE=12&LICENSE=${l.number}`))?.content ?? "");
        for (const m of page.matchAll(/^\s*(OFFICER|MEMBER|MANAGER|PARTNER|DIRECTOR|STOCKHOLDER)[^:\n]*:\s*([^\n(]+?)\s*(?:\(([^)\n]+)\))?\s*$/gm)) {
          const who = abcPerson(m[2]);
          const role = text(m[3]) || m[1];
          if (who.entity) { if (!sameName(who.entity, company) && !others.some((o) => o.kind === "entity" && sameName(o.name, who.entity))) others.push({ kind: "entity", name: who.entity, title: `${role.toLowerCase()} of the licensee`, source: src }); continue; }
          if (/stockholder/i.test(m[1])) holders.push(who.person);
          else if (!officers.some((o) => o.name === who.person)) officers.push({ name: who.person, title: role.toLowerCase().replace(/(^|\s)([a-z])/g, (_, a, b) => a + b.toUpperCase()) });
        }
        if (holder.entity && !sameName(holder.entity, company)) addEntityEdge({ dba: l.business || company, legalName: holder.entity, source: src });
      }
      const ranked = [...officers.filter((o) => ABC_ROLES.test(o.title)), ...officers.filter((o) => !ABC_ROLES.test(o.title))];
      const pick = ranked[0] ?? (holders.length === 1 ? { name: holders[0], title: "Sole stockholder" } : null);
      step("ca-abc-license", pick ? "ok" : "entity-only", `license ${l.number} (${l.status || "status unknown"}): ${pick ? `${officers.length} officer(s), ${holders.length} stockholder(s)` : `licensee ${l.licensee}, no person named`}`);
      if (pick) {
        if (owner) others.push({ kind: "owner", ...owner });
        owner = { name: pick.name, title: pick.title, confidence: "medium", contactType: "personal", source: src, flags: ranked.length > 1 ? ["several-owners"] : [] };
        for (const o of ranked.slice(1, 4)) others.push({ kind: "owner", name: o.name, title: o.title, source: src });
        for (const h of holders.filter((h) => !ranked.some((o) => o.name === h)).slice(0, 3)) others.push({ kind: "owner", name: h, title: "Stockholder", source: src, flags: ["stockholder-not-manager"] });
      }
    }
  } catch (e) {
    step("ca-abc-license", "failed", String(e?.message ?? e).slice(0, 160));
  }
} else if (state === "CA") step("ca-abc-license", "skipped", owner ? "another source already named an owner" : "no house number, street or town");
// ---- Los Angeles entity-only rows: the people named on the company's state filing ----
// California's own filing search is walled, so a company the city tax record names (and nothing else
// names a person) is read off Bizapedia's copy of the filing. A member or manager is a control role on
// that exact company: "medium" when the filing's address is this business's, else "low". The registered
// agent is who accepts legal papers, not the owner: agent-only is an entity lead, never the owner.
// Florida, Massachusetts and Louisiana have no register this recipe reads directly, so a company a city
// record names there (Orlando and Miami-Dade receipts, Boston and New Orleans licenses) takes the same step.
const FILING_STATES = { FL: "Florida", MA: "Massachusetts", LA: "Louisiana" };
const filingEntity = laEntityRegistrant || countyRegistrant ? { name: laEntityRegistrant || countyRegistrant, st: "CA", label: "California", stepName: "ca-entity-filing", onRecordHere: true }
  : FILING_STATES[state] ? (() => { const e = others.find((o) => o.kind === "entity" && o.name && !personShape(o.name)); return e ? { name: e.name, st: state, label: FILING_STATES[state], stepName: "state-entity-filing", onRecordHere: /receipt|license/i.test(e.source ?? ""), newOnly: true } : null; })() : null;
if (filingEntity && !owner && !agentOffice(filingEntity.name, "")) {
  try {
    const r = await bowmark.providers.bizapedia_com.lookupEntity({ name: filingEntity.name, state: filingEntity.st });
    const ent = r?.found ? r.entity : null;
    if (!ent || !sameName(ent.name, filingEntity.name)) step(filingEntity.stepName, "no-match", "no state filing found under the registrant's exact name");
    else {
      const filing = `${filingEntity.label} filing ${ent.fileNumber ?? "(no number)"} (${ent.name}) via Bizapedia`;
      const hit = filedHere(ent.address);
      // Most small companies file from the owner's home, so the filing's address is rarely the shop's.
      // The city or county record already puts THIS company at this address, and its full legal name is
      // unique in the state, so the same name on an active filing is the same company. But a chain's
      // officer does not run this location (Kura Sushi, Philz and Dutch Bros had 1 to 5 registrations,
      // 2026-12-25): more than 2 open registrations in the city, or tax mail to another state, is a chain.
      // Where nothing counts locations (a county filing, another state), only a new company passes.
      let tied = false, chain = false;
      if (!hit && filingEntity.onRecordHere && sameLegal(ent.name, filingEntity.name) && liveFiling(ent.status)) {
        if (laEntityRegistrant) {
          tied = true;
          const stem = laEntityRegistrant.replace(/[^A-Za-z0-9]+/g, "%").replace(/(%(LLC|L%L%C|INC|INCORPORATED|CORP|CORPORATION|LP|LTD))?%*$/i, "").toUpperCase();
          const regs = sodaRows(await readPage(`https://data.lacity.org/resource/r4uk-afju.json?$select=business_name,street_address&$where=${encodeURIComponent(`upper(business_name) like '${sql(stem)}%' AND location_end_date IS NULL`)}&$limit=200`));
          const places = new Set(regs.filter((x) => sameLegal(x.business_name, laEntityRegistrant)).map((x) => addrKey(x.street_address)));
          chain = places.size > 2 || (!!laMailZip && !/^9[0-6]/.test(laMailZip));
        } else tied = newFiling(ent);
      }
      const mailHit = !!ent.address && !!laMailing && sameAddress(ent.address, laMailing);
      const named = filedPeople(ent);
      step(filingEntity.stepName, named.length ? "ok" : "agent-only", `${ent.status ?? "status unknown"}; filing address ${hit ? "matches" : mailHit ? "is the company's mailing address on the city record" : "does not match"}${tied ? `; the local record names this exact company at this address${chain ? ", and looks like a chain (several locations, or tax mail to another state)" : ""}` : ""}; ${named.length} named member(s)/manager(s)${ent.registeredAgent ? "; registered agent present" : ""}`);
      if (named.length) {
        owner = {
          name: named[0].name,
          title: named[0].role ?? "Member or manager (state LLC filing)",
          confidence: (hit && liveFiling(ent.status)) || (tied && !chain) ? "medium" : "low",
          contactType: "personal",
          source: filing,
          flags: [...(hit ? [] : tied ? ["filing-address-elsewhere", ...(laOnlyOne ? ["only-registration-at-address"] : []), ...(chain ? ["many-locations"] : [])] : ["address-not-this-business"]), ...(liveFiling(ent.status) ? [] : ["entity-not-active"]), ...(named.length > 1 ? ["several-owners"] : [])],
        };
        for (const x of named.slice(1)) others.push({ kind: "owner", name: x.name, title: x.role ?? "Member or manager", source: filing });
      } else if (ent.registeredAgent && !agentOffice(ent.registeredAgent.name, ent.registeredAgent.address)) {
        others.push({ kind: "owner", name: ent.registeredAgent.name, title: "Registered agent (not necessarily the owner)", confidence: "low", contactType: "personal", source: filing, flags: ["role-unclear"] });
      }
    }
  } catch (e) {
    step(filingEntity.stepName, "failed", String(e?.message ?? e).slice(0, 160));
  }
}
// ---- Connecticut: the Secretary of the State's business register (open data) ----
// The only state register that publishes, for every new entity, its principals' names (with a role) AND
// the filer's own email, daily. A principal named on an entity at THIS street address is the owner
// ("medium"); otherwise the entity is only a lookalike ("low"). The email is the one the filer typed into
// the filing, so it is personal until shown otherwise.
if (state === "CT") {
  try {
    const soqlCt = (id, where, order = "", limit = 20) =>
      readPage(`https://data.ct.gov/resource/${id}.json?$where=${encodeURIComponent(where)}${order ? `&$order=${encodeURIComponent(order)}` : ""}&$limit=${limit}`)
        .then((pg) => sodaRows(pg));
    // The register keeps the filer's punctuation ("Amy Roberts, NP", "Salgado's"), so match on the first
    // word only (newest first), then let sameName decide.
    const first = company.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/^the\s+/i, "").split(/[\s,.'"\u2019]+/)[0].toUpperCase();
    // New companies, and any older one filed at this street number: a store can open or change hands years
    // after its company formed. Asked apart, because a common first word fills the newest hundred alone.
    const ents = (await Promise.all([`date_registration > '${new Date(Date.now() - 800 * 864e5).toISOString().slice(0, 10)}'`, ...(houseNumber ? [`billingstreet like '${sql(houseNumber)} %'`] : [])].map((w) => soqlCt("n7gp-d28j", `upper(name) like '${sql(first)}%' AND ${w}`, "date_registration DESC", 100))))
      .flat()
      .filter((r, i, all) => sameName(r.name ?? "", company) && !(r.status && !liveFiling(r.status)) && all.findIndex((x) => x.id === r.id) === i);
    if (!ents.length) step("connecticut-registry", "no-match", "no entity registered under this name");
    else {
      const addrHit = (r) => !!r.billingstreet && sameAddress(String(r.billingstreet), address);
      const best = [...ents].sort((a, b) => (addrHit(a) ? 0 : 1) - (addrHit(b) ? 0 : 1))[0];
      const regMs = Date.parse(best.date_registration ?? "");
      const recent = Number.isFinite(regMs) && Date.now() - regMs < 400 * 864e5;
      const hit = addrHit(best);
      if (!hit && !recent) step("connecticut-registry", "stale", `entity ${best.accountnumber} was registered ${String(best.date_registration ?? "").slice(0, 10)}, long before this opening, at another address`);
      else {
        const people = best.id ? await soqlCt("ka36-64k6", `business_id='${sql(best.id)}'`, "", 10) : [];
        const names = [...new Set(people.map((p) => String(p.name__c ?? "").trim()).filter((n) => n && !ENTITY_WORDS.test(n)))];
        const conf = hit && ents.length === 1 ? "medium" : "low";
        const flags = ["registry-filer", ...(hit ? [] : ["address-not-this-business"]), ...(ents.length > 1 ? ["several-filings-same-name"] : []), ...(names.length > 1 ? ["several-owners"] : [])];
        step("connecticut-registry", names.length ? "ok" : "empty", `entity ${best.accountnumber} registered ${String(best.date_registration ?? "").slice(0, 10)}; address ${hit ? "matches" : "does not match"}; ${names.length} people${best.business_email_address ? "; filing email present" : ""}`);
        if (names.length && !owner) {
          const first = people.find((p) => String(p.name__c ?? "").trim() === names[0]);
          owner = { name: names[0], title: String(first?.designation ?? "Principal").replace(/;/g, ", "), confidence: conf, contactType: "personal", source: `Connecticut Secretary of the State, account ${best.accountnumber} (${best.name})`, flags };
          for (const n of names.slice(1)) others.push({ kind: "person", name: n, source: `Connecticut Secretary of the State, account ${best.accountnumber}` });
        }
        const filed = String(best.business_email_address ?? "").trim();
        if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(filed) && !NOT_A_CONTACT.test(filed) && (!email || (email.confidence === "low" && conf !== "low"))) {
          // An accountant files for many companies with one mailbox: it is not this business's.
          const files = await soqlCt("n7gp-d28j", `upper(business_email_address)='${sql(filed.toUpperCase())}'`, "", 5).catch(() => null);
          if (files && files.length < 5) email = { address: filed.toLowerCase(), confidence: conf, contactType: "personal", source: `Connecticut Secretary of the State, account ${best.accountnumber}: the email the filer entered`, flags: ["registry-filer", ...(hit ? [] : ["address-not-this-business"])] };
        }
      }
    }
  } catch (e) {
    step("connecticut-registry", "failed", String(e?.message ?? e).slice(0, 160));
  }
}
// ---- Colorado and Oregon: the Secretary of State's business registers (open data) ----
// Colorado lists the registered agent (a person for most small LLCs, whose own address is the business's);
// Oregon lists every associated name (member, manager, agent, applicant) with its role. Same rule as New
// York: the person is the filer, so "medium" only when the filing's address is this street address AND the
// name is a person's, and always flagged "registry-filer".
const SOS_OPEN_DATA = {
  CO: { id: "4ykn-tg5h", host: "data.colorado.gov", src: "Colorado Secretary of State" },
  OR: { id: "tckn-sxa6", host: "data.oregon.gov", src: "Oregon Secretary of State" },
};
let registryLead = null;
if (!owner && SOS_OPEN_DATA[state]) {
  const reg = SOS_OPEN_DATA[state];
  const label = state === "CO" ? "colorado-registry" : "oregon-registry";
  try {
    const q = (where, order, limit) =>
      readPage(`https://${reg.host}/resource/${reg.id}.json?$where=${encodeURIComponent(where)}&$order=${encodeURIComponent(order)}&$limit=${limit}`)
        .then((pg) => sodaRows(pg));
    const first = company.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/^the\s+/i, "").split(/[\s,.'"\u2019]+/)[0].toUpperCase();
    const since = new Date(Date.now() - 800 * 864e5).toISOString().slice(0, 10);
    const nameCol = state === "CO" ? "entityname" : "business_name";
    const dateCol = state === "CO" ? "entityformdate" : "registry_date";
    // A company older than that is still this store's when it is filed at this street number: of 100 new
    // Colorado stores (2026-12-25), several had taken over a lease or changed hands years after forming.
    const streetCol = state === "CO" ? "principaladdress1" : "address";
    const rows = (await Promise.all([`${dateCol} > '${since}'`, ...(houseNumber ? [`${streetCol} like '${sql(houseNumber)} %'`] : [])].map((w) => q(`upper(${nameCol}) like '${sql(first)}%' AND ${w}`, `${dateCol} DESC`, 100))))
      .flat()
      .filter((r) => sameName(r[nameCol] ?? "", company) && !(r.entitystatus && !liveFiling(r.entitystatus)));
    const idOf = (r) => (state === "CO" ? r.entityid : r.registry_number);
    const ids = [...new Set(rows.map(idOf))];
    if (!ids.length) step(label, "no-match", "no entity under this name registered in the last 2 years or filed at this address");
    else {
      // Colorado: one row per entity. Oregon: one row per associated name, so group by registry number.
      const grouped = ids.map((id) => rows.filter((r) => idOf(r) === id));
      const placeOf = (g) => g.find((r) => state === "CO" || /PRINCIPAL PLACE/i.test(r.associated_name_type ?? "")) ?? g[0];
      // The street line alone: "229 West Ave Rifle" would read as Ave, west.
      const streetOf = (r) => String((state === "CO" ? r.principaladdress1 : r.address) ?? "");
      const hitOf = (g) => g.some((r) => sameAddress(streetOf(r), address));
      const best = [...grouped].sort((a, b) => (hitOf(a) ? 0 : 1) - (hitOf(b) ? 0 : 1))[0];
      const hit = hitOf(best);
      let people = [];
      if (state === "CO") {
        const r = best[0];
        const nm = [r.agentfirstname, r.agentlastname, r.agentsuffix].filter(Boolean).join(" ").replace(/\s+/g, " ").trim().toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase());
        if (nm && !r.agentorganizationname && !agentOffice(nm, `${r.agentprincipaladdress1 ?? ""}`)) people = [{ name: nm, title: "Registered agent", agentHere: sameAddress(String(r.agentprincipaladdress1 ?? ""), address) }];
      } else {
        const full = await q(`registry_number='${sql(idOf(best[0]))}'`, "associated_name_type", 20);
        people = full.filter((r) => r.last_name && !/^(PRINCIPAL|MAILING|PLACE)/i.test(r.associated_name_type ?? "")).map((r) => ({ name: [r.first_name, r.last_name, r.suffix].filter(Boolean).join(" ").replace(/\s+/g, " ").trim().toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase()), title: String(r.associated_name_type ?? "").toLowerCase().replace(/^\w/, (c) => c.toUpperCase()), agentHere: sameAddress(String(r.address ?? ""), address) }));
      }
      const when = String(placeOf(best)[dateCol] ?? "").slice(0, 10);
      step(label, people.length ? "ok" : "empty", `entity ${idOf(best[0])} registered ${when}; address ${hit ? "matches" : "does not match"}; ${people.length} people`);
      if (people.length) {
        const conf = hit && ids.length === 1 && people[0].agentHere ? "medium" : "low";
        const named = { name: people[0].name, title: people[0].title, confidence: conf, contactType: "personal", source: `${reg.src}, entity ${idOf(best[0])}`, flags: ["registry-filer", ...(hit ? [] : ["address-not-this-business"]), ...(ids.length > 1 ? ["several-filings-same-name"] : []), ...(people.length > 1 ? ["several-owners"] : [])] };
        // An unproven agent waits: the filing step below may name the company's own officer.
        if (conf === "low") registryLead = named;
        else owner = named;
        for (const p of people.slice(1)) others.push({ kind: "person", name: p.name, title: p.title, source: `${reg.src}, entity ${idOf(best[0])}` });
      }
    }
  } catch (e) {
    step(label, "failed", String(e?.message ?? e).slice(0, 160));
  }
}
// ---- Every other state (and any the steps above left open): the company's own state filing ----
// Bizapedia mirrors all state registers, looked up by exact company name. Measured 2026-12-25 on 241 new
// food stores in 51 states: 43 states named a person on a filing at the store's own address. The filing is
// this business's when (1) its address, or its person agent's, is this street address in this town; (2) the
// caller gave the full legal name, which is unique in a state, and the filing is new or in this town; or
// (3) it is the only company of exactly this trade name, new, and in this town. Otherwise it is only a lead.
// Illinois and New York have their own steps (New York's mirror names agents only).
if (!owner && /^[A-Z]{2}$/.test(state) && !["IL", "NY"].includes(state) && !agentOffice(company, "")) {
  try {
    const given = !!legalKey(company);
    const recorded = others.find((o) => o.kind === "entity" && legalKey(o.name) && /receipt|license|permit/i.test(o.source ?? "") && !/of the licensee/.test(o.title ?? ""))?.name;
    const tries = [...new Set([recorded, ...(given ? [company] : [`${company} LLC`, `${company} Inc`, company])].filter(Boolean).map((n) => n.replace(/\s+/g, " ").trim()))].slice(0, 4);
    let failed = "";
    const got = await Promise.all(tries.map((n) => bowmark.providers.bizapedia_com.lookupEntity({ name: n, state }).then((r) => (r?.found && (sameLegal(r.entity.name, n) || wholeName(r.entity.name, n)) ? r.entity : null)).catch((e) => { failed = String(e?.message ?? e); return null; })));
    const ents = got.filter(Boolean).filter((e, i, a) => a.findIndex((x) => (x.fileNumber ?? x.name) === (e.fileNumber ?? e.name)) === i);
    const agentPerson = (e) => (e.registeredAgent && personShape(e.registeredAgent.name) && !agentOffice(e.registeredAgent.name, e.registeredAgent.address) ? e.registeredAgent : null);
    const here = (e) => filedHere(e.address) || filedHere(agentPerson(e)?.address);
    const nearby = (e) => inTownOf(e.address) || inTownOf(agentPerson(e)?.address);
    const whyOf = (e) =>
      !liveFiling(e.status) ? ""
      : here(e) ? "at this address"
      : (given && sameLegal(e.name, company)) || (recorded && sameLegal(e.name, recorded)) ? (newFiling(e) || (nearby(e) && !oldFiling(e)) ? "under this business's full legal name" : "")
      : ents.length === 1 && wholeName(e.name, company) && newFiling(e) && nearby(e) ? "the only one of exactly this name, new and in this town"
      : "";
    const rankE = (e) => (here(e) ? 0 : 1) + (whyOf(e) ? 0 : 2);
    const best = [...ents].sort((x, y) => rankE(x) - rankE(y))[0];
    if (!best && failed) throw new Error(failed);
    if (!best) step("state-filing", "no-match", `no ${state} filing under ${tries.length} exact name(s)`);
    else {
      const named = filedPeople(best);
      const preparer = onlyPreparer(best, named);
      const matched = whyOf(best);
      const why = preparer ? "" : matched;
      const src = `${state} state filing ${best.fileNumber ?? "(no number)"} (${best.name}) via Bizapedia`;
      const agent = agentPerson(best);
      const byAgent = !named.length && agent && filedHere(agent.address);
      const pick = named[0] ?? (byAgent ? agent : null);
      const about = `${best.status ?? "status unknown"}, formed ${best.foundingDate ?? "on an unknown date"}`;
      step("state-filing", pick ? (why ? "ok" : "unconfirmed") : "agent-only", `${best.name}: ${about}; ${matched || "at another address, not confirmed as this business"}; ${named.length} named person(s)${preparer ? ", who may only have prepared the filing" : ""}`);
      if (pick) {
        const flags = [...(here(best) ? [] : matched ? ["filing-address-elsewhere", ...(/only one/.test(matched) ? ["matched-by-name-only"] : [])] : ["address-not-this-business"]), ...(named.length > 1 ? ["several-owners"] : []), ...(byAgent ? ["registered-agent-contact"] : []), ...(preparer ? ["may-be-filing-preparer"] : [])];
        const lead = { name: pick.name, title: byAgent ? "Registered agent at this address" : (pick.role ?? "Member, manager or officer (state filing)"), confidence: why ? "medium" : "low", contactType: "personal", source: src, flags };
        if (why) owner = lead;
        else others.push({ kind: "owner", ...lead });
        for (const x of named.slice(1, 5)) others.push({ kind: "owner", name: x.name, title: x.role ?? "Member, manager or officer", source: src, ...(why ? {} : { flags: ["address-not-this-business"] }) });
      }
    }
  } catch (e) {
    step("state-filing", "failed", String(e?.message ?? e).slice(0, 160));
  }
} else if (!["IL", "NY"].includes(state)) step("state-filing", "skipped", owner ? "another source already named an owner" : "no two-letter state");
if (registryLead && !owner) owner = registryLead;
else if (registryLead) others.push({ kind: "owner", ...registryLead });

// ---- identity graph: one person across sources, conflicts kept visible ---------------------
// The sources each name people on their own. Here the evidence is combined by rule, with no new
// lookup and no fuzzy match: the same person (same name words, either order, initials and suffixes
// ignored) named by a SECOND source corroborates the answer (low becomes medium); a DIFFERENT person
// in an explicit control role from another source is a conflict. A conflict is evidence, not a
// winner: preserve every candidate for review and return no owner rather than choosing by source order.
// A candidate flagged as a trap (previous tenant, same name elsewhere, another address) never counts.
{
  const SUFFIX = new Set(["jr", "sr", "ii", "iii", "iv", "md", "dds"]);
  const personKey = (n) => String(n ?? "").toLowerCase().replace(/[^a-z ]+/g, " ").split(/\s+/).filter((w) => w.length > 1 && !SUFFIX.has(w)).sort().join(" ");
  const TRAP = new Set(["previous-tenant", "same-name-elsewhere", "address-not-this-business", "name-may-be-business"]);
  const CONTROL = /^(owner|manager|member|president|sole proprietor|principal|partner|ceo|managing member|director)/i;
  if (owner) {
    const ownerKey = personKey(owner.name);
    const sameSource = (c) => c.source && c.source === owner.source;
    const usable = others.filter((c) => (c.kind === "owner" || c.kind === "person") && c.name && !sameSource(c) && !(c.flags ?? []).some((f) => TRAP.has(f)));
    const same = usable.filter((c) => ownerKey && personKey(c.name) === ownerKey);
    // A rival must be a DIFFERENT person, not the same one written another way: "VICTOR ALFONSO
    // ESCOBEDO" and "ESCOBEDO VALAZQUEZ, VICTOR A." (a second surname, a middle initial) are one
    // person. Compatible = every word of the shorter name is in the longer one, a single letter
    // standing for a word it starts, with at least two full words shared. Only the conflict test is
    // loosened: corroboration (low -> medium) still needs the same name words.
    const compatible = (x, y) => {
      const toks = (n) => String(n ?? "").toLowerCase().replace(/[^a-z ]+/g, " ").split(/\s+/).filter((w) => w && !SUFFIX.has(w));
      const [s, l] = [toks(x), toks(y)].sort((m, n) => m.length - n.length);
      const left = [...l];
      let full = 0, exact = 0;
      for (const w of s) {
        const i = left.findIndex((v) => v === w || oneSlip(w, v) || (w.length === 1 && v.startsWith(w)) || (v.length === 1 && w.startsWith(v)));
        if (i < 0) return false;
        // "WENER" for "WERNER" is a clerk's slip; one word still has to match letter for letter.
        if (w.length > 1 && left[i].length > 1) full++;
        if (left[i] === w && w.length > 1) exact++;
        left.splice(i, 1);
      }
      return full >= 2 && exact >= 1;
    };
    // A second person the owner's OWN record also names (its secretary, a co-member) is a co-owner, not a rival.
    const coOwners = others.filter((c) => (c.kind === "owner" || c.kind === "person") && c.name && sameSource(c));
    // A record that names the owner too lists co-principals (sometimes the company itself), not a rival.
    const agreeing = new Set(others.filter((c) => c.name && compatible(c.name, owner.name)).map((c) => c.source));
    // A filing tied by name alone does not outvote a high-confidence record of this address.
    const nameOnly = (c) => owner.confidence === "high" && (c.flags ?? []).includes("matched-by-name-only");
    const rival = usable.filter((c) => !agreeing.has(c.source) && !nameOnly(c) && personKey(c.name) && personKey(c.name) !== ownerKey && !compatible(c.name, owner.name) && !coOwners.some((o) => compatible(o.name, c.name)) && CONTROL.test(c.title ?? ""));
    const flags = new Set(owner.flags ?? []);
    if (same.length && !(owner.flags ?? []).some((f) => TRAP.has(f))) {
      flags.add("corroborated");
      if (owner.confidence === "low") owner.confidence = "medium";
      owner.alsoNamedBy = [...new Set(same.map((c) => c.source))].sort();
    }
    if (rival.length) {
      flags.add("conflicting-owners");
      owner.conflictsWith = [...new Set(rival.map((c) => `${c.name} (${c.title}; ${c.source})`))].sort();
    }
    owner.flags = [...flags];
    if (rival.length) {
      others.push({ kind: "owner", ...owner });
      step("identity-graph", "ambiguous", `${same.length} source(s) agree, but ${rival.length} independent source(s) name a different person in a control role; refusing an owner`);
      owner = null;
    } else if (same.length) step("identity-graph", "ok", `${same.length} independent source(s) agree with the owner`);
  }
}

// A source may still have selected one person while admitting that its entity, place or role is
// stale or tied. Those flags are deliberately terminal: keep the evidence in `others`, and make
// the caller resolve the ambiguity instead of treating a low-confidence object as a match.
if (owner) {
  const REFUSE = new Set(["files-for-many", "previous-tenant", "same-name-elsewhere", "address-not-this-business", "entity-not-active", "lapsed-filing", "possible-previous-owner", "several-filings-same-name", "ambiguous-alias"]);
  const reasons = (owner.flags ?? []).filter((f) => REFUSE.has(f));
  if (reasons.length) {
    others.push({ kind: "owner", ...owner });
    step("ambiguity-refusal", "ambiguous", `refusing an owner flagged ${reasons.sort().join(", ")}`);
    owner = null;
  }
}

// ---- franchise graph: the brand's franchisor is not the local operator -------------------------
// Offline, from names already read. A registry entity whose name carries a franchisor marker
// (franchise/franchising/franchisor, IP or licensing holdings, worldwide, international) AND shares
// a word with the business's brand is the BRAND's company, not whoever runs this storefront; naming
// its officer as the owner is a wrong-owner result. It is kept in `others` as role "franchisor"
// and the owner is refused. A person or entity with no marker is left alone ("operator" unproven,
// so nothing is claimed either way).
let franchiseGraph = null;
if (owner) {
  const MARK = /\b(franchis(e|es|ing|or|ors)|ip holdings?|licensing|worldwide|international|intl|corporate|global)\b/i;
  const words = (n) => String(n ?? "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter((w) => w.length > 2 && !ENTITY_WORDS.test(w) && !/^(the|and|restaurant|restaurants|grill|cafe|bar)$/.test(w));
  const brandWords = new Set(words(company));
  const entityName = [owner.entityName, owner.entity, owner.source].map((x) => String(x ?? "")).find((x) => MARK.test(x) && words(x).some((w) => brandWords.has(w)));
  const nameHit = MARK.test(String(owner.name ?? "")) && words(owner.name).some((w) => brandWords.has(w));
  if (entityName || nameHit) {
    franchiseGraph = { brand: company, role: "franchisor", evidence: entityName ?? owner.name };
    others.push({ kind: "owner", ...owner, flags: [...new Set([...(owner.flags ?? []), "franchisor-entity"])] });
    step("franchise-graph", "ambiguous", `the entity "${(entityName ?? owner.name).slice(0, 80)}" is the brand's franchisor, not this location's operator; refusing it as owner`);
    owner = null;
  }
}

// ---- a filing's person, confirmed by a second record -----------------------------------------
// A filing under this business's name that gives no street here is refused above. It is this
// business's after all when something that is not a copy of the filing ties the same person to it:
// a city record registers this address in that person's own name, or a web page names the person,
// the business and the town together and speaks of an owner or founder. Two confirmed people, or
// any other reason to doubt the filing, and nobody is named.
const FILING_COPY = /(bizapedia|opencorporates|corporationwiki|bizprofile|buzzfile|dnb|zoominfo|opengov|corpft|bisprofiles|companieslist|b2bhint|spokeo|whitepages|beenverified|peoplesearch|peoplefinder|rocketreach)/i;
if (!owner && !franchiseGraph && !trace.some((t) => t.source === "identity-graph" && t.status === "ambiguous")) {
  const nameWords = (n) => fold(n).replace(/[^a-z ]+/g, " ").split(/\s+/).filter((w) => w.length > 1 && !/^(jr|sr|ii|iii|iv)$/.test(w));
  const samePerson = (a, b) => {
    const x = nameWords(a), y = nameWords(b);
    return x.length >= 2 && y.length >= 2 && [...x].sort().join(" ") === [...y].sort().join(" ");
  };
  const refusedForAddress = others.filter((o) => o.kind === "owner" && /filing/i.test(o.source ?? "") && personShape(o.name) && (o.flags ?? []).includes("address-not-this-business") && o.flags.every((f) => f === "address-not-this-business" || f === "several-owners"));
  const confirmed = [];
  for (const c of refusedForAddress) {
    const record = registrantsHere.find((r) => samePerson(r.name, c.name));
    if (record) confirmed.push({ c, by: record.source, flag: "confirmed-by-city-record" });
  }
  const keys = [...new Set(fold(company).replace(/&/g, " ").split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !SITE_NAME_SKIP.has(w)))];
  const lead = refusedForAddress[0];
  if (!confirmed.length && lead && town && keys.join("").length >= 5 && Date.now() - runStartedMs < 70000) { // the run is killed near 82 s; this search takes about 2
    try {
      const res = await spend("search", "search.web", () => bowmark.search.web(`"${company}" "${titled(lead.name)}" ${town}`, { limit: 10 }));
      const spaced = (v) => ` ${fold(v).replace(/[^a-z0-9]+/g, " ").trim()} `;
      const parts = nameWords(lead.name);
      const person = new RegExp(` ${parts[0]} (?:[a-z]+ )?${parts[parts.length - 1]} `);
      const page = (res?.results ?? []).find((r) => {
        const url = String(r.link ?? r.url ?? "");
        const host = url.replace(/^https?:\/\//i, "").split(/[/?#]/)[0];
        const said = spaced(`${r.title ?? ""} ${r.snippet ?? ""}`);
        return url && !FILING_COPY.test(host) && person.test(said) && keys.every((w) => said.includes(` ${w} `)) && said.includes(spaced(town)) && / (co ?)?(owner|owners|founder|founders|founded|proprietor|ceo) /.test(said);
      });
      if (page) confirmed.push({ c: lead, by: String(page.link ?? page.url), flag: "confirmed-by-web-page" });
      step("second-record", page ? "ok" : "no-match", page ? `${String(page.link ?? page.url).slice(0, 120)} names the filing's person with this business in ${town}` : "no page besides copies of the filing names that person with this business");
    } catch (e) {
      step("second-record", "failed", String(e?.message ?? e).slice(0, 160));
    }
  }
  const people = new Set(confirmed.map((x) => nameWords(x.c.name).sort().join(" ")));
  if (people.size === 1) {
    const { c, by, flag } = confirmed[0];
    const { kind, ...rest } = c;
    owner = { ...rest, confidence: "medium", contactType: "personal", flags: [...c.flags.filter((f) => f !== "address-not-this-business"), flag], alsoNamedBy: [by] };
    others.splice(others.indexOf(c), 1);
    if (flag === "confirmed-by-city-record") step("second-record", "ok", `${by} registers this address in the filing's person's own name`);
  }
}

// ---- Every city: an owner the press or the business's own pages name -------------------------
// Older places and owner-run new ones are often in no register under their sign's name, but a local
// paper, their own site or a profile says "owner Omar Emera". One or two web searches, reading only
// each result's title and blurb. A person counts when the role word sits beside their name, the whole
// business name is in the same text, and that text prints this street, or this town while no result
// puts the name at another address here (Chicago has a second "Nutrition House" with another owner).
// With such a namesake the page itself must print this address and say who OWNS it, not who founded
// the brand. Measured 2026-12-30: 97 unseen businesses whose owner a record names gave 9 web owners,
// 7 the same person and 2 the owner the press names; 73 with no owner on record gave 15.
const WEB_NOT_PERSON = new RegExp(`\\b(${(
  "new york city east west north south street avenue village square heights side beach island bronx brooklyn queens manhattan chicago miami san santa los las fort saint park hill hills club house hall room building " +
  "brand brands website address name names instagram facebook linkedin tiktok yelp google trademark review reviews menu photo photos united states american italian mexican indian chinese japanese korean french greek " +
  "january february march april may june july august september october november december monday tuesday wednesday thursday friday saturday sunday " +
  "chef owner owners founder founders operator manager ceo president partner partners experience education location contact contacts details info information data record records profile team staff diner steakhouse pizzeria trattoria gelato creamery " +
  "news times register herald tribune post journal magazine eater axios guide daily weekly chronicle gazette report scene media press observer patch collective license licensed verified login claim listing spotlight series response business family local black women woman men veteran minority " +
  "opens plans buys launches seek seeks says faces wins gets makes takes expands adds brings sells closes announces talks shares tells returns moves hopes wants looks turns expansion second spot " +
  "table group hospitality mr mrs ms dr said told he she they his her this that we our you your it who when with from in on at as is was has"
).split(" ").join("|")})\\b`, "i");
const LINKEDIN = /(^|\.)linkedin\.com$/;
const STITCHED = /(^|\.)(facebook\.com|instagram\.com|tiktok\.com|yelp\.[a-z]{2,3}(\.[a-z]{2})?)$/;
// Who the results name as owner or founder of this business. `place` holds what ties a text to it: this
// street address, this road, the town. Written against 60 invented and 30 live traps (2026-12-30): photo
// credits, news outlets, a neighbour's owner, an investor who founded something else, the dead and the bought out.
const webOwners = (results, place) => {
  const W = "\\p{Lu}[\\p{L}'\\u2019-]*\\p{Ll}";
  const PERSON = `${W}(?:\\s+(?:\\p{Lu}\\.|de|del|la|el|van|von|di|da))?(?:\\s+${W}){1,2}`;
  const ROLE = "(?:[Cc]o-?\\s?)?(?:[Oo]wners?|[Ff]ounders?|[Pp]roprietors?)";
  const JOB = "(?:[Hh]ead\\s+|[Ee]xecutive\\s+)?(?:[Cc]hef|[Oo]perator|[Oo]wner|[Cc]o-?[Oo]wner|[Ff]ounder|[Cc]o-?[Ff]ounder|CEO|[Pp]resident|[Bb]aker|[Pp]artner|[Mm]anager)";
  const TIE = "\\s*(?:and|&|/|,)\\s*";
  // Only plain words may stand between a name and its role: "Ronald Li, a Chicago native and co-owner".
  const MID = `(?:(?:${JOB}|(?!(?:not|no|never|son|daughter|wife|husband|widow|brother|sister|friend|nephew|cousin|of|former|late|then|once|was|prospective|would|by|from|for|with|dog|pet|home|building|property|land)\\b)[a-z-]+|\\p{Lu}\\p{L}+\\s+(?:native|resident)|&)[,/]?[\\s/]*){0,6}?`;
  const roleThenName = new RegExp(`(?<![\\p{L}\\p{N}-])(?:${JOB}${TIE})?${ROLE}(?:${TIE}${JOB})*\\s*(?:,|\\bis\\b)?\\s+(?:${JOB}\\s+)?(${PERSON})`, "gu");
  const nameThenRole = new RegExp(`(${PERSON})(,\\s+|\\s+[-\\u2013|]\\s+|\\s+is\\s+)${MID}${ROLE}(?![\\p{L}])([^.;|]{0,60})`, "gu");
  const startedBy = new RegExp(`(?:[Ff]ounded|[Oo]wned|[Oo]pened|[Ss]tarted|[Ll]aunched)(?:\\s+and\\s+(?:operated|run|owned))?\\s+by\\s+(?:[a-z-]+\\s+){0,4}(?:Chef\\s+)?(${PERSON})`, "gu");
  const PAST = /\b(former|formerly|previous|previously|late|ex|then|under|past|original|originally|once|first|initially|until|whose|one-?time)\b/i;
  const CHANGED = /\b(sold|sells|selling|bought|buys|buyers?|acquired|acquires|acquisition|purchased|takes? over|took over|taken over|chang(?:es|ed|ing) hands|new owners?|new ownership|current owners?|currently owned|former owners?|previous owners?|original owners?|originally owned|formerly owned|retire[sd]?|retiring|dies|died|death|dead|obituary|passed away|late owner|late founder)\b/i;
  const OLD = /\b(founded|opened|established|est\.?|since|started|began|dating|from|in)\b[^.]{0,40}\b(1[89]\d\d|200\d)\b/i;
  const name = words(company).join("");
  const mine = company.split(/\s+/).map((w) => ({ w: words(w.replace(/['\u2019]s$/i, "")).join(""), own: /['\u2019]s$/i.test(w) }));
  const foreign = Object.entries(STATES).filter(([, code]) => code !== state).flat();
  const awayRe = new RegExp(`\\b(?:${place.towns.map((t) => t.replace(/ /g, "\\s+")).join("|")}),\\s+(?:${foreign.map((n) => (n.length === 2 ? n.toUpperCase() : n)).join("|")})\\b`, "i");
  // The whole name, wherever its spaces fall ("FH JerkGOD"), as its own words.
  const spotsIn = (seg) => {
    const toks = [...seg.matchAll(/[\p{L}\p{N}'\u2019]+/gu)].map((m) => ({ at: m.index, end: m.index + m[0].length, w: words(m[0]).join("") }));
    const spots = [];
    for (let i = 0; i < toks.length; i++) {
      if (!toks[i].w) continue;
      for (let j = i, run = ""; j < toks.length && run.length < name.length; j++) {
        run += toks[j].w;
        if (run === name) spots.push([toks[i].at, toks[j].end]);
      }
    }
    return spots;
  };
  const STREET_LINE = /\b\d{1,5}(?:-\d{1,4})?\s+(?:[NSEW]\.?\s+|(?:North|South|East|West)\s+)?(?:\d{1,3}(?:st|nd|rd|th)|\p{Lu}[\p{L}'.]+(?:\s\p{Lu}[\p{L}'.]+){0,2})\s+(?:St|Street|Ave|Avenue|Blvd|Boulevard|Rd|Road|Pl|Place|Dr|Drive|Ln|Lane|Pkwy|Parkway|Hwy|Highway|Broadway)\b/gu;
  const byPerson = new Map();
  let namesakes = false, changed = false, old = false, chain = false;
  for (const r of (results ?? []).filter(Boolean)) {
    const url = String(r.link ?? r.url ?? "");
    const host = hostOf(url);
    if (!host || FILING_COPY.test(host)) continue;
    const segs = [r.title, r.snippet].map((x) => String(x ?? "").replace(/\s+/g, " ").trim().slice(0, 600));
    const said = segs.join(" \u2014 ");
    const flat = ` ${fold(said).replace(/[^a-z0-9]+/g, " ").trim()} `;
    const spots = segs.map(spotsIn);
    if (!spots.some((x) => x.length)) continue;
    const onStreet = place.street.test(flat);
    const inTown = place.towns.some((t) => flat.includes(` ${t} `)) && !awayRe.test(said);
    if (!onStreet && !(place.strong && (place.road.test(flat) || inTown))) continue;
    const lines = said.match(STREET_LINE) ?? [];
    if (inTown && lines.length && !lines.some((l) => sameAddress(l, address)) && !onStreet) namesakes = true;
    if (CHANGED.test(said)) changed = true;
    if (OLD.test(said)) old = true;
    if (/\bfranchis|\bnationwide\b|\blocations (?:across|in \d+ states)/i.test(said)) chain = true;
    segs.forEach((seg, title) => {
      const isTitle = title === 0;
      const add = (raw, m, owns) => {
        const parts = raw.replace(/['\u2019]s$/, "").trim().split(" ");
        const who = (parts.length === 3 && parts[0] === parts[2] ? parts.slice(1) : parts).join(" "); // "Dave Rizo Dave Rizo is"
        const at = m.index + m[0].indexOf(raw);
        const after = seg.slice(at + raw.length, at + raw.length + 50);
        if (!personShape(who) || WEB_NOT_PERSON.test(who)) return;
        // A word of the shop's own name or of the town is not a person's, unless the shop is called after them ("Ray's").
        if (words(who).some((w) => mine.some((x) => x.w === w && !x.own) || place.towns.some((t) => t.split(" ").includes(w)))) return;
        if (/\b(?:the|photo|photos|by|credit)[:\s]+$/i.test(seg.slice(0, at)) && !/\bby\s+(?:[a-z-]+\s+){0,4}(?:Chef\s+)?$/.test(m[0].slice(0, m[0].indexOf(raw)))) return;
        if (/^\W*(?:(?:has|have|had|who|later|since|then|recently)\s+)*(?:sold|retired|died|dies|withdrew|left|closed)\b/i.test(after)) return;
        if (place.towns.some((t) => new RegExp(`^\\W*(?:[a-z]+\\s+){0,2}from\\s+${t}\\b`, "i").test(after))) return; // "moved from Portland to open it in Seattle"
        const all = spots.flat();
        const near = isTitle || !spots[title].length ? all.length > 0 : spots[title].some(([x, y]) => Math.min(Math.abs(at - y), Math.abs(x - at - raw.length)) <= 170);
        if (!near) return;
        // A social or listing page's blurb stitches its neighbours in ("… Owner Jasmine Gerald · S'Aimer" under another
        // shop's page), so there one unbroken piece of some result must hold both this business and the person.
        if (!isTitle && STITCHED.test(host) && !(results ?? []).some((x) => [x?.title, x?.snippet].some((t) => String(t ?? "").split(/\.{3}|\u2026/).some((f) => f.includes(who) && spotsIn(f).length)))) return;
        const key = words(who).sort().join(" ");
        const p = byPerson.get(key) ?? { name: who, pages: new Map(), onStreet: false, owns: false, now: false };
        p.pages.set(host, url);
        p.owns ||= owns;
        p.now ||= /\b(new|current)\s+(?:co-?)?owners?\b|\bcurrently owned\b/i.test(seg.slice(Math.max(0, m.index - 12), at));
        p.onStreet ||= onStreet || place.road.test(flat);
        byPerson.set(key, p);
      };
      const ownWord = (m, raw) => /own|propriet/i.test(m[0].replace(raw, ""));
      if (!LINKEDIN.test(host)) {
        for (const m of seg.matchAll(roleThenName)) {
          const before = seg.slice(0, m.index).trimEnd();
          const last = /([\p{L}'\u2019-]+)(,?)$/u.exec(before)?.[1] ?? "";
          const afterMine = spots[title].some(([, y]) => y <= m.index && /^\s*(?:['\u2019]s?)?\s*,?\s*$/.test(seg.slice(y, m.index)));
          // "Bean Hall owner", "building owner", "Blackbaud founder": the role is somebody else's.
          const townWord = place.towns.some((t) => t.split(" ").includes(words(last).join("")));
          const plain = /^(its|the|and|with|says|said|as|where|when|which|new|current|longtime|local|now|here|restaurant|cafe|shop|bar|bakery|that|because|for|to|from|by|is|of|usa)$/i.test(last);
          if (last && !afterMine && !plain && !(/,$/.test(before) && (townWord || /^\p{Ll}/u.test(last)))) continue;
          // The engine cut off whose owner: "Giants co-owner" arrives as "... owner Laurie Tisch".
          if (!afterMine && /(?:\.{3}|\u2026)$/.test(before)) continue;
          // "Landmark Restaurant Owner" is another place's, unless the capitals are this one's own name.
          const named = /(\p{Lu}[\p{L}'\u2019]*)\s+(?:Restaurant|Cafe|Shop|Bar|Bakery)$/u.exec(before)?.[1];
          if (!afterMine && named && !/^(?:The|This|That|Our|Local|New)$/.test(named) && !mine.some((x) => x.w === words(named).join(""))) continue;
          if (/:$/.test(before) || PAST.test(seg.slice(Math.max(0, m.index - 22), m.index).split(/[.!?]/).pop())) continue;
          const lead = m[0].slice(0, m[0].indexOf(m[1]));
          const next = seg.slice(m.index + m[0].length);
          if (isTitle && !/,\s*$/.test(lead) && !/^\s*,/.test(next)) continue; // a headline capitalises everything
          if (/s\s*$/i.test(lead.replace(/\s*(?:,|is)?\s*$/, "")) && !/^\s*(?:,|and|&)\s*\p{Lu}/u.test(next)) continue; // "Owners Seek To Expand"
          if (/^\s*(?:,\s*)?(?:of|at|from|behind)\s+\p{Lu}/u.test(next) && !spots[title].some(([x]) => x >= m.index + m[0].length && x - m.index - m[0].length <= 20)) continue;
          add(m[1], m, ownWord(m, m[1]));
        }
        for (const m of seg.matchAll(startedBy)) {
          const sentence = seg.slice(0, m.index).split(/[.!?|\u2014]\s*/).pop();
          if (PAST.test(sentence) || /\b(?:trademark|building|property)\b/i.test(sentence)) continue;
          const from = m.index - sentence.length;
          const spot = spots[title].filter(([x, y]) => x >= from && y <= m.index).pop();
          const gap = spot ? seg.slice(spot[1], m.index) : "";
          const bound = !/[\p{L}\p{N}]/u.test(sentence) || /^\s*(?:it|we|this [a-z ]{0,25}|the [a-z ]{0,25})\s*(?:is|was|were|has been)?\s*(?:co-)?$/i.test(sentence) ||
            (spot && !(gap.match(/\p{Lu}[\p{L}]+/gu) ?? []).some((w) => !place.towns.some((t) => t.split(" ").includes(words(w).join("")))));
          if (bound) add(m[1], m, /^owned/i.test(m[0]));
        }
      }
      for (const m of seg.matchAll(nameThenRole)) {
        const profile = LINKEDIN.test(host);
        // A profile's headline names its person first; the rest of it lists other firms. Elsewhere a dash is a headline's.
        if (profile ? !(isTitle && m.index === 0) : /[-\u2013|]/.test(m[2])) continue;
        if (PAST.test(m[0].slice(m[1].length, m[0].length - m[3].length)) || PAST.test(m[3].slice(0, 20)) || (m[2].startsWith(",") && /^\s+(?:is|was|are|were)\b/.test(m[3]))) continue; // "Super Friendly, owner is nice"
        // "owner of X" and "founder at X" must mean this business.
        const of = (profile ? /^\s*(?:of|at|[,|\u2013-])\s*(.*)$/ : /^\s*(?:of|at|behind)\s+(.*)$/).exec(m[3] ?? "");
        if (of) {
          const start = m.index + m[0].length - of[1].length;
          if (!spots[title].some(([x]) => x >= start && (profile ? /^(the )?$/i.test(seg.slice(start, x)) : x - start <= 30) && !/\p{Lu}/u.test(seg.slice(start, x).replace(/^The /, "")))) continue;
        } else if (profile || (/^\s*,\s+\p{Lu}/u.test(m[3]) && !spots[title].some(([x]) => x >= m.index + m[0].length - m[3].length && x <= m.index + m[0].length - m[3].length + 6))) continue; // "CEO and founder, Toastly"
        add(m[1], m, ownWord(m, m[1]));
      }
    });
  }
  // Sold, inherited or mourned: only a page that says who owns it NOW counts. An old place's or a chain's founder is history.
  return [...byPerson.values()]
    .filter((p) => (p.owns || (!old && !chain)) && (!changed || p.now))
    .map((p) => ({ ...p, sure: p.onStreet || !namesakes }))
    .sort((x, y) => Number(y.now) - Number(x.now) || Number(y.owns) - Number(x.owns) || Number(y.sure) - Number(x.sure) || Number(y.onStreet) - Number(x.onStreet) || y.pages.size - x.pages.size);
};
// A low-confidence owner (a permit in the business's own name, an agent of unclear role) is only a lead: a named owner replaces it.
if ((!owner || owner.confidence === "low") && !franchiseGraph && !trace.some((t) => t.source === "identity-graph" && t.status === "ambiguous") && !agentOffice(company, "")) {
  const spoken = words(company);
  const strong = spoken.join("").length >= 4 && spoken.some((w) => w.length >= 4 && !TRADE.has(w));
  const at = addrParts(address);
  const cityName = isNyc ? "New York" : titled(town);
  if (!at?.street || !cityName) step("web-named-owner", "skipped", "no street or town to tell this business from another in a web page");
  else if (Date.now() - runStartedMs > (webOwnerAsked ? 70000 : 60000)) step("web-named-owner", "skipped", "no time left in this run");
  else {
    try {
      const spelled = Object.entries(ORDINAL_WORDS).find(([, n]) => n === at.street)?.[0];
      const street = `(?:${at.street}(?:st|nd|rd|th)?${spelled ? `|${spelled}` : ""})`;
      const place = {
        strong, // a thin name ("The 290 Grill") counts only beside this street address
        street: new RegExp(` ${at.lo}(?: ${at.hi})?(?: (?:n|s|e|w|north|south|east|west))? ${street} `),
        road: new RegExp(` ${street} (?:ave|avenue|st|street|blvd|boulevard|rd|road|pl|place|dr|drive) `),
        towns: [...new Set([town, givenTown, ...(isNyc ? ["new york", "nyc", "manhattan", "brooklyn", "queens", "bronx", "staten island"] : [])].filter(Boolean).map((t) => fold(t).replace(/[^a-z0-9]+/g, " ").trim()))],
      };
      const seen = [];
      let people = [];
      for (const q of [webOwnerQuery, `"${company}" ${address.replace(/^\S+\s+/, "")} opened by founder chef`]) {
        const early = q === webOwnerQuery ? await webOwnerAsked : null;
        if (early?.failed) throw early.failed;
        const res = early ?? (await spend("search", "search.web", () => bowmark.search.web(q, { limit: 10 })));
        seen.push(...(res?.results ?? []));
        people = webOwners(seen, place);
        if (people.some((p) => p.sure) || Date.now() - runStartedMs > 62000) break;
      }
      // LinkedIn prints no address, and a chain's franchisees and founder all list its name there: another page has
      // to name the same person with this business.
      const alsoSaid = (p) => {
        const last = words(p.name).pop();
        return seen.some((r) => !LINKEDIN.test(hostOf(r.url)) && [last, words(company).join(" ")].every((x) => ` ${words(`${r.title ?? ""} ${r.snippet ?? ""}`).join(" ")} `.includes(` ${x} `)));
      };
      const leads = people.filter((p) => p.onStreet || ![...p.pages.keys()].every((h) => LINKEDIN.test(h)) || alsoSaid(p));
      let found = leads.filter((p) => p.onStreet);
      // Tied by town alone: the map says whether the town has another place of this name. Another site is a
      // namesake; the same site at up to four more addresses is one small operator, at more it is a chain.
      if (leads.length && !found.length && Date.now() - runStartedMs < 70000) {
        const hits = await spend("maps", "maps.google", () => bowmark.providers.google_maps.searchPlaces({ query: `${company} ${cityName} ${state}` }));
        const named = (Array.isArray(hits) ? hits : []).filter((h) => h.businessStatus !== "closed" && (sameName(h.name, company) || sameNameHere(h.name, company, address, town)));
        const elsewhere = named.filter((h) => !sameAddress(h.address, address));
        const site = hostOf(listingSite?.url);
        const sameSite = elsewhere.filter((h) => site && hostOf(h.website) === site);
        // Nothing on the map to rule a chain out: a founder is no lead then, only an owner.
        if (elsewhere.length === sameSite.length && elsewhere.length <= 4) found = leads.filter((p) => (p.sure || sameSite.length) && (p.owns || named.length));
      }
      if (!found.length) {
        for (const p of leads.filter((x) => x.owns).slice(0, 3)) {
          const url = [...p.pages].find(([h]) => !/(^|\.)(linkedin|instagram|facebook|tiktok|x|twitter)\.com$/.test(h))?.[1];
          if (!url || Date.now() - runStartedMs > 62000) continue;
          const page = await readPage(url, { strategy: "fetch" }).catch(() => null);
          if (place.street.test(` ${fold(page?.content ?? "").replace(/[^a-z0-9]+/g, " ")} `)) { found = [p]; break; }
        }
      }
      if (!found.length) step("web-named-owner", people.length ? "unconfirmed" : "no-match", people.length ? `${people.length} person(s) named as owner of a business of this name, none tied to this address` : `${seen.length} results, none names an owner of this business`);
      else {
        const [top, ...rest] = found;
        const [host, url] = [...top.pages][0];
        if (owner) others.push({ kind: "owner", ...owner });
        owner = { name: top.name, title: top.owns ? "Owner (named by a web page)" : "Founder (named by a web page)", confidence: "medium", contactType: "personal", source: url, flags: ["named-by-web-page", ...(rest.length ? ["several-owners"] : [])], ...(top.pages.size > 1 ? { alsoNamedBy: [...top.pages.values()].slice(1, 4) } : {}) };
        for (const p of rest.slice(0, 4)) others.push({ kind: "owner", name: p.name, title: p.owns ? "Owner (named by a web page)" : "Founder (named by a web page)", source: [...p.pages.values()][0], flags: ["named-by-web-page"] });
        step("web-named-owner", "ok", `${host} names ${top.owns ? "an owner" : "a founder"} of this business${top.onStreet ? " on this street" : " in this town"}`);
      }
    } catch (e) {
      step("web-named-owner", "failed", String(e?.message ?? e).slice(0, 160));
    }
  }
}

// ---- Every city: the business's own Facebook page, for a public email ------------------------
// Many new shops run a Facebook page before any website. One web search, at most two pages read. A
// page counts only when its title or handle carries the business's name AND it prints this street
// address in this town and state, or (printing no other street address) the phone this run already
// holds from a record or listing here. Only a page's own home link is read: a food hall's post about
// a tenant prints the hall's email at the tenant's address (prod, 2026-12-25). Measured 2026-12-25 on
// 82 benchmark rows with no email: 38 had a like-named page with an email, and nearly all of those
// were namesakes in another city or state.
const FB_PAGE = /^https?:\/\/(?:www\.|m\.)?facebook\.com\/(?:p\/)?([\w.%-]+)\/?(?:(?:about|photos|info)\/?)?(?:[?#].*)?$/i;
const FB_NOT_A_PAGE = /^(groups|events|watch|reel|reels|marketplace|public|pages|people|sharer|share|login|photo|hashtag|videos|posts|search|[\w-]+\.php)$/i;
const ROAD_TYPE = { street: "st", avenue: "ave", av: "ave", boulevard: "blvd", road: "rd", drive: "dr", lane: "ln", place: "pl", court: "ct", circle: "cir", parkway: "pkwy", highway: "hwy", terrace: "ter", square: "sq", trail: "trl", plaza: "plz", turnpike: "tpke", expressway: "expy" };
const ROAD_KINDS = new Set([...Object.values(ROAD_TYPE), "way", "pike"]);
const MAIN_ROADS = new Set(["st", "ave", "blvd", "rd"]);
const UNIT = /(?:\b(?:suite|ste|unit|apt|room)\b\.?\s*#?|#)\s*([a-z0-9-]+)/;
const fbUnit = (a) => fold(a).match(UNIT)?.[1] ?? "";
const fbLine = (a) => farmRoads(a).split(",")[0].replace(/\./g, "").replace(new RegExp(UNIT.source, "g"), " ").split(/\s+/).filter(Boolean);
const fbDirs = (a) => new Set(fbLine(a).map((x) => DIR[x]).filter(Boolean));
// "14th St NW" is not "14th St SE"; a side that prints fewer directions still matches.
const dirsAgree = (a, b) => {
  const [s, l] = [fbDirs(a), fbDirs(b)].sort((x, y) => x.size - y.size);
  return [...s].every((d) => l.has(d));
};
// The whole street name, word for word: "Park Ave" is not "Park Pl", nor "El Camino" "El Cajon".
const roadWords = (a) => {
  const t = fbLine(a);
  return t.slice(t.findIndex((x) => /^\d/.test(x)) + 1).filter((x) => !DIR[x]).map((x) => ROAD_TYPE[x] ?? (ORDINAL_WORDS[x] ?? x).replace(/^(\d+)(st|nd|rd|th)$/, "$1"));
};
const sameRoad = (a, b) => {
  const [s, l] = [roadWords(a), roadWords(b)].sort((x, y) => x.length - y.length);
  // A side that leaves the road type off matches only a main road: "Alvarado" is not "Alvarado Ct".
  return s.length > 0 && s.every((w, i) => l[i] === w) && (s.length === l.length || ROAD_KINDS.has(s.at(-1)) || MAIN_ROADS.has(l[s.length]));
};
const stateNames = [state, ...Object.keys(STATES).filter((k) => STATES[k] === state)].filter((n) => /^[\w ]+$/.test(n));
const inState = (a) => stateNames.some((n) => new RegExp(`(^|,)\\s*${n}\\b`, "i").test(a));
// The ZIP a page prints after its street line; a five-digit house number is not one.
const fbZip = (a) => String(a).split(",").slice(1).join(",").match(/\b\d{5}(?=(-\d{4})?\b)/)?.[0] ?? String(a).match(/\s[a-z]{2}\s+(\d{5})(-\d{4})?\s*$/i)?.[1] ?? "";
const pageHere = (a) => sameAddress(a, address) && sameRoad(a, address) && dirsAgree(a, address) &&
  !(zip && fbZip(a) && fbZip(a) !== zip) && !(fbUnit(a) && fbUnit(address) && fbUnit(a) !== fbUnit(address)) &&
  ((!!zip && fbZip(a) === zip) || (!!town && fold(a).includes(`, ${fold(town)},`) && inState(a)));
const FAKE_EMAIL = /^(example|test|email|name|user|your\.?(name|email))@|@(example|domain|yourdomain|yoursite|test|sentry|wixpress)\./;
const squash = (x) => fold(x).replace(/[^a-z0-9]+/g, "");
const fbName = squash(words(company).join(""));
const fbNamed = /[a-z]{3}/.test(fbName);
// A longer handle is this business's only when what follows its own name is a place or a company form.
const fbTail = new RegExp(`^(${["official", "llc", "inc", "co", "restaurant", squash(town), ...stateNames.map(squash)].filter(Boolean).join("|")}|\\d)+$`);
const ownHandle = (own) => own === fbName || (ownName(company) && fbName.length >= 5 && own.startsWith(fbName) && fbTail.test(own.slice(fbName.length)));
if (!email && fbNamed && address && Date.now() - runStartedMs < 40000) {
  try {
    const res = await spend("search", "search.web", () => bowmark.search.web(`${company} ${address} ${town} facebook`, { limit: 10 }));
    // Only a result that already names this town, street number or phone is read: a namesake across the
    // country is not worth a page load, and Facebook serves many such loads its login page.
    const places = town === "new york city" ? ["new york", "brooklyn", "queens", "bronx", "staten island", "manhattan"] : town ? [fold(town)] : [];
    const local = (r) => {
      const t = ` ${fold(`${r.title ?? ""} ${r.snippet ?? ""}`).replace(/[^a-z0-9]+/g, " ")} `;
      return places.some((x) => t.includes(` ${x} `)) || (!!houseNumber && !!parts?.street && new RegExp(` ${houseNumber} (\\w+ ){0,${parts.street.startsWith("hwy ") ? 4 : 2}}${parts.street.replace(/^hwy /, "").split(" ")[0].replace(/[^a-z0-9]/g, "")} `).test(t)) ||
        (!!phone && t.replace(/\D/g, "").includes(phoneDigits(phone.number)));
    };
    const pages = new Map(); // handle -> the name matched without the looser at-this-address test
    for (const r of res?.results ?? []) {
      const handle = String(r.link ?? r.url ?? "").match(FB_PAGE)?.[1];
      if (!handle || FB_NOT_A_PAGE.test(handle) || !local(r)) continue;
      const title = String(r.title ?? "").split("|")[0].replace(/\(@[^)]*\)/, "").trim();
      // A short name inside a longer handle is another business ("Ace" / "PalaceNails").
      const own = squash(handle).replace(/\d{6,}$/, "");
      // "Sunrise Dental - Austin, TX" is still the exact name; "Sunrise Dental Lab" is not.
      const strict = [title, title.split(/\s+[-\u2013\u2014]\s+/)[0]].some((t) => words(t).join(" ") === words(company).join(" ") || sameSpelling(t, company)) || ownHandle(own);
      if (strict || sameNameHere(title, company, address, town)) pages.set(handle, strict);
      if (pages.size === 2) break;
    }
    const unread = [];
    const read = await Promise.all([...pages].map(([handle, strict]) =>
      spend("page", `https://www.facebook.com/${handle}`, () => bowmark.providers.facebook.getBusinessDetails({ handle })).then((d) => ({ ...d, handle, strict })).catch((e) => { unread.push(String(e?.message ?? e).slice(0, 100)); return null; })));
    // A permit filer's or a chain's shared line is on other businesses' pages too.
    const ourPhone = phone && !(phone.flags ?? []).some((f) => /shared-phone|permit-filer-phone/.test(f)) && (phone.confidence !== "low" || fromMap(phone)) ? phoneDigits(phone.number) : "";
    const ties = [];
    for (const d of read.filter(Boolean)) {
      const at = String(d.address ?? "").trim();
      // Our suite missing from the page leaves a like-named neighbour possible: the name has to be exact.
      const here = pageHere(at) && (d.strict || !fbUnit(address) || !!fbUnit(at));
      // A page printing another street address is another branch, whatever number it gives.
      const noStreet = !addrParts(at.replace(/\b\d{5}(-\d{4})?\b/g, ""));
      const byPhone = !!ourPhone && phoneDigits(d.phone) === ourPhone && (!at || (noStreet && inState(at) && (!places.length || places.some((x) => fold(at).includes(x)))));
      if (here || byPhone) ties.push({ ...d, by: here ? "street address" : "phone number" });
    }
    // The page at this address outranks one that only shares the number (a head office's).
    const best = ties.some((d) => d.by === "street address") ? ties.filter((d) => d.by === "street address") : ties;
    const tied = best.find((d) => d.email) ?? best[0];
    const failed = unread.length ? `${unread.length} of ${pages.size} page(s) not readable (${unread[0]}); ` : "";
    if (!tied) step("facebook-page", unread.length && unread.length === pages.size ? "failed" : "no-match", `${failed}${read.filter(Boolean).length} of ${pages.size} like-named local page(s) read, none prints this address or phone`);
    else {
      const found = String(tied.email ?? "").trim().toLowerCase();
      const usable = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(found) && !FAKE_EMAIL.test(found) && !NOT_A_CONTACT.test(found);
      step("facebook-page", "ok", `facebook.com/${tied.handle} prints this ${tied.by}${usable ? " and an email" : ", no email on the page"}`);
      if (usable) {
        const free = /@(gmail|yahoo|hotmail|outlook|aol|icloud)\./.test(found);
        email = { address: found, confidence: "medium", contactType: "business", source: `facebook.com/${tied.handle} (the page prints this ${tied.by})`, flags: free ? ["free-mailbox", "facebook-page"] : ["facebook-page"] };
      }
      // A page's number fills a gap only; it never outranks a record or a listing.
      if (tied.by === "street address" && !phone && validPhone(tied.phone))
        pickPhone({ number: phoneDigits(tied.phone), confidence: "medium", contactType: "business", source: `facebook.com/${tied.handle} (the page prints this street address)`, flags: ["facebook-page"] });
    }
  } catch (e) {
    step("facebook-page", "failed", String(e?.message ?? e).slice(0, 160));
  }
} else if (!email) step("facebook-page", "skipped", !address ? "no street address to tie a page to" : !fbNamed ? "the name has too few letters to tell its own page from another's" : "not enough time left in this run");

// ---- Every city: a like-named site that names the recorded owner ------------------------------
// A company opening a second shop often has not put the new street on its site yet (SeoulSpice's own
// site, 2026-12-26: no Wacker Dr, but "Chef Eric Shin", whom the city's license names as president).
// A site is that company's when its domain IS the business's name and it speaks of a recorded owner
// as its founder, owner or chef. A bare mention is not enough: reviews, photo credits and staff pages
// name people too. Its general mailbox is the company's, not this shop's, so it says so; its phone and
// address belong to another branch and are never taken.
const PERSON_TRAPS = new Set(["previous-tenant", "possible-previous-owner", "same-name-elsewhere", "address-not-this-business", "name-may-be-business", "files-for-many", "matched-by-name-only", "conflicting-owners", "role-unclear"]);
const ROLE = "(?:co-?founders?|founders?|owners?|co-?owners?|proprietors?|chefs?|presidents?|ceo)";
const ROLE_BEFORE = new RegExp(`(?:^|[^a-z-])${ROLE}(?: (?:and|&) ${ROLE})?[,:]? $`);
const ROLE_AFTER = new RegExp(`^(?:,| is| -| \\u2013| \\u2014|:)? (?:(?:the|our|its|executive|head) )*${ROLE}(?![a-z-])(?: (?:and|&) ${ROLE}(?![a-z-]))?(.{0,40})`);
const MADE_BY = /(?:founded|owned|opened|started|created)(?: (?:and|&) [a-z]+)? by (?:chef |owner )?$/;
// Someone else's words, someone else's business, or an owner who has left.
const NOT_THEIR_ROLE = /\b(reviews?|reviewer|reviewed|photos?|photograph\w*|credits?|broker|for sale|agent|site by|website|design\w*|testimonials?|article|written|former|formerly|previous|previously|late|affiliated)\b/;
const COMPANY_DESK = /^(info|hello|hi|hey|hola|aloha|contact|contactus|contact-us|mail|email|office|team|sales|orders?|catering|events|inquiries|enquiries|general|admin|ask)$/;
const pageBefore70 = async (url) => {
  // A page that has not answered by second 70 is left: the run is killed near 82 with nothing returned.
  const left = 70000 - (Date.now() - runStartedMs);
  if (left < 4000) return null;
  const p = await readPage(url, { timeoutMs: Math.min(10000, left) }).catch(() => null);
  return p && p.ok !== false && !p.wall ? { url: String(p.url ?? url), text: String(p.content ?? "").slice(0, 200000) } : null;
};
const linksOn = (lead, urls) => [...new Set(urls)].filter((h) => hostOf(h) === lead && /^https?:/i.test(h) && !/\.(jpe?g|png|svg|webp|gif|avif|pdf)\b/i.test(h));
const pathOf = (u) => u.replace(/^https?:\/\/[^/]+/i, "");
const homes = {}; // one read per site, for both steps below
const siteHome = async (lead) => {
  if (lead in homes) return homes[lead];
  const home = await pageBefore70(`https://${lead}/`);
  if (!home || hostOf(home.url) !== lead || /\b(domain|\.com) (name )?is for sale\b|buy this domain/i.test(home.text)) return (homes[lead] = null);
  const root = `https://${home.url.replace(/^https?:\/\//i, "").split("/")[0]}`;
  const links = linksOn(lead, [...home.text.matchAll(/\]\(([^)\s]{1,300})/g)].map((m) => (m[1].startsWith("/") && !m[1].startsWith("//") ? root + m[1] : m[1])));
  return (homes[lead] = { ...home, links, next: (re) => links.find((h) => re.test(pathOf(h))) });
};
const deskMail = (p, lead, own) => (p ? (p.text.toLowerCase().match(/(?<![a-z0-9._%+-])[a-z0-9._+-]{1,40}@[a-z0-9.-]{1,80}\.[a-z]{2,}/g) ?? []) : [])
  .find((e) => e.endsWith(`@${lead}`) && (COMPANY_DESK.test(e.split("@")[0]) || squash(e.split("@")[0]) === own)) ?? null;

const nameSites = siteLeads.filter((h) => ownHandle(squash(h.split(".")[0])) && h.split(".").length <= 3);
if (!email && nameSites.length && owner && owner.confidence !== "low" && Date.now() - runStartedMs < 50000) {
  const people = [owner, ...others.filter((o) => o.kind === "owner" && o.source === owner.source && o.confidence !== "low" && /\b(owner|member|manager|president|proprietor|principal|partner|ceo|governor)\b/i.test(o.title ?? ""))]
    .filter((o) => personShape(o.name) && !sameName(o.name, company) && !(o.flags ?? []).some((f) => PERSON_TRAPS.has(f)))
    .map((o) => ({ name: o.name, mid: fold(o.name).match(/ ([a-z])\.? /)?.[1], w: fold(o.name).replace(/[^a-z -]+/g, " ").split(/\s+/).filter((x) => x.length > 1 && !/^(jr|sr|ii|iii|iv)$/.test(x)) }))
    .filter((o) => o.w.length >= 2)
    // Every word of the recorded name in order, side by side; the page may add a middle initial.
    .map((o) => ({ ...o, re: new RegExp(`(?<![a-z-])${o.w.join(" (?:([a-z])\\.? )?")}(?![a-z-])`, "g") }));
  const saysWho = (p) => {
    if (!p) return null;
    // One line per block, so two names in a list never read as one person's.
    const lines = p.text.replace(/!?\[([^\]]{0,300})\]\([^)]{0,2000}\)/g, "$1").replace(/https?:\/\/\S+/g, " ").split(/\n+/).map((l) => fold(l.replace(/[*_#>]+/g, " ")).replace(/\s+/g, " ").trim());
    return people.find((o) => lines.some((l) => [...l.matchAll(o.re)].some((m) => {
      if (o.mid && m.slice(1).some((x) => x && x !== o.mid)) return false; // David J is not David L
      const before = l.slice(0, m.index), after = l.slice(m.index + m[0].length);
      if (NOT_THEIR_ROLE.test(`${before.slice(-60)} ${after.slice(0, 60)}`)) return false;
      if (ROLE_BEFORE.test(before)) return true;
      const made = before.match(MADE_BY);
      if (made) {
        // "Our kimchi comes from Kim Farms, founded by David Kim" is about Kim Farms.
        const subject = before.slice(0, made.index).split(/[.!?|"“”]/).pop().trim();
        return !subject || squash(subject).includes(fbName) || /^(we|it|this|our (restaurant|shop|store|company|business|cafe))( (was|is|were))?( (first|family|locally|proudly))?$/.test(subject);
      }
      // "David Kim, CEO of Acme" and "David Kim, Owner, Kim's Auto Body" run another business.
      const role = after.match(ROLE_AFTER);
      const whose = role?.[1].match(/^(?:,| of| at| -| \|| –| —)(?: the)? (.+)/)?.[1];
      return !!role && (!whose || squash(whose).startsWith(fbName));
    }))) ?? null;
  };
  try {
    let tie = null;
    for (const lead of people.length ? nameSites.slice(0, 2) : []) {
      const home = await siteHome(lead);
      if (!home) continue;
      const next = home.next;
      const mailOn = (p) => deskMail(p, lead, fbName);
      let who = saysWho(home), found = mailOn(home);
      if (!who) {
        const about = next(/\/[^/]*(about|story|founder)[^/]*\/?$/i);
        const page = about ? await pageBefore70(about) : null;
        who = saysWho(page);
        found ??= mailOn(page);
      }
      if (!who) continue;
      for (const re of [/\/contact[^/]*\/?$/i, /\/[^/]*privacy[^/]*\/?$/i]) {
        const url = found ? null : next(re);
        if (url) found = mailOn(await pageBefore70(url));
      }
      tie = { host: lead, found, who: who.name };
      break;
    }
    step("own-site-owner", tie ? "ok" : "no-match", tie ? `${tie.host} speaks of ${tie.who}, an owner on record, as running it${tie.found ? ", and prints a general email" : "; no general email on it"}` : `${nameSites.slice(0, 2).join(", ")} does not name an owner on record as running it`);
    if (tie?.found) email = { address: tie.found, confidence: "medium", contactType: "business", source: `${tie.host} (the site names ${tie.who}, an owner on record)`, flags: ["company-wide-mailbox", "own-site-search"] };
  } catch (e) {
    step("own-site-owner", "failed", String(e?.message ?? e).slice(0, 160));
  }
}

// ---- A like-named site whose own terms or privacy page names the filed company ----------------
// "This site is run by Smitty Supply Craft Company LLC" (Seattle's license for SMITTY SUPPLY CO gives that
// legal name), "between you and Romaine Empire, Inc., d/b/a Farmer's Fridge" (2026-12-26). A site's legal page
// says who runs it, so the company a current record names for this business proves the site. Only a
// sentence that says so counts: legal pages also name vendors, landlords, partners and past owners.
// A filed name that is only the trade name with "LLC" can exist in another state, so then the page
// must place that company in this state as well.
const filedNames = [...new Map([nameParts?.legal, company, waEntity?.legal, ...legalOnRecord, ...nyLegalHere].map(text).filter((n) => n && legalKey(n)).map((n) => [legalKey(n), n])).values()];
const STATE_NAMES = Object.fromEntries(Object.entries(STATES).filter(([, code]) => /^[A-Z]{2}$/.test(code)).map(([name, code]) => [code, name]));
const legalSites = legalLeads.filter(([h, name]) => {
  const own = squash(words(name).join(""));
  return h.split(".").length <= 3 && own.length >= 5 && squash(h.split(".")[0]).startsWith(own);
});
if (!email && legalSites.length && filedNames.length && Date.now() - runStartedMs < 55000) {
  const COMPANY = "(?:llc|corp|inc|lp|llp|ltd|pllc|company)";
  // One sentence per line, legal endings spelled one way, brackets kept: '("we")' is how a page defines itself.
  const sentences = (t) => fold(t.replace(/!?\[([^\]]{0,300})\]\([^)]{0,2000}\)/g, "$1").replace(/https?:\/\/\S+/g, " "))
    .replace(/&/g, " and ").replace(/©/g, " copyright ").replace(/\b([a-z0-9-]+)\.(com|co|net|org|shop|store|us)\b(?=[\s,)]|\.\s|$)/g, "$1 ")
    .replace(/\bl\.?\s?l\.?\s?c\b\.?|\blimited liability (company|co)\b/g, " llc ").replace(/\b(inc|incorporated)\b\.?/g, " inc ").replace(/\b(corp|corporation)\b\.?/g, " corp ")
    .replace(/\bd\s?[./]?\s?b\s?[./]?\s?a\b\.?|\bdoing business as\b/g, " dba ").replace(/\bd\.\s?c\b\.?/g, " dc ").replace(/\bu\.\s?s\b\.?/g, " us ").replace(/\b(co|ltd|no|st)\./g, "$1 ")
    .split(/[.!?;|\n•]+/).map((l) => ` ${l.replace(/([()])/g, " $1 ").replace(/[^a-z0-9()]+/g, " ").trim()} `);
  // The site itself or the name on its door, never "our booking site", "the platform", "the service": a vendor
  // runs those. And who owns or operates it, not who hosts, maintains or provides it.
  const siteOf = (own) => `(?:(?:this|our|the) (?:${own} )?(?:official )?(?:web ?site|site|online store|online shop)(?: ${own})?|${own})`;
  const RUN = "(?:(?:owned|operated|run|published|controlled)(?: and)? ){1,2}";
  const CONTRACT = "(?:this|these) (?:[a-z()]+ ){0,20}?(?:between|among)";
  const YOU = "(?:\\( )?(?:you|the user|the customer)";
  // What stands before the name: "this site is run by", "this agreement is between you and", "'we' refers to", "(c) 2026".
  const before = (own) => new RegExp(`(?: ${siteOf(own)} (?:is|are) ${RUN}by| ${CONTRACT} ${YOU}(?: [a-z()]+){0,8} and| (?:we|us|our|the company|company)(?: \\))?(?: (?:and|or) (?:we|us|our)){0,3} (?:refers? to|means?)|^(?: all rights reserved)?(?: ${own})?(?: copyright| c| ( )?20\\d\\d){1,6}) $`);
  // What stands after it: "dba <brand>", '("the Site", "we", "us")', "operates this website".
  const after = (own) => new RegExp(`^(?: an? (?:[a-z]+ ){1,3}${COMPANY})?(?: and its(?: [a-z]+){1,4}?)? (?:dba ${own} |\\( (?:[a-z0-9]+ ){0,12}?we (?:[a-z0-9]+ ){0,12}\\) |(?:owns|operates|runs)(?: and (?:owns|operates|runs))? ${siteOf(own)} $)`);
  const DENIED = / (not|never|formerly|previously|former|until|longer|unaffiliated|independently|landlord|sponsor\w*|supplier|vendor|sister|partners?|photos?|design\w*|bought|sold|leased?) /;
  // "HERE" as a state, never Washington, D.C. or Washington County.
  const HERE = STATE_NAMES[state] ?? "";
  const ours = state === "DC" ? "(?:district of columbia|washington dc)" : `${HERE}(?! d ?c | county )`;
  const otherStates = Object.values(STATE_NAMES).filter((n) => n !== HERE).join("|");
  const LAW = / (govern|constru|interpret)[a-z]* /;
  const saysCompany = (p, name) => {
    if (!p) return null;
    // "smitty supply", "smittysupply", "smitty supply co": the words may be run together and a "co" may follow.
    const own = `(?:the )?${words(name).join(" ?")}(?: (?:co|company))?`;
    const lines = sentences(p.text), BEFORE = before(own), AFTER = after(own);
    return filedNames.find((n) => {
      const key = legalKey(n);
      let said = null;
      for (const l of lines) {
        for (let at = l.indexOf(` ${key} `); at >= 0 && said == null; at = l.indexOf(` ${key} `, at + 1)) {
          const pre = `${l.slice(0, at)} `, post = l.slice(at + key.length + 1);
          if (DENIED.test(pre.slice(-90)) || / (on behalf of|with permission|the manufacturer) /.test(post)) continue;
          // After the name, the name must open there: "Big Green Heron LLC" is another company.
          const opens = /(^ | (by|and|of|to|with|is|are|the|from|between|at|how|that|when) )$/.test(pre);
          if (BEFORE.test(pre) || (opens && AFTER.test(post)) || (new RegExp(` ${CONTRACT} $`).test(pre) && new RegExp(`^(?: \\([^)]*\\))? and ${YOU} `).test(post))) said = post;
        }
        if (said != null) break;
      }
      if (said == null) return false;
      // "a Washington limited liability company". Delaware says nothing about where a company works.
      const home = new RegExp(`^ an? ((?:[a-z]+ ){1,3})${COMPANY} `).exec(said)?.[1].replace(/ (state )?$/, "");
      const homeState = home && Object.values(STATE_NAMES).concat("washington dc").find((x) => x === home && x !== "delaware");
      if (homeState) return new RegExp(`^${ours}$`).test(homeState);
      // The trade name alone, or with a word any operator adds ("Green Heron Hospitality LLC"), exists elsewhere too.
      const extra = words(n).filter((w) => !words(name).includes(w) && !/^(hospitality|partners?|dining|concepts?|brands?|restaurants?|capital|trading|industries|operations?|operating|catering|associates|collective|development|franchis\w*|usa|america)$/.test(w));
      if (ownName(extra.join(" "))) return true;
      if (!HERE) return false;
      const laws = lines.filter((l) => LAW.test(l));
      if (new RegExp(` (?:${otherStates}) `).test(laws.join(" "))) return false;
      const law = new RegExp(` (?:(?:laws?|courts?) (?:of|in) (?:the )?(?:state of |commonwealth of )?${ours} |${ours} (?:state )?laws? )`);
      const place = town ? new RegExp(` ${fold(town).replace(/[^a-z]+/g, " ").trim()} (?:${HERE}|${state.toLowerCase()}) \\d{5} `) : null;
      return laws.some((l) => law.test(l) && !/ residents? /.test(l)) || lines.some((l) => place?.test(l));
    }) ?? null;
  };
  try {
    let tie = null;
    for (const [lead, name] of legalSites.slice(0, 2)) {
      const home = await siteHome(lead);
      if (!home) continue;
      const own = squash(words(name).join(""));
      let who = saysCompany(home, name), found = deskMail(home, lead, own);
      // The page text leaves out the footer, which is where the terms link stands, so its links are read apart.
      const left = 70000 - (Date.now() - runStartedMs);
      const footer = left < 4000 ? null : await spend("page", `links of ${lead}`, () => bowmark.read.contacts(`https://${lead}/`, { timeoutMs: Math.min(10000, left) })).catch(() => null);
      const links = linksOn(lead, [...home.links, ...(footer?.links ?? []).map((l) => String(l?.url ?? "").split("#")[0])]);
      const legal = links.filter((h) => /\/[^/]*(terms|privacy|legal|polic(y|ies)|imprint)[^/]*\/?$/i.test(pathOf(h)) && !/(refund|return|shipping|cookie|accessib)/i.test(h))
        .sort((a, b) => Number(/privacy/i.test(a)) - Number(/privacy/i.test(b)));
      for (const url of legal.slice(0, 2)) {
        if (who && found) break;
        const page = await pageBefore70(url);
        who ??= saysCompany(page, name);
        found ??= deskMail(page, lead, own);
      }
      if (!who) continue;
      const contact = found ? null : links.find((h) => /\/contact[^/]*\/?$/i.test(pathOf(h)));
      if (contact) found = deskMail(await pageBefore70(contact), lead, own);
      tie = { host: lead, found, who };
      break;
    }
    step("own-site-company", tie ? "ok" : "no-match", tie ? `${tie.host} says it is run by ${tie.who}, the company on record${tie.found ? ", and prints a general email" : "; no general email on it"}` : `${legalSites.slice(0, 2).map(([h]) => h).join(", ")} does not say the company on record runs it`);
    if (tie?.found) email = { address: tie.found, confidence: "medium", contactType: "business", source: `${tie.host} (its own pages name ${tie.who}, the company on record)`, flags: ["company-wide-mailbox", "own-site-search"] };
  } catch (e) {
    step("own-site-company", "failed", String(e?.message ?? e).slice(0, 160));
  }
}

// ---- phone revalidation: what the number itself, and where it came from, say ------------------
// Offline checks only (no lookup is made, nothing is spent). A carrier line-type, an "is it still in
// service" ping and a recycled-number check need a paid lookup this recipe does not make, so those
// fields say "not-checked" instead of guessing. What it CAN say: a number that cannot ring a shop
// (reserved or fictional 555-01xx, an N11 exchange, a premium 900 line), a toll-free line (an
// answering service, shared by a chain), and whether the business itself published the number
// (a city license, permit or inspection record) or only a map listing or a registry filer did.
const reviewPhone = (p) => {
  const d = phoneDigits(p.number);
  const area = d.slice(0, 3), exch = d.slice(3, 6);
  const reserved = exch === "555" && /^01\d\d$/.test(d.slice(6)) ? "fictional-555-01xx" : /^[2-9]11$/.test(exch) ? "n11-exchange" : area === "900" || area === "976" ? "premium-rate" : null;
  const tollFree = /^8(00|33|44|55|66|77|88)$/.test(area);
  const published = /permit|license|licence|inspection|application/i.test(p.source ?? "") && !/Map listing/i.test(p.source ?? "") && p.contactType === "business";
  const flags = new Set(p.flags ?? []);
  if (reserved) flags.add(`unreachable-${reserved}`);
  if (tollFree) flags.add("toll-free");
  const out = {
    ...p,
    flags: [...flags],
    revalidation: {
      lineType: reserved ? "not-a-working-line" : tollFree ? "toll-free" : "landline-or-mobile-unknown",
      publishedByBusiness: published,
      activity: "not-checked",
      reassignment: "not-checked",
      checkedOffline: true,
    },
  };
  if ((reserved || tollFree) && out.confidence !== "low") out.confidence = "low";
  return out;
};
// ---- the listing under another food word: only when nothing closer gave a usable phone ----------
if (foodListing) {
  const p = { number: phoneDigits(foodListing.phone), contactType: "business", source: `Map listing "${foodListing.name}" at ${foodListing.address}`, flags: ["listing-other-food-word"] };
  if (!phone || phone.confidence === "low") {
    if (phone) others.push({ kind: "phone", ...phone });
    phone = { ...p, confidence: sharedLines.has(p.number) ? "low" : "medium" };
  } else if (phoneDigits(phone.number) !== p.number) others.push({ kind: "phone", ...p, confidence: "low" });
}
if (phone) {
  const reviewed = reviewPhone(phone);
  if (reviewed.revalidation.lineType === "not-a-working-line") {
    others.push({ kind: "phone", ...reviewed });
    step("phone-revalidation", "refused", `the phone ${phoneDigits(phone.number)} cannot be a working business line (${reviewed.flags.filter((f) => f.startsWith("unreachable-")).join(", ")}); not returned as the phone`);
    phone = null;
  } else {
    phone = reviewed;
    step("phone-revalidation", "ok", `line type ${reviewed.revalidation.lineType}; ${reviewed.revalidation.publishedByBusiness ? "published by the business to a city record" : "not from a city record the business filed"}; activity and reassignment need a paid lookup (not made)`);
  }
}

// ---- manual next step: when no personal contact was found, say what a person can do offline -------
// Built only from what this run already read (no lookup, nothing spent). It never claims a personal
// contact: the business main line is a business number, a named role is a role seen in a record (not
// a person who answered), and the opening stage says how far along the business looks.
let manualNextStep = null;
if (!owner || !phone || !email) {
  const mainLine = [phone, ...others.filter((o) => o.kind === "phone")].find((p) => p && p.contactType === "business" && !(p.flags ?? []).some((f) => /^unreachable-|shared-phone/.test(f)));
  const signals = others.filter((o) => o.kind === "opening-signal");
  const traceHas = (re) => trace.some((t) => re.test(`${t.status} ${t.why ?? ""}`));
  const openingStage = (phone?.flags ?? []).includes("pre-opening") || traceHas(/pre-opening|not yet inspected/i) ? "application-or-pre-opening"
    : traceHas(/not-yet-issued/) ? "license-not-issued-yet"
    : signals.length ? "opening-under-way-per-permit-or-application"
    : "no-opening-evidence";
  const namedRoles = others.filter((o) => (o.kind === "person" || o.kind === "owner") && o.name && o.title).slice(0, 5).map((o) => ({ title: o.title, name: o.name, source: o.source }));
  const steps = [];
  if (mainLine) steps.push(`Call the business main line ${mainLine.number} (a business number, not a person) and ask for the owner or manager by role.`);
  if (address) steps.push(`Visit or mail ${address}; the address is the one the record gave.`);
  if (openingStage === "license-not-issued-yet") steps.push("Check the city license list again in 2 to 4 weeks; new openings lag the feed.");
  if (openingStage === "application-or-pre-opening") steps.push("The business has applied but not been inspected yet; try again after opening.");
  if (!steps.length) steps.push("No offline contact route was found; nothing was guessed.");
  manualNextStep = { businessMainLine: mainLine ? { number: mainLine.number, source: mainLine.source } : null, address: address || null, openingStage, namedRoles, steps, personalContactClaimed: false };
  step("manual-next-step", "ok", `${mainLine ? "main line" : "no main line"}; stage ${openingStage}; ${namedRoles.length} role(s) named; no personal contact claimed`);
}

const budget = {
  capUsd,
  plannedUsd: Math.round(ledger.plannedUsd * 1e4) / 1e4,
  calls: ledger.calls.length,
  stopReason: ledger.stopReason ?? (owner && phone ? "answered: owner and phone found" : "all routes for this place tried"),
  ledger: ledger.calls,
};
return { company, address, state, owner, phone, email, entityEdges, others, trace, budget, ...(franchiseGraph ? { franchiseGraph } : {}), ...(manualNextStep ? { manualNextStep } : {}) };
