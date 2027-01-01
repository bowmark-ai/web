// Recipe: find-new-openings
//
// Which restaurants, bars and food shops are opening near a point? Read from public records:
//   Chicago            new business licenses and pre-opening inspections (data.cityofchicago.org),
//                      with the owners on the license account
//   rest of Illinois   new liquor licenses (Illinois Liquor Control Commission), with owners and the
//                      licensee's phone
//   New York City      pre-permit health inspections (with the permit phone) and pending liquor
//                      applications (NY State Liquor Authority), with the applicants
//   Florida            kitchen plan reviews (usually before opening, with phone and email) and new
//                      restaurant licenses (with the licensee), statewide (Department of Business and
//                      Professional Regulation)
//   Texas              new sales tax permits for food businesses, statewide, with the opening date
//                      on file and the owner of a sole proprietorship (Comptroller of Public Accounts)
//   United Kingdom     restaurants, pubs and takeaways new on the official food hygiene register
//                      (Food Standards Agency): not yet inspected (no date) or just first rated
//   Calgary            first-time food and drink business licences (data.calgary.ca)
//   Toronto            new food business licences, with the business phone and who holds the
//                      licence, a person or a company (open.toronto.ca)
//   Victoria, AU       new and transferred liquor licences, with the licensee, as of the end of each
//                      month (vic.gov.au)
//   New South Wales    new liquor licences with their licensee, and council applications to build or
//                      fit out a cafe, restaurant or bar (nsw.gov.au)
//   Zapopan, Mexico    new licences for prepared food and drink, with the holder, the address and the
//                      approved sign (zapopan.gob.mx). They state no business name, and each month
//                      is published two to six weeks after it ends
//
// Anywhere else (Mexico City, say) no public record is read: the places are those Google Maps shows
// within 10 km whose FIRST Google review is inside the window, with the listing's phone.
//
// With `maps: true` those Google Maps places are listed beside the public records too (not
// chains, and inside the city of Chicago only places with several reviews, all of them recent).
//
// With `find: "pest-citations"` it lists instead the open places inspectors cited for rats, mice,
// roaches or flies (Chicago and New York City only).
//
// Input (the `input` global): `near` (an address) or `lat` + `lon`; optional `find` ("openings",
// the default, or "pest-citations"), `radiusMiles` (default 5, at most 100), `since` and `until` ("YYYY-MM-DD", default the last 30 days), `limit` (default
// 100, at most 500), `includeChains` (default false), `maps` (default false).
//
// Outside the US, `contactsInput` is for reference: find-local-business-contacts reads US numbers.
//
// Output: `places` (newest first), each { name, address, city, region, postalCode, event, date,
// distanceMiles, owner, ownerTitle, phone, email (Florida only), licensee (Australia, Toronto, Zapopan), source,
// contactsInput } (a planned NSW place or a Zapopan licence has no name and no contactsInput) where `contactsInput` goes
// straight into find-local-business-contacts or business-profile `rows`; `total`, `areas` (one row
// per source with its status), `chainsLeftOut` and `warnings`.

const text = (v) => (typeof v === "string" ? v.trim() : "");
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const iso = (t) => new Date(t).toISOString().slice(0, 10);
const day = (key, fallback) => {
  const v = text(input[key]);
  if (!v) return fallback;
  if (!DAY.test(v) || Number.isNaN(Date.parse(v))) throw new Error(`input.${key} is "${v}"; it takes "YYYY-MM-DD".`);
  return v;
};
const number = (key, fallback, min, max) => {
  if (input[key] === undefined || input[key] === null || input[key] === "") return fallback;
  const n = Number(input[key]);
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`input.${key} is ${JSON.stringify(input[key])}; it takes a number from ${min} to ${max}.`);
  return n;
};
const radiusMiles = number("radiusMiles", 5, 0.1, 100);
const limit = Math.floor(number("limit", 100, 1, 500));
const until = day("until", iso(Date.now()));
const since = day("since", iso(Date.parse(until) - 30 * 864e5));
if (since > until) throw new Error(`input.since (${since}) is after input.until (${until}).`);
const warnings = [], areas = [];
const includeChains = input.includeChains === true;
const find = text(input.find) || "openings";
if (find !== "openings" && find !== "pest-citations") throw new Error(`input.find is "${find}"; it takes "openings" or "pest-citations".`);
const maps = find === "openings" && input.maps === true;
let lat = number("lat", null, -90, 90), lon = number("lon", null, -180, 180);
if (lat === null || lon === null) {
  const near = text(input.near);
  if (!near) throw new Error('Say where: { "near": "7551 W 99th St, Bridgeview, IL" } or { "lat": 41.71, "lon": -87.81 }.');
  const ukPostcode = /\b([A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2})\s*(,\s*(uk|united kingdom|england|scotland|wales))?$/i.exec(near)?.[1];
  const abroad = !!ukPostcode || /,\s*(uk|united kingdom|england|scotland|wales|northern ireland|canada|australia|m[eé]xico)\s*$|,\s*(AB|ON)(\s+[A-Z]\d[A-Z]\s*\d[A-Z]\d)?\s*$|,\s*(VIC|NSW)(\s+\d{4})?\s*$/i.test(near);
  let hit = null;
  if (ukPostcode) hit = await bowmark.providers.postcodes_io.lookup(ukPostcode).catch(() => null);
  if (!hit && !abroad) hit = await bowmark.providers.census.geocodeAddress(near);
  if (!hit && !abroad) {
    // The geocoder lacks some blocks: the ZIP's center, or the town's, is close enough to search around.
    const zip = /\b(\d{5})(-\d{4})?\s*$/.exec(near)?.[1];
    const town = /([^,]+),\s*([A-Za-z]{2})\b[^,]*$/.exec(near);
    const path = zip ? zip : town && `${town[2].toLowerCase()}/${encodeURIComponent(town[1].trim().toLowerCase())}`;
    const page = path ? await bowmark.read.page(`https://api.zippopotam.us/us/${path}`).catch(() => null) : null;
    const body = page && (page.json ?? JSON.parse(String(page.content ?? "").replace(/^```\w*\n?|```[\s\S]*$/g, "").trim() || "null"));
    const at = body?.places?.[0];
    if (at) {
      hit = { latitude: Number(at.latitude), longitude: Number(at.longitude) };
      warnings.push(`The address "${near}" was not found, so the search is around the center of ${zip ? `ZIP ${zip}` : town[1].trim()}.`);
    }
  }
  if (!hit) {
    // Outside the US the map's own search finds the place.
    const [at] = await bowmark.providers.openstreetmap.searchPlaces({ query: near, limit: 1 }).catch(() => []);
    if (at) hit = { latitude: at.lat, longitude: at.lon };
  }
  if (!hit) throw new Error(`No place was found for "${near}". Give "street, city, ST ZIP", or lat and lon.`);
  lat = hit.latitude;
  lon = hit.longitude;
}
const miles = (a, b) => {
  const r = Math.PI / 180, x = Math.sin(((a - lat) * r) / 2), y = Math.sin(((b - lon) * r) / 2);
  return 7918 * Math.asin(Math.sqrt(x * x + Math.cos(lat * r) * Math.cos(a * r) * y * y));
};
const inChicago = miles(41.84, -87.68) <= radiusMiles + 14;
const nearIllinois = lat > 36.9 && lat < 42.6 && lon > -91.6 && lon < -87.4;
const inNyc = miles(40.71, -73.95) <= radiusMiles + 15;
const nearFlorida = lat > 24.3 && lat < 31.1 && lon > -87.7 && lon < -79.9;
const nearTexas = lat > 25.8 && lat < 36.6 && lon > -106.7 && lon < -93.5;
const nearUk = lat > 49.8 && lat < 60.9 && lon > -8.7 && lon < 1.8;
const inCalgary = miles(51.05, -114.07) <= radiusMiles + 15;
const inToronto = miles(43.7, -79.39) <= radiusMiles + 15;
// The two states meet on the Murray, so a point near the river asks both registers.
const nearVictoria = lat > -39.2 && lat < -33.9 && lon > 140.9 && lon < 150.1;
const nearNsw = lat > -37.6 && lat < -28.1 && lon > 140.9 && lon < 153.7;
const inZapopan = miles(20.7, -103.42) <= radiusMiles + 12;
const noRecords = !(inChicago || nearIllinois || inNyc || nearFlorida || nearTexas || nearUk || inCalgary || inToronto || nearVictoria || nearNsw);
const meters = Math.round(radiusMiles * 1609.34);

