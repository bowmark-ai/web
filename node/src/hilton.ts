/// <reference path="./generated/library.d.ts" />
// `@bowmark/web/hilton` — the five signed-in Hilton Honors reads as plain typed functions,
// for a caller who holds its members' Hilton sessions itself:
//
//   const session = HiltonSession.fromCookies(cookiesFromTheMembersBrowser);
//   const account = await getAccount(session);
//
// Underneath, each call is one `run()` with `egress: "local"` and a local session: the
// requests to hilton.com leave from THIS process (with `@bowmark/fingerprint` installed,
// a Chrome TLS fingerprint), and the member's cookies never leave it. Bowmark's servers see
// each cookie's name with a stand-in value. Nothing is stored on Bowmark's side.
//
// The session object is updated IN PLACE after every call (`token` and `expiresAt` follow
// the cookies Hilton re-set, `memberNumber` is filled from the first read that names it).
// Persist it again after each call, or a refreshed cookie is lost.
//
// The eight public reads (suggestPlaces, searchHotels, getHotel, getRoomRates, quoteStay,
// listOffers, getOffer, listCreditCards) are typed exports too, and each picks its own route:
// the four Hilton only answers inside a real browser go to Bowmark's network, the rest run
// from this process. Every result carries `meta.route` saying which one ran it.
//
// Deliberately NOT re-exported from `index.ts`: this file imports `run` from it, and a
// re-export would make the two a cycle. It is its own package entry (`exports["./hilton"]`).

import { run } from "./index.js";
import { openControlSender } from "./local-relay.js";
import { parseSetCookie } from "./local-secrets.js";
import {
  BowmarkError,
  type ClientOptions,
  type RunEnvelope,
  type RunLocalCookie,
} from "./transport.js";

// ---------------------------------------------------------------------------
// The session
// ---------------------------------------------------------------------------

/** Opaque. Store it as-is and pass it back. Never edit it. */
export interface HiltonSession {
  /** The member's hilton.com cookies, encoded. Held only by the caller; never sent to Bowmark. */
  token: string;
  /** Honors number of the signed-in member. Empty until the first `getAccount`, which
   * names it. */
  memberNumber: string;
  /** ISO timestamp after which a new sign-in is needed (best estimate: when Hilton's
   * `webGuestToken` cookie lapses, about 45 minutes after it was last set). */
  expiresAt: string | null;
}

/** A cookie as a browser extension, Playwright, Puppeteer or a cookies.txt parser hands it over.
 * Only `name`, `value` and `domain` are required. `expires` / `expirationDate` may be seconds
 * or milliseconds since the epoch. */
export interface HiltonCookieInput {
  name: string;
  value: string;
  domain: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  hostOnly?: boolean;
  expires?: number;
  expirationDate?: number;
}

const TOKEN_PREFIX = "hs1.";
/** The cookie whose lapse signs the member out (measured 2026-12-10: a 45-minute life). */
const SESSION_COOKIE = "webGuestToken";

const HILTON_DOMAIN = /(^|\.)hilton\.com$/;

function toMs(n: number | undefined): number | undefined {
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) return undefined;
  // Seconds since the epoch are under 1e11 until the year 5138; milliseconds are over it.
  return n < 1e11 ? Math.round(n * 1000) : Math.round(n);
}

function normalize(c: HiltonCookieInput): RunLocalCookie | null {
  if (!c || typeof c.name !== "string" || typeof c.value !== "string") return null;
  if (typeof c.domain !== "string" || c.name === "") return null;
  const raw = c.domain.trim().toLowerCase();
  const domain = raw.replace(/^\./, "");
  if (!HILTON_DOMAIN.test(domain)) return null;
  const expires = toMs(c.expires ?? c.expirationDate);
  return {
    name: c.name,
    value: c.value,
    domain,
    hostOnly: c.hostOnly ?? !raw.startsWith("."),
    path: typeof c.path === "string" && c.path.startsWith("/") ? c.path : "/",
    secure: c.secure ?? true,
    httpOnly: c.httpOnly ?? false,
    ...(expires !== undefined ? { expires } : {}),
  };
}

