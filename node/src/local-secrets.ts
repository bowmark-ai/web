// Credentials, cookies and session tokens that never leave the caller's process.
//
// With `egress: "local"` the caller's own Node process sends every request a run makes
// (`local-relay.ts`). This module is what lets that process hold the SENSITIVE half of a
// signed-in run itself, so Bowmark's servers only ever see stand-ins:
//
//   - SECRETS. `local.secrets` maps a name to a value and the hosts it may be sent to. The
//     server learns the names only (in the channel's auth frame). A script or provider calls
//     `bowmark.secret("name")` and gets a MARKER, `BOWMARK-SECRET.<name>.END`, which flows
//     through the server's code as an ordinary string. Just before a request leaves this
//     process the marker is replaced with the value, in the URL, the headers (Basic auth
//     decoded and re-encoded) and the body (URL-encoded in a form body, JSON-escaped in a
//     JSON one), and ONLY when the request's host AND port match that secret's `hosts` (a
//     pattern with no port matches only the default port) AND the request is https. Plain
//     http carries a value only to a host the caller put on `allowPrivate`. Anything else is
//     refused before anything is sent, on every redirect hop, so an https page redirecting to
//     http loses what it carried. The binding is decided here, from the caller's own option:
//     nothing the server sends can widen it.
//   - SCRUBBING. Before an answer goes back, every secret value (raw, URL-encoded,
//     form-encoded, base64, JSON-escaped, HTML-escaped) in the headers, the final URL and the
//     body is replaced by its marker. A redirect `Location` is scrubbed before it is followed,
//     so a value the site echoed into a redirect is re-bound to its hosts on the next hop.
//   - THE COOKIE JAR (`local.session`). Every Set-Cookie is kept here. The server gets each
//     cookie's name with a stand-in value, `BOWMARK-COOKIE.<id>.END`. This process attaches
//     the jar's cookies to each request by the usual domain, path, secure and expiry rules,
//     and swaps any stand-in the server put in a Cookie header for the real value (refused
//     when the cookie does not belong to the request's host, or the request is not https).
//     Over plain http the jar attaches nothing, whatever a cookie's Secure flag says.
//   - SESSION TOKENS. A request may carry `x-bowmark-local-tokens` (stripped before sending):
//     a JSON list of `{ json: "$.access_token", as: "name", hosts: [...] }` or
//     `{ header: "x-auth-token", as, hosts }`. The value found in the answer is kept here,
//     replaced by a secret marker, and substituted later like a caller secret, bound to its
//     hosts, which must sit inside the answering site's own domain. Response headers named
//     like an auth or session token are protected the same way without a hint.
//
// The limit, stated so nobody relies past it: a token the site returns that no hint names and
// that does not look like one passes through to the server like any other page content.

/** A secret's marker as the server's code holds it. */
export function secretMarker(name: string): string {
  return `BOWMARK-SECRET.${name}.END`;
}

/** A cookie's stand-in value as the server's code holds it. */
export function cookieStandIn(id: string): string {
  return `BOWMARK-COOKIE.${id}.END`;
}

const SECRET_MARKER = /BOWMARK-SECRET\.([A-Za-z0-9_]{1,64})\.END/g;
// Case-insensitive on purpose: a URL parser lowercases a host, so a marker written into one
// arrives as "bowmark-secret." and must still be caught.
const ANY_SECRET_MARKER = /BOWMARK-SECRET\.[^\s"'&;,]*/i;
const COOKIE_STAND_IN = /BOWMARK-COOKIE\.([0-9a-f]{16})\.END/g;
const ANY_COOKIE_STAND_IN = /BOWMARK-COOKIE\./i;

/** The request header a provider names its session tokens in. Never sent. */
export const LOCAL_TOKENS_HEADER = "x-bowmark-local-tokens";

const NAME = /^[A-Za-z0-9_]{1,64}$/;
/** A value shorter than this would scrub ordinary words out of every page. */
export const LOCAL_SECRET_MIN_CHARS = 4;
/** A cookie whose whole value is one of these words is not scrubbed out of answers: it is a
 * flag, not a credential. Hilton sets `loggedIn=true`, and scrubbing "true" out of its signed-in
 * loader data turned every JSON boolean into a stand-in, so all five signed-in reads failed to
 * decode on a caller-held session (2026-12-11 18:55, runs e6070cd9 and 31ec9240). Only literal
 * words: a short session id (ColdFusion's CFID is 5-8 digits) is still scrubbed. Its Set-Cookie
 * line still reaches the server as a stand-in either way. */
export const LOCAL_COOKIE_FLAG_VALUE = /^(?:true|false|null|undefined|none|yes|no|on|off)$/i;
/** How many secrets one run may declare. */
export const LOCAL_SECRETS_MAX = 64;
/** How many tokens one run may capture. */
const LOCAL_TOKENS_MAX = 64;
/** How many cookies the jar holds. */
const JAR_MAX = 3000;

// ── Host patterns ───────────────────────────────────────────────────────────────────────

/** `example.com` (that host only) or `*.example.com` (any host under it, not the apex),
 * optionally with a port (`example.com:8443`). With no port a pattern matches only the
 * scheme's default port (443 for https, 80 for plain http to an `allowPrivate` host). */
export interface HostPattern {
  base: string;
  wildcard: boolean;
  port?: number;
}

/** The port a request goes to: its own, else its scheme's default. */
export function requestPort(url: URL): number {
  if (url.port) return Number(url.port);
  return url.protocol === "http:" ? 80 : 443;
}

function defaultPort(url: URL): number {
  return url.protocol === "http:" ? 80 : 443;
}

function normalHost(host: string): string {
  return host
    .toLowerCase()
    .replace(/\.$/, "")
    .replace(/^\[|\]$/g, "");
}

export function parseHostPattern(raw: unknown, where: string): HostPattern {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new Error(`${where} must be a host name like "example.com" or "*.example.com".`);
  }
  let text = raw.trim().toLowerCase();
  let port: number | undefined;
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(text);
  const hostPort = /^([^:]+):(\d+)$/.exec(text);
  const portText = bracketed ? bracketed[2] : hostPort ? hostPort[2] : undefined;
  if (bracketed) text = bracketed[1] as string;
  else if (hostPort) text = hostPort[1] as string;
  if (portText !== undefined) {
    port = Number(portText);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`${where} "${raw}" names a port outside 1 to 65535.`);
    }
  }
  text = normalHost(text);
  const wildcard = text.startsWith("*.");
  const base = wildcard ? text.slice(2) : text;
  if (!/^[a-z0-9.:-]+$/.test(base) || base.includes("*") || base === "" || !base.includes(".")) {
    throw new Error(
      `${where} "${raw}" is not a host name. Write an exact host ("login.example.com") or a wildcard ("*.example.com"); a bare suffix like "*.com" is not allowed.`,
    );
  }
  if (wildcard && base.split(".").length < 2) {
    throw new Error(`${where} "${raw}" is too broad.`);
  }
  return port === undefined ? { base, wildcard } : { base, wildcard, port };
}

