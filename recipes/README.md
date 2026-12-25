# Bowmark recipes

Ready-made scripts for common jobs, including a job postings API, an employer job
listings API, a careers page scraper API and a job pay API. Call one by name with your
API key and get JSON back, or read the script here and run (or change) it yourself.

- **Job postings and employer job listings:** [`employer-jobs`](employer-jobs.js) returns every
  open job at the employers you name, read live off each one's own careers site, in one schema.
  [`hiring-employers`](hiring-employers.js) lists who is hiring for a job type in a city.
- **Job pay and salary data:** [`job-pay`](job-pay.js) returns the pay the employer posted
  and market estimates for a job, each with where it was found.
- **Sales and outreach:** [`find-booking-links`](find-booking-links.js) and
  [`find-business-owner`](find-business-owner.js), and for brand-new local shops and restaurants
  with no website yet, [`find-local-business-contacts`](find-local-business-contacts.js).
- **Video signals:** [`video-signals`](video-signals.js) finds where a person, product or topic is
  mentioned in videos (YouTube today), filtered, with an `ignoreToken` a loop passes back to skip seen videos.
- **Business profiles:** [`resolve-business`](resolve-business.js) returns canonical basics from
  the business's own site and accepts a previous result as `known` to avoid another lookup.

Docs for each: https://bowmark.ai/docs/recipes

**You need an API key.** Sign up at https://bowmark.ai/sign-up and create a key at
https://bowmark.ai/dashboard/keys.

## Call a recipe

```sh
curl https://api.bowmark.ai/v1/recipes/find-booking-links \
  -H "authorization: Bearer $BOWMARK_API_KEY" \
  -H "content-type: application/json" \
  -d '{"name":"Caleb Peffer","company":"firecrawl","domain":"firecrawl.dev"}'
```

The answer is the same envelope `POST /v1/run` returns: check `status` (`ok`,
`partial`, `error`, `needs_user`), then read `result`.

`GET https://api.bowmark.ai/v1/recipes` lists every recipe with its inputs.
`GET https://api.bowmark.ai/v1/recipes/<id>` returns one, script included.

## Run the script yourself

Each `.js` file here is a plain `POST /v1/run` script. It reads its inputs from a
global named `input`, so put one line in front of it:

```sh
SCRIPT="const input = {\"name\":\"Caleb Peffer\",\"company\":\"firecrawl\"};
$(cat find-booking-links.js)"
curl https://api.bowmark.ai/v1/run \
  -H "authorization: Bearer $BOWMARK_API_KEY" \
  -H "content-type: application/json" \
  -d "$(jq -n --arg s "$SCRIPT" '{script: $s}')"
```

Copy one and change it: every `bowmark.*` function it calls is documented by
`GET https://api.bowmark.ai/v1/library?query=<what you want to do>`.

## The recipes

`business-profile`'s `filings`, `pricing` and `videos` blocks run `business-filings.js`,
`business-pricing.js` and `video-signals.js` themselves: [`compose.ts`](compose.ts) appends
each as a function, for the api and for the public mirror, so a fix to one reaches the profile.