function toBase64Url(text: string): string {
  let bin = "";
  for (const b of new TextEncoder().encode(text)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): string {
  const b64 = text.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  return new TextDecoder("utf-8", { fatal: true }).decode(
    Uint8Array.from(bin, (ch) => ch.charCodeAt(0)),
  );
}

function encode(cookies: RunLocalCookie[]): string {
  return TOKEN_PREFIX + toBase64Url(JSON.stringify(cookies));
}

function decode(token: unknown): RunLocalCookie[] {
  if (typeof token !== "string" || !token.startsWith(TOKEN_PREFIX)) {
    throw new BowmarkError(
      "This is not a HiltonSession token. Make one with HiltonSession.fromCookies(cookies) and pass the object back unchanged.",
      { code: "hilton_session_invalid" },
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fromBase64Url(token.slice(TOKEN_PREFIX.length)));
  } catch {
    parsed = null;
  }
  if (!Array.isArray(parsed)) {
    throw new BowmarkError(
      "This HiltonSession token is damaged (it does not decode). Sign the member in again and call HiltonSession.fromCookies.",
      { code: "hilton_session_invalid" },
    );
  }
  return parsed
    .map((c) => normalize(c as HiltonCookieInput))
    .filter((c): c is RunLocalCookie => c !== null);
}

function expiryOf(cookies: RunLocalCookie[]): string | null {
  const times = cookies
    .filter((c) => c.name === SESSION_COOKIE && typeof c.expires === "number")
    .map((c) => c.expires as number);
  return times.length > 0 ? new Date(Math.min(...times)).toISOString() : null;
}

function assertSession(session: HiltonSession, fn: string): void {
  if (!session || typeof session !== "object" || typeof session.token !== "string") {
    throw new BowmarkError(
      `hilton.${fn} takes the HiltonSession from HiltonSession.fromCookies(cookies) as its first argument, and got ${session === null ? "null" : typeof session}.`,
      { code: "hilton_session_invalid" },
    );
  }
}

/** Build and refresh `HiltonSession` values. Same name as the type, so
 * `HiltonSession.fromCookies(...)` and `let s: HiltonSession` both read naturally. */
export const HiltonSession = {
  /** Wrap the member's hilton.com cookies (from their browser after they signed in) as a
   * session. Cookies for other sites are dropped. Throws when none is for hilton.com. */
  fromCookies(cookies: readonly HiltonCookieInput[]): HiltonSession {
    if (!Array.isArray(cookies)) {
      throw new BowmarkError(
        `HiltonSession.fromCookies takes an array of cookies, and got ${cookies === null ? "null" : typeof cookies}.`,
        { code: "hilton_session_invalid" },
      );
    }
    const jar = cookies.map(normalize).filter((c): c is RunLocalCookie => c !== null);
    if (jar.length === 0) {
      throw new BowmarkError(
        "HiltonSession.fromCookies found no hilton.com cookie in what it was given. Pass the cookies of www.hilton.com from the member's signed-in browser.",
        { code: "hilton_session_no_cookies" },
      );
    }
    return { token: encode(jar), memberNumber: "", expiresAt: expiryOf(jar) };
  },

  /** The cookies inside a session, e.g. to hand back to a browser. */
  cookies(session: HiltonSession): RunLocalCookie[] {
    assertSession(session, "cookies");
    return decode(session.token);
  },

  /** Keep the session alive: the same as `probe(session)`. */
  probe(session: HiltonSession, opts?: HiltonCallOptions): Promise<HiltonProbeResult> {
    return probe(session, opts);
  },
};

// ---------------------------------------------------------------------------
// The result types
// ---------------------------------------------------------------------------

export interface Money {
  amount: number;
  /** ISO 4217, e.g. "CAD". */
  currency: string;
  /** As Hilton shows it, e.g. "C$316.49". */
  formatted: string;
}

export type Brand =
  | "Apartment Collection"
  | "AutoCamp"
  | "Canopy"
  | "Conrad"
  | "Curio Collection"
  | "DoubleTree"
  | "Embassy Suites"
  | "Graduate by Hilton"
  | "Hampton"
  | "Hilton"
  | "Hilton Garden Inn"
  | "Hilton Grand Vacations"
  | "Home2 Suites"
  | "Homewood Suites"
  | "LXR"
  | "Motto"
  | "NoMad"
  | "Signia"
  | "Spark"
  | "Tapestry Collection"
  | "Tempo"
  | "Tru"
  | "Waldorf Astoria"
  | "LivSmart Studios"
  | (string & {});

export interface ProgressCounter {
  current: number;
  required: number;
}

/** One free-night or upgrade certificate. */
export interface FreeNightCertificate {
  kind: "amex" | "upgrade";
  status: "available" | "held" | "used";
  /** Masked, as Hilton shows it. */
  code: string | null;
  name: string | null;
  /** YYYY-MM-DD, or null when Hilton gives none (or a never-expires date). */
  expiresOn: string | null;
  expiresOnText: string | null;
}

export interface HonorsAccount {
  memberNumber: string;
  firstName: string;
  lastName: string;
  /** "Member" | "Silver" | "Gold" | "Diamond" | "Diamond Reserve" */
  tier: string;
  tierExpiresOn: string | null;
  pointsBalance: number;
  pointsExpirationRule: string;
  pointsExpireOn: string | null;
  progress: {
    nextTier: string | null;
    nights: ProgressCounter;
    stays: ProgressCounter;
    spend: ProgressCounter & { currency: string };
  } | null;
  milestoneBonuses: {
    nightsThisYear: number;
    rule: string;
    nextMilestone: { nights: number; points: number } | null;
  } | null;
  freeNightCertificates: { available: number; used: number; items?: FreeNightCertificate[] };
  upcomingStaysCount: number;
  card: { memberNumber: string; name: string; tier: string; memberSince: string | null };
}

export interface ActivityArgs {
  /** Default "past12Months". Hilton keeps up to 12 months of past activity. */
  range?: "all" | "past6Months" | "past12Months" | "next6Months" | "next12Months";
  /** Default all types. */
  types?: Array<"upcoming" | "previous" | "canceled" | "otherActivity">;
}

export interface StayActivity {
  kind: "stay";
  status: "upcoming" | "previous" | "canceled";
  confirmationNumber: string | null;
  hotel: { name: string; ctyhocn: string | null; slug: string | null };
  checkIn: string;
  checkOut: string;
  nights: number;
  rooms: number | null;
  points: Array<{ label: string; points: number }>;
  totalPoints: number | null;
  totalSpend: Money | null;
}

export interface OtherActivity {
  kind: "other";
  date: string;
  description: string;
  points: number;
}

export type OfferCategory =
  | "Credit Card"
  | "Discount"
  | "Earn Points"
  | "Honors Member"
  | "Hotel credit"
  | "Kids and family"
  | "Parking"
  | "Resort"
  | "Seasonal"
  | (string & {});

export type OfferTemplate =
  | { kind: "bookable"; rateCode: string | null; minNights: number | null }
  | { kind: "promo_registration"; requiresSignIn: boolean }
  | { kind: "credit_card"; cardId: string | null }
  | { kind: "buy_points" }
  | { kind: "partner"; partner: string; url: string }
  | { kind: "vacation_package"; url: string }
  | { kind: "informational" }
  | { kind: "unknown"; url: string };

export interface Offer {
  id: string;
  title: string;
  description: string;
  categories: OfferCategory[];
  brands: Brand[];
  image: string | null;
  cta: string;
  url: string;
  template: OfferTemplate;
  /** "active" = the member registered (activated) it; "eligible" = it can still be activated. */
  status?: "active" | "eligible";
}

export interface EmailEntry {
  id: string;
  address: string;
  preferred: boolean;
  secured: boolean;
}
export interface PhoneEntry {
  id: string;
  number: string;
  type: "home" | "mobile" | "business";
  preferred: boolean;
}
export interface AddressEntry {
  id: string;
  type: "home" | "business";
  preferred: boolean;
  line1: string;
  line2: string | null;
  city: string;
  region: string | null;
  postalCode: string | null;
  country: string;
  companyName: string | null;
}
export interface SpecialAccounts {
  corporateAccount: string | null;
  travelAgentNumber: string | null;
  unlimitedRewardsNumber: string | null;
  aaaNumber: string | null;
  aaaInternational: { clubCode: string; memberNumber: string } | null;
  governmentOrMilitary: boolean;
}
export interface Profile {
  username: string;
  name: {
    title: string | null;
    first: string;
    middle: string | null;
    last: string;
    suffix: string | null;
  };
  emails: EmailEntry[];
  phones: PhoneEntry[];
  addresses: AddressEntry[];
  specialAccounts: SpecialAccounts;
}

// ---------------------------------------------------------------------------
// The calls
// ---------------------------------------------------------------------------

/** Where to send the run. Defaults: `BOWMARK_API_KEY` and `BOWMARK_API_URL` from the
 * environment, read at call time, exactly like `run()`. */
export type HiltonCallOptions = Pick<
  ClientOptions,
  "apiKey" | "baseUrl" | "fetch" | "headers" | "signal" | "onLog"
>;

/** The `run` a call goes through. Swapped only by tests. */
type RunFn = typeof run;
let runImpl: RunFn = run;

/** @internal For tests: route every call through `fn` instead of the real `run()`. */
export function __setHiltonRunForTests(fn: RunFn | null): void {
  runImpl = fn ?? run;
}

/** The provider functions this module calls, and the argument each takes in the script. */
type ProviderFn = "getAccount" | "listActivity" | "listMyOffers" | "getProfile" | "checkSession";

/** The option keys a call passes through to `run()`. Anything else (a `maxSeconds` that would
 * answer `running`, an `egress` or `local` that would move the cookies) is dropped at runtime
 * as well as in the type. */
const PASS_THROUGH = ["apiKey", "baseUrl", "fetch", "headers", "signal", "onLog"] as const;

const cookieKey = (c: RunLocalCookie) => `${c.name}\u0000${c.domain}\u0000${c.path}`;

/** `updates` over `base`, one cookie per name+domain+path. The run hands `cookieStore.set` only
 * its PERSISTENT cookies, so a cookie it does not mention is kept, never dropped; one whose
 * expiry has passed is Hilton deleting it. */
function mergeJar(base: RunLocalCookie[], updates: RunLocalCookie[]): RunLocalCookie[] {
  const byKey = new Map(base.map((c) => [cookieKey(c), c]));
  for (const c of updates) byKey.set(cookieKey(c), c);
  const now = Date.now();
  return [...byKey.values()].filter((c) => c.expires === undefined || c.expires > now);
}

/** A caller-held session never pauses for a sign-in (there is no saved login to pause on), so a
 * gone session arrives as a failed run whose ONLY failure is the provider saying Hilton sent the
 * session to its login page (`packages/providers/hilton/account.ts`, `loyalty.ts`). Matched on
 * that sentence, which both ends of this package own. Every failure must say it, so a run where
 * one read was signed out and another failed for another reason stays `hilton_call_failed`. */
const SIGNED_OUT_SENTENCE = "sent the saved sign-in to its login page";
function signedOutByHilton(envelope: RunEnvelope<unknown>): boolean {
  const failures = (envelope.incomplete as { failures?: unknown } | undefined)?.failures;
  if (Array.isArray(failures) && failures.length > 0) {
    return failures.every(
      (f) =>
        typeof (f as { error?: unknown })?.error === "string" &&
        (f as { error: string }).error.includes(SIGNED_OUT_SENTENCE),
    );
  }
  return typeof envelope.error === "string" && envelope.error.includes(SIGNED_OUT_SENTENCE);
}

/** Every failure in the run was the caller's argument (the provider refused it as written, and the
 * runtime marked it `fixable`). That is `hilton_bad_arguments`, so a caller can branch on bad input
 * without reading prose; a run where any failure was something else stays as it was. */
function badArguments(envelope: RunEnvelope<unknown>): boolean {
  const failures = (envelope.incomplete as { failures?: unknown } | undefined)?.failures;
  return (
    Array.isArray(failures) &&
    failures.length > 0 &&
    failures.every((f) => (f as { fixable?: unknown })?.fixable === true)
  );
}

async function call<T>(
  fn: ProviderFn,
  session: HiltonSession,
  arg: unknown,
  opts: HiltonCallOptions | undefined,
): Promise<T> {
  assertSession(session, fn);
  const jar = decode(session.token);
  if (jar.length === 0) {
    throw new BowmarkError(
      "This HiltonSession holds no hilton.com cookie. Sign the member in again and call HiltonSession.fromCookies.",
      { code: "hilton_session_no_cookies" },
    );
  }
  let argText = "";
  if (arg !== undefined) {
    try {
      argText = JSON.stringify(arg);
    } catch (err) {
      throw new BowmarkError(
        `hilton.${fn} takes plain JSON arguments: ${err instanceof Error ? err.message : String(err)}`,
        { code: "hilton_bad_arguments" },
      );
    }
  }
  // CallOptions (Bowmark's runtime strips them before the provider): pace per MEMBER, not per
  // api key. Without `account`, every member a caller serves from one key shared ONE pacing
  // bucket (a burst of 3, then a call per 10 s, 300 a day). `account` is a hash: the member
  // number never leaves this process. `pacing: "safe"` is the default spelled out, so a server
  // from before `account` still reads this object as CallOptions and strips it.
  const callOpts = JSON.stringify({
    pacing: "safe",
    ...(session.memberNumber ? { account: await memberAccountId(session.memberNumber) } : {}),
  });
  const script = `return await bowmark.providers.hilton.${fn}(${argText ? `${argText}, ` : ""}${callOpts});`;
  const passed: Record<string, unknown> = {};
  for (const k of PASS_THROUGH) if (opts && opts[k] !== undefined) passed[k] = opts[k];
  let updates: RunLocalCookie[] | null = null;
  const envelope: RunEnvelope<T> = await runImpl<T>(script, {
    ...passed,
    egress: "local",
    local: {
      session: true,
      cookieStore: {
        get: () => jar,
        set: (cookies) => {
          // Only hilton.com cookies go back into the session; anything else the run picked up
          // (a redirect through another host) is not the member's Hilton login.
          updates = cookies.map(normalize).filter((c): c is RunLocalCookie => c !== null);
        },
      },
    },
  });
  // Written back whatever the outcome (a failed read may still have carried a re-set cookie),
  // and merged into the session AS IT IS NOW: another call on the same session may have
  // refreshed it while this one ran, and this call's start-of-run copy must not undo that.
  if (updates !== null) {
    // Only what the run CHANGED goes back. A cookie handed back exactly as this call loaded it
    // is not news, and writing it would undo a newer value another call (a probe's refresh)
    // stored on the session meanwhile.
    const loaded = new Map(jar.map((c) => [cookieKey(c), `${c.value}\u0000${c.expires ?? ""}`]));
    const changed = (updates as RunLocalCookie[]).filter(
      (c) => loaded.get(cookieKey(c)) !== `${c.value}\u0000${c.expires ?? ""}`,
    );
    const merged = mergeJar(decode(session.token), changed);
    if (merged.length > 0) {
      session.token = encode(merged);
      session.expiresAt = expiryOf(merged) ?? session.expiresAt;
    }
  }
  if (
    envelope.ok &&
    (envelope.status === "ok" || envelope.status === undefined) &&
    "result" in envelope
  ) {
    return envelope.result as T;
  }
  const message =
    envelope.error ||
    envelope.incomplete?.summary ||
    `the run answered ${envelope.status ?? "not ok"} with no result`;
  const code =
    envelope.status === "needs_user" || signedOutByHilton(envelope)
      ? "hilton_signed_out"
      : message.startsWith("egress_ip_blocked")
        ? "egress_ip_blocked"
        : badArguments(envelope)
          ? "hilton_bad_arguments"
          : "hilton_call_failed";
  const err = new BowmarkError(`hilton.${fn}: ${message}`, {
    code,
    logs: envelope.logs ?? [],
    path: `bowmark.providers.hilton.${fn}`,
  });
  // The whole envelope (runId, diagnosis) rides along for a caller who wants the detail.
  Object.defineProperty(err, "envelope", { value: envelope, enumerable: false });
  throw err;
}

/** The opaque id Bowmark paces a member's calls under: a hash of the member number, never
 * the number. Same member, same id, across sessions and refreshes. */
async function memberAccountId(memberNumber: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`bowmark-hilton-member:${memberNumber}`),
  );
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `hm-${hex.slice(0, 32)}`;
}