/** Does `url` match one of the patterns, host AND port? A pattern with no port matches only
 * the scheme's default port, so a secret for `*.example.com` never reaches `:8443`. */
export function hostMatches(patterns: readonly HostPattern[], url: URL): boolean {
  const h = normalHost(url.hostname);
  const port = requestPort(url);
  return patterns.some(
    (p) =>
      (p.wildcard ? h.endsWith(`.${p.base}`) : h === p.base) &&
      port === (p.port ?? defaultPort(url)),
  );
}

function describePatterns(patterns: readonly HostPattern[]): string {
  return patterns
    .map((p) => {
      const host = p.wildcard ? `*.${p.base}` : p.base.includes(":") ? `[${p.base}]` : p.base;
      return p.port === undefined ? host : `${host}:${p.port}`;
    })
    .join(", ");
}

/** How a request URL is described in a refusal: host, plus a port that is not the default. */
function describeTarget(url: URL): string {
  return url.port ? `${url.hostname}:${url.port}` : url.hostname;
}

// ── Caller options ──────────────────────────────────────────────────────────────────────

/** One entry of `local.secrets`, as a caller writes it. */
export interface LocalSecretOption {
  value: string;
  hosts: readonly string[];
}

/** One cookie as the jar stores it, and as `cookieStore` receives and returns it. */
export interface StoredCookie {
  name: string;
  value: string;
  /** Lower case, no leading dot. */
  domain: string;
  /** True: sent to `domain` exactly. False: to `domain` and every host under it. */
  hostOnly: boolean;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  /** Milliseconds since the epoch; absent for a session cookie. */
  expires?: number;
}

/** Where the jar is loaded from when the channel opens and saved to when the run ends. */
export interface LocalCookieStore {
  get(): StoredCookie[] | null | undefined | Promise<StoredCookie[] | null | undefined>;
  set(cookies: StoredCookie[]): void | Promise<void>;
}

export interface LocalSecret {
  value: string;
  hosts: HostPattern[];
  /** `caller`: from `local.secrets`. `token`: captured from an answer during the run. */
  kind: "caller" | "token";
}

/** Check `local.secrets` and return the parsed map. Throws a plain sentence on any fault. */
export function parseLocalSecrets(raw: unknown): Map<string, LocalSecret> {
  const out = new Map<string, LocalSecret>();
  if (raw === undefined) return out;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(
      'local.secrets must be an object like { site_password: { value: process.env.SITE_PASSWORD, hosts: ["login.example.com"] } }.',
    );
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > LOCAL_SECRETS_MAX) {
    throw new Error(`local.secrets takes at most ${LOCAL_SECRETS_MAX} secrets.`);
  }
  for (const [name, entry] of entries) {
    if (!NAME.test(name)) {
      throw new Error(
        `local.secrets name "${name}" must be 1 to 64 letters, digits or underscores.`,
      );
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`local.secrets.${name} must be an object with value and hosts.`);
    }
    const { value, hosts, ...rest } = entry as Record<string, unknown>;
    const extra = Object.keys(rest);
    if (extra.length) {
      throw new Error(
        `local.secrets.${name} does not take ${extra.map((k) => `"${k}"`).join(", ")}; it takes value and hosts.`,
      );
    }
    if (typeof value !== "string") {
      throw new Error(
        `local.secrets.${name}.value must be a string, and got ${value === undefined ? "nothing (is the environment variable set?)" : `a ${typeof value}`}.`,
      );
    }
    if (value.length < LOCAL_SECRET_MIN_CHARS) {
      throw new Error(
        `local.secrets.${name}.value is shorter than ${LOCAL_SECRET_MIN_CHARS} characters, too short to keep out of every answer.`,
      );
    }
    if (/[\r\n\0]/.test(value)) {
      throw new Error(`local.secrets.${name}.value carries a line break or a NUL character.`);
    }
    if (value.includes("BOWMARK-SECRET.") || value.includes("BOWMARK-COOKIE.")) {
      throw new Error(`local.secrets.${name}.value carries a Bowmark marker.`);
    }
    if (!Array.isArray(hosts) || hosts.length === 0) {
      throw new Error(
        `local.secrets.${name}.hosts must list the hosts this value may be sent to, like ["login.example.com", "*.example.com"].`,
      );
    }
    out.set(name, {
      value,
      hosts: hosts.map((h, i) => parseHostPattern(h, `local.secrets.${name}.hosts[${i}]`)),
      kind: "caller",
    });
  }
  return out;
}

