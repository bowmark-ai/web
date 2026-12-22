// Recipe: business-profile
//
// One profile of a business, built from small blocks that are all OFF unless asked for.
// With no `include` it returns only identity (name, domain, address, phone, LinkedIn page)
// and costs next to nothing. Each block you name in `include` adds its fields. One run
// looks each thing up once: the same page, search or listing asked for twice is answered
// from the run, and `trace` marks it `cached: true`.
//
// Input (the `input` global). Give `company`, `domain` or `address`, or `rows` for a batch:
//   company   string?    the business's name, e.g. "HubSpot"
//   domain    string?    its website, e.g. "hubspot.com"
//   address   string?    its street address (works with no website)
//   town      string?    where it is, picks the right LinkedIn page
//   include   string[]?  blocks to turn on: "socials", "people", "tech", "news". Default none.
//   people    object?    { max, roles }: how many people to return (1-10, default 10) and which
//                        roles to keep: "decides" (owner, founder, C-level, president) or
//                        "owns-work" (director, head, manager, lead). Default both.
//   sources   object?    { paid: "off" | "last-resort" }. Default "off": paid lookups never run.
//   budget    object?    { usd } stop starting new blocks once this much is spent
//   known     object?    a previous business-profile or resolve-business result to reuse
//   rows      object[]?  up to 25 { company, domain, address, town } rows, one profile each
//
// Run it through the recipe endpoint:
//   POST https://api.bowmark.ai/v1/recipes/business-profile
//   { "domain": "hubspot.com", "include": ["socials", "people"] }

const text = (v) => (typeof v === "string" ? v.trim() : "");
const BLOCKS = ["socials", "people", "tech", "news"];
const PLANNED = [
  "hiring", "reviews", "locations", "filings", "ads", "pricing", "reach", "videos",
];
const include = Array.isArray(input.include) ? input.include.map((b) => text(b).toLowerCase()).filter(Boolean) : [];
const paid = text(input.sources?.paid) || "off";
if (paid !== "off" && paid !== "last-resort") {
  throw new Error('input.sources.paid must be "off" or "last-resort"');
}
const ROLES = ["decides", "owns-work"];
const peopleMax = Number.isInteger(input.people?.max) ? Math.min(10, Math.max(1, input.people.max)) : 10;
const wantRoles = Array.isArray(input.people?.roles) ? input.people.roles.map((r) => text(r).toLowerCase()) : ROLES;
const badRole = wantRoles.find((r) => !ROLES.includes(r));
if (badRole) throw new Error(`input.people.roles must be "decides" and/or "owns-work", got "${badRole}"`);
const DECIDES = /\b(owner|founder|co-founder|cofounder|ceo|chief executive|president|managing director|principal|proprietor|partner|chair(man|woman)?|c[a-z]o)\b/i;
const OWNS_WORK = /\b(director|head of|vp|vice president|manager|lead|supervisor|general manager)\b/i;
const roleOf = (title) => (DECIDES.test(title ?? "") ? "decides" : OWNS_WORK.test(title ?? "") ? "owns-work" : null);
const linkedinEmployees = input.sources?.linkedin === true;
const budgetUsd = typeof input.budget?.usd === "number" && input.budget.usd >= 0 ? input.budget.usd : null;
const unknownBlocks = include.filter((b) => !BLOCKS.includes(b));
const rowsIn = Array.isArray(input.rows) ? input.rows : null;
if (rowsIn && rowsIn.length > 25) throw new Error("input.rows holds at most 25 rows");

// Rough vendor cost per block, USD (measured page reads dominate); `spent` adds what ran.
const COST = { identity: 0.0002, socials: 0, people: 0.01, tech: 0, news: 0 };