function learnMember(session: HiltonSession, memberNumber: unknown): void {
  if (typeof memberNumber === "string" && memberNumber !== "") session.memberNumber = memberNumber;
}

/** Cheap check before a batch of calls. Never triggers a new code. A refusal by Hilton's
 * bot wall throws rather than answering `valid: false`: it says nothing about the login. */
export async function checkSession(
  session: HiltonSession,
  opts?: HiltonCallOptions,
): Promise<{ valid: boolean; reason?: "no_saved_login" | "signed_out"; memberNumber?: string }> {
  const res = await call<{
    valid: boolean;
    reason?: "no_saved_login" | "signed_out";
    memberNumber?: string;
  }>("checkSession", session, undefined, opts);
  if (res?.reason) return { valid: Boolean(res.valid), reason: res.reason };
  learnMember(session, res?.memberNumber);
  return res?.valid && typeof res.memberNumber === "string" && res.memberNumber !== ""
    ? { valid: true, memberNumber: res.memberNumber }
    : { valid: Boolean(res?.valid) };
}

/** The My Account page and the Honors card. */
export async function getAccount(
  session: HiltonSession,
  opts?: HiltonCallOptions,
): Promise<HonorsAccount> {
  const account = await call<HonorsAccount>("getAccount", session, undefined, opts);
  learnMember(session, account?.memberNumber);
  return account;
}