const jsonBody = (page) => page?.json ?? JSON.parse(String(page?.content ?? "").replace(/^```\w*\n?|```[\s\S]*$/g, "").trim() || "null");
const read = async (url) => jsonBody(await bowmark.read.page(url, { maxChars: 3000000 }));
const title = (s) => text(s).replace(/\s+/g, " ").toLowerCase().replace(/(^|[\s('&/-])([a-z])/g, (_, a, b) => a + b.toUpperCase()).replace(/'(S|T)\b/g, (_, a) => `'${a.toLowerCase()}`).replace(/\b(Llc|Inc|Bbq|Ii|Iii)\b/g, (x) => x.toUpperCase());
const person = (n) => !!text(n) && !/\b(llc|inc|corp|corporation|company|co|ltd|lp|llp|lllp|trust|holdings|group|entity|enterprises?|management|hospitality|minor|owners|unknown|trus|investors?|investments?|fund|attached)\b|\d/i.test(n) && text(n).split(/\s+/).length >= 2;
// Brands no independent would trade under, matched at the start of the name.
const CHAIN = /^(liquorland|bws|dan murphy'?s|first choice liquor|vintage cellars|woolworths|coles|hungry jack'?s|red rooster|guzman y gomez|grill'?d|betty'?s burgers|nando'?s|boost juice|greggs|costa coffee|pret a manger|tesco|sainsbury'?s|caff[eè] nero|german doner kebab|mcdonald'?s|starbucks|oxxo|c[ií]rculo k|dunkin'?|chipotle|wingstop|popeyes|domino'?s|pizza hut|kfc|taco bell|burger king|chick-fil-a|jimmy john'?s|jersey mike'?s|potbelly|panera|sweetgreen|culver'?s|portillo'?s|walgreens|cvs|7-?eleven|dollar (general|tree)|sam'?s club|applebee'?s|olive garden|buffalo wild wings|hooters|sonic drive|little caesars|firehouse subs|seven brew|7 brew|tim hortons|jack in the box|subway|whataburger|raising cane'?s|dairy queen|five guys|panda express|in-n-out|zaxby'?s|smoothie king|papa john'?s|marco'?s pizza)\b/i;
// Brands that are also everyday words or names count only when they are the whole name.
const BRAND_ONLY = /^(costa|pret|co-?op|asda|lidl|subway|wendy'?s|chili'?s|shell|bp|mobil|marathon|speedway|circle k|casey'?s( general store)?|jewel([- ]osco)?|target|walmart|costco|aldi|hampton inn|hilton|hyatt|marriott|holiday inn)( (gas|gas station|food ?mart|mart|store|supercenter|sandwiches))?( ?#? ?\d+)?$/i;
const COMPANY = /\b(pty|ltd|limited|proprietary|club|inc|incorporated|association|society|trust|holdings|group|company|corporation|rsl|league|co-?operative|council|university|school|church|foundation)\b/i;
const found = [];
const add = (row) => found.push(row);
const CAP = 20000;
const capped = (what) => warnings.push(`More than ${CAP} ${what}; the rest were not read. Ask a shorter span or a smaller radius.`);
// Runs `run` over the list, `width` at a time, keeping the list's order.
const each = async (list, width, run) => {
  const out = new Array(list.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(width, list.length) }, async () => {
    while (next < list.length) {
      const i = next++;
      out[i] = await run(list[i]);
    }
  }));
  return out;
};
const source = async (name, run) => {
  const before = found.length;
  try {
    await run();
    areas.push({ source: name, status: "ok", found: found.length - before });
  } catch (e) {
    areas.push({ source: name, status: "failed", error: String(e?.message ?? e).slice(0, 200) });
    warnings.push(`${name} could not be read, so places only it lists are missing: ${String(e?.message ?? e).slice(0, 160)}`);
  }
};

// Started now so it runs beside the record reads: it takes about half a minute.
const askMaps = () => bowmark.providers.google_maps.findRecentlyOpened({ lat, lng: lon, radiusKm: Math.min(10, radiusMiles * 1.609344), since });
const mapsAsked = maps ? askMaps() : null;
mapsAsked?.catch(() => {});

// ---- Chicago ------------------------------------------------------------------------
const C = (args) => bowmark.providers.data_cityofchicago.queryDataset(args).then((r) => r.rows);
// Every row of a query, a page at a time.
const allRows = async (args, what) => {
  const rows = [];
  for (;;) {
    const page = await C({ ...args, limit: 5000, offset: rows.length });
    rows.push(...page);
    if (page.length < 5000) return rows;
    if (rows.length >= CAP) {
      capped(what);
      return rows;
    }
  }
};
// An `in(...)` lookup, in chunks that fit in one request.
const lookup = async (values, run) => {
  const chunks = [];
  for (let i = 0; i < values.length; i += 300) chunks.push(values.slice(i, i + 300));
  return (await each(chunks, 4, (chunk) => run(chunk))).flat();
};
const quoted = (accounts) => accounts.map((a) => `'${a}'`).join(",");
const licenseNumbers = (rows) => [...new Set(rows.map((r) => r.license_).filter((n) => /^[1-9]\d*$/.test(n ?? "")))];
const accountsByLicense = async (numbers) => new Map((await lookup(numbers, (chunk) => allRows({ datasetId: "r5kz-chrr", select: "license_number, account_number", where: `license_number in(${chunk.join(",")})`, order: ":id" }, "license records"))).map((l) => [String(l.license_number), l.account_number]));
const street = (account, address) => `${account}|${text(address).split(/\s+/).slice(0, 3).join(" ")}`;
// Accounts that held a license at the same address months before: a renewal, not an opening.
const heldBefore = async (accounts) => new Set((await lookup(accounts, (chunk) => allRows({ datasetId: "r5kz-chrr", select: "account_number, address", where: `account_number in(${quoted(chunk)}) AND date_issued < '${iso(Date.parse(since) - 120 * 864e5)}'`, order: ":id" }, "earlier licenses"))).map((r) => street(r.account_number, r.address)));
const circle = `within_circle(location, ${lat.toFixed(5)}, ${lon.toFixed(5)}, ${meters})`;
const chicagoAt = (r) => ({ address: text(r.address).replace(/\s+/g, " "), city: "Chicago", region: "IL", postalCode: text(r.zip_code ?? r.zip).slice(0, 5), distanceMiles: r.latitude ? Math.round(miles(Number(r.latitude), Number(r.longitude)) * 10) / 10 : null });
const FOOD_LICENSES = ["Retail Food Establishment", "Consumption on Premises - Incidental Activity", "Tavern", "Caterer's Liquor License", "Shared Kitchen User (Long Term)", "Wholesale Food Establishment"];
const RANK = ["SOLE PROPRIETOR", "OWNER", "MANAGING MEMBER", "MEMBER", "PRESIDENT", "CEO", "SHAREHOLDER", "MANAGER", "PARTNER", "SECRETARY"];
const rank = (t) => { const i = RANK.findIndex((x) => text(t).toUpperCase().includes(x)); return i < 0 ? 99 : i; };
const ownerOf = (people, account) => people.filter((p) => p.account_number === account)
  .map((p) => ({ name: [p.owner_first_name, p.owner_middle_initial, p.owner_last_name].filter(Boolean).join(" "), title: p.owner_title ?? "" }))
  .filter((p) => person(p.name)).sort((a, b) => rank(a.title) - rank(b.title))[0];
const PESTS = /\b(mouse|mice|rats?|rodents?|roach(es)?|cockroach(es)?|flies)\b/i;

if (find === "pest-citations" && inChicago) {
  await source("chicago-pest-citations", async () => {
    const rows = await allRows({ datasetId: "4ijn-s7e5", select: "license_, dba_name, aka_name, address, zip, facility_type, inspection_date, results, violations, latitude, longitude", where: `inspection_date between '${since}' AND '${until}T23:59:59' AND upper(violations) like '%38. INSECTS, RODENTS%' AND ${circle}`, order: "inspection_date DESC, :id" }, "Chicago pest inspections");
    // One inspection can carry several pest notes, each its own "38." entry.
    const notes = (r) => String(r.violations ?? "").split("|").filter((v) => /^\s*38\./.test(v)).map((v) => v.split(/Comments:/i)[1]?.trim() ?? "").filter((v) => PESTS.test(v));
    const cited = rows.filter((r) => notes(r).length);
    const account = await accountsByLicense(licenseNumbers(cited));
    for (const r of cited) {
      add({ name: title(r.aka_name || r.dba_name), ...chicagoAt(r), event: `Cited for pests (${text(r.results).toLowerCase()}): ${notes(r).join(" ").slice(0, 200)}`, date: text(r.inspection_date).slice(0, 10), owner: null, ownerTitle: null, account: account.get(String(r.license_)), phone: null, source: "City of Chicago food inspections" });
    }
  });
}
if (find === "openings" && inChicago) {
  await source("chicago-licenses", async () => {
    const rows = await allRows({ datasetId: "r5kz-chrr", select: "account_number, legal_name, doing_business_as_name, address, zip_code, license_description, date_issued, site_number, latitude, longitude", where: `application_type in('ISSUE','C_LOC') AND date_issued between '${since}' AND '${until}T23:59:59' AND license_description in(${FOOD_LICENSES.map((d) => `'${d.replace(/'/g, "''")}'`).join(",")}) AND ${circle}`, order: "date_issued DESC, :id" }, "new Chicago licenses");
    const had = await heldBefore([...new Set(rows.map((r) => r.account_number).filter(Boolean))]);
    for (const r of rows) {
      if (had.has(street(r.account_number, r.address))) continue;
      add({ name: title(r.doing_business_as_name || r.legal_name), ...chicagoAt(r), event: `New license: ${r.license_description}`, date: text(r.date_issued).slice(0, 10), owner: null, ownerTitle: null, account: r.account_number, phone: null, chain: Number(r.site_number) >= 4, source: "City of Chicago business licenses" });
    }
  });
  await source("chicago-inspections", async () => {
    const rows = await allRows({ datasetId: "4ijn-s7e5", select: "license_, dba_name, aka_name, address, zip, facility_type, inspection_date, inspection_type, results, latitude, longitude", where: `inspection_type in('License','License Re-Inspection') AND inspection_date between '${since}' AND '${until}T23:59:59' AND ${circle}`, order: "inspection_date DESC, :id" }, "Chicago license inspections");
    const food = rows.filter((r) => {
      // A new place's inspection often has no facility type yet; only a named other kind drops it.
      const kind = text(r.facility_type);
      if (kind && (!/restaurant|bakery|grocery|liquor|bar|tavern|coffee|catering|kitchen|food|deli|wholesale/i.test(kind) || /mobile/i.test(kind))) return false;
      return !/school|daycare|day care|child|hospital|nursing|long term care/i.test(`${kind} ${r.dba_name}`);
    });
    // A place with routine inspections from months before is already open (a license renewal).
    const numbers = licenseNumbers(food);
    const open = new Set((await lookup(numbers, (chunk) => allRows({ datasetId: "4ijn-s7e5", select: "license_", where: `license_ in(${chunk.join(",")}) AND inspection_type like 'Canvass%' AND inspection_date < '${iso(Date.parse(since) - 120 * 864e5)}'`, group: "license_", order: "license_" }, "earlier inspections"))).map((r) => String(r.license_)));
    const account = await accountsByLicense(numbers);
    const had = await heldBefore([...new Set(account.values())]);
    for (const r of food) {
      const owns = account.get(String(r.license_));
      if (open.has(String(r.license_)) || had.has(street(owns, r.address))) continue;
      add({ name: title(r.aka_name || r.dba_name), ...chicagoAt(r), event: `Pre-opening inspection: ${text(r.results).toLowerCase()}`, date: text(r.inspection_date).slice(0, 10), owner: null, ownerTitle: null, account: owns, phone: null, source: "City of Chicago food inspections" });
    }
  });
}

// Licenses carry no coordinates. Their ZIP areas' centers come from one Census map query.
const zipCenters = async (zips) => {
  const centers = new Map();
  const codes = [...new Set(zips.filter((z) => /^\d{5}$/.test(z ?? "")))];
  for (let i = 0; i < codes.length; i += 200) {
    const body = await read(`https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/PUMA_TAD_TAZ_UGA_ZCTA/MapServer/1/query?${new URLSearchParams({ where: `ZCTA5 IN (${quoted(codes.slice(i, i + 200))})`, outFields: "ZCTA5,INTPTLAT,INTPTLON", returnGeometry: "false", f: "json" })}`);
    if (!Array.isArray(body?.features)) throw new Error(body?.error?.message ?? "ZIP areas could not be read");
    for (const { attributes: z } of body.features) centers.set(z.ZCTA5, miles(Number(z.INTPTLAT), Number(z.INTPTLON)));
  }
  return centers;
};

// ---- Florida: plan reviews and new restaurant licenses -------------------------------
if (find === "openings" && nearFlorida) {
  const florida = [
    ["florida-plan-reviews", "planReviews", "Kitchen plans filed", "Florida DBPR plan reviews"],
    ["florida-new-licenses", "newRestaurants", "New restaurant license", "Florida DBPR new restaurant licenses"],
  ];
  for (const [area, fn, event, from] of florida) {
    await source(area, async () => {
      const rows = [];
      let after;
      do {
        const page = await bowmark.providers.myfloridalicense_com[fn]({ since, until, limit: 1000, ...(after ? { after } : {}) });
        rows.push(...page);
        after = page.coverage?.nextCursor;
      } while (after && rows.length < CAP);
      if (after) capped(from);
      const centers = await zipCenters(rows.map((r) => r.zip));
      let unplaced = 0;
      for (const r of rows) {
        const d = centers.get(r.zip);
        if (d === undefined) { unplaced++; continue; }
        if (d > radiusMiles) continue;
        const owner = person(r.legalName) && r.legalName.toLowerCase() !== r.name.toLowerCase() ? title(r.legalName) : null;
        add({ name: title(r.name), address: title(r.address), city: title(r.city), region: "FL", postalCode: r.zip, distanceMiles: Math.round(d * 10) / 10, event: r.status ? `${event}: ${r.status}` : event, date: r.date, owner, ownerTitle: owner ? "Licensee" : null, phone: r.contactPhone ?? r.phone, email: r.contactEmail ?? r.email, source: from });
      }
      if (unplaced) warnings.push(`${unplaced} rows from ${from} have no ZIP area on the Census map and are left out.`);
    });
  }
}

// ---- Texas: new sales tax permits, which state the date of the first sale ----------------
if (find === "openings" && nearTexas) {
  await source("texas-sales-tax-permits", async () => {
    // Only the ZIP areas around the point are asked for, so a long window keeps its newest permits.
    const zipArea = async (distance) => {
      const body = await read(`https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/PUMA_TAD_TAZ_UGA_ZCTA/MapServer/1/query?${new URLSearchParams({ geometry: `${lon},${lat}`, geometryType: "esriGeometryPoint", inSR: "4326", spatialRel: "esriSpatialRelIntersects", ...(distance ? { distance: String(distance), units: "esriSRUnit_StatuteMile" } : {}), outFields: "ZCTA5,INTPTLAT,INTPTLON", returnGeometry: "false", f: "json" })}`);
      if (!Array.isArray(body?.features)) throw new Error(body?.error?.message ?? "ZIP areas could not be read");
      return body.features.map(({ attributes: z }) => [z.ZCTA5, miles(Number(z.INTPTLAT), Number(z.INTPTLON))]);
    };
    // The ZIP the point is in counts even when its center is farther than the radius.
    const [own, around] = await Promise.all([zipArea(0), zipArea(radiusMiles)]);
    const centers = new Map([...around.filter(([, d]) => d <= radiusMiles), ...own]);
    if (!centers.size) return;
    const within = (column) => `${column} between '${since}T00:00:00' AND '${until}T23:59:59'`;
    // Restaurants, bars, caterers and food trucks (not contract cafeterias), food and drink shops
    // (not vending operators), retail bakeries.
    const kinds = "((outlet_naics_code between 722000 and 722999 AND outlet_naics_code != 722310) OR (outlet_naics_code between 445000 and 445999 AND outlet_naics_code != 445132) OR outlet_naics_code = 311811)";
    const where = `outlet_zip_code in(${quoted([...centers.keys()])}) AND ${kinds} AND (${within("outlet_permit_issue_date")} OR ${within("outlet_first_sales_date")}) AND outlet_permit_issue_date <= '${until}T23:59:59'`;
    const rows = [];
    for (;;) {
      const page = await read(`https://data.texas.gov/resource/jrea-zgmq.json?${new URLSearchParams({ $select: "taxpayer_name, taxpayer_organization_type, outlet_number, outlet_name, outlet_address, outlet_city, outlet_zip_code, outlet_permit_issue_date, outlet_first_sales_date", $where: where, $order: "outlet_permit_issue_date DESC, taxpayer_number, outlet_number", $limit: "1000", $offset: String(rows.length) })}`);
      if (!Array.isArray(page)) throw new Error("source did not return rows");
      rows.push(...page);
      if (page.length < 1000) break;
      if (rows.length >= CAP) {
        capped("Texas sales tax permits");
        break;
      }
    }
    const today = iso(Date.now());
    for (const r of rows) {
      const name = r.outlet_name || r.taxpayer_name;
      if (!r.outlet_address || /\bvending\b/i.test(name)) continue;
      // IS is a sole owner and PI a couple or partnership of people: the taxpayer is the owner.
      const owner = ["IS", "PI"].includes(r.taxpayer_organization_type) && person(r.taxpayer_name) ? title(r.taxpayer_name) : null;
      const first = text(r.outlet_first_sales_date).slice(0, 10);
      const opens = first ? `, ${first > today ? "opening" : "opened"} ${first}` : "";
      const d = centers.get(r.outlet_zip_code);
      add({ name: title(name), address: title(r.outlet_address), city: title(r.outlet_city), region: "TX", postalCode: r.outlet_zip_code, distanceMiles: Math.round(d * 10) / 10, event: `New sales tax permit${opens}`, date: text(r.outlet_permit_issue_date).slice(0, 10) || first, owner, ownerTitle: owner ? "Sole owner" : null, phone: null, chain: Number(r.outlet_number) > 20 || /#\s?\d{3,}/.test(name), source: "Texas Comptroller sales tax permits" });
    }
  });
}

// ---- United Kingdom: the food hygiene register ----------------------------------------
if (find === "openings" && nearUk) {
  await source("uk-food-hygiene-register", async () => {
    if (radiusMiles > 15) warnings.push("The UK register is searched at most 15 miles around the point.");
    const rows = [];
    let after, answer;
    do {
      answer = await bowmark.providers.ratings_food_gov_uk.newFoodBusinesses({ latitude: lat, longitude: lon, radiusMiles: Math.min(radiusMiles, 15), ratedSince: since, limit: 1000, ...(after ? { after } : {}) });
      rows.push(...answer.places);
      after = answer.coverage.nextCursor;
    } while (after && rows.length < 3000);
    if (after) warnings.push("More than 3000 UK places matched; only the newest registrations were read. Ask a smaller radius.");
    warnings.push(...answer.warnings);
    if (!answer.councils.length) warnings.push("The UK food hygiene register lists no council here.");
    else warnings.push("The UK register states no date for a place not yet inspected, so `since` does not bound those; they are listed newest registration first.");
    for (const r of rows) {
      if (r.ratingDate && r.ratingDate > until) continue;
      const lines = r.address.replace(/\s+/g, " ").split(", ");
      const town = lines.length > 1 ? lines.pop() : r.council;
      add({ name: r.name, address: lines.join(", "), city: town, region: "UK", postalCode: r.postcode, distanceMiles: r.distanceMiles, event: r.awaitingInspection ? "Registered with the council, not yet inspected" : `First hygiene rating: ${r.rating}`, date: r.ratingDate, owner: null, ownerTitle: null, phone: null, source: "Food Standards Agency hygiene register" });
    }
  });
}

// The registers stop at their state lines, and the ACT has none of its own here.
if (find === "openings" && (nearNsw || nearVictoria)) {
  const beyond = [
    miles(-35.3, 149.13) <= radiusMiles + 12 && "the ACT",
    lon < 153.7 && lat + radiusMiles / 69 > -28.9 && lon > 141 && "Queensland",
    lon - radiusMiles / 55 < 141 && "South Australia",
  ].filter(Boolean);
  if (beyond.length) warnings.push(`This circle reaches ${beyond.join(" and ")}, which is not read, so places there are not listed.`);
}

// ---- Victoria: new and transferred liquor licences ---------------------------------------
if (find === "openings" && nearVictoria) {
  await source("victoria-liquor-licences", async () => {
    const rows = [];
    let after, answer;
    do {
      answer = await bowmark.providers.vic_gov_au.newLiquorLicences({ latitude: lat, longitude: lon, radiusMiles, since, until, limit: 1000, ...(after ? { after } : {}) });
      rows.push(...answer.places);
      after = answer.coverage.nextCursor;
    } while (after && rows.length < CAP);
    // A comparison across several months cannot say which month a change happened in.
    const wide = !!answer.asOf && Date.parse(answer.asOf) - Date.parse(answer.comparedWith) > 45 * 864e5;
    if (answer.asOf && answer.latestFile < until) warnings.push(`Victoria's latest monthly licence list is dated ${answer.latestFile}, so licences granted after it are not listed yet.`);
    if (wide) warnings.push(`Victorian changes are those between the lists of ${answer.comparedWith} and ${answer.asOf}; the lists give no day, so those places are undated.`);
    if (answer.asOf && answer.comparedWith > since) warnings.push(`No Victorian list is dated before ${since}, so changes are counted only from ${answer.comparedWith}.`);
    if (!answer.asOf) warnings.push(`Victoria publishes licences monthly and no file is dated between ${since} and ${until}${answer.latestFile ? ` (the latest is ${answer.latestFile})` : ""}, so no Victorian place is listed. Ask an earlier since.`);
    for (const r of rows) {
      const kind = r.category.replace(/\s+(licence|permit)$/i, "");
      // Victoria writes a person surname first.
      const [last, ...given] = title(r.licensee).split(" ");
      const owner = person(r.licensee) && !COMPANY.test(r.licensee) ? [...given, last].join(" ") : null;
      const unnamed = /^(to be (advised|confirmed)|tba|tbc)$/i.test(text(r.name));
      add({ name: unnamed ? "Name to be advised" : title(r.name || r.licensee), planned: unnamed, address: title(r.address), city: title(r.suburb), region: "VIC", postalCode: r.postcode, distanceMiles: r.distanceMiles, event: `${r.change === "new" ? "New liquor licence" : "Liquor licence moved to a new licensee"} (${kind})${wide ? ` between ${answer.comparedWith} and ${answer.asOf}` : ""}`, date: wide ? null : answer.asOf, owner, ownerTitle: owner ? "Licensee" : null, licensee: r.licensee, phone: null, source: "Liquor Control Victoria monthly licence list" });
    }
  });
}

// ---- New South Wales: new liquor licences and council applications --------------------------
if (find === "openings" && nearNsw) {
  await source("nsw-liquor-licences", async () => {
    const rows = [];
    let after, month;
    do {
      const answer = await bowmark.providers.nsw_gov_au.newLiquorLicences({ latitude: lat, longitude: lon, radiusMiles, since, until, limit: 1000, ...(after ? { after } : {}) });
      rows.push(...answer.places);
      month = answer.listMonth;
      after = answer.coverage.nextCursor;
    } while (after && rows.length < CAP);
    // The list of a month is as at its first day.
    if (month && until >= `${month}-01`) warnings.push(`The latest NSW premises list is as at ${month}-01, so licences starting after that are not listed yet.`);
    for (const r of rows) {
      const owner = r.licenseeIsPerson ? title(r.licensee) : null;
      add({ name: title(r.name), address: title(r.address), city: title(r.suburb), region: "NSW", postalCode: r.postcode, distanceMiles: r.distanceMiles, event: `New liquor licence (${r.licenceType.replace(/^Liquor - | licence$/gi, "")})`, date: r.startDate, owner, ownerTitle: owner ? "Licensee" : null, licensee: r.licensee, phone: null, source: "Liquor & Gaming NSW premises list" });
    }
  });
  await source("nsw-planning-applications", async () => {
    // The feeds are read by lodgement date and hold at most about two months a call.
    const earliest = iso(Math.min(Date.parse(until), Date.now()) - 62 * 864e5);
    const from = since < earliest ? earliest : since;
    if (from !== since) warnings.push(`NSW council applications are read from ${from}, at most 62 days back, not from ${since}.`);
    const rows = [];
    let after;
    do {
      const answer = await bowmark.providers.nsw_gov_au.foodVenueApplications({ latitude: lat, longitude: lon, radiusMiles, since: from, until, limit: 1000, ...(after ? { after } : {}) });
      rows.push(...answer.places);
      if (!after) warnings.push(...answer.warnings);
      after = answer.coverage.nextCursor;
    } while (after && rows.length < CAP);
    for (const r of rows) {
      const plan = r.plans.find((p) => /restaurant|cafe|food|take ?away|pub$|small bar|kiosk/i.test(p)) ?? "food premises";
      const street = r.address.replace(new RegExp(`\\s+${r.suburb}\\s+${r.postcode}\\s*$`, "i"), "");
      add({ name: `Planned: ${plan}`, address: title(street), city: title(r.suburb), region: "NSW", postalCode: r.postcode, distanceMiles: r.distanceMiles, event: `Council ${r.applicationType}: ${r.status}`, date: r.lodged, owner: null, ownerTitle: null, phone: null, planned: true, source: "NSW Planning Portal" });
    }
    if (rows.length) warnings.push("A NSW council application states no business name and can be a change to a venue already open.");
  });
}

// ---- Calgary: first-time business licences ----------------------------------------------
if (find === "openings" && inCalgary) {
  await source("calgary-business-licences", async () => {
    const kinds = ["FOOD SERVICE", "ALCOHOL BEVERAGE SALES (RESTAURANT)", "ALCOHOL BEVERAGE SALES (DRINKING"].map((k) => `licencetypes like '%${k}%'`).join(" OR ");
    const rows = await read(`https://data.calgary.ca/resource/vdjc-pybd.json?${new URLSearchParams({ $where: `first_iss_dt between '${since}T00:00:00' AND '${until}T23:59:59' AND (${kinds}) AND homeoccind = 'N' AND within_circle(point, ${lat.toFixed(5)}, ${lon.toFixed(5)}, ${meters})`, $order: "first_iss_dt DESC, getbusid", $limit: "5000" })}`);
    if (!Array.isArray(rows)) throw new Error("source did not return rows");
    if (rows.length >= 5000) capped("Calgary licences");
    for (const r of rows) {
      const at = r.point?.coordinates;
      add({ name: title(r.tradename), address: title(r.address), city: "Calgary", region: "AB", postalCode: "", distanceMiles: at ? Math.round(miles(at[1], at[0]) * 10) / 10 : null, event: "New food business licence", date: text(r.first_iss_dt).slice(0, 10), owner: null, ownerTitle: null, phone: null, source: "City of Calgary business licences" });
    }
  });
}

// ---- Toronto: new food business licences ---------------------------------------------------
if (find === "openings" && inToronto) {
  await source("toronto-business-licences", async () => {
    const kinds = ["EATING OR DRINKING ESTABLISHMENT", "TAKE-OUT OR RETAIL FOOD ESTABLISHMENT", "EXPANDED EATING/DRINKING ESTABLISHMENT"];
    const rows = [];
    // Newest first, a page at a time, until the dates asked are passed.
    for (let offset = 0; offset < CAP; offset += 1000) {
      const body = await read(`https://ckan0.cf.opendata.inter.prod-toronto.ca/api/3/action/datastore_search?${new URLSearchParams({ resource_id: "169e90ba-3ae0-43dd-8b2f-919e87002f50", filters: JSON.stringify({ Category: kinds }), sort: "Issued desc nulls last, _id", limit: "1000", offset: String(offset) })}`);
      const page = body?.result?.records;
      if (!Array.isArray(page)) throw new Error("source did not return rows");
      rows.push(...page.filter((r) => r.Issued >= since && r.Issued <= until && !r["Cancel Date"]));
      if (page.length < 1000 || !(page.at(-1).Issued >= since)) break;
    }
    // The licences carry no coordinates: the middle of the postal area (the first three characters).
    // Toronto's areas do not change, so they are listed here (GeoNames, read 2026-12-28; longitude west).
    const code = (r) => text(r["Licence Address Line 3"]).slice(0, 3).toUpperCase();
    const centers = new Map("M1B:43.798,79.227 M1C:43.788,79.191 M1E:43.739,79.202 M1G:43.756,79.222 M1H:43.756,79.242 M1J:43.731,79.246 M1K:43.703,79.266 M1L:43.691,79.286 M1M:43.704,79.245 M1N:43.675,79.276 M1P:43.742,79.282 M1R:43.729,79.304 M1S:43.781,79.285 M1T:43.772,79.321 M1V:43.813,79.278 M1W:43.782,79.326 M1X:43.828,79.244 M2H:43.789,79.374 M2J:43.769,79.358 M2K:43.766,79.383 M2L:43.735,79.382 M2M:43.784,79.426 M2N:43.752,79.42 M2P:43.739,79.4 M2R:43.765,79.433 M3A:43.736,79.328 M3B:43.736,79.35 M3C:43.712,79.324 M3H:43.739,79.434 M3J:43.75,79.489 M3K:43.727,79.467 M3L:43.718,79.512 M3M:43.72,79.508 M3N:43.739,79.517 M4A:43.716,79.304 M4B:43.698,79.299 M4C:43.68,79.322 M4E:43.667,79.296 M4G:43.692,79.371 M4H:43.702,79.358 M4J:43.671,79.341 M4K:43.667,79.35 M4L:43.662,79.328 M4M:43.651,79.337 M4N:43.717,79.4 M4P:43.707,79.398 M4R:43.707,79.4 M4S:43.696,79.395 M4T:43.682,79.39 M4V:43.678,79.399 M4W:43.67,79.389 M4X:43.665,79.37 M4Y:43.662,79.385 M5A:43.637,79.35 M5B:43.654,79.38 M5C:43.687,79.532 M5E:43.639,79.45 M5G:43.652,79.387 M5H:43.649,79.378 M5J:43.644,79.38 M5K:43.647,79.382 M5L:43.649,79.382 M5M:43.725,79.403 M5N:43.704,79.409 M5P:43.698,79.399 M5R:43.67,79.39 M5S:43.662,79.395 M5T:43.65,79.395 M5V:43.653,79.369 M5W:43.644,79.379 M5X:43.649,79.382 M6A:43.719,79.43 M6B:43.705,79.427 M6C:43.683,79.418 M6E:43.68,79.436 M6G:43.657,79.408 M6H:43.654,79.426 M6J:43.644,79.406 M6K:43.639,79.406 M6L:43.71,79.471 M6M:43.681,79.467 M6N:43.668,79.451 M6P:43.656,79.466 M6R:43.64,79.437 M6S:43.636,79.467 M7A:43.664,79.389 M7Y:43.78,79.251 M8V:43.63,79.476 M8W:43.591,79.522 M8X:43.649,79.498 M8Y:43.618,79.497 M8Z:43.605,79.52 M9A:43.643,79.53 M9B:43.638,79.536 M9C:43.609,79.557 M9L:43.749,79.561 M9M:43.718,79.522 M9N:43.709,79.529 M9P:43.681,79.537 M9R:43.681,79.544 M9V:43.73,79.554 M9W:43.677,79.589".split(" ").map((e) => {
      const [c, lat2, west] = e.split(/[:,]/);
      return [c, miles(Number(lat2), -Number(west))];
    }));
    let unread = 0;
    for (const r of rows) {
      const d = centers.get(code(r));
      if (d === undefined) { unread++; continue; }
      if (d > radiusMiles) continue;
      const holder = text(r["Client Name"]);
      const owner = person(holder) && !/\b(ontario|canada)\b/i.test(holder) ? title(holder) : null;
      const phone = text(r["Business Phone"]).replace(/\D/g, "");
      add({ name: title(text(r["Operating Name"]) || holder), address: title(r["Licence Address Line 1"]), city: "Toronto", region: "ON", postalCode: text(r["Licence Address Line 3"]), distanceMiles: Math.round(d * 10) / 10, event: "New food business licence", date: r.Issued, owner, ownerTitle: owner ? "Licence holder" : null, licensee: holder ? title(holder) : null, phone: phone.length === 10 ? phone : null, source: "City of Toronto business licences" });
    }
    if (unread) warnings.push(`${unread} Toronto licences have no postal area on the map and are left out.`);
  });
}

// ---- Illinois outside Chicago: new liquor licenses ----------------------------------
if (find === "openings" && nearIllinois) {
  await source("illinois-liquor-licenses", async () => {
    const licenses = [];
    let cursor;
    do {
      const page = await bowmark.providers.ilcc_illinois_gov.searchLicenses({ issuedSince: since, issuedUntil: until, newOnly: true, limit: 200, ...(cursor ? { cursor } : {}) });
      licenses.push(...page.licenses);
      cursor = page.coverage?.nextCursor;
    } while (cursor && licenses.length < 2000);
    if (cursor) warnings.push("More than 2000 new Illinois licenses in the dates asked; the rest were not read. Ask a shorter span.");
    const here = licenses.filter((l) => /^1A/i.test(l.licenseClass ?? "") && l.address && !/^chicago$/i.test(l.city ?? ""));
    const centers = await zipCenters(here.map((l) => l.zip));
    const EDGE = 1.5;
    const near = here.map((l) => ({ l, d: centers.get(l.zip) ?? null })).filter((x) => x.d === null || x.d <= radiusMiles + EDGE);
    const unsure = near.filter((x) => x.d === null || x.d > radiusMiles - EDGE);
    await each(unsure.slice(0, 30), 3, async (x) => {
      const hit = await bowmark.providers.census.geocodeAddress(`${x.l.address}, ${x.l.city}, IL ${x.l.zip ?? ""}`).catch(() => null);
      if (hit) x.d = miles(hit.latitude, hit.longitude);
    });
    let unplaced = 0;
    for (const { l, d } of near) {
      if (d === null) { unplaced++; continue; }
      if (d > radiusMiles) continue;
      const who = l.owners.find((o) => o.person && person(o.name));
      add({ name: title(l.name), address: l.address, city: l.city, region: "IL", postalCode: l.zip ?? "", distanceMiles: Math.round(d * 10) / 10, event: `New liquor license: ${l.licenseType ?? l.licenseClass}`, date: l.issuedDate, owner: who ? title(who.name) : null, ownerTitle: who?.title ?? null, phone: l.phone, source: "Illinois Liquor Control Commission" });
    }
    if (unplaced) warnings.push(`${unplaced} new Illinois licenses could not be placed on the map and are left out.`);
  });
}

// ---- New York City ------------------------------------------------------------------
const nycRows = async (query, what) => {
  const rows = [];
  for (;;) {
    const page = await read(`https://data.cityofnewyork.us/resource/43nn-pn8j.json?${new URLSearchParams({ ...query, $limit: "1000", $offset: String(rows.length) })}`);
    if (!Array.isArray(page)) throw new Error("source did not return rows");
    rows.push(...page);
    if (page.length < 1000) return rows;
    if (rows.length >= CAP) {
      capped(what);
      return rows;
    }
  }
};
const nycAt = (r) => ({ address: `${r.building} ${title(r.street)}`, city: "New York", region: "NY", postalCode: r.zipcode ?? "", distanceMiles: r.latitude ? Math.round(miles(Number(r.latitude), Number(r.longitude)) * 10) / 10 : null });
if (find === "pest-citations" && inNyc) {
  await source("nyc-pest-citations", async () => {
    const where = `violation_code in('04K','04L','04M','04N') AND inspection_date between '${since}' AND '${until}T23:59:59' AND within_circle(location, ${lat.toFixed(5)}, ${lon.toFixed(5)}, ${meters})`;
    const rows = await nycRows({ $select: "camis, dba, building, street, zipcode, phone, inspection_date, violation_code, violation_description, latitude, longitude", $where: where, $order: "inspection_date DESC, camis, violation_code" }, "New York City pest citations");
    const seen = new Set();
    for (const r of rows) {
      if (seen.has(r.camis)) continue;
      seen.add(r.camis);
      add({ name: title(r.dba), ...nycAt(r), event: `Cited for pests: ${text(r.violation_description).slice(0, 200)}`, date: text(r.inspection_date).slice(0, 10), owner: null, ownerTitle: null, phone: /^\d{10}$/.test(r.phone ?? "") ? r.phone : null, source: "NYC Health restaurant inspections" });
    }
  });
}
if (find === "openings" && inNyc) {
  await source("nyc-restaurant-permits", async () => {
    const where = `inspection_type like 'Pre-permit%' AND inspection_date between '${since}' AND '${until}T23:59:59' AND within_circle(location, ${lat.toFixed(5)}, ${lon.toFixed(5)}, ${meters})`;
    const rows = await nycRows({ $select: "camis, dba, building, street, boro, zipcode, phone, cuisine_description, max(inspection_date) as seen, latitude, longitude", $where: where, $group: "camis, dba, building, street, boro, zipcode, phone, cuisine_description, latitude, longitude", $order: "seen DESC, camis" }, "New York City restaurant permits");
    for (const r of rows) add({ name: title(r.dba), ...nycAt(r), event: "Pre-opening health inspection", date: text(r.seen).slice(0, 10), owner: null, ownerTitle: null, phone: /^\d{10}$/.test(r.phone ?? "") ? r.phone : null, source: "NYC Health restaurant inspections" });
  });
  await source("ny-pending-liquor-applications", async () => {
    // The state leaves some pending applications without a received date: listed, as undated, while the window is recent.
    const dated = `ReceivedDate BETWEEN DATE '${since}' AND DATE '${iso(Date.parse(until) + 864e5)}'`;
    const asked = Date.parse(until) >= Date.now() - 60 * 864e5 ? `(${dated}) OR ReceivedDate IS NULL` : dated;
    let offset = 0;
    let undated = 0;
    for (;;) {
      const body = await read(`https://services8.arcgis.com/kHNnQD79LvY0XnKy/arcgis/rest/services/PendingLicensesV3/FeatureServer/0/query?${new URLSearchParams({ where: asked, geometry: `${lon},${lat}`, geometryType: "esriGeometryPoint", inSR: "4326", distance: String(meters), units: "esriSRUnit_Meter", outFields: "PremiseName,PremiseDBA,PremiseAddress1,PremiseCity,PremiseZIP,Principals,Description,ReceivedDate,Latitude,Longitude", returnGeometry: "false", f: "json", resultOffset: String(offset), resultRecordCount: "1000" })}`);
      if (body?.error || !Array.isArray(body?.features)) throw new Error(body?.error?.message ?? "source did not return records");
      for (const { attributes: r } of body.features) {
        if (!/restaurant|tavern|bar|club|cafe|food|liquor|wine|beer|cater|brew/i.test(r.Description ?? "")) continue;
        // "LAST, FIRST;..." with companies written "NAME, ENTITY".
        const who = text(r.Principals).split(";").map((e) => e.split(",").map((x) => x.trim())).filter((p) => p.length === 2 && p[1]).map(([last, first]) => `${first} ${last}`).find(person);
        if (!r.ReceivedDate) undated++;
        add({ name: title(r.PremiseDBA || r.PremiseName), address: title(r.PremiseAddress1), city: title(r.PremiseCity) || "New York", region: "NY", postalCode: text(r.PremiseZIP).slice(0, 5), distanceMiles: r.Latitude ? Math.round(miles(Number(r.Latitude), Number(r.Longitude)) * 10) / 10 : null, event: `Applied for a liquor license: ${r.Description}`, date: r.ReceivedDate ? iso(r.ReceivedDate) : null, owner: who ? title(who) : null, ownerTitle: who ? "Applicant principal" : null, phone: null, source: "NY State Liquor Authority pending applications" });
      }
      if (!body.exceededTransferLimit || !body.features.length) break;
      offset += body.features.length;
    }
    if (undated) warnings.push(`${undated} pending New York liquor ${undated === 1 ? "application carries" : "applications carry"} no received date; listed as undated, so \`since\` does not bound ${undated === 1 ? "it" : "them"}.`);
  });
}

// ---- Zapopan, Mexico: new business licences ------------------------------------------------
// The city's list names the holder; the address is only on the scanned licence. Its form is always
// the same, so only the boxes with the address, neighbourhood, line of business and signs are read.
const LICENCE_BOXES = [
  { left: 0.05, top: 0.305, right: 0.93, bottom: 0.375 },
  { left: 0.455, top: 0.36, right: 0.93, bottom: 0.42 },
  { left: 0.05, top: 0.45, right: 0.93, bottom: 0.575 },
];
const STREETS = { C: "Calle", AV: "Av.", BLVD: "Blvd.", CARR: "Carr.", CALZ: "Calz.", PROL: "Prol.", PRIV: "Priv.", CIR: "Cto.", PERIF: "Perif." };
const KINDS = [[/para llevar/, "takeaway"], [/^alimentos/, "food place"], [/^cafeteria/, "café"], [/^restaurant/, "restaurant"], [/^bar\b/, "bar"], [/^rosticeria/, "roast chicken shop"], [/^(neveria|paleteria)/, "ice cream shop"], [/^(pasteleria|productos de reposteria)/, "cake shop"], [/^(panaderia|pan$)/, "bakery"], [/^carnitas/, "carnitas shop"], [/^bebidas sin/, "drinks shop"]];
const unaccented = (v) => v.normalize("NFD").replace(/[̀-ͯ]/g, "");
const squash = (v) => unaccented(text(v)).toLowerCase().replace(/[^a-z0-9]+/g, "");
const capitals = (v) => text(v).toLowerCase().replace(/(^|[\s(.-])(\p{L})/gu, (_, a, b) => a + b.toUpperCase()).replace(/\b(De|Del|La|Las|Los|Y|El|A)\b/g, (w, _, i) => (i ? w.toLowerCase() : w)).replace(/\bI{2,3}$/i, (w) => w.toUpperCase());
const readLicence = (scan) => {
  const lines = scan.split("\n").map((l) => l.trim()).filter(Boolean);
  const plain = lines.map(unaccented);
  const after = (label) => plain.findIndex((l) => label.test(l)) + 1 || lines.length;
  const tidy = (v) => v.replace(/!/g, "I").replace(/¥/g, "Y").replace(/(\d),(?=\d)/g, "$1.").replace(/[|,>)~]/g, " ").replace(/\s+/g, " ").trim();
  const colonia = after(/^coloni/i), kind = after(/^giro/i), extras = after(/^anexos/i);
  // "AV. AV. PATRIA 862" and "C. C. MORELOS JOSE MARIA 29": the kind of street is often there twice.
  const street = tidy(lines[after(/^ubicac/i)] ?? "").replace(/^([A-Z]+)\. ?(?:\1\b\.? ?)+/, "$1. ").replace(/^([A-Z]+)\. ?/, (all, k) => (STREETS[k] ? `${STREETS[k]} ` : all)).replace(/\. (?=\d)/g, " ").replace(/ Cc$/, " C");
  // "PALMITA LA" is La Palmita. A first scrap with a digit in it ("3RE SANTA FE") is a misreading.
  const area = tidy(lines.slice(colonia, Math.max(colonia, kind - 1)).join(" ")).replace(/^[^\p{L}\d]+|[.\s]+$/gu, "").replace(/^(?=\S*\d)\S{1,3} (?=\S{4})/, "").replace(/^(.+) (LA|EL|LAS|LOS)$/, "$2 $1");
  const signs = [...lines.slice(extras).join(" ").toLowerCase().matchAll(/(?:gabinete|letra indiv|rotulad|lona|voladizo|toldo)[^()-]*?(?:x ?[.\d]+ ?m(?:ts)?|(?=[()-]| a{0,2}i?limentos|$))/g)].map((m) => tidy(m[0]));
  return { street: /\p{L}{3}/u.test(street) ? street : "", area, signs };
};
// A street's own number is part of its name: 20 DE NOVIEMBRE, FEDERALISTAS DE 1823.
const houseNumber = (street) => {
  const m = [...street.matchAll(/\d+/g)].find((x) => !/^ DE /i.test(street.slice(x.index + x[0].length)) && !/ DE $/i.test(street.slice(0, x.index)));
  if (!m) return { number: "", main: street, unit: "" };
  const main = street.slice(0, m.index + m[0].length);
  // What follows is the unit; one that does not look like a unit is a misreading.
  const unit = /^[- ]+((?:(?:LOCAL|LOC|KIOSCO|INT|PISO) )?(?:[A-Z]|[A-Z]?-?\d+[A-Z]?)(?: Y \d+)?)$/i.exec(street.slice(main.length))?.[1] ?? "";
  return { number: m[0], main, unit };
};
const readZapopan = async () => {
  const stop = Date.now() + 50000;
  const licences = [];
  let after, answer;
  do {
    answer = await bowmark.providers.zapopan_gob_mx.businessLicences({ since, until, limit: 1000, ...(after ? { after } : {}) });
    licences.push(...answer.licences);
    after = answer.coverage.nextCursor;
  } while (after && licences.length < CAP);
  if (answer.listedThrough && answer.listedThrough < until) warnings.push(`Zapopan's newest licence list covers up to ${answer.listedThrough}, so licences issued after that day are not listed yet.${answer.listedThrough < since ? " Ask an earlier since for its holders and addresses." : ""}`);
  const food = licences.map((l) => ({ ...l, kind: KINDS.find(([k]) => k.test(unaccented(l.activity).toLowerCase()))?.[1] })).filter((l) => l.kind && !/animal/i.test(l.activity));
  let late = 0, unread = 0, unplaced = 0, unanswered = 0, rough = 0, unsure = 0;
  // A neighbourhood is written long or short (EL COLLI URBANO 1A SECCION, Colli Urbano): the same
  // one when every telling word of either is in the other.
  const words = (v) => unaccented(text(v)).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w && !/^(de|del|la|las|los|el|y|col(onia)?|jard(in|ines)?|fracc(ionamiento)?|residencial)$/.test(w));
  const names = (area, v) => { const a = words(area), b = words(v); return a.length > 0 && b.length > 0 && (a.every((w) => b.includes(w)) || b.every((w) => a.includes(w))); };
  const mapHit = async (address) => {
    const hit = await bowmark.providers.google_maps.geocodeAddress({ address: `${address}, Zapopan, Jalisco, Mexico` }).catch((e) => (/could not resolve|lists no|has no|does not have|no place/i.test(String(e?.message)) ? null : { failed: true }));
    if (hit?.failed) return hit;
    // Tesistán and other towns of the municipality stand in Zapopan's place in their addresses.
    if (!hit?.coordinates || !/Zapopan|\b45[012]\d\d\b/.test(hit.formattedAddress) || /different place/.test((hit.warnings ?? []).join(" "))) return null;
    return { ...hit.coordinates, at: hit.formattedAddress, zip: /\b(4\d{4}) \p{L}/u.exec(hit.formattedAddress)?.[1] ?? "" };
  };
  const areas = new Map();
  const middleOf = (area) => {
    if (!areas.has(area)) areas.set(area, mapHit(area));
    return areas.get(area);
  };
  // Zapopan has the same street name in several neighbourhoods, so a place found by its street and
  // number counts only in the licence's own neighbourhood, by name or within a mile and a half.
  const locate = async (street, area) => {
    const { number, main } = houseNumber(street);
    const known = (line) => new RegExp(`(^|\\D)${number}(\\D|$)`).test(line);
    let failed = false, guess = null;
    if (number) {
      const body = jsonBody(await bowmark.read.page(`https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/findAddressCandidates?${new URLSearchParams({ f: "json", countryCode: "MEX", maxLocations: "1", outFields: "Postal,Nbrhd,City", SingleLine: `${main}, ${area}, Zapopan, Jalisco` })}`).catch(() => null));
      const quick = body?.candidates?.[0], line = text(quick?.address).split(", ")[0];
      if (quick?.score >= 95 && quick.attributes.City === "Zapopan" && known(line) && names(area, quick.attributes.Nbrhd)) return { lat: quick.location.y, lng: quick.location.x, line, zip: text(quick.attributes.Postal) };
      const hit = await mapHit(`${main}, ${area}`);
      failed = !!hit?.failed;
      const at = text(hit?.at).split(", ").find((x) => /\p{L}/u.test(x) && !/^\d{5} /.test(x) && known(x));
      if (at) {
        if (!area || names(area, hit.at)) return { ...hit, line: at };
        const middle = await middleOf(area);
        if (!middle?.lat) guess = { ...hit, line: at, unsure: true };
        else if (Math.hypot((middle.lat - hit.lat) * 69, (middle.lng - hit.lng) * 64.6) < 1.5) return { ...hit, line: at };
      }
    }
    const middle = area ? await middleOf(area) : null;
    return middle?.lat ? middle : guess ?? { failed: failed || !!middle?.failed };
  };
  const rows = await each(food, 10, async (l) => {
    if (Date.now() > stop) { late++; return null; }
    const scan = await bowmark.read.page(l.scanUrl, { scanAreas: LICENCE_BOXES }).catch(() => null);
    const { street, area, signs } = readLicence(text(scan?.content));
    if (!street && !area) { unread++; return null; }
    const at = await locate(street, area);
    if (at.lat === undefined) { if (at.failed) unanswered++; else unplaced++; return null; }
    const d = miles(at.lat, at.lng);
    if (d > radiusMiles) return null;
    if (!at.line) rough++;
    if (at.unsure) unsure++;
    // The map often leaves out the unit.
    const { number, unit } = houseNumber(street);
    const rest = at.line ? squash(at.line.slice(at.line.search(new RegExp(`(?<!\\d)${number}(?!\\d)`)) + number.length)) : "";
    const line = !at.line ? capitals(street) : unit && !rest.includes((/\d+/.exec(unit)?.[0] ?? unit).toLowerCase()) ? `${at.line} ${capitals(unit)}` : at.line;
    const holder = l.holderIsPerson ? capitals(l.holder) : l.holder;
    const sign = signs.length ? `; approved sign: ${signs.join("; ")}` : "";
    return { name: `New ${l.kind} (the licence gives no name)`, planned: true, record: l.number, street: line, address: [line, capitals(area)].filter(Boolean).join(", "), city: "Zapopan", region: "Jalisco", postalCode: at.zip, distanceMiles: Math.round(d * 10) / 10, event: `New business licence: ${l.activity.toLowerCase()}${sign}`, date: l.issued, owner: l.holderIsPerson ? holder : null, ownerTitle: l.holderIsPerson ? "Licence holder" : null, licensee: holder, phone: null, chain: /\boxxo\b/i.test(l.holder ?? ""), source: "City of Zapopan business licences" };
  });
  if (late) warnings.push(`${late} of ${food.length} Zapopan food licences were not read in the time a run has, the oldest first; ask a shorter span for them.`);
  if (unread) warnings.push(`${unread} Zapopan licences are left out because their scan could not be read.`);
  if (unanswered) warnings.push(`${unanswered} Zapopan licences are left out because the map did not answer; run it again for them.`);
  if (unplaced) warnings.push(`${unplaced} Zapopan licences are left out because the map knows neither their address nor their neighbourhood.`);
  if (rough) warnings.push(`${rough} Zapopan places are measured from the middle of their neighbourhood, because the map does not show their street number there.`);
  if (unsure) warnings.push(`${unsure} Zapopan places are placed by street and number alone, because the map does not know their neighbourhood; check the address on the licence.`);
  return rows.filter(Boolean);
};
// Read beside the map search below: each takes most of a minute.
const zapopan = find === "openings" && inZapopan ? readZapopan() : null;
zapopan?.catch(() => {});

// ---- Google Maps: places whose first review is recent. The only source where no public record
// is read, and beside the records when `maps` is asked for. -----------
// The boxes above take in neighbors with no record read (Ciudad Juárez, Oklahoma City, New Jersey).
// `null` is a point outside the US; `undefined` is a lookup that failed, which changes nothing.
const usState = await (async () => bowmark.providers.census.geographiesAtPoint({ latitude: lat, longitude: lon }))().then((g) => g?.state?.name ?? null).catch(() => undefined);
const outsideStates = !(nearUk || inCalgary || inToronto || nearVictoria || nearNsw) && usState !== undefined && !["Illinois", "New York", "Florida", "Texas"].includes(usState);
const unrecorded = noRecords || outsideStates;
// A chain's or a supermarket counter's first review is nearly always an old store listed late.
const OLD_LISTING = /^(jewel[- ]?osco|farmer'?s fridge|auntie anne'?s|chili'?s|mariano'?s|meijer|kroger|walmart|costco|sam'?s club|target|whole foods|aldi|trader joe'?s|7-?eleven)\b/i;
const STATE_CODES = { Illinois: "IL", "New York": "NY", Florida: "FL", Texas: "TX" };
// "2109-2111 W Chicago Ave" is the door at 2109.
const doorOf = (address) => text(address).toLowerCase().replace(/^(\d+)\s*-\s*\d+\b/, "$1").replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter((w) => w && !/^(n|s|e|w|north|south|east|west)$/.test(w)).slice(0, 2).join(" ").replace(/(\d+)(st|nd|rd|th)\b/g, "$1");
const plain = (n) => text(n).normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
const nameStart = (n) => plain(n).replace(/^the /, "").replace(/[^a-z0-9]+/g, "").slice(0, 5);
const nameWords = (n) => plain(n).replace(/['\u2019]s\b/g, "s").split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !/^(the|and|restaurant|cafe|bar|grill|food|foods|llc|inc|corp)$/.test(w));
const onRecord = (p, address) => found.some((g) => g.source !== "Google Maps reviews" && doorOf(g.address) === doorOf(address) && (nameStart(g.name) === nameStart(p.name) || nameWords(g.name).some((w) => nameWords(p.name).includes(w))));
if (find === "openings" && (unrecorded || maps)) {
  const FOOD = /restaurant|caf[eé]|coffee|espresso|\bbar\b|\bpub\b|\bbrew|bakery|pastry|patisserie|cake|donut|doughnut|bagel|churr|tortill|dessert|chocolate|ice cream|gelato|yogurt|pizz|taco|taquer|food|snack|brunch|breakfast|juice|\btea\b|\bdeli\b|market$|grocery|butcher|sandwich|burger|steak|diner|bistro|creperie|confection/i;
  const NOT_FOOD = /barber|nail|brow|beauty|salon|marketing|school|supplier|equipment|wholesal/i;
  await source("google-maps-first-review", async () => {
    const r = await (mapsAsked ?? askMaps());
    warnings.push(...r.warnings);
    if (radiusMiles * 1.609344 > 10) warnings.push(`${unrecorded ? "Here only places" : "Google Maps places are searched only"} within 10 km of the point${unrecorded ? " are searched" : ""}.`);
    // The city's file keeps a name for as long as it is licensed: one held at the same door long
    // before the window is an older business whose listing was made again.
    const inCity = inChicago && !unrecorded ? r.places.filter((p) => p.city === "Chicago" && (p.reviewCount ?? 0) >= 4) : [];
    const held = (await lookup(inCity.map((p) => doorOf(p.streetAddress || p.address).toUpperCase().split(" ")).filter(([number, street]) => /^\d+$/.test(number) && street), (chunk) => allRows({ datasetId: "r5kz-chrr", select: "doing_business_as_name, legal_name, address", where: `date_issued < '${iso(Date.parse(since) - 120 * 864e5)}' AND (${chunk.map(([number, street]) => `upper(address) like '${number}%${street}%'`).join(" OR ")})`, order: ":id" }, "earlier licenses at those addresses")));
    const longHeld = (p, address) => held.some((l) => doorOf(l.address) === doorOf(address) && [l.doing_business_as_name, l.legal_name].some((name) => nameStart(name) === nameStart(p.name)));
    for (const p of r.places) {
      if (p.firstReviewDate > until || !p.categories.some((c) => FOOD.test(c) && !NOT_FOOD.test(c))) continue;
      const address = p.streetAddress || p.address;
      // Chicago licenses every food business, so one stray first review there is an older place. Several,
      // all inside the window, are an opening the licence file has under another name or an earlier tenant.
      if (!unrecorded && ((inChicago && p.city === "Chicago" && ((p.reviewCount ?? 0) < 4 || longHeld(p, address))) || CHAIN.test(p.name) || BRAND_ONLY.test(p.name) || OLD_LISTING.test(p.name) || onRecord(p, address))) continue;
      add({ name: p.name, address, city: p.city ?? "", region: (!unrecorded && STATE_CODES[p.state]) || p.state || p.countryCode || "", postalCode: p.postalCode ?? "", distanceMiles: Math.round((p.distanceKm / 1.609344) * 10) / 10, event: "First Google review", date: p.firstReviewDate, owner: null, ownerTitle: null, phone: p.phone ?? null, source: "Google Maps reviews" });
    }
  });
  warnings.push(!unrecorded ? `Places marked "Google Maps reviews" are not from a public record: their first review is inside the window, so an older business only now being reviewed can be among them.${inChicago ? " In the city of Chicago only places with four or more reviews are added to the city's own records." : ""}` : `${inZapopan ? "Outside Zapopan's licences, no" : "No"} public record of new businesses is read here: ${inZapopan ? "the others" : "these"} are places Google Maps shows whose first review is inside the window. A place with no review yet is not listed, and an older business only now being reviewed can be.`);
}
if (zapopan) {
  await source("zapopan-business-licences", async () => {
    for (const row of await zapopan) {
      // A place Google already shows at that very number and unit brings its name and phone.
      const door = (v) => /\d.*/.exec(unaccented(text(v)).toLowerCase())?.[0].replace(/\b(loc(al)?|int(erior)?|num)\b/g, "").replace(/[^a-z0-9]+/g, "");
      const streetWords = unaccented(row.street).toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 4);
      const same = found.findIndex((g) => g.source === "Google Maps reviews" && door(row.street) && g.postalCode === row.postalCode && door(g.address.split(",")[0]) === door(row.street) && streetWords.some((w) => unaccented(g.address).toLowerCase().includes(w)));
      if (same < 0) add(row);
      else found[same] = { ...row, planned: false, name: found[same].name, phone: found[same].phone };
    }
  });
}

if (found.some((r) => r.region === "TX" || r.region === "FL")) warnings.push("Distances for Texas and Florida places are to the center of their ZIP code, so a radius of a few miles takes or leaves whole ZIP codes.");
if (found.some((r) => r.region === "ON")) warnings.push("Distances for Toronto places are to the middle of their postal area.");
if (found.some((r) => ["UK", "AB", "ON", "VIC", "NSW"].includes(r.region))) warnings.push("find-local-business-contacts reads US phone numbers only, so look these places up on a map for a phone.");
if (!areas.length) throw new Error(`find: "${find}" has no source at this point; pest citations cover Chicago and New York City only.`);
if (areas.every((a) => a.status === "failed")) throw new Error(`Every source failed: ${areas.map((a) => `${a.source}: ${a.error}`).join("; ")}`);

// ---- One row per place: the newest record leads, the others fill its blanks ----------
// Pest citations are of places already open, chains included: the list is who to sell to.
const key = (r) => {
  if (r.record) return `${r.source}|${r.record}`;
  if (["VIC", "NSW"].includes(r.region)) return [r.region, r.postalCode, r.address, r.source === "NSW Planning Portal" ? "" : r.name].join("|").toLowerCase().replace(/[^a-z0-9|]+/g, "");
  return `${r.region}|${r.postalCode || r.city.toLowerCase()}|${doorOf(r.address)}|${r.name.toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 5)}`;
};
const places = new Map();
for (const row of found.sort((a, b) => text(b.date).localeCompare(text(a.date)))) {
  const k = key(row);
  const have = places.get(k);
  if (!have) places.set(k, row);
  else for (const f of ["owner", "ownerTitle", "phone", "email", "postalCode", "distanceMiles", "account", "chain"]) have[f] ||= row[f];
}
let out = [...places.values()].filter((r) => r.name && !/^\d+$/.test(r.name));
let chainsLeftOut = 0;
if (!includeChains && find === "openings") {
  const independent = out.filter((r) => !r.chain && !CHAIN.test(r.name) && !BRAND_ONLY.test(r.name));
  chainsLeftOut = out.length - independent.length;
  out = independent;
}
const total = out.length;
out = out.slice(0, limit);
// Chicago's owners sit on the license account; only the places returned are looked up.
const accounts = [...new Set(out.filter((r) => !r.owner && r.account).map((r) => r.account))];
if (accounts.length) {
  try {
    const people = await lookup(accounts, (chunk) => allRows({ datasetId: "ezma-pppn", where: `account_number in(${quoted(chunk)})`, order: ":id" }, "owner records"));
    for (const r of out) {
      const who = !r.owner && r.account && ownerOf(people, r.account);
      if (who) Object.assign(r, { owner: title(who.name), ownerTitle: who.title || null });
    }
  } catch (e) {
    warnings.push(`Chicago's owner records could not be read, so those owners are blank: ${String(e?.message ?? e).slice(0, 160)}`);
  }
}
// A planned place has no name to look up.
out = out.map(({ chain, account, planned, record, street: _, ...r }) => (planned ? r : { ...r, contactsInput: { company: r.name, address: r.address, town: r.city, region: r.region, postalCode: r.postalCode } }));
if (total > out.length) warnings.push(`${total} places matched; the newest ${out.length} are returned. Raise input.limit (at most 500) or narrow the dates.`);
// A point near a state line is only half covered, and an empty list must not read as none opening.
if (find !== "openings" && usState && !["Illinois", "New York"].includes(usState)) warnings.push(`This point is in ${usState}. Pest citations are read for Chicago and New York City only.`);
return { places: out, total, chainsLeftOut, since, until, radiusMiles, areas, warnings };
