// Recipe: find-booking-links
//
// Finds the public Calendly / Cal.com (and SavvyCal, HubSpot, …) booking link a
// person publishes, and says how sure we are it is THEIRS.
//
// Input (the `input` global). Only `name` is required; everything else you pass
// gives the search another place to find a link THEY published, which is what
// turns "a page under that name exists" into "confirmed":
//   name     string    required — their full name, first and last
//   company  string?   their company's name — adds "first-company" calendar names
//   domain   string?   their company's website — its homepage, about, team and
//                      contact pages are read for a booking link
//   email    string?   a work email — fills in `domain` (and `company`) when you
//                      did not pass them; gmail.com and the like are ignored
//   x        string?   their X handle or profile URL — the bio and its website
//                      are read for a booking link, and the handle is tried as a
//                      calendar address, alone and beside their first name
//   github   string?   their GitHub handle — the profile README and the site it
//                      lists are read; without it, an account showing their name
//                      and their company is looked up when nothing else is found
//   urls     string[]? any page of theirs: personal site, speaker bio, blog post
//   archive  boolean?  also read old Wayback copies of their company's pages, for
//                      a link since removed; slower, often 10-30 s
//
// Run it through the recipe endpoint:
//   POST https://api.bowmark.ai/v1/recipes/find-booking-links
//   { "name": "Caleb Peffer", "email": "caleb@firecrawl.dev" }
//
// Or run this exact file yourself: POST /v1/run with
//   { "script": "const input = {\"name\":\"…\"};\n" + <this file> }
//
// Every link carries `confidence`, and `evidence` saying why:
//   "confirmed"  — written on a page of theirs (X bio, GitHub, a URL you gave), or on
//                  their company's site AND shown to be their own page
//   "likely"     — found by name, and the booking page or its URL names their company;
//                  or a company calendar the company's site links
//   "unverified" — found by name alone (a namesake can own it), or a company-site link
//                  whose page shows somebody else
// A booking page is theirs when it shows their first and last name, or shows only the
// first name at an address that spells the rest (/paraglastname, /isaiah-acme), or names
// them and the company at the company's address ("Dex @ Acme" at /acme). At a company
// address a first name is "unverified": two Isaiahs there look the same.
// A first-name-only address (/yohei) counts only when the page shows their full name.
// `best` is the strongest confirmed or likely link, their own page first, and is null
// rather than a guess.

const text = (v) => (typeof v === "string" ? v.trim() : "");
const name = text(input.name);
if (!name) throw new Error('input.name is required, e.g. { "name": "Caleb Peffer" }');