/** Stays and other points activity (the Activity page). */
export function listActivity(
  session: HiltonSession,
  args?: ActivityArgs,
  opts?: HiltonCallOptions,
): Promise<{ items: Array<StayActivity | OtherActivity>; warnings: string[] }> {
  return call("listActivity", session, args ?? {}, opts);
}

/** The member's own offers ("Your Offers", signed in). */
export function listMyOffers(
  session: HiltonSession,
  opts?: HiltonCallOptions,
): Promise<{ offers: Offer[]; warnings: string[] }> {
  return call("listMyOffers", session, undefined, opts);
}

/** The member's profile: username, name, emails, phones, addresses, special accounts. */
export function getProfile(session: HiltonSession, opts?: HiltonCallOptions): Promise<Profile> {
  return call<Profile>("getProfile", session, undefined, opts);
}

// ---------------------------------------------------------------------------
// Keeping a session alive
// ---------------------------------------------------------------------------

/** How often to probe. Hilton's refresh answer gives the access token 30 minutes
 * (`expires_in: 1800`) and the refresh 45 (`refresh_expires_in: 2700`); a session refreshed
 * every 20 minutes was measured alive past two hours (2026-12-12), and one left alone signed
 * out at about 30-40 minutes. Every 10 minutes leaves room for one missed probe. */