async function profile(row, known) {
  const company = text(row.company);
  const domain = text(row.domain);
  const address = text(row.address);
  const town = text(row.town);
  const warnings = [];
  let spent = 0;
  const blocksRun = [];

  let resolved = known?.basics ? { basics: known.basics, missing: known.missing ?? [], trace: [], warnings: [] } : null;
  if (!resolved) {
    if (!company && !domain && !address) {
      throw new Error('Give at least one of company, domain or address, e.g. { "domain": "hubspot.com" }');
    }
    resolved = await bowmark.business.resolve({
      ...(company ? { company } : {}),
      ...(domain ? { domain } : {}),
      ...(address ? { address } : {}),
    });
    spent += COST.identity;
  }
  for (const w of resolved.warnings ?? []) warnings.push(w);
  const basics = resolved.basics;
  const trace = [...(resolved.trace ?? [])];
  const out = {
    identity: {
      name: basics.name ?? null,
      domain: basics.domain ?? null,
      address: basics.address ?? null,
      phone: basics.phone ?? null,
      linkedin: basics.linkedin ?? null,
    },
    basics,
  };
  const overBudget = (next) => budgetUsd !== null && spent + next > budgetUsd;
  const skippedBlocks = [];
  const missing = [...(resolved.missing ?? [])];

  for (const block of include) {
    if (!BLOCKS.includes(block)) continue;
    if (overBudget(COST[block])) {
      skippedBlocks.push({ block, reason: "budget" });
      continue;
    }
    if (block === "socials") {
      out.socials = (basics.social ?? []).map((s) => ({ network: s.network, url: s.url, handle: s.handle ?? null }));
      if (!out.socials.length) missing.push("socials");
      blocksRun.push(block);
    }
    if (block === "people") {
      const name = basics.name ?? company;
      const li = bowmark.providers?.linkedin;
      if (!name) {
        skippedBlocks.push({ block, reason: "no business name to search by" });
        continue;
      }
      const t0 = Date.now();
      let people = [];
      const skippedSources = {};
      const personRow = (p) => ({
        name: p.name,
        title: p.headline ?? p.title ?? null,
        linkedin: p.url ?? p.linkedin ?? null,
        linkedinState: "unknown",
        role: roleOf(p.headline ?? p.title),
      });
      const ownerish = /\b(owner|founder|co-founder|ceo|chief executive|president|managing director|director)\b/i;
      const mentionsBiz = (headline) => {
        const h = headline ?? "";
        const bits = name
          .toLowerCase()
          .replace(/[^a-z0-9& ]+/g, " ")
          .split(/\s+/)
          .filter((w) => w.length > 2 && !/^(inc|llc|ltd|co|the|and|group)$/.test(w));
        return bits.length ? bits.some((w) => h.toLowerCase().includes(w)) : name.length > 2 && h.toLowerCase().includes(name.toLowerCase());
      };

      if (li?.searchPeople) {
        try {
          const query = `${name} founder OR CEO OR president`;
          const page = await li.searchPeople({ query, limit: 8 });
          trace.push({ key: `people|search:${name.toLowerCase()}`, cached: false, ms: Date.now() - t0 });
          for (const w of page.warnings ?? []) if (!warnings.includes(w)) warnings.push(w);
          const ranked = (page.results ?? [])
            .filter((p) => p?.name && (ownerish.test(p.headline ?? "") || mentionsBiz(p.headline)))
            .slice(0, 10);
          people = ranked.map(personRow);
        } catch (e) {
          warnings.push(`Public people search failed: ${String(e?.message ?? e)}`);
        }
      }

      if (!people.length && linkedinEmployees && li?.searchCompanies && li?.listCompanyEmployees) {
        try {
          const found = await li.searchCompanies(name);
          const key = `linkedin|company:${name.toLowerCase()}`;
          trace.push({ key, cached: false, ms: Date.now() - t0 });
          const pageUrl = basics.linkedin ?? null;
          const pick =
            (pageUrl &&
              found.results.find(
                (c) =>
                  c.url &&
                  pageUrl.toLowerCase().includes(String(c.url).toLowerCase().replace(/^https?:\/\/(www\.)?/, "")),
              )) ??
            (found.results.length === 1 ? found.results[0] : null);
          if (pick) {
            const page = await li.listCompanyEmployees({
              company: pick.id ?? pick.url,
              keywords: "owner OR founder OR CEO OR president OR director",
            });
            trace.push({ key: `linkedin|employees:${pick.id ?? pick.url}`, cached: false, ms: Date.now() - t0 });
            for (const w of page.warnings ?? []) if (!warnings.includes(w)) warnings.push(w);
            people = page.results.slice(0, 10).map((p) => ({ ...personRow(p), linkedinState: "active" }));
          } else {
            warnings.push(`No LinkedIn company page matched "${name}"${town ? ` near ${town}` : ""}.`);
          }
        } catch (e) {
          warnings.push(`LinkedIn employee search failed: ${String(e?.message ?? e)}`);
        }
      } else if (!linkedinEmployees) {
        skippedSources.linkedin =
          "employee list needs sources.linkedin true and a saved LinkedIn login; used public people search instead";
      }

      if (!people.length && !skippedSources.linkedin) {
        skippedSources.linkedin = li
          ? "no people matched from public search; pass sources.linkedin true with a saved login for employee list"
          : "LinkedIn is not available";
      }

      spent += COST.people;
      const rankRole = (p) => (p.role === "decides" ? 0 : p.role === "owns-work" ? 1 : 2);
      const keptRoles = people.filter((p) => p.role && wantRoles.includes(p.role));
      // Fall back to the unfiltered list only when no role was asked for explicitly.
      people = (input.people?.roles ? keptRoles : people)
        .sort((a, b) => rankRole(a) - rankRole(b))
        .slice(0, peopleMax);
      out.people = people;
      if (Object.keys(skippedSources).length) out.skipped = { ...(out.skipped ?? {}), sources: skippedSources };
      if (!people.length) missing.push("people");
      blocksRun.push(block);
    }
    if (block === "tech" || block === "news") {
      const domainForBlock = basics.domain ?? (domain || null);
      const nameForBlock = basics.name ?? company;
      const t0 = Date.now();
      try {
        if (block === "tech") {
          if (!domainForBlock) {
            skippedBlocks.push({ block, reason: "no website to read" });
            continue;
          }
          const key = `tech|${domainForBlock.toLowerCase()}`;
          const got = await bowmark.business.techSignals({ domain: domainForBlock });
          out.tech = got.result ?? got;
          for (const m of got.missing ?? []) missing.push(`tech.${typeof m === "string" ? m : m.field ?? "field"}`);
          for (const w of got.warnings ?? []) warnings.push(w);
          trace.push({ key, cached: false, ms: Date.now() - t0 });
        } else {
          if (!nameForBlock) {
            skippedBlocks.push({ block, reason: "no business name to search by" });
            continue;
          }
          const key = `news|${nameForBlock.toLowerCase()}`;
          const got = await bowmark.business.news({ name: nameForBlock, ...(domainForBlock ? { domain: domainForBlock } : {}) });
          out.news = got.result ?? got;
          for (const w of got.warnings ?? []) warnings.push(w);
          trace.push({ key, cached: false, ms: Date.now() - t0 });
        }
        blocksRun.push(block);
      } catch (e) {
        skippedBlocks.push({ block, reason: String(e?.message ?? e).slice(0, 160) });
      }
    }
  }

  return {
    ...out,
    included: blocksRun,
    skippedBlocks,
    missing: [...new Set(missing)],
    spent: { usd: Number(spent.toFixed(5)), estimated: true },
    paid: { mode: paid, used: false },
    trace,
    warnings,
  };
}