| Recipe | Give it | Get back |
|---|---|---|
| [`video-signals`](video-signals.js) | `signals` (1-20 of `{ id, kind, name, context?, mustInclude?, exclude? }`), plus any of `platforms`, `match`, `filters`, `ignore`, `comments`, `metadata`, `transcript`, `sort`, `limit`, `judge` (true: one model call drops namesakes, told apart by each signal's `context`) | YouTube, TikTok, Dailymotion, Twitch, Kick and podcast results with timestamped spoken, title, description or comment hits where the platform supports them, optional comments and full provider metadata, `skipped` counts (unsupported platforms and filters are named, never silently dropped) and a stateless `ignoreToken` for the next run |
| [`check-email-reach`](check-email-reach.js) | `email` or `domain` | The domain's mail host from DNS and the address class (generic, named, personal provider). No mailbox probe, no paid verifier: `acceptAll` is always `unknown` |
| [`business-filings`](business-filings.js) | `company` (or `known`), plus any of `state`, `forms`, `limit` | The registered legal entity (name, jurisdiction, status, agent, previous names; formed date and officers are login-gated at the register and listed in `missing`) with same-named `candidates`, and for an SEC-listed company its latest filings and reported annual numbers (`sec.public: false` otherwise) |
| [`business-locations`](business-locations.js) | `company` (or `known`), plus any of `domain`, `where`, `max` | Branches off Google Maps (address, phone, weekly hours, open-now line, rating, closed flag) and `structure`: `franchise`, `chain`, `independent` or `unknown`, each with its evidence (the brand's encyclopedia summary first, then the branch count). `more: true` when the search page was all branches |
| [`business-tech-signals`](business-tech-signals.js) | `domain` | Platform, analytics and widget tech, API docs, integrations page, Zapier, AI feature, domain age and first archived snapshot, from the homepage plus RDAP and the Internet Archive. Engineers, last release and funding are in `missing` |
| [`business-ads`](business-ads.js) | `company` and/or `domain`, optionally `platforms`, `samples`, `known` | Whether it advertises, where and since when: Google Ads Transparency (by site) and Meta Ad Library (by Page), logged out. Ad counts, live count, earliest start seen, sample ads; a platform it cannot ask or that lists nothing is named in `skipped` / `missing`. |
| [`business-pricing`](business-pricing.js) | `domain` or `url`, optionally `known` | What it charges, from its own pricing page (/pricing, /plans, /prices): each plan's headline price, currency, period and unit; a page with no price returns no plans and `pricing` in `missing`. |
| [`business-news`](business-news.js) | `name`, optionally `domain`, `months`, `limit` | Press in the last 12 months from Google News' public feed: headline, source, date and a kind (funding, launch, award, acquisition, hiring, other) |
| [`business-reviews`](business-reviews.js) | `company`, `domain` and/or `address`, plus any of `sites`, `complaints`, `known` | Star rating and review count per site (Google Maps, Yelp, Trustpilot, G2), a review-weighted overall rating, and complaint themes from the lowest-rated reviews, each with a real example; unaskable sites in `skipped`, unlisted ones in `missing` |
| [`business-profile`](business-profile.js) | At least one of `company`, `domain`, `address` (or up to 25 `rows`), plus any of `include` (default none: `socials`, `people`, `tech`, `news`, `reviews`, `ads`, `hiring`, `locations`, `filings`, `pricing`, `reach`, `videos`), `filings.state`, `videos` (video-signals options), `reviews.complaints` (lowest-rated reviews read per site for complaint themes, default 10), `people` (`max`, `roles`: `decides` or `owns-work`; each person carries `role`; `named`: up to 5 people looked up by name, each with `email` from free sources, status `pattern` when only the company's commit format proves it), `sources.paid`, `budget.usd`, `known` | Identity only by default; each block in `include` adds its fields. Blocks run side by side (one after another only under `budget`; sequential, all eight on HubSpot outlasted the run's time limit and `hiring` failed, prod run 513537f5, 2026-12-22). Every lookup is made once per run (`trace`, `cached: true` on a repeat), paid lookups stay off, and the result carries `missing`, `skippedBlocks` and `spent` (per row in a batch) |
| [`business-hiring`](business-hiring.js) | `company` and/or `domain`, plus any of `query`, `location`, `limit` | Whether it is hiring: open jobs, teams, engineering roles, posted pay, newest post and locations, from its own careers board; when that board cannot be read, job-board postings under its exact name (`sampled: true`) |
| [`resolve-business`](resolve-business.js) | At least one of `company`, `domain`, `address`; optionally a previous result as `known` | Canonical name, domain, address, phone, LinkedIn page and social profiles, plus `missing`, lookup `trace` and warnings |
| [`find-booking-links`](find-booking-links.js) | `name`, plus any of `company`, `domain`, `email`, `x`, `github`, `urls`, `archive`. Each extra one is another place to find a link they published | Their Calendly or Cal.com link, its events, whether it is open, and how sure we are it is theirs (`confirmed`, `likely`, `unverified`) |
| [`find-business-owner`](find-business-owner.js) | `company`, plus any of `town`, `region`, `domain`, `linkedin`, `countTitles` | The business's LinkedIn page, its owner or top local manager with their LinkedIn, their work email (verified or not), and optionally a staff count by title. Needs a LinkedIn sign-in |
| [`find-local-business-contacts`](find-local-business-contacts.js) | `company`, `address`, plus any of `town`, `region`, `postalCode` | The owner (name, role) and a phone for a new local business from the city's own records and its map listing, each with `confidence`, `contactType`, `source` and trap `flags`; `others` for every other person or phone seen; `budget` (every page read and map search with its source, role, validator, planning charge and cache age; `maxCostUsd`, default and ceiling $0.10, stops the next lookup and `budget.stopReason` says why), `trace` per source (a city feed that answers with an error object or drops a key column reads `failed`, never `no-match`). Today: Chicago owners (once the city has issued the license), Illinois filings (Bizapedia's copy of the state filing first, a plain page read under the city legal name or the sign name with LLC / Inc; the Secretary of State browser search runs only when that filing is missing, names nobody, or sits at another address with no city owner) naming managers, officers or registered agent when the city has none (`medium` only when name and address both match, else `low`; one person written two ways, such as a second surname or a middle initial, is never a rival owner), New York State Department of State filings for a NY business with no owner yet (the service-of-process contact when it is a person, `medium` only when the filing address is the business address, `low` otherwise, nothing when the filing is over 400 days old at another address; measured 4 of 25 NYC benchmark rows, 2026-12-11), pending New York liquor applications, recent New York City sign filings, and (Chicago, New York City, Los Angeles, Seattle) a tenant fit-out building permit at the address in the last year (trace `fit-out-permits`: `ok` only when the unit agrees, no other tenant is named and the permit names this business or the address has at most two such jobs; `busy-address`, `other-operator` otherwise; upkeep, cancelled, revoked and expired permits ignored; 12 benchmark rows credited, 2026-12-21) as opening evidence only (their applicants, contractors and property owners stay typed leads and never become the business owner), Los Angeles: the city business-tax registration (a sole proprietor's legal name is the owner, `medium` when it carries a DBA, an initial or a suffix, else `low`; a company legal name is an entity lead) then, if that named nobody, LA County DBA filings (an Individual registrant under this name at this street number and city is `medium`, a company registrant only a lead, a filing over 5 years old `low`; measured 7 of 25 LA benchmark rows, 2026-12-11), Seattle: the business license (`ownership_type` "Sole proprietorship" makes the legal name, filed last name first, the owner at `high`; the license phone at `high` unless the same number is on licenses at 3+ addresses; measured 7 of 25 owners and 25 of 25 phones, 2026-12-11), then for a Seattle LLC or corporation the Washington Secretary of State filing for the license's UBI (matched by UBI, never by name: a governor is the owner at `medium`; a new LLC with no governor on file yet names only its formation filer, `low` unless that person is also its own registered agent; the principal-office email and phone the filer gave the state, a formation service's inbox dropped), Texas, any town: the Comptroller's sales-tax permit at this street number (a sole owner is the permit holder at `medium`; for a company with Texas mail and no more than 20 numbered outlets, its officer report joined on the permit's taxpayer number, else its registered agent, `medium` only when the registered office is this storefront, `low` otherwise; a chain's head office, two permit holders under one name, or a different suite or highway number names nobody; no phone; 2 to 11 of 14 rows across seven large cities, 2026-12-25), Washington DC: the basic business license at this street number and quadrant (a sole owner's name at `medium`; for a company its registered agent, `medium` only when the license bills to the storefront and that person files for no more than 8 companies, else `low`; filing services and placeholders dropped; 8 of 14 new food licenses named a person, 2026-12-25), New York City restaurant-permit phones, map-listing phones everywhere, and an email off the listing's own homepage (trace `website-email`: only the website the same-name, same-address listing links, never a delivery, booking, link-in-bio or social page; the address must be on that site's domain or a free mailbox; one plain fetch, nothing spent; 3 of 8 benchmark listing sites, 2026-12-22), and when no listing linked an own site, one web search for the name and town (trace `own-site-search`: a domain carrying every distinctive word of the name, never a directory, delivery or social page; its homepage must print this street address or nothing is credited, so a same-name business elsewhere is refused; then its email, and its phone when no other source gave one; skipped for a name that reads as a person's; one search, $0.001; 3 of 87 email-less benchmark rows confirmed, 1 new phone, 2026-12-22); when the owner, phone or email is still missing, `manualNextStep` (`businessMainLine` a business number only, `address`, `openingStage`, `namedRoles`, offline `steps`, `personalContactClaimed: false`; built from what the run read, nothing spent); an owner whose registry entity or name carries a franchisor marker (franchising, IP holdings, licensing, worldwide, international) and shares a word with the brand is refused as the brand's franchisor, kept in `others` flagged `franchisor-entity`, with `franchiseGraph` and a `franchise-graph` trace line |
| [`employer-jobs`](employer-jobs.js) | `employers` (directory identifiers like `Emory Healthcare (GA)`, or careers sites), plus any of `query`, `location`, `details`; `list` (with `search`, `page`) returns the directory | Every open job at each employer in one schema (city, state, posted pay, apply link), read live, with a status row per employer (`ok`, `error`). Every employer failing is still a result (no jobs, every row `ok:false` saying why), never a thrown run |
| [`job-pay`](job-pay.js) | `jobs` (title, plus employer, location, url), optional `sources` (`posting`, `indeed`, `linkedin`, `market`, `government`, `levels`), optional `compare` (with `compareLimit`) | Every pay figure found for each job with where it came from, and one best pick (posted pay first, else the market estimate). With `compare`, a `market` block per job: the posted pay of other employers hiring for the same role in the same area, one row per employer, percentiles, and where this job's pay sits; with `estimateFromNearby`, a job with no posted pay gets those employers' middle half (p25 to p75) as its estimate (source `competitors`) once 3+ posted pay |
| [`hiring-employers`](hiring-employers.js) | `query` (a job type), `locations` (up to 10 "City, ST"), plus any of `sources` (`indeed`, `linkedin`), `postedWithin` (`24h`, `week`, `month`), `limit` (postings per board per city, default 100), `excludeAgencies`, `resolveCareers` (opt-in, top 5) | Every employer hiring for it, most openings first: openings, cities, titles, posted pay on one period, newest posting, staffing-agency flag, careers site, and `employerJobsInput` for `employer-jobs`; plus every kept posting (`listings`, ready for `job-pay`) and a status row per board per city |

**Keeping `employer-jobs` honest:** `BOWMARK_API_KEY=… node scripts/reverify-employer-directory.mjs [--only GA,TX] [--write]` reads every directory row against prod (one nurse search each) and prints rows that stopped answering; `--write` bumps `verified` to today on the rows that answered, so a stale date is the flag. Run it weekly.