export const HILTON_PROBE_EVERY_SECONDS = 600;

/** Hilton's own session refresh, the call that pushes a signed-in session's life out. */
const REFRESH_URL = "https://www.hilton.com/dx-customer/auth/guests/refresh";
const ACCOUNT_PAGE = "https://www.hilton.com/en/hilton-honors/guest/my-account/";
const REFRESH_TIMEOUT_MS = 30_000;

/** One raw request from this process. The relay's own client (`@bowmark/fingerprint` when
 * installed), the same one a local run's hilton.com requests leave through. */
type RefreshSend = (req: {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body: Uint8Array;
  timeoutMs: number;
}) => Promise<{ status: number; setCookies: string[] }>;

let openRefreshSender: () => Promise<{ send: RefreshSend; close(): void }> = openControlSender;

/** @internal For tests: route the refresh request through `fn` instead of the network. */
export function __setHiltonRefreshForTests(fn: RefreshSend | null): void {
  openRefreshSender = fn ? async () => ({ send: fn, close: () => {} }) : openControlSender;
}

/** `Bearer <accessToken>` from the `webGuestToken` cookie (URL-encoded JSON), or null. */
function bearerOf(cookies: RunLocalCookie[]): string | null {
  const now = Date.now();
  for (const c of cookies) {
    if (c.name !== SESSION_COOKIE || (c.expires !== undefined && c.expires <= now)) continue;
    try {
      const parsed = JSON.parse(decodeURIComponent(c.value)) as {
        accessToken?: unknown;
        tokenType?: unknown;
      };
      if (typeof parsed.accessToken !== "string" || parsed.accessToken === "") continue;
      const type =
        typeof parsed.tokenType === "string" && /^[A-Za-z]+$/.test(parsed.tokenType)
          ? parsed.tokenType
          : "Bearer";
      return `${type} ${parsed.accessToken}`;
    } catch {}
  }
  return null;
}

/** Whether a browser would send this cookie to `url` (domain and path; expiry apart). */
function sentTo(c: RunLocalCookie, url: URL): boolean {
  const host = url.hostname.toLowerCase();
  const domainOk = c.hostOnly
    ? host === c.domain
    : host === c.domain || host.endsWith(`.${c.domain}`);
  const p = url.pathname;
  const pathOk =
    c.path === "/" || p === c.path || p.startsWith(c.path.endsWith("/") ? c.path : `${c.path}/`);
  return domainOk && pathOk;
}

/** The Cookie header a browser would send to `url` from this jar. */
function cookieHeaderFor(cookies: RunLocalCookie[], url: URL): string {
  const now = Date.now();
  return cookies
    .filter((c) => (c.expires === undefined || c.expires > now) && sentTo(c, url))
    .map((c) => `${c.name}=${c.value}`)
    .join("; ");
}

/** Ask Hilton to refresh the session, from this process. Only a 200 is merged: on a dead
 * session Hilton answers 401 and still sets a signed-out guest `webGuestToken`, which must
 * never overwrite a session that a later look may find alive. Never throws. */
async function refreshSession(session: HiltonSession): Promise<boolean> {
  const jar = decode(session.token);
  const auth = bearerOf(jar);
  if (!auth) return false;
  const url = new URL(REFRESH_URL);
  let sender: { send: RefreshSend; close(): void };
  try {
    sender = await openRefreshSender();
  } catch {
    return false;
  }
  try {
    const res = await sender.send({
      url,
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        origin: "https://www.hilton.com",
        referer: ACCOUNT_PAGE,
        "dx-platform": "web",
        authorization: auth,
        cookie: cookieHeaderFor(jar, url),
      },
      body: new TextEncoder().encode("{}"),
      timeoutMs: REFRESH_TIMEOUT_MS,
    });
    if (res.status !== 200) return false;
    const now = Date.now();
    const parsed = res.setCookies
      .map((line) => parseSetCookie(line, url))
      .filter((c): c is RunLocalCookie => c !== null);
    // A past expiry (Max-Age=0, Expires in 1970) is Hilton deleting the cookie, never a value.
    const gone = parsed.filter((c) => c.expires !== undefined && c.expires <= now);
    const set = parsed
      .filter((c) => !gone.includes(c))
      .map((c) => normalize(c))
      .filter((c): c is RunLocalCookie => c !== null);
    if (!set.some((c) => c.name === SESSION_COOKIE && c.value !== "")) return false;
    // Every stored copy the refresh request carried under a name Hilton re-set or deleted is
    // replaced, whatever its domain scope: a `.hilton.com` copy of the retired token left
    // beside a host-only new one would still be sent, and read as the bearer next time.
    const replaced = (c: RunLocalCookie) =>
      sentTo(c, url) && [...set, ...gone].some((u) => u.name === c.name && u.path === c.path);
    // Merged into the session AS IT IS NOW and written back at once: Hilton retires the old
    // token, so the rotated one must be what every later call sends.
    const merged = mergeJar(
      decode(session.token).filter((c) => !replaced(c)),
      set,
    );
    session.token = encode(merged);
    session.expiresAt = expiryOf(merged) ?? session.expiresAt;
    return true;
  } catch {
    return false;
  } finally {
    sender.close();
  }
}