const planned = unknownBlocks.filter((b) => PLANNED.includes(b));
const nonsense = unknownBlocks.filter((b) => !PLANNED.includes(b));
if (nonsense.length) {
  throw new Error(`Unknown include block(s): ${nonsense.join(", ")}. Available now: ${BLOCKS.join(", ")}.`);
}
// Planned blocks are named in the result instead of failing the call.
const notYet = planned.map((block) => ({ block, reason: "not available yet" }));

if (rowsIn) {
  // Rows run in small parallel groups: one after another, 20 rows outlast the run's time
  // ceiling and the later ones fail with an internal error (measured on prod, 2026-12-21).
  const results = [];
  const GROUP = 10;
  for (let i = 0; i < rowsIn.length; i += GROUP) {
    const group = rowsIn.slice(i, i + GROUP);
    const done = await Promise.all(
      group.map(async (row) => {
        try {
          const r = await profile(row ?? {}, null);
          r.skippedBlocks.push(...notYet);
          return { input: row, ...r };
        } catch (e) {
          return { input: row, error: String(e?.message ?? e), missing: ["identity"], spent: { usd: 0, estimated: true } };
        }
      }),
    );
    results.push(...done);
  }
  const total = results.reduce((s, r) => s + (r.spent?.usd ?? 0), 0);
  return { rows: results, spent: { usd: Number(total.toFixed(5)), estimated: true } };
}

const known = input.known && typeof input.known === "object" && !Array.isArray(input.known) ? input.known : null;
const result = await profile(input, known);
result.skippedBlocks.push(...notYet);
return result;