// A work email names the company's domain. A personal mailbox names nothing.
const FREE_MAIL = /^(gmail|googlemail|yahoo|ymail|hotmail|outlook|live|msn|icloud|me|mac|aol|proton|protonmail|pm|gmx|mail|yandex|zoho|fastmail|hey)\./i;
const emailDomain = text(input.email).split("@")[1]?.toLowerCase() ?? "";
const workDomain = emailDomain && !FREE_MAIL.test(emailDomain) ? emailDomain : "";
// "https://www.acme.com/about" and "acme.com" are one site; "acme" is its name.
const hostName = (v) =>
  v.toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/^www\./, "").replace(/[/?#].*$/, "");
const siteName = (host) => {
  const l = host.split(".");
  return (l.length > 2 && l.at(-1).length === 2 && l.at(-2).length <= 3 ? l.at(-3) : l.at(-2)) ?? l[0];
};
const domain = hostName(text(input.domain) || workDomain);
// "Will Brown (Prime Intellect)" as a company is the person, then their company.
const unnamed = (c) => {
  const m = /^(.+?)\s*\(([^()]+)\)$/.exec(c);
  return m && m[1].toLowerCase() === name.toLowerCase() ? m[2].split("/")[0].trim() : c;
};
const company = unnamed(text(input.company)) || (workDomain ? siteName(workDomain) : "");
const github = text(input.github).replace(/^https?:\/\/(www\.)?github\.com\//i, "").replace(/\/.*$/, "");
const xHandle = text(input.x).replace(/^https?:\/\/(www\.)?(x|twitter)\.com\//i, "").replace(/^@/, "").replace(/[/?].*$/, "");
const urls = Array.isArray(input.urls) ? input.urls.filter((u) => typeof u === "string") : [];

// Their X bio is a page they wrote: a booking link in it, or on the website it
// lists, is theirs.
const BOOKING_LINK = /\bhttps?:\/\/(?:www\.)?(?:calendly\.com|cal\.com|[\w-]+\.cal\.com|savvycal\.com|tidycal\.com|zcal\.co)\/[^\s"'<>)]+/gi;
let xProfile = null;
let xWarning = null;
if (xHandle) {
  try {
    xProfile = await bowmark.providers.x.profile({ handle: xHandle });
  } catch (e) {
    xWarning = `could not read the X profile @${xHandle}: ${String(e?.message ?? e)}`;
  }
}
const bioLinks = xProfile ? [...new Set((xProfile.bio || "").match(BOOKING_LINK) ?? [])] : [];
if (xProfile?.website) urls.push(xProfile.website);

const person = { name };
if (company) person.company = company;
if (domain) person.domain = domain;
if (github) person.github = github;
if (urls.length) person.urls = urls;

const search = await bowmark.booking_links.find(person, { archive: input.archive === true });
for (const url of bioLinks) {
  if (search.links.some((l) => l.url === url)) continue;
  search.links.unshift({
    url,
    platform: /cal\.com/i.test(url) ? "cal.com" : /calendly/i.test(url) ? "calendly" : "other",
    method: "published",
    foundOn: `https://x.com/${xHandle}`,
    archivedAt: null,
    ownerName: null,
  });
}

const LETTERS = { ß: "ss", ł: "l", ø: "o", đ: "d", æ: "ae", œ: "oe" };
const flat = (s) =>
  (s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/[ßłøđæœ]/g, (c) => LETTERS[c]).replace(/[^a-z0-9]/g, "");
// "Müller" is written both "Muller" and "Mueller".
const spellings = (s) => [
  s,
  s.normalize("NFC").replace(/[äöü]/gi, (c) => ({ ä: "ae", ö: "oe", ü: "ue" })[c.toLowerCase()]),
];
const split = (s) => s.replace(/['’]/g, "").split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);
const words = (s) => split(s).map(flat).filter(Boolean);
// A bracketed nickname, "Jr." and "PhD" are not the last name.
const bare = name.replace(/\([^)]*\)/g, " ")
  .replace(/([\s,]+(jr|sr|ii|iii|iv|ph\.?d|m\.?d|mba|cpa|esq)\.?)+\s*$/i, "");
const people = spellings(bare).map((n, i) => {
  const w = words(n);
  const nick = words(spellings(/\(([^)]*)\)/.exec(name)?.[1] ?? "")[i]);
  const last = w[w.length - 1];
  const particled = w.length > 2 && /^(de|da|del|di|du|la|le|van|von|mc|mac|st)$/.test(w[w.length - 2])
    ? w[w.length - 2] + last
    : null;
  return { first: w[0], last, particled, all: w.join(""), given: [w[0], ...nick] };
});

// Words that tie a page to their company: "firecrawl" from "Firecrawl" or "firecrawl.dev".
const label = domain ? siteName(domain) : "";
const companyWords = [company, label].map(flat).filter((w) => w.length >= 3);
const mentionsCompany = (s) => companyWords.some((w) => flat(s).includes(w));
// "Acme Sales" and "Vectara, Inc." are the company's; "Talha Nadeem - Vectara" is a person.
const brand = [...companyWords, ...words(company)];
const GENERIC = /^(the|team|sales|demo|demos|support|success|meet|meeting|meetings|book|booking|calendar|hello|info|inc|llc|ltd|hq|labs|ai|app|co|com|io|marketing|onboarding|partnerships|recruiting|talent|founders|solutions)$/;
const companyCalendar = (owner) => {
  const w = words(owner);
  return companyWords.includes(flat(owner)) ||
    (w.some((t) => brand.includes(t)) && w.every((t) => brand.includes(t) || GENERIC.test(t)));
};

const parts = (url) => {
  try {
    const u = new URL(/^https?:/i.test(url) ? url : `https://${url}`);
    return [u.host.replace(/^www\./, "").toLowerCase(), ...u.pathname.split("/").filter(Boolean)];
  } catch {
    return [url || ""];
  }
};

// Surname particles, which some write joined to the name ("de Fitte" / "Defitte").
const PARTICLE = /^(de|da|del|di|du|la|le|van|von|mc|mac|st)$/;
// "Mitch" for Mitchell, "Jeff" for Jeffrey.
const shortForm = (p, t) =>
  t !== p.last &&
  p.given.some((f) => f && Math.min(t.length, f.length) >= 3 && (t.startsWith(f) || f.startsWith(t)));
// Only a shortening, for a page that shows no last name: "Christina" is not a way of writing Chris.
const shortened = (p, t) => t !== p.last && t.length >= 3 && p.given.some((f) => f?.startsWith(t));
// Does a shown name carry their first and last name? (Short first names count.)
const ownsName = (owner) =>
  spellings(owner).some((o) => {
    const have = words(o);
    return people.some((p) =>
      (have.includes(p.last) ||
        have.includes(p.particled) ||
        have.some((t, i) => i > 0 && PARTICLE.test(t) && have[i + 1]?.length >= 3 && t + have[i + 1] === p.last)) &&
      have.some((t) => p.given.includes(t) || shortForm(p, t)),
    );
  });
// Does the address spell out who it is: first+last, or first+company?
const seconds = [
  ...companyWords,
  flat(domain),
  ...(/\s/.test(company) && words(company)[0] !== "the" ? [words(company)[0]] : []),
].filter((w) => w && w.length >= 3);
const addressHasLastName = (url) => {
  const slug = flat(parts(url)[1]);
  return people.some((p) =>
    slug === p.all || slug === p.last + p.first || p.given.some((f) => slug === f + p.last),
  );
};
const addressCarries = (url) =>
  addressHasLastName(url) ||
  people.some((p) => p.given.some((f) => seconds.some((w) => flat(parts(url)[1]) === f + w)));
// "Dex @ Acme" names a person and the company; "Acme Ventures" is only the company.
const namesCompany = (owner) => {
  const [head, ...others] = split(owner);
  return !brand.includes(flat(head)) && others.some((t) => brand.includes(flat(t)));
};
const atCompanyAddress = (url) => seconds.includes(flat(parts(url)[1]));
// "Parag", "Omose O", "Mukunda NS": their first name, plus at most initials. A short form
// ("Jeff L") counts where the address carries their last name, or the page names the company
// at the company's own address ("Dex @ HumanLayer" at /humanlayer).
const firstNameOnly = (owner, url) => {
  const [head, ...others] = split(owner);
  let rest = others.filter((t) => !brand.includes(flat(t)));
  // "Andrey from dstack"
  if (rest.length < others.length) rest = rest.filter((t) => !/^(from|at|of|with)$/i.test(t));
  const initials = rest.every((t) => t.length === 1 || (t.length <= 3 && t === t.toUpperCase()));
  return people.some((p) =>
    !!p.last &&
    (rest.length === 0 || (initials && flat(rest.join("")).endsWith(p.last[0]))) &&
    (p.given.includes(flat(head)) ||
      (shortened(p, flat(head)) &&
        (addressHasLastName(url) || (namesCompany(owner) && atCompanyAddress(url))))),
  );
};
const givenNameShown = (owner) => people.some((p) => p.given.includes(flat(split(owner)[0] ?? "")));
const theirPage = (url, owner) =>
  ownsName(owner) ||
  (!owner
    ? addressCarries(url)
    : firstNameOnly(owner, url) &&
      (addressCarries(url) || (namesCompany(owner) && atCompanyAddress(url))));

const written = (l) => l.method === "published" || l.method === "archived";
// The website of a GitHub account the search found by name is theirs, like a url given.
const supplied = [...urls, ...(search.checked.githubSite ? [search.checked.githubSite] : [])].map((u) => parts(u)[0]);
const onCompanySite = (l) => {
  if (!written(l)) return false;
  const host = parts(l.foundOn)[0];
  if (/^(x|twitter|github)\.com$/.test(host)) return false;
  if (!domain) return mentionsCompany(siteName(host));
  if (host === domain || host.endsWith(`.${domain}`) || siteName(host) === label) return true;
  // Neither a page the caller named nor a GitHub website: the company's site redirected there.
  return !supplied.includes(host) && !github;
};

// Addresses the search does not ask for. A guess is kept only when the page passes `accept`.
const read = new Map();
const guess = (slug, accept, fields = {}) =>
  Promise.all(
    [`https://calendly.com/${slug}`, `https://cal.com/${slug}`].map(async (url) => {
      const found = search.links.find((l) => parts(l.url).slice(0, 2).join("/").toLowerCase() === parts(url).join("/").toLowerCase());
      if (found) {
        Object.assign(found, fields);
        return;
      }
      // No page at that address is the ordinary case.
      const page = await bowmark.booking_links.read(url, { urlIsGuess: true }).catch(() => null);
      if (!page || !accept(url, page.ownerName ?? "")) return;
      read.set(url, page);
      search.links.push({
        url,
        platform: page.platform,
        method: "name_match",
        foundOn: null,
        archivedAt: null,
        ownerName: page.ownerName,
        nameConfirmed: true,
        ...fields,
      });
    }),
  );
const handle = /^[\w-]{2,}$/.test(xHandle) ? xHandle : "";
// Their X handle is often their calendar address too.
if (handle) await guess(handle, theirPage, { xAddress: true });
// Still nothing under their name: their first name alone, or beside the X handle
// (/sensho-om). Somebody else usually owns a first name, so only a page showing
// their first AND last name counts.
const first = people[0].first;
// A surname in letters we cannot compare would leave the first name to match anyone's.
const wholeName = words(bare).length > 1 && words(bare).length === split(bare).length;
const found = (l) => ownsName(l.ownerName ?? "") || (written(l) && !onCompanySite(l));
if (wholeName && !search.links.some(found)) {
  const showsBoth = (url, owner) => ownsName(owner);
  const mixed = handle && flat(handle) !== first ? [`${handle}-${first}`, `${first}-${handle}`] : [];
  await Promise.all([
    guess(first, showsBoth),
    ...mixed.map((slug) => guess(slug, showsBoth, { xAddress: true })),
  ]);
}

// Their own pages first, so the read limit never drops one behind colleagues' links.
const early = (l) => {
  if (l.nameConfirmed && l.method === "name_match") return 0;
  if (theirPage(l.url, l.ownerName ?? "")) return 0;
  if (people.some((p) => flat(parts(l.url)[1]).includes(p.first))) return 1;
  if (written(l)) return onCompanySite(l) ? 3 : 1;
  return mentionsCompany(l.url) ? 2 : 4;
};
const candidates = [...search.links].sort((a, b) => early(a) - early(b)).slice(0, 10);
// Read them at once: owner, organization, events, and whether it is open.
const pages = await Promise.allSettled(
  candidates.map((l) =>
    read.has(l.url) ? Promise.resolve(read.get(l.url))
    : ["calendly", "cal.com", "hubspot"].includes(l.platform) ? bowmark.booking_links.read(l.url)
    : Promise.resolve(null),
  ),
);

const judge = (l, owner, pageText) => {
  const theirs = (l.method === "name_match" && !!l.nameConfirmed) || theirPage(l.url, owner);
  // A first name at a company address cannot tell two people of that name there apart.
  const anyoneByThatName = theirs && !ownsName(owner) && !addressHasLastName(l.url);
  if (written(l)) {
    const where = l.method === "published"
      ? `written on ${l.foundOn}`
      : `written on an archived copy of ${l.foundOn} (${l.archivedAt})`;
    if (theirs) {
      if (!anyoneByThatName || !onCompanySite(l)) return { theirs, confidence: "confirmed", evidence: where };
      // A short form at the company's address could be a colleague with another first name.
      return { theirs, confidence: owner && !givenNameShown(owner) ? "unverified" : "likely", evidence: where };
    }
    if (!onCompanySite(l)) {
      return { theirs, confidence: "confirmed", evidence: owner ? `${where}; the page shows "${owner}"` : where };
    }
    if (companyCalendar(owner)) {
      return { theirs, confidence: "likely", evidence: `${where}; it is the calendar of "${owner}", not shown to be their own` };
    }
    return {
      theirs,
      confidence: "unverified",
      evidence: owner
        ? `${where}, but the booking page shows another name: ${owner}`
        : `${where}, but nothing read off the booking page says whose it is`,
    };
  }
  const otherName = !!owner && !theirs && !companyCalendar(owner);
  const tied = !otherName && !anyoneByThatName && (mentionsCompany(l.url) || mentionsCompany(pageText));
  if (l.xAddress && ownsName(owner)) {
    return { theirs, confidence: "likely", evidence: `its address is their X handle @${xHandle} and the page shows their name` };
  }
  let evidence = l.method === "indexed" ? "Google lists it under their name" : "a booking page under their name exists";
  if (theirs && owner && !ownsName(owner)) {
    evidence = anyoneByThatName
      ? `the page shows only "${owner}" and its address names the company, not their last name; anyone else there by that first name would match too`
      : `the page shows only "${owner}"; its address carries their last name`;
  }
  if (otherName) evidence += `, but the page shows another name: ${owner}`;
  return { theirs, confidence: tied ? "likely" : "unverified", evidence };
};

const own = new Set();
const links = candidates.map((l, i) => {
  const page = pages[i].status === "fulfilled" ? pages[i].value : null;
  const pageText = page
    ? [page.ownerName, page.organization, ...page.events.map((e) => `${e.name} ${e.description ?? ""}`)].join(" ")
    : "";
  const owner = page?.ownerName ?? l.ownerName ?? null;
  const { theirs, confidence, evidence } = judge(l, owner ?? "", pageText);
  const link = {
    url: l.url,
    platform: l.platform,
    confidence,
    evidence,
    owner,
    organization: page?.organization ?? null,
    events: page ? page.events.map((e) => ({ name: e.name, url: e.url, minutes: e.durationMinutes })) : [],
    bookable: page?.bookable ?? "unknown",
    qualifyingQuestions: page?.qualifyingQuestions ?? [],
  };
  if (theirs) own.add(link);
  return link;
});

// One account can surface twice (its profile page and one of its events). Keep the
// strongest finding per account: calendly.com/caleb-firecrawl and
// calendly.com/caleb-firecrawl/30-minutes are the same calendar.
// calendly.com/d/<code>/<event> is a one-off link, so its code is the account.
const rank = { confirmed: 0, likely: 1, unverified: 2 };
links.sort((a, b) => rank[a.confidence] - rank[b.confidence] || own.has(b) - own.has(a));
const account = (url) => {
  const p = parts(url);
  return p.slice(0, p[1] === "d" ? 3 : 2).join("/").toLowerCase();
};
const seen = new Set();
const unique = links.filter((l) => {
  const key = account(l.url);
  if (seen.has(key)) return false;
  seen.add(key);
  return true;
});
const usable = unique.filter((l) => l.confidence !== "unverified");
const best = usable.find((l) => own.has(l)) ?? usable[0] ?? null;

return {
  name,
  best,
  links: unique,
  checked: search.checked.slugsChecked.length + search.checked.pagesScanned,
  warnings: xWarning ? [xWarning, ...search.warnings] : search.warnings,
};