export interface HiltonProbeResult {
  /** The member is still signed in. */
  alive: boolean;
  /** Why not, when `alive` is false. */
  reason?: "signed_out";
  /** The signed-in member's Hilton Honors number, when `alive`: which account this session is. */
  memberNumber?: string;
  /** Hilton re-set at least one cookie, and the session now holds it. Store the session. */
  refreshed: boolean;
  /** Hilton's session refresh accepted the session and issued a new token: its life was
   * pushed out by about 30 minutes. False when the refresh was refused or not reachable; the
   * session may still be alive (see `alive`), but it will not last unless a later probe
   * extends it. */
  extended: boolean;
  /** The session's cookies after the probe (the same as `HiltonSession.cookies(session)`). */
  cookies: RunLocalCookie[];
  /** The session's best-estimate expiry after the probe. */
  expiresAt: string | null;
  /** When the probe ran (ISO). */
  observedAt: string;
  /** Seconds until the next probe should run. */
  recommendedEverySeconds: number;
}

/** Keep a member's session alive, for a caller that schedules it itself (a cron, an
 * EventBridge rule). Two requests, both from your process: Hilton's own session refresh
 * (`POST /dx-customer/auth/guests/refresh`, the session's access token as the bearer), whose
 * new token is merged into the session at once, then the cheapest signed-in read (the
 * account page's data loader) to say whether the member is still signed in. It never changes
 * the account, never pauses for a sign-in, and answers `alive: false` for a session Hilton has
 * signed out. A refusal by Hilton's bot wall throws, because it says nothing about the session.
 *
 * The refresh RETIRES the old token. Store the session after every probe, and do not run
 * another call on the same session while a probe runs: one that started with the old token
 * can come back signed out.
 *
 * Measured 2026-12-12: a session refreshed every 20 minutes stayed signed in past two hours,
 * while Hilton's own page, left open and untouched, signed itself out 30 minutes after sign-in
 * and never refreshed. `GET /dx-customer/auth/tokenValidate` is not used: it answers 204 even
 * after the member is signed out and never extends the session. */
export async function probe(
  session: HiltonSession,
  opts?: HiltonCallOptions,
): Promise<HiltonProbeResult> {
  assertSession(session, "probe");
  const now = Date.now();
  const before = new Map(
    decode(session.token)
      .filter((c) => c.expires === undefined || c.expires > now)
      .map((c) => [cookieKey(c), `${c.value}\u0000${c.expires ?? ""}`]),
  );
  const extended = await refreshSession(session);
  let alive: boolean;
  let memberNumber: string | undefined;
  try {
    const check = await checkSession(session, opts);
    alive = check.valid;
    memberNumber = check.memberNumber;
  } catch (err) {
    // A run that paused for a sign-in is a signed-out member, which is an answer here.
    if ((err as { code?: string }).code !== "hilton_signed_out") throw err;
    alive = false;
  }
  const cookies = decode(session.token);
  // Refreshed = Hilton set a cookie this session did not already hold with that value and
  // expiry. Comparing the token instead would also count a locally expired cookie dropping out.
  const refreshed = cookies.some(
    (c) => before.get(cookieKey(c)) !== `${c.value}\u0000${c.expires ?? ""}`,
  );
  return {
    alive,
    ...(alive ? {} : { reason: "signed_out" as const }),
    ...(alive && memberNumber ? { memberNumber } : {}),
    refreshed,
    extended,
    cookies,
    expiresAt: session.expiresAt,
    observedAt: new Date().toISOString(),
    recommendedEverySeconds: HILTON_PROBE_EVERY_SECONDS,
  };
}

// ---------------------------------------------------------------------------
// The public reads, routed
// ---------------------------------------------------------------------------

/** Where a public read ran. `local`: from this process (`egress: "local"`, with
 * `@bowmark/fingerprint` a Chrome TLS fingerprint), from the caller's own IP. `bowmark`: on
 * Bowmark's network (its browsers and exits). */
export type HiltonRoute = "local" | "bowmark";

/** Which route ran a public read, attached to its result as `meta`. */
export interface HiltonRouteMeta {
  route: HiltonRoute;
  /** Set when `route` was not the first one tried: the automatic choice ran locally, this
   * machine's IP was refused, and the read ran again on Bowmark's network. */
  fallbackFrom?: HiltonRoute;
  /** The run's id, for a support question or a trace. */
  runId?: string;
  /** Set when the answer is real but narrower than asked, with no call failed: Hilton's function
   * said what it could not do (e.g. `usePoints` on a search prices in cash, with `fromPoints` as
   * Points Explorer's lowest reward). Read it before presenting the result as exactly what was
   * asked. A run where any call FAILED throws instead. */
  caveats?: string[];
  /** How long the run took on Bowmark's side, in milliseconds. */
  ms?: number;
}

/** A public read's options: where to send the run (as for the signed-in reads), plus `route`.
 * Leave `route` out (or `"auto"`) and each function picks: `getHotel`, `getRoomRates`,
 * `quoteStay` and a DATED `searchHotels` go to Bowmark's network, because Hilton answers them
 * only inside a real browser (measured 2026-12-13 from a datacenter and a home IP alike);
 * everything else runs locally. Name a route to force it. */
export type HiltonPublicOptions = HiltonCallOptions & { route?: HiltonRoute | "auto" };

/** A public read's result with the route that ran it. On an array (`suggestPlaces`,
 * `listCreditCards`) `meta` is an own property of the array: `console.log` shows it, and
 * `JSON.stringify` leaves it out, as it does every non-index key of an array. */
export type HiltonRouted<T> = T & { meta: HiltonRouteMeta };

export type HiltonPublicFn =
  | "suggestPlaces"
  | "searchHotels"
  | "getHotel"
  | "getRoomRates"
  | "quoteStay"
  | "listOffers"
  | "getOffer"
  | "listCreditCards";