/** Check `local.cookieStore`. */
export function parseCookieStore(raw: unknown): LocalCookieStore | null {
  if (raw === undefined || raw === null) return null;
  const s = raw as Partial<LocalCookieStore>;
  if (typeof s !== "object" || typeof s.get !== "function" || typeof s.set !== "function") {
    throw new Error(
      "local.cookieStore must be an object with get() returning the saved cookies (or nothing) and set(cookies) saving them.",
    );
  }
  return s as LocalCookieStore;
}

// ── Encodings, for substitution and scrubbing ───────────────────────────────────────────

const enc = new TextEncoder();
const dec = new TextDecoder();

function utf8Base64(text: string): string {
  return bytesBase64(enc.encode(text));
}

function bytesBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

/** application/x-www-form-urlencoded, as URLSearchParams writes it: everything but
 * letters, digits and `*-._` is escaped, and a space is `+`. */
function formEncode(value: string): string {
  return encodeURIComponent(value)
    .replace(/[!'()~]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/%20/g, "+");
}

function jsonEscape(value: string): string {
  return JSON.stringify(value).slice(1, -1);
}

function htmlEscape(value: string, apostrophe: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, apostrophe);
}

/** The base64 text a value becomes inside a longer base64 string, at each of the three byte
 * alignments it can start on: only the characters that depend on the value alone. */
function base64Cores(value: string): string[] {
  const bytes = enc.encode(value);
  const out: string[] = [];
  for (let k = 0; k < 3; k++) {
    const padded = new Uint8Array(k + bytes.length);
    padded.set(bytes, k);
    const whole = Math.floor(padded.length / 3) * 3;
    let core = bytesBase64(padded.subarray(0, whole));
    if (k > 0) core = core.slice(4);
    if (core.length >= 8) out.push(core, core.replace(/\+/g, "-").replace(/\//g, "_"));
  }
  return out;
}

/** Every form a value may take in an answer, longest first, so a longer form is replaced
 * before a shorter one inside it. */
export function valueForms(value: string): string[] {
  const forms = new Set<string>([
    value,
    encodeURIComponent(value),
    formEncode(value),
    encodeURIComponent(value).replace(/%20/g, "+"),
    encodeURI(value),
    jsonEscape(value),
    htmlEscape(value, "&#39;"),
    htmlEscape(value, "&#x27;"),
    htmlEscape(value, "&apos;"),
    utf8Base64(value),
    utf8Base64(value).replace(/=+$/, ""),
    ...base64Cores(value),
  ]);
  return [...forms]
    .filter((f) => f.length >= LOCAL_SECRET_MIN_CHARS)
    .sort((a, b) => b.length - a.length);
}

function indexOfBytes(hay: Uint8Array, needle: Uint8Array, from: number): number {
  const first = needle[0];
  const last = hay.length - needle.length;
  outer: for (
    let i = hay.indexOf(first as number, from);
    i !== -1 && i <= last;
    i = hay.indexOf(first as number, i + 1)
  ) {
    for (let j = 1; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

/** One form of a value to scrub, and whether it is a cookie's (replaced on token edges only). */
type ScrubForm = { form: string; marker: string; cookie: boolean };

/** What to put where `needle` occurs at `at` in `hay`: the replacement, or null to leave that
 * occurrence as it is. */
type Pick<T> = (hay: T, at: number, end: number) => T | null;

function replaceBytes(hay: Uint8Array, needle: Uint8Array, pick: Pick<Uint8Array>): Uint8Array {
  let at = indexOfBytes(hay, needle, 0);
  if (at === -1) return hay;
  const parts: Uint8Array[] = [];
  let from = 0;
  let size = 0;
  while (at !== -1) {
    const with_ = pick(hay, at, at + needle.length);
    if (!with_) {
      at = indexOfBytes(hay, needle, at + 1);
      continue;
    }
    parts.push(hay.subarray(from, at), with_);
    size += at - from + with_.length;
    from = at + needle.length;
    at = indexOfBytes(hay, needle, from);
  }
  if (parts.length === 0) return hay;
  parts.push(hay.subarray(from));
  size += hay.length - from;
  const out = new Uint8Array(size);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function replaceText(hay: string, needle: string, pick: Pick<string>): string {
  let at = hay.indexOf(needle);
  if (at === -1) return hay;
  let out = "";
  let from = 0;
  while (at !== -1) {
    const with_ = pick(hay, at, at + needle.length);
    if (with_ === null) {
      at = hay.indexOf(needle, at + 1);
      continue;
    }
    out += hay.slice(from, at) + with_;
    from = at + needle.length;
    at = hay.indexOf(needle, from);
  }
  return out + hay.slice(from);
}

// ── Where a cookie value stands in an answer ───────────────────────────────────────────

const JSON_BEFORE_VALUE = new Set([0x3a, 0x5b, 0x2c]); // : [ ,
const JSON_AFTER_VALUE = new Set([0x2c, 0x5d, 0x7d]); // , ] }

function isDigit(c: number): boolean {
  return c >= 0x30 && c <= 0x39;
}

function isJsonSpace(c: number): boolean {
  return c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;
}

/** How a cookie value found at [at, end) is replaced, judged by its neighbours (`code(i)` is
 * the char or byte at i, -1 outside). Only a digits-only value is judged; any other value is
 * replaced wherever it occurs, as before (a session id after `%3D` or `\u003d` is still a
 * session id). A run of digits glued to more digits is part of another number (a 5-digit CFID
 * inside a price): "skip". In a JSON document, a run of digits standing as a whole JSON number
 * outside any string becomes a quoted stand-in, or the answer no longer parses
 * (lastVisit=1733961234567 echoed as `"t":1733961234567`): "quote". Else "plain". */
export function cookieOccurrence(
  form: string,
  code: (i: number) => number,
  at: number,
  end: number,
  jsonDocument: boolean,
  insideString: (at: number) => boolean,
): "skip" | "quote" | "plain" {
  if (!/^[0-9]+$/.test(form)) return "plain";
  if ((isDigit(code(at - 1)) && !endsEscape(code, at)) || isDigit(code(end))) return "skip";
  if (!jsonDocument) return "plain";
  let i = at - 1;
  while (isJsonSpace(code(i))) i--;
  let j = end;
  while (isJsonSpace(code(j))) j++;
  const before = code(i);
  const after = code(j);
  if (
    JSON_BEFORE_VALUE.has(before) &&
    (after === -1 || JSON_AFTER_VALUE.has(after)) &&
    // Digits between commas inside a JSON string ("ids":"12345,678") are already in quotes.
    !insideString(at)
  ) {
    return "quote";
  }
  return "plain";
}

function isHex(c: number): boolean {
  return isDigit(c) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);
}

/** Does an escape end just before `at`: `%22`, a double-encoded `%2522`, `\u0027`, `\x20` or
 * an octal `\042`? Its last digit is not part of a number, so a value after it is a token of
 * its own and is scrubbed. Read generously: a false "escape" only scrubs, as before. */
function endsEscape(code: (i: number) => number, at: number): boolean {
  const BACKSLASH = 0x5c;
  let k = at - 1;
  while (k >= at - 16 && isHex(code(k))) k--;
  if (k === at - 1) return false;
  const c = code(k);
  if (c === 0x25 || c === BACKSLASH) return true;
  const lower = c | 0x20;
  return (lower === 0x75 || lower === 0x78) && code(k - 1) === BACKSLASH;
}

/** Does this text start like a JSON object or array? Only then is a bare number quoted. */
function looksLikeJson(code: (i: number) => number): boolean {
  let i = 0;
  while (isJsonSpace(code(i))) i++;
  return code(i) === 0x7b || code(i) === 0x5b;
}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

function isUtf8(bytes: Uint8Array): boolean {
  try {
    strictUtf8.decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/** Answers "is position `at` inside a JSON string?" for positions asked in increasing order,
 * scanning each char once. Escapes are honoured; outside JSON the answer is a guess, which
 * costs at most a pair of quotes around a stand-in. */
function stringTracker(code: (i: number) => number): (at: number) => boolean {
  let pos = 0;
  let inside = false;
  return (at) => {
    for (; pos < at; pos++) {
      const c = code(pos);
      if (inside && c === 0x5c) pos++;
      else if (c === 0x22) inside = !inside;
    }
    return inside;
  };
}

// ── Refusals ────────────────────────────────────────────────────────────────────────────

/** A request refused because it would have sent a secret or a cookie somewhere it does not
 * belong, or named one this process does not hold. Nothing was sent. */
export class SecretRefusal extends Error {
  constructor(reason: string) {
    super(`refused: ${reason}`);
    this.name = "SecretRefusal";
  }
}

// ── The vault: one run's secrets, tokens and cookies ────────────────────────────────────

/** A token the server asked to keep local, from `x-bowmark-local-tokens`. */
interface TokenHint {
  json?: string;
  header?: string;
  as: string;
  hosts: HostPattern[];
}

export class LocalVault {
  readonly secrets: Map<string, LocalSecret>;
  readonly session: boolean;
  private readonly jar = new Map<string, StoredCookie & { id: string }>();
  private readonly byId = new Map<string, string>();
  private scrubForms: ScrubForm[] | null = null;

  /** Hosts a value may reach over plain http: the caller's own `allowPrivate` list. */
  private readonly plainOk: (host: string) => boolean;

  constructor(
    opts: {
      secrets?: Map<string, LocalSecret>;
      session?: boolean;
      /** True for a host the caller listed on `allowPrivate`. Every other host is https only. */
      plainHttpAllowed?: (host: string) => boolean;
    } = {},
  ) {
    this.secrets = opts.secrets ?? new Map();
    this.session = opts.session === true;
    this.plainOk = opts.plainHttpAllowed ?? (() => false);
  }

  /** May a secret, token or cookie travel on this request at all? Only over https, or plain
   * http to a host the caller listed on `allowPrivate`. Decided per hop, so an https page that
   * redirects to http loses everything it carried. */
  private encrypted(url: URL): boolean {
    return url.protocol === "https:" || (url.protocol === "http:" && this.plainOk(url.hostname));
  }

  /** True when this run keeps anything locally, so its failures never fall back. */
  get active(): boolean {
    return this.secrets.size > 0 || this.session;
  }

  /** The names the server may know: the caller's secret names. Values never leave. */
  names(): string[] {
    return [...this.secrets].filter(([, s]) => s.kind === "caller").map(([n]) => n);
  }

  // ── Outgoing ────────────────────────────────────────────────────────────────────────

  /** Does this request carry anything this process must fill in or keep? */
  static carriesMarker(text: string): boolean {
    return ANY_SECRET_MARKER.test(text) || ANY_COOKIE_STAND_IN.test(text);
  }

  private valueFor(name: string, url: URL): string {
    const s = this.secrets.get(name);
    if (!s) {
      throw new SecretRefusal(
        `the request names a secret "${name}" that this process was not given (local.secrets), so it was not sent`,
      );
    }
    const what = s.kind === "token" ? "session token" : "secret";
    if (!this.encrypted(url)) {
      throw new SecretRefusal(
        `the ${what} "${name}" is sent only over https, and this request is ${url.protocol.replace(":", "")} to ${describeTarget(url)}, so it was not sent`,
      );
    }
    if (!hostMatches(s.hosts, url)) {
      throw new SecretRefusal(
        `the ${what} "${name}" may be sent only to ${describePatterns(s.hosts)}, and this request is to ${describeTarget(url)}, so it was not sent`,
      );
    }
    return s.value;
  }

  /** Replace every marker in `text` for a request to `host`, each value encoded by `encode`.
   * A marker that does not parse as one this process could hold is refused. */
  private fill(text: string, url: URL, encode: (v: string) => string): string {
    const out = text.replace(SECRET_MARKER, (_m, name: string) => encode(this.valueFor(name, url)));
    if (ANY_SECRET_MARKER.test(out)) {
      throw new SecretRefusal("the request carries a malformed secret marker, so it was not sent");
    }
    return out;
  }

  /** The URL with its markers filled in, URL-encoded. A marker in the host is refused. */
  fillUrl(url: URL): URL {
    if (!LocalVault.carriesMarker(url.href)) return url;
    if (/bowmark-(secret|cookie)\./i.test(url.host)) {
      throw new SecretRefusal(
        "a secret marker may not stand in a request's host, so it was not sent",
      );
    }
    if (ANY_COOKIE_STAND_IN.test(url.href)) {
      throw new SecretRefusal("a cookie stand-in may not be sent in a URL, so it was not sent");
    }
    return new URL(this.fill(url.href, url, encodeURIComponent));
  }

  /** Headers with markers filled in (Basic credentials decoded and re-encoded), cookie
   * stand-ins swapped for their values, and the jar's cookies attached. */
  fillHeaders(headers: Record<string, string>, url: URL): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [name, value] of Object.entries(headers)) {
      if (name === LOCAL_TOKENS_HEADER) continue;
      if (name === "cookie") continue;
      let filled = value;
      const basic = /^basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(value);
      if (basic) {
        let decoded: string | null = null;
        try {
          decoded = dec.decode(Uint8Array.from(atob(basic[1] as string), (c) => c.charCodeAt(0)));
        } catch {
          decoded = null;
        }
        if (decoded !== null && LocalVault.carriesMarker(decoded)) {
          filled = `Basic ${utf8Base64(this.fill(decoded, url, (v) => v))}`;
        }
      }
      if (ANY_COOKIE_STAND_IN.test(filled)) {
        throw new SecretRefusal(
          `a cookie stand-in may be sent only in a Cookie header, not in ${name}, so it was not sent`,
        );
      }
      filled = this.fill(filled, url, (v) => v);
      if (/[\r\n\0]/.test(filled)) {
        throw new SecretRefusal(`header ${name} would carry a line break, so it was not sent`);
      }
      out[name] = filled;
    }
    const cookie = this.cookieHeader(headers.cookie, url);
    if (cookie) out.cookie = cookie;
    return out;
  }

  /** The body with markers filled in: URL-encoded in a form body, JSON-escaped in a JSON
   * body, as written in anything else. */
  fillBody(body: string, headers: Record<string, string>, url: URL): string {
    if (!LocalVault.carriesMarker(body)) return body;
    if (ANY_COOKIE_STAND_IN.test(body)) {
      throw new SecretRefusal(
        "a cookie stand-in may not be sent in a request body, so it was not sent",
      );
    }
    const type = (headers["content-type"] ?? "").toLowerCase();
    const encode = type.includes("application/x-www-form-urlencoded")
      ? formEncode
      : type.includes("json")
        ? jsonEscape
        : (v: string) => v;
    return this.fill(body, url, encode);
  }

  // ── The jar ─────────────────────────────────────────────────────────────────────────

  private static key(c: { domain: string; path: string; name: string }): string {
    return `${c.domain}\u0000${c.path}\u0000${c.name}`;
  }

  private static domainMatches(c: StoredCookie, host: string): boolean {
    const h = normalHost(host);
    return c.hostOnly ? h === c.domain : h === c.domain || h.endsWith(`.${c.domain}`);
  }

  private static pathMatches(cookiePath: string, requestPath: string): boolean {
    if (requestPath === cookiePath) return true;
    if (!requestPath.startsWith(cookiePath)) return false;
    return cookiePath.endsWith("/") || requestPath[cookiePath.length] === "/";
  }

  private live(now = Date.now()): (StoredCookie & { id: string })[] {
    const out: (StoredCookie & { id: string })[] = [];
    for (const [k, c] of this.jar) {
      if (c.expires !== undefined && c.expires <= now) {
        this.jar.delete(k);
        this.byId.delete(c.id);
        continue;
      }
      out.push(c);
    }
    return out;
  }

  /** The Cookie header for a request: the jar's cookies for this URL, plus the server's own
   * pairs with every stand-in swapped for its value. The jar wins on a repeated name. */
  private cookieHeader(fromServer: string | undefined, url: URL): string | undefined {
    const host = url.hostname;
    const pairs = new Map<string, string>();
    if (fromServer) {
      for (const part of fromServer.split(";")) {
        const eq = part.indexOf("=");
        const name = (eq === -1 ? part : part.slice(0, eq)).trim();
        let value = eq === -1 ? "" : part.slice(eq + 1).trim();
        if (!name) continue;
        const standIn = /^BOWMARK-COOKIE\.([0-9a-f]{16})\.END$/.exec(value);
        if (standIn) {
          const c = this.jar.get(this.byId.get(standIn[1] as string) ?? "");
          if (!c) {
            throw new SecretRefusal(
              `the Cookie header names a cookie stand-in this process does not hold (it expired or was never set here), so it was not sent`,
            );
          }
          if (!this.encrypted(url) || (c.secure && url.protocol !== "https:")) {
            throw new SecretRefusal(
              `the cookie "${c.name}" is sent only over https, and this request is ${url.protocol.replace(":", "")} to ${describeTarget(url)}, so it was not sent`,
            );
          }
          if (!LocalVault.domainMatches(c, host)) {
            throw new SecretRefusal(
              `the cookie "${c.name}" belongs to ${c.hostOnly ? c.domain : `${c.domain} and hosts under it`}, and this request is to ${host}, so it was not sent`,
            );
          }
          value = c.value;
        } else if (ANY_COOKIE_STAND_IN.test(value)) {
          throw new SecretRefusal(
            "the Cookie header carries a malformed cookie stand-in, so it was not sent",
          );
        } else {
          value = this.fill(value, url, encodeURIComponent);
        }
        pairs.set(name, value);
      }
    }
    // The jar's own cookies ride only an encrypted request (or plain http to a host the caller
    // listed on allowPrivate). Over any other http they are left off, not refused: nothing
    // asked for them, and the next https hop gets them.
    if (this.session && this.encrypted(url)) {
      const secure = url.protocol === "https:";
      const matching = this.live()
        .filter(
          (c) =>
            LocalVault.domainMatches(c, host) &&
            LocalVault.pathMatches(c.path, url.pathname || "/") &&
            (!c.secure || secure),
        )
        .sort((a, b) => b.path.length - a.path.length);
      for (const c of matching) pairs.set(c.name, c.value);
    }
    if (!pairs.size) return undefined;
    return [...pairs].map(([n, v]) => `${n}=${v}`).join("; ");
  }

  /** Keep one answer's Set-Cookie lines and return them as the server may see them: every
   * value replaced by its stand-in. With no session, the lines pass scrubbed of secrets. */
  keepSetCookies(lines: readonly string[], url: URL): string[] {
    if (!this.session) return lines.map((l) => this.scrubText(l));
    const out: string[] = [];
    for (const line of lines) {
      const c = parseSetCookie(line, url);
      if (!c) continue;
      const k = LocalVault.key(c);
      const held = this.jar.get(k);
      const id = held?.id ?? randomId();
      if (c.expires !== undefined && c.expires <= Date.now()) {
        this.jar.delete(k);
        if (held) this.byId.delete(held.id);
      } else {
        if (!held && this.jar.size >= JAR_MAX) this.evictOne();
        this.jar.set(k, { ...c, id });
        this.byId.set(id, k);
      }
      this.scrubForms = null;
      out.push(standInLine(line, c, cookieStandIn(id)));
    }
    return out;
  }

  private evictOne(): void {
    const first = this.jar.keys().next();
    if (first.done) return;
    const c = this.jar.get(first.value);
    this.jar.delete(first.value);
    if (c) this.byId.delete(c.id);
  }

  /** Load cookies from a caller's store (`local.cookieStore`). Bad rows are skipped. */
  loadCookies(rows: readonly unknown[]): void {
    const now = Date.now();
    for (const raw of rows) {
      const c = storedCookie(raw);
      if (!c || (c.expires !== undefined && c.expires <= now)) continue;
      const id = randomId();
      this.jar.set(LocalVault.key(c), { ...c, id });
      this.byId.set(id, LocalVault.key(c));
    }
    this.scrubForms = null;
  }

  /** The jar's persistent cookies, for `cookieStore.set`. Session cookies are left out. */
  persistentCookies(): StoredCookie[] {
    return this.live()
      .filter((c) => c.expires !== undefined)
      .map(({ id: _id, ...c }) => c);
  }

  // ── Tokens ──────────────────────────────────────────────────────────────────────────

  /** Read a request's token hints. A bad hint refuses the request: silently ignoring one
   * would send the token it named back to the server. */
  static tokenHints(headers: Record<string, string>, answering: URL): TokenHint[] {
    const answeringHost = answering.hostname;
    const raw = headers[LOCAL_TOKENS_HEADER];
    if (raw === undefined) return [];
    let list: unknown;
    try {
      list = JSON.parse(raw);
    } catch {
      throw new SecretRefusal(`${LOCAL_TOKENS_HEADER} is not JSON, so the request was not sent`);
    }
    if (!Array.isArray(list)) {
      throw new SecretRefusal(
        `${LOCAL_TOKENS_HEADER} must be a JSON list, so the request was not sent`,
      );
    }
    return list.map((item, i) => {
      const h = item as Record<string, unknown>;
      if (!h || typeof h !== "object" || typeof h.as !== "string" || !NAME.test(h.as)) {
        throw new SecretRefusal(
          `${LOCAL_TOKENS_HEADER}[${i}] needs "as", a name of letters, digits or underscores`,
        );
      }
      if ((typeof h.json === "string") === (typeof h.header === "string")) {
        throw new SecretRefusal(
          `${LOCAL_TOKENS_HEADER}[${i}] names exactly one of "json" or "header"`,
        );
      }
      const hosts =
        Array.isArray(h.hosts) && h.hosts.length
          ? h.hosts.map((p, j) => {
              let parsed: HostPattern;
              try {
                parsed = parseHostPattern(p, `${LOCAL_TOKENS_HEADER}[${i}].hosts[${j}]`);
              } catch (err) {
                throw new SecretRefusal((err as Error).message);
              }
              // The server may not pick a port: a token goes back on the port it came from.
              if (parsed.port !== undefined) {
                throw new SecretRefusal(
                  `${LOCAL_TOKENS_HEADER}[${i}].hosts[${j}] may not name a port; a token is bound to the port that answered it`,
                );
              }
              return { ...parsed, port: requestPort(answering) };
            })
          : [{ base: normalHost(answeringHost), wildcard: false, port: requestPort(answering) }];
      for (const p of hosts) {
        if (!insideSite(p.base, answeringHost)) {
          throw new SecretRefusal(
            `${LOCAL_TOKENS_HEADER}[${i}] would bind "${h.as}" to ${p.wildcard ? "*." : ""}${p.base}, outside the site answering it (${answeringHost})`,
          );
        }
      }
      return {
        ...(typeof h.json === "string" ? { json: h.json } : {}),
        ...(typeof h.header === "string" ? { header: h.header.toLowerCase() } : {}),
        as: h.as,
        hosts,
      };
    });
  }

  /** Keep the tokens an answer carries: the ones its request named, and response headers
   * named like an auth or session token. Each becomes a secret bound to its hosts. */
  captureTokens(
    hints: readonly TokenHint[],
    answer: { headers: [string, string][]; body: Uint8Array },
    url: URL,
  ): void {
    let json: unknown;
    let parsed = false;
    for (const hint of hints) {
      let value: unknown;
      if (hint.header) {
        value = answer.headers.find(([n]) => n.toLowerCase() === hint.header)?.[1];
      } else if (hint.json) {
        if (!parsed) {
          parsed = true;
          try {
            json = JSON.parse(dec.decode(answer.body));
          } catch {
            json = undefined;
          }
        }
        value = jsonPath(json, hint.json);
      }
      if (typeof value === "string") this.keepToken(hint.as, value, hint.hosts);
    }
    for (const [name, value] of answer.headers) {
      if (AUTO_TOKEN_HEADER.test(name) && !hints.some((h) => h.header === name.toLowerCase())) {
        this.keepToken(
          `header_${name.toLowerCase().replace(/[^a-z0-9]/g, "_")}`.slice(0, 64),
          value,
          [{ base: normalHost(url.hostname), wildcard: false, port: requestPort(url) }],
        );
      }
    }
  }

  private keepToken(as: string, value: string, hosts: HostPattern[]): void {
    if (value.length < LOCAL_SECRET_MIN_CHARS || /[\r\n\0]/.test(value)) return;
    const held = this.secrets.get(as);
    if (held?.kind === "caller") {
      throw new SecretRefusal(`a session token may not take the name of your secret "${as}"`);
    }
    if (
      !held &&
      [...this.secrets.values()].filter((s) => s.kind === "token").length >= LOCAL_TOKENS_MAX
    ) {
      return;
    }
    this.secrets.set(as, { value, hosts, kind: "token" });
    this.scrubForms = null;
  }

  // ── Scrubbing ───────────────────────────────────────────────────────────────────────

  /** Every form to scrub, longest first, each replaced wherever it occurs, except that a
   * digits-only cookie value is judged by `cookieOccurrence` (a cookie is often a plain number
   * the page also prints). */
  private forms(): ScrubForm[] {
    if (this.scrubForms) return this.scrubForms;
    const list: ScrubForm[] = [];
    for (const [name, s] of this.secrets) {
      for (const form of valueForms(s.value)) {
        list.push({ form, marker: secretMarker(name), cookie: false });
      }
    }
    for (const c of this.jar.values()) {
      if (c.value.length < LOCAL_SECRET_MIN_CHARS || LOCAL_COOKIE_FLAG_VALUE.test(c.value))
        continue;
      for (const form of new Set([c.value, encodeURIComponent(c.value), jsonEscape(c.value)])) {
        list.push({ form, marker: cookieStandIn(c.id), cookie: true });
      }
    }
    list.sort((a, b) => b.form.length - a.form.length);
    this.scrubForms = list;
    return list;
  }

  scrubText(text: string): string {
    let out = text;
    for (const { form, marker, cookie } of this.forms()) {
      if (!out.includes(form)) continue;
      const hay = out;
      const code = (i: number) => (i < 0 || i >= hay.length ? -1 : hay.charCodeAt(i));
      const insideString = stringTracker(code);
      const json = looksLikeJson(code);
      out = replaceText(hay, form, (_, at, end) => {
        if (!cookie) return marker;
        const how = cookieOccurrence(form, code, at, end, json, insideString);
        return how === "skip" ? null : how === "quote" ? `"${marker}"` : marker;
      });
    }
    return out;
  }

  scrubBytes(bytes: Uint8Array): Uint8Array {
    let out = bytes;
    for (const { form, marker, cookie } of this.forms()) {
      const plain = enc.encode(marker);
      const quoted = enc.encode(`"${marker}"`);
      const hay = out;
      const code = (i: number) => (i < 0 || i >= hay.length ? -1 : (hay[i] as number));
      const insideString = stringTracker(code);
      // JSON is UTF-8; in another encoding a 0x5C byte inside a character would read as an
      // escape and the string guess would flip, so such a body is never quoted into.
      const json = looksLikeJson(code) && isUtf8(hay);
      out = replaceBytes(hay, enc.encode(form), (_, at, end) => {
        if (!cookie) return plain;
        const how = cookieOccurrence(form, code, at, end, json, insideString);
        return how === "skip" ? null : how === "quote" ? quoted : plain;
      });
    }
    return out;
  }
}

/** Response headers that carry a session by their name alone. */
const AUTO_TOKEN_HEADER =
  /^(x-)?(auth|access|session|refresh|id|csrf|xsrf|api)[-_]?(token|key)$|^x-amz-security-token$|^authorization$/i;

/** Is `base` the answering host or a parent of it with at least two labels? */
function insideSite(base: string, answeringHost: string): boolean {
  const h = normalHost(answeringHost);
  if (base.split(".").length < 2) return false;
  return h === base || h.endsWith(`.${base}`);
}

/** `$.a.b[0].c` over parsed JSON. Anything else answers undefined. */
export function jsonPath(root: unknown, path: string): unknown {
  if (!path.startsWith("$")) return undefined;
  const steps = path.slice(1).match(/\.[A-Za-z0-9_$-]+|\[\d+\]|\["[^"]*"\]/g) ?? [];
  if (steps.join("") !== path.slice(1)) return undefined;
  let at: unknown = root;
  for (const step of steps) {
    if (at === null || typeof at !== "object") return undefined;
    const key = step.startsWith(".")
      ? step.slice(1)
      : step.startsWith('["')
        ? step.slice(2, -2)
        : Number(step.slice(1, -1));
    at = (at as Record<string | number, unknown>)[key];
  }
  return at;
}

function randomId(): string {
  const b = new Uint8Array(8);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

function storedCookie(raw: unknown): StoredCookie | null {
  const c = raw as Partial<StoredCookie>;
  if (!c || typeof c !== "object") return null;
  if (typeof c.name !== "string" || typeof c.value !== "string" || typeof c.domain !== "string")
    return null;
  if (/[\r\n;\0]/.test(c.name + c.value)) return null;
  return {
    name: c.name,
    value: c.value,
    domain: normalHost(c.domain.replace(/^\./, "")),
    hostOnly: c.hostOnly === true,
    path: typeof c.path === "string" && c.path.startsWith("/") ? c.path : "/",
    secure: c.secure === true,
    httpOnly: c.httpOnly === true,
    ...(typeof c.expires === "number" && Number.isFinite(c.expires) ? { expires: c.expires } : {}),
  };
}

/** One Set-Cookie line as the jar keeps it, or null when it may not be set for `url`. */
export function parseSetCookie(line: string, url: URL): StoredCookie | null {
  const [pair = "", ...attrs] = line.split(";");
  const eq = pair.indexOf("=");
  if (eq <= 0) return null;
  const name = pair.slice(0, eq).trim();
  const value = pair.slice(eq + 1).trim();
  if (!name) return null;
  const host = normalHost(url.hostname);
  let domain = host;
  let hostOnly = true;
  let path: string | null = null;
  let secure = false;
  let httpOnly = false;
  let expires: number | undefined;
  let maxAge: number | undefined;
  for (const attr of attrs) {
    const i = attr.indexOf("=");
    const key = (i === -1 ? attr : attr.slice(0, i)).trim().toLowerCase();
    const v = i === -1 ? "" : attr.slice(i + 1).trim();
    if (key === "domain" && v) {
      const d = normalHost(v.replace(/^\./, ""));
      // A cookie may be set for the answering host or a parent of it, never a bare suffix.
      if (!(host === d || host.endsWith(`.${d}`)) || !d.includes(".")) return null;
      domain = d;
      hostOnly = false;
    } else if (key === "path" && v.startsWith("/")) path = v;
    else if (key === "secure") secure = true;
    else if (key === "httponly") httpOnly = true;
    else if (key === "expires") {
      const t = Date.parse(v);
      if (Number.isFinite(t)) expires = t;
    } else if (key === "max-age" && /^-?\d+$/.test(v)) maxAge = Number(v);
  }
  if (maxAge !== undefined) expires = Date.now() + maxAge * 1000;
  if (path === null) {
    const p = url.pathname || "/";
    const slash = p.lastIndexOf("/");
    path = slash <= 0 ? "/" : p.slice(0, slash);
  }
  return {
    name,
    value,
    domain,
    hostOnly,
    path,
    secure,
    httpOnly,
    ...(expires !== undefined ? { expires } : {}),
  };
}

/** The Set-Cookie line with its value replaced by the stand-in, every attribute kept. */
function standInLine(line: string, c: StoredCookie, standIn: string): string {
  const semi = line.indexOf(";");
  return `${c.name}=${standIn}${semi === -1 ? "" : line.slice(semi)}`;
}