/** The functions Hilton answers only inside a real browser. */
const BROWSER_ONLY: ReadonlySet<HiltonPublicFn> = new Set([
  "getHotel",
  "getRoomRates",
  "quoteStay",
]);

/** The route `auto` picks for `fn` called with `arg`. */
export function hiltonRouteFor(fn: HiltonPublicFn, arg?: unknown): HiltonRoute {
  if (BROWSER_ONLY.has(fn)) return "bowmark";
  if (fn === "searchHotels") {
    // Undated search (Points Explorer style) is answered browserless; a dated, priced one is not.
    const dates = (arg as { dates?: unknown } | undefined)?.dates;
    return dates !== undefined && dates !== null ? "bowmark" : "local";
  }
  return "local";
}

function argTextOf(fn: string, arg: unknown): string {
  if (arg === undefined) return "";
  try {
    const text = JSON.stringify(arg);
    return text === undefined ? "" : text;
  } catch (err) {
    throw new BowmarkError(
      `hilton.${fn} takes plain JSON arguments: ${err instanceof Error ? err.message : String(err)}`,
      { code: "hilton_bad_arguments" },
    );
  }
}

async function runPublic<T>(
  fn: HiltonPublicFn,
  argText: string,
  route: HiltonRoute,
  passed: Record<string, unknown>,
): Promise<{ envelope: RunEnvelope<T>; route: HiltonRoute }> {
  const script = `return await bowmark.providers.hilton.${fn}(${argText});`;
  const envelope = await runImpl<T>(script, {
    ...passed,
    ...(route === "local" ? { egress: "local" as const } : {}),
  });
  return { envelope, route };
}

/** Hilton's bot defence refused a browserless read made from this process's own address
 * (`localAddressRefused` in `packages/providers/hilton/rates-local.ts`). The provider marks that
 * failure the caller's, because the caller's egress choice is the whole difference, so without
 * this it reads as `hilton_bad_arguments`: "the hotel code you passed is wrong", for a hotel
 * code that is right. It is an egress refusal, so automatic routing runs the read again on
 * Bowmark's network. Matched on the sentence, which both ends of this package own. */
const LOCAL_EGRESS_OPENING = "hilton.com's bot defence refused";
const LOCAL_EGRESS_SENTENCE = "this read runs browserless from your own address";
/** Both halves, and the opening ANCHORED: Hilton's argument complaints quote back what the
 * caller passed (`Hilton's search does not know the place "…"`), so a place holding the
 * sentence would otherwise turn a bad argument into an egress refusal and buy a browser run. */
function saysLocalEgressRefused(text: unknown): boolean {
  return (
    typeof text === "string" &&
    text.replace(/^Error:\s*/, "").startsWith(LOCAL_EGRESS_OPENING) &&
    text.includes(LOCAL_EGRESS_SENTENCE)
  );
}
function localEgressRefused(envelope: RunEnvelope<unknown>): boolean {
  const failures = (envelope.incomplete as { failures?: unknown } | undefined)?.failures;
  if (Array.isArray(failures) && failures.length > 0) {
    return failures.every((f) => saysLocalEgressRefused((f as { error?: unknown })?.error));
  }
  return saysLocalEgressRefused(envelope.error);
}

/** This machine's address was refused: the diagnosis said so (`verdict: "ip"`, set even when the
 * provider's error names no host), the error carries the `egress_ip_blocked` prefix, or Hilton's
 * bot defence refused the browserless read this process made. */
function ipRefused(envelope: RunEnvelope<unknown>): boolean {
  return (
    envelope.diagnosis?.verdict === "ip" ||
    (typeof envelope.error === "string" && envelope.error.startsWith("egress_ip_blocked")) ||
    localEgressRefused(envelope)
  );
}

function okResult<T>(envelope: RunEnvelope<T>): boolean {
  return (
    envelope.ok &&
    (envelope.status === "ok" || envelope.status === undefined) &&
    "result" in envelope
  );
}

function withMeta<T>(result: T, meta: HiltonRouteMeta): HiltonRouted<T> {
  if (result !== null && typeof result === "object") {
    // A copy, so a result the run hands out twice (or freezes) is never changed under anyone.
    const copy = (Array.isArray(result) ? [...result] : { ...result }) as T;
    Object.defineProperty(copy, "meta", {
      value: meta,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    return copy as HiltonRouted<T>;
  }
  // A provider read always answers an object or an array; anything else is a broken answer.
  throw new BowmarkError(`hilton: the run answered ${JSON.stringify(result)}, not a result`, {
    code: "hilton_call_failed",
  });
}

/** A `partial` run whose calls all answered, and whose only report is a function's own caveat
 * (`incomplete.degraded[].warnings`, no `failures`): the data is real, so it is returned with the
 * caveats rather than thrown away. Anything else that is not `ok` stays a failure. */
function caveatsOnly(envelope: RunEnvelope<unknown>): string[] | null {
  if (!envelope.ok || envelope.status !== "partial" || !("result" in envelope)) return null;
  const inc = envelope.incomplete as { failures?: unknown; degraded?: unknown } | undefined;
  if (Array.isArray(inc?.failures) && inc.failures.length > 0) return null;
  if (!Array.isArray(inc?.degraded) || inc.degraded.length === 0) return null;
  const out: string[] = [];
  for (const d of inc.degraded) {
    const w = (d as { warnings?: unknown })?.warnings;
    if (!Array.isArray(w) || w.length === 0 || !w.every((x) => typeof x === "string")) return null;
    out.push(...(w as string[]));
  }
  return out;
}

async function publicCall<T>(
  fn: HiltonPublicFn,
  arg: unknown,
  opts: HiltonPublicOptions | undefined,
): Promise<HiltonRouted<T>> {
  const argText = argTextOf(fn, arg);
  const asked = opts?.route ?? "auto";
  if (asked !== "auto" && asked !== "local" && asked !== "bowmark") {
    throw new BowmarkError(
      `hilton.${fn}: route must be "auto", "local" or "bowmark", not ${JSON.stringify(asked)}`,
      { code: "hilton_bad_arguments" },
    );
  }
  // Route on what the run will actually receive (a function-valued or `toJSON` field is gone
  // after JSON), never on the caller's raw object.
  const sent: unknown = argText === "" ? undefined : JSON.parse(argText);
  const first: HiltonRoute = asked === "auto" ? hiltonRouteFor(fn, sent) : asked;
  const passed: Record<string, unknown> = {};
  for (const k of PASS_THROUGH) if (opts && opts[k] !== undefined) passed[k] = opts[k];

  let { envelope, route } = await runPublic<T>(fn, argText, first, passed);
  let fallbackFrom: HiltonRoute | undefined;
  // Automatic routing only: a local read this machine's IP was refused on runs again once on
  // Bowmark's network. A route the caller named is never second-guessed.
  if (
    !okResult(envelope) &&
    asked === "auto" &&
    route === "local" &&
    ipRefused(envelope) &&
    !opts?.signal?.aborted
  ) {
    fallbackFrom = "local";
    ({ envelope, route } = await runPublic<T>(fn, argText, "bowmark", passed));
  }
  const meta: HiltonRouteMeta = {
    route,
    ...(fallbackFrom ? { fallbackFrom } : {}),
    ...(envelope.runId ? { runId: envelope.runId } : {}),
    ...(typeof envelope.ms === "number" ? { ms: envelope.ms } : {}),
  };
  if (okResult(envelope)) return withMeta(envelope.result as T, meta);
  const caveats = caveatsOnly(envelope);
  if (caveats) return withMeta(envelope.result as T, { ...meta, caveats });

  const message =
    envelope.error ||
    envelope.incomplete?.summary ||
    `the run answered ${envelope.status ?? "not ok"} with no result`;
  const where = fallbackFrom
    ? `route ${route}, after this machine's IP was refused on route ${fallbackFrom}`
    : `route ${route}`;
  const err = new BowmarkError(`hilton.${fn} (${where}): ${message}`, {
    code: ipRefused(envelope)
      ? "egress_ip_blocked"
      : badArguments(envelope)
        ? "hilton_bad_arguments"
        : "hilton_call_failed",
    logs: envelope.logs ?? [],
    path: `bowmark.providers.hilton.${fn}`,
  });
  Object.defineProperty(err, "envelope", { value: envelope, enumerable: false });
  Object.defineProperty(err, "meta", { value: meta, enumerable: false });
  throw err;
}

/** Places and hotels matching what the member typed, as hilton.com's search box suggests them.
 * Runs locally. */
export function suggestPlaces(
  args: BowmarkProvider_hilton.HiltonSuggestPlacesArgs,
  opts?: HiltonPublicOptions,
): Promise<HiltonRouted<BowmarkProvider_hilton.HiltonPlaceSuggestion[]>> {
  return publicCall("suggestPlaces", args, opts);
}

/** Hotels around a place. Undated (no `dates`, Points Explorer style) runs locally; dated and
 * priced runs on Bowmark's network. */
export function searchHotels(
  args: BowmarkProvider_hilton.HiltonSearchHotelsArgs,
  opts?: HiltonPublicOptions,
): Promise<HiltonRouted<BowmarkProvider_hilton.HiltonSearchHotelsResult>> {
  return publicCall("searchHotels", args, opts);
}

/** One hotel's details. Runs on Bowmark's network. */
export function getHotel(
  args: BowmarkProvider_hilton.HiltonGetHotelArgs,
  opts?: HiltonPublicOptions,
): Promise<HiltonRouted<BowmarkProvider_hilton.HiltonHotel>> {
  return publicCall("getHotel", args, opts);
}

/** Live room rates for a stay. Runs on Bowmark's network. */
export function getRoomRates(
  args: BowmarkProvider_hilton.HiltonRoomRatesArgs,
  opts?: HiltonPublicOptions,
): Promise<HiltonRouted<BowmarkProvider_hilton.HiltonRoomRates>> {
  return publicCall("getRoomRates", args, opts);
}

/** A stay priced up to Hilton's summary page (never checkout). Runs on Bowmark's network. */
export function quoteStay(
  args: BowmarkProvider_hilton.HiltonQuoteStayArgs,
  opts?: HiltonPublicOptions,
): Promise<HiltonRouted<BowmarkProvider_hilton.HiltonStayQuote>> {
  return publicCall("quoteStay", args, opts);
}

/** Hilton's public offers, with category and brand filters. Runs locally. */
export function listOffers(
  args?: BowmarkProvider_hilton.HiltonListOffersArgs,
  opts?: HiltonPublicOptions,
): Promise<HiltonRouted<BowmarkProvider_hilton.HiltonOffersResult>> {
  return publicCall("listOffers", args ?? {}, opts);
}

/** One offer's full details. Runs locally. */
export function getOffer(
  args: BowmarkProvider_hilton.HiltonGetOfferArgs,
  opts?: HiltonPublicOptions,
): Promise<HiltonRouted<BowmarkProvider_hilton.HiltonOfferDetails>> {
  return publicCall("getOffer", args, opts);
}

/** Hilton's co-branded credit cards. Runs locally. */
export function listCreditCards(
  opts?: HiltonPublicOptions,
): Promise<HiltonRouted<BowmarkProvider_hilton.HiltonCreditCard[]>> {
  return publicCall("listCreditCards", undefined, opts);
}
