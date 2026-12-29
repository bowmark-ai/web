// `egress: "local"` / `"local-first"`: the caller's own Node process is the relay.
//
// While a run is in flight, `run()` holds a websocket to the Bowmark API. The server sends
// raw HTTP requests over it (method, url, headers, body, and whether the request expects a
// Chrome TLS fingerprint), this process performs them from its own network, and answers
// with the status, the headers (every Set-Cookie kept apart), the final URL and the raw
// body bytes. The function code that decides what to request never leaves the server; only
// requests and answers cross.
//
// SAFETY. A request is refused before it is sent when:
//   - its scheme is not http or https;
//   - its host resolves to a loopback, private, link-local, CGNAT or cloud-metadata
//     address. Checked AFTER DNS resolution, on the connection the request actually uses,
//     and again on every redirect hop. The caller's own `local.allowPrivate` list may open
//     the private part of that (`address-policy.ts`); metadata and link-local never open;
//   - its answer is larger than the body cap, or it takes longer than the timeout (both
//     the caller's `local` options, clamped to `LOCAL_BODY_CAP_MAX_BYTES` and
//     `LOCAL_REQUEST_TIMEOUT_MAX_MS`).
// The channel authenticates with the run's own API key, and the server sends a channel only
// the requests of the run that named it. The allowlist is never sent on the channel, and
// nothing the server sends is read as one.
//
// A request the allowlist touched (its host is listed, or a hop connected to an address the
// list opened) fails as `private: …`, a prefix the server's `local-first` fallback does NOT
// read: Bowmark's servers cannot reach the caller's intranet, and resending such a request
// from them would hand its URL to the network route Bowmark uses.
//
// The module is reached only from Node (`egress: "local"` is a Node option), so every Node
// builtin is loaded with a dynamic `import()` and typed locally: this package compiles with
// no Node types, and a browser bundle that never sets the option never loads them.

import {
  addressListed,
  hostListed,
  isNeverReachable,
  nameListed,
  type PrivateAllowlist,
  parseAllowPrivate,
  parseIPv4,
  parseIPv6,
} from "./address-policy.js";
import {
  LOCAL_TOKENS_HEADER,
  type LocalCookieStore,
  type LocalSecretOption,
  LocalVault,
  parseCookieStore,
  parseLocalSecrets,
  SecretRefusal,
} from "./local-secrets.js";

/** The HTTP client this process reports when the channel opens. */
export type LocalRelayClient = "fingerprint" | "node-fetch";

/** The default largest answer body the relay carries back, in bytes (after decoding). */
export const LOCAL_BODY_CAP_BYTES = 8 * 1024 * 1024;
/** The largest websocket frame the api's hub accepts (`MAX_PAYLOAD` in
 * `apps/api/src/link-hub.ts`). An answer over it closes the WHOLE channel, failing every
 * other request of the run, so the relay refuses to send one. */
export const LOCAL_FRAME_MAX_BYTES = 16 * 1024 * 1024;
/** The highest body cap a caller may set. A body travels base64 in a JSON frame (4/3 its
 * size), so 11 MiB is 14.67 MiB on the wire, leaving 1.33 MiB of the 16 MiB frame for the
 * headers, the cookies and the final URL. */
export const LOCAL_BODY_CAP_MAX_BYTES = 11 * 1024 * 1024;
/** The default time one request may take, redirects included. */
export const LOCAL_REQUEST_TIMEOUT_MS = 25_000;
/** The shortest timeout a caller may set. */
export const LOCAL_REQUEST_TIMEOUT_MIN_MS = 1_000;
/** The longest timeout a caller may set: the executor's ordinary run ceiling
 * (`RUN_TIMEOUT_MS`, 120 s). The hub waits this plus 5 s, clamped again on its side
 * (`LOCAL_RELAY_TIMEOUT_MAX_MS` in `apps/api/src/link-hub.ts`). */
export const LOCAL_REQUEST_TIMEOUT_MAX_MS = 120_000;
/** How many redirects one request may follow. Fixed: not a caller option. */
export const LOCAL_MAX_REDIRECTS = 10;
/** How long the channel may take to open and be accepted. */
export const LOCAL_CHANNEL_OPEN_MS = 10_000;

/** `run()`'s `local` option, as a caller writes it. */
export interface LocalOptions {
  /** How long one request may take, redirects included. Default 25000, 1000 to 120000. */
  timeoutMs?: number;
  /** The largest answer body, in bytes after decoding. Default 8 MiB, at most 11 MiB. */
  maxBodyBytes?: number;
  /** Hosts and addresses on the caller's own network the relay may reach: exact names,
   * `*.` wildcards, IP addresses or CIDR ranges. Metadata and link-local never open. */
  allowPrivate?: readonly string[];
  /** Credentials this process fills in itself, by name: `{ name: { value, hosts } }`. The
   * server learns the names only; a script or provider holds `bowmark.secret("name")`, a
   * marker. Each value is sent only to a host its `hosts` list matches (`local-secrets.ts`). */
  secrets?: Readonly<Record<string, LocalSecretOption>>;
  /** Keep the run's cookies in this process; the server sees stand-ins. Default: on when
   * `secrets` is set, off otherwise. */
  session?: boolean;
  /** Where the cookie jar is loaded from at the start of a run and saved to at its end
   * (persistent cookies only). Needs `session`. */
  cookieStore?: LocalCookieStore;
  /** An HTTP proxy every request of the run leaves through, `http://user:pass@host:port`:
   * for a caller whose own address a site refuses (a cloud function's datacenter IP). HTTPS
   * goes as a CONNECT tunnel to the address this process checked, so the TLS handshake (the
   * fingerprint) stays this process's own: Chrome's with `@bowmark/fingerprint`, Node's
   * without it. Plain http is refused rather than sent around it. */
  proxy?: string;
}

/** The caller's upstream proxy, parsed: where to dial, and the `Proxy-Authorization` value. */
export interface UpstreamProxy {
  host: string;
  port: number;
  authorization: string | null;
  /** `host:port`, for messages: never the credential. */
  label: string;
}

/** The limits one channel applies to every request it performs. */
export interface LocalLimits {
  timeoutMs: number;
  maxBodyBytes: number;
  /** Null: the private block holds in full, as with no option. */
  allow: PrivateAllowlist | null;
  /** The run's secrets, tokens and cookie jar. Null: none (every request passes as sent). */
  vault?: LocalVault | null;
  /** The caller's cookie store, when `session` is on. */
  cookieStore?: LocalCookieStore | null;
  /** The caller's upstream proxy (`local.proxy`). Null: requests leave from this machine. */
  proxy?: UpstreamProxy | null;
}

export const DEFAULT_LOCAL_LIMITS: LocalLimits = {
  timeoutMs: LOCAL_REQUEST_TIMEOUT_MS,
  maxBodyBytes: LOCAL_BODY_CAP_BYTES,
  allow: null,
  vault: null,
  cookieStore: null,
  proxy: null,
};

/** A `local` option `run()` refuses, with the sentence saying why. */
export class LocalOptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LocalOptionError";
  }
}

const LOCAL_OPTION_KEYS = [
  "timeoutMs",
  "maxBodyBytes",
  "allowPrivate",
  "secrets",
  "session",
  "cookieStore",
  "proxy",
] as const;

/** Parse `local.proxy`. Only `http://` proxies: the CONNECT tunnel already keeps the site's
 * traffic encrypted end to end, and a TLS hop to the proxy would need a second client. */
export function parseUpstreamProxy(raw: unknown): UpstreamProxy | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string") {
    throw new LocalOptionError(
      `local.proxy must be a URL string like "http://user:pass@proxy.example:8080", and got a ${typeof raw}.`,
    );
  }
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new LocalOptionError(
      'local.proxy is not a URL. Write it like "http://user:pass@proxy.example:8080".',
    );
  }
  if (u.protocol !== "http:") {
    throw new LocalOptionError(
      `local.proxy must start with http:// (an HTTP CONNECT proxy; the site's HTTPS stays encrypted through it), and got ${u.protocol}//.`,
    );
  }
  if (!u.hostname) throw new LocalOptionError("local.proxy names no host.");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const port = u.port ? Number(u.port) : 80;
  // A lone `%` (common in vendor passwords) is kept as written rather than thrown on.
  const decode = (v: string) => {
    try {
      return decodeURIComponent(v);
    } catch {
      return v;
    }
  };
  const user = decode(u.username);
  const pass = decode(u.password);
  const authorization =
    user || pass
      ? `Basic ${btoa(String.fromCharCode(...new TextEncoder().encode(`${user}:${pass}`)))}`
      : null;
  return { host, port, authorization, label: `${u.hostname}:${port}` };
}

/** Check `run()`'s `local` option and turn it into limits. A wrong type, a value under the
 * floor, an unknown key or a bad `allowPrivate` entry throws `LocalOptionError`; a value
 * over a ceiling is clamped to it, and said through `onLog`. */
export function resolveLocalOptions(raw: unknown, onLog?: (line: string) => void): LocalLimits {
  if (raw === undefined) return DEFAULT_LOCAL_LIMITS;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new LocalOptionError(
      `local must be an object like { timeoutMs: 60000, maxBodyBytes: 10485760, allowPrivate: ["intranet.corp.example"] }, and got ${raw === null ? "null" : Array.isArray(raw) ? "an array" : `a ${typeof raw}`}.`,
    );
  }
  const o = raw as Record<string, unknown>;
  const unknown = Object.keys(o).filter(
    (k) => !(LOCAL_OPTION_KEYS as readonly string[]).includes(k),
  );
  if (unknown.length) {
    throw new LocalOptionError(
      `local does not take ${unknown.map((k) => `"${k}"`).join(", ")}. Its options are: ${LOCAL_OPTION_KEYS.join(", ")}. The redirect limit (${LOCAL_MAX_REDIRECTS}) is fixed.`,
    );
  }
  const whole = (
    key: string,
    value: unknown,
    min: number,
    max: number,
    dflt: number,
    unit: string,
  ): number => {
    if (value === undefined) return dflt;
    if (typeof value !== "number" || !Number.isInteger(value)) {
      throw new LocalOptionError(
        `local.${key} must be a whole number of ${unit}, and got ${typeof value === "number" ? String(value) : `a ${typeof value}`}.`,
      );
    }
    if (value < min) {
      throw new LocalOptionError(`local.${key} must be at least ${min} ${unit}, and got ${value}.`);
    }
    if (value > max) {
      onLog?.(
        `[bowmark] local.${key} ${value} is over its ceiling of ${max} ${unit}; using ${max}`,
      );
      return max;
    }
    return value;
  };
  let allow: PrivateAllowlist | null = null;
  if (o.allowPrivate !== undefined) {
    try {
      const parsed = parseAllowPrivate(o.allowPrivate);
      allow = parsed.entries.length ? parsed : null;
    } catch (err) {
      throw new LocalOptionError((err as Error).message);
    }
  }
  let secrets: ReturnType<typeof parseLocalSecrets>;
  let cookieStore: LocalCookieStore | null;
  try {
    secrets = parseLocalSecrets(o.secrets);
    cookieStore = parseCookieStore(o.cookieStore);
  } catch (err) {
    throw new LocalOptionError((err as Error).message);
  }
  if (o.session !== undefined && typeof o.session !== "boolean") {
    throw new LocalOptionError(
      `local.session must be true or false, and got a ${typeof o.session}.`,
    );
  }
  let proxy: UpstreamProxy | null;
  try {
    proxy = parseUpstreamProxy(o.proxy);
  } catch (err) {
    throw new LocalOptionError((err as Error).message);
  }
  const session = o.session ?? secrets.size > 0;
  if (cookieStore && !session) {
    throw new LocalOptionError(
      "local.cookieStore keeps the run's cookie jar, and local.session is off. Set session: true, or remove cookieStore.",
    );
  }
  const plainList = allow;
  const vault =
    secrets.size > 0 || session
      ? new LocalVault({
          secrets,
          session,
          // Plain http carries a value only to a host the caller listed on allowPrivate.
          plainHttpAllowed: (host) => plainList !== null && hostListed(plainList, host),
        })
      : null;
  return {
    timeoutMs: whole(
      "timeoutMs",
      o.timeoutMs,
      LOCAL_REQUEST_TIMEOUT_MIN_MS,
      LOCAL_REQUEST_TIMEOUT_MAX_MS,
      LOCAL_REQUEST_TIMEOUT_MS,
      "milliseconds",
    ),
    maxBodyBytes: whole(
      "maxBodyBytes",
      o.maxBodyBytes,
      1,
      LOCAL_BODY_CAP_MAX_BYTES,
      LOCAL_BODY_CAP_BYTES,
      "bytes",
    ),
    allow,
    vault,
    cookieStore,
    proxy,
  };
}

/** One request the server asks this process to make. */
export interface LocalFetchCommand {
  id: string;
  cmd: string;
  url?: unknown;
  /** `body` is text; `bodyBase64` is a binary body, sent as its decoded bytes. Never both. */
  init?: { method?: unknown; headers?: unknown; body?: unknown; bodyBase64?: unknown };
  fingerprint?: unknown;
}

/** The answer to one request. */
export type LocalFetchAnswer =
  | {
      ok: true;
      status: number;
      headers: Record<string, string>;
      setCookies: string[];
      finalUrl: string;
      bodyBase64: string;
      ms: number;
    }
  | { ok: false; error: string; ms: number };

/** What one HTTP exchange returned, before the relay shapes it into an answer. */
export interface RawResponse {
  status: number;
  /** Every header but Set-Cookie, as received. */
  headers: [string, string][];
  setCookies: string[];
  body: Uint8Array;
}

export interface RawRequest {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body?: Uint8Array;
  /** Milliseconds left for this hop. */
  timeoutMs: number;
  /** The body cap. Default `LOCAL_BODY_CAP_BYTES`. */
  maxBodyBytes?: number;
  /** The caller's `allowPrivate` list. Absent: the private block holds in full. */
  allow?: PrivateAllowlist | null;
  /** Set by the sender when it connected (or was about to) to an address only the list
   * opened, so a failure after that is never resent from Bowmark's servers. */
  scope?: { private: boolean };
}

/** Sends one request with no redirect following. Each implementation checks the address
 * it connects to and throws a `RelayRefusal` for a blocked one. */
export type Sender = (req: RawRequest) => Promise<RawResponse>;

/** The optional add-on's export, as this package uses it. */
export type FingerprintFetch = (
  url: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    body?: Uint8Array;
    timeoutMs?: number;
    /** An HTTP proxy to send through. HTTPS goes as a CONNECT tunnel, so the TLS handshake
     * (the fingerprint) stays the add-on's own end to end. */
    proxy?: string;
  },
) => Promise<Response>;

/** A request refused before anything was sent. The server reads the `refused:` prefix as
 * "the site was never asked", which lets `local-first` fall back to Bowmark's route. */
export class RelayRefusal extends Error {
  constructor(reason: string) {
    super(`refused: ${reason}`);
    this.name = "RelayRefusal";
  }
}

/** A request that failed before any byte of it left this machine: its name did not resolve,
 * or the connection was refused or unreachable. Reported as `not sent:`, which the server
 * reads like a refusal, so `local-first` may send it from Bowmark's route instead (any
 * method: the site was never asked). */
export class RelayNotSent extends Error {
  constructor(reason: string) {
    super(`not sent: ${reason}`);
    this.name = "RelayNotSent";
  }
}

/** Socket errors raised while CONNECTING, before the request was written. */
const NOT_SENT_CODES = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "EAI_FAIL",
  "EAI_NONAME",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EHOSTDOWN",
  "ENETDOWN",
  "EADDRNOTAVAIL",
]);

/** The error as a `RelayNotSent` when it is a connect-phase socket error, else unchanged. */
function asNotSent(err: unknown, host: string): unknown {
  if (err instanceof RelayRefusal || err instanceof RelayNotSent || err instanceof RelayFailure)
    return err;
  const e = err as { code?: string; cause?: { code?: string } };
  const code = e?.code ?? e?.cause?.code;
  return code && NOT_SENT_CODES.has(code)
    ? new RelayNotSent(`could not connect to ${host} (${code})`)
    : err;
}

/** A refusal or not-sent failure on a REDIRECT hop: the first hop already reached the site,
 * so it is no longer "never sent". Worded apart, so only a read may be retried elsewhere. */
function afterRedirect(err: unknown): unknown {
  if (err instanceof RelayRefusal || err instanceof SecretRefusal)
    return new RelayFailure(`redirect ${err.message}`);
  if (err instanceof RelayNotSent) return new RelayFailure(`redirect ${err.message}`);
  return err;
}

// ── Address policy ──────────────────────────────────────────────────────────────────────

/** Is this IP address one the relay must never reach? Covers 0/8, 127/8, 10/8, 172.16/12,
 * 192.168/16, 169.254/16 (cloud metadata included), 100.64/10, multicast and reserved
 * IPv4, and ::, ::1, fc00::/7, fe80::/10, multicast IPv6 and IPv4-mapped forms of all of
 * the above. Anything that does not parse is blocked. */
export function isBlockedAddress(address: string): boolean {
  const v4 = parseIPv4(address);
  if (v4) return isBlockedV4(v4);
  const v6 = parseIPv6(address);
  if (!v6) return true;
  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d) addresses.
  const zeros = v6.slice(0, 5).every((w) => w === 0);
  if (zeros && (v6[5] === 0xffff || v6[5] === 0)) {
    if (v6[5] === 0 && v6[6] === 0 && (v6[7] ?? 0) <= 1) return true; // :: and ::1
    const w6 = v6[6] ?? 0;
    const w7 = v6[7] ?? 0;
    return isBlockedV4([w6 >> 8, w6 & 0xff, w7 >> 8, w7 & 0xff]);
  }
  const first = v6[0] ?? 0;
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link local
  if ((first & 0xffc0) === 0xfec0) return true; // fec0::/10 site local (deprecated)
  if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (first === 0x0064 && v6[1] === 0xff9b) {
    // 64:ff9b::/96 NAT64: judge the embedded IPv4 address.
    const w6 = v6[6] ?? 0;
    const w7 = v6[7] ?? 0;
    return isBlockedV4([w6 >> 8, w6 & 0xff, w7 >> 8, w7 & 0xff]);
  }
  return false;
}

function isBlockedV4([a, b]: number[]): boolean {
  if (a === undefined || b === undefined) return true;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true; // multicast and reserved, 255.255.255.255 included
  return false;
}

/** The URL's host as an IP literal, or null when it is a name. */
export function ipLiteral(url: URL): string | null {
  const host = url.hostname;
  if (host.startsWith("[")) return host.slice(1, -1);
  return parseIPv4(host) ? host : null;
}

/** What the relay does with one address it would connect to for `host`: `public` and
 * `opened` (a private address the caller's list opens, by the host's name or a listed range)
 * connect; `private` and `never` (metadata, link-local, reserved) are refused. */
export type AddressKind = "public" | "opened" | "private" | "never";

export function addressKind(
  address: string,
  host: string,
  allow?: PrivateAllowlist | null,
): AddressKind {
  if (!isBlockedAddress(address)) return "public";
  if (isNeverReachable(address)) return "never";
  if (allow && (nameListed(allow, host) || addressListed(allow, address))) return "opened";
  return "private";
}

/** The refusal for an address `addressKind` did not let through. */
function addressRefusal(kind: "private" | "never", host: string, address: string): RelayRefusal {
  if (kind === "never") {
    const subject = host === address ? host : `${host} resolves to ${address}, which`;
    return new RelayRefusal(
      `${subject} is a private, loopback or metadata address; cloud metadata, link-local and reserved addresses stay blocked even when allowPrivate lists them`,
    );
  }
  return host === address
    ? new RelayRefusal(`${host} is a private, loopback or metadata address`)
    : new RelayRefusal(`${host} resolves to a private, loopback or metadata address`);
}

/** Refuse a URL whose scheme or literal address is not allowed. Names are judged where
 * they resolve, by the sender. `allow` is the caller's own `allowPrivate` list. */
export function assertAllowedUrl(url: URL, allow?: PrivateAllowlist | null): void {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new RelayRefusal(`only http and https are allowed, not ${url.protocol.replace(":", "")}`);
  }
  if (url.username || url.password) throw new RelayRefusal("a URL carrying credentials");
  const literal = ipLiteral(url);
  if (literal !== null) {
    const kind = addressKind(literal, literal, allow);
    if (kind === "private" || kind === "never") throw addressRefusal(kind, literal, literal);
    return;
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  // A loopback NAME opens only by name: listing 127.0.0.1 opens http://127.0.0.1, not
  // http://localhost, whose resolution this process does not control.
  if (
    (host === "localhost" || host.endsWith(".localhost")) &&
    !(allow && nameListed(allow, host))
  ) {
    throw new RelayRefusal(`${url.hostname} is a loopback name`);
  }
}

// ── Header policy ───────────────────────────────────────────────────────────────────────

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "proxy-authorization",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "host",
  "content-length",
]);

/** A user agent the server layered on to pass for Chrome. */
const CHROME_UA = /\bChrome\/\d/;

/** The headers to send. On plain Node, the Chrome-only client hints (`sec-ch-ua*`) and a
 * Chrome user agent are removed: Node's TLS handshake is not Chrome's, and a Chrome
 * identity over it is the mismatch a bot check looks for first. With the fingerprint
 * add-on they are kept, because the handshake then matches them. */
export function requestHeaders(raw: unknown, client: LocalRelayClient): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== "string") continue;
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.has(lower)) continue;
    if (client === "node-fetch") {
      if (lower.startsWith("sec-ch-ua")) continue;
      if (lower === "user-agent" && CHROME_UA.test(value)) continue;
    }
    out[lower] = value;
  }
  return out;
}

// ── One request, every hop ──────────────────────────────────────────────────────────────

/** A refusal or failure that is reported to the server as the request's error. */
class RelayFailure extends Error {}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** Perform one server request: check, send, follow redirects by hand (checking each hop),
 * and shape the answer. Never throws: every failure is an `{ ok: false, error }`. `limits`
 * are the channel's (the caller's `local` option); absent, the defaults. */
export async function performLocalFetch(
  command: LocalFetchCommand,
  deps: { client: LocalRelayClient; send: Sender; now?: () => number; limits?: LocalLimits },
): Promise<LocalFetchAnswer> {
  const now = deps.now ?? Date.now;
  const limits = deps.limits ?? DEFAULT_LOCAL_LIMITS;
  const allow = limits.allow;
  const vault = limits.vault ?? null;
  const started = now();
  const ms = () => now() - started;
  // The allowlist touched this request: its host is listed, or a hop connected to an
  // address only the list opened. Then a failure is worded so `local-first` keeps it here.
  let touched = false;
  // The request carries a secret marker or a cookie stand-in, or the run keeps its session
  // here. Then a failure is worded so `local-first` never resends it from Bowmark's servers.
  let guarded = vault?.session === true;
  try {
    if (command.cmd !== "fetch")
      throw new RelayFailure(`refused: not a command this relay serves: ${String(command.cmd)}`);
    if (typeof command.url !== "string")
      throw new RelayFailure("refused: the request named no URL");
    let url: URL;
    try {
      url = new URL(command.url);
    } catch {
      throw new RelayFailure("refused: the request URL does not parse");
    }
    if (allow && hostListed(allow, url.hostname)) touched = true;
    if (command.fingerprint === true && deps.client === "node-fetch") {
      throw new RelayFailure(
        "refused: the request expects a Chrome TLS fingerprint and @bowmark/fingerprint is not installed",
      );
    }
    const init = command.init ?? {};
    let method = typeof init.method === "string" ? init.method.toUpperCase() : "GET";
    // `url`, `headers` and `body` stay as the server wrote them (markers and stand-ins in
    // place) for every hop; each hop fills them in for ITS host just before sending.
    let headers = requestHeaders(init.headers, deps.client);
    let body: string | undefined =
      typeof init.body === "string" && method !== "GET" && method !== "HEAD"
        ? init.body
        : undefined;
    // A BINARY body (Kasada's `/tl` payload, a multipart upload) rides the JSON frame as
    // base64 and goes on the wire as exactly those bytes. Markers and cookie stand-ins are
    // filled in TEXT bodies only: a binary body that carries one is refused, never sent
    // with the literal marker in it.
    let bytes: Uint8Array | undefined =
      init.bodyBase64 !== undefined && method !== "GET" && method !== "HEAD"
        ? bodyFromBase64(init.bodyBase64, init.body)
        : undefined;
    if (bytes !== undefined) {
      body = undefined;
      if (LocalVault.carriesMarker(latin1(bytes))) {
        guarded = true;
        throw new SecretRefusal(
          "the binary request body carries a secret marker or a cookie stand-in, which are filled in text bodies only, so it was not sent",
        );
      }
    }
    if (
      LocalVault.carriesMarker(url.href) ||
      Object.values(headers).some((v) => LocalVault.carriesMarker(v)) ||
      (body !== undefined && LocalVault.carriesMarker(body)) ||
      headers[LOCAL_TOKENS_HEADER] !== undefined
    ) {
      guarded = true;
    }
    const hints = vault ? LocalVault.tokenHints(headers, url) : [];
    if (!vault) {
      const { [LOCAL_TOKENS_HEADER]: _hint, ...rest } = headers;
      headers = rest;
    }
    for (let hop = 0; ; hop++) {
      let res: RawResponse;
      const scope = { private: false };
      let sentUrl = url;
      try {
        if (allow && hostListed(allow, url.hostname)) touched = true;
        assertAllowedUrl(url, allow);
        const left = limits.timeoutMs - ms();
        if (left <= 0) throw new RelayFailure(`timed out after ${limits.timeoutMs}ms`);
        let sentHeaders = headers;
        let sentBody = body;
        if (vault) {
          sentUrl = vault.fillUrl(url);
          sentHeaders = vault.fillHeaders(headers, sentUrl);
          if (body !== undefined) sentBody = vault.fillBody(body, headers, sentUrl);
        } else if (
          LocalVault.carriesMarker(url.href) ||
          Object.values(headers).some((v) => LocalVault.carriesMarker(v)) ||
          (body !== undefined && LocalVault.carriesMarker(body))
        ) {
          throw new SecretRefusal(
            "the request carries a secret marker or a cookie stand-in, and this run was given no local.secrets or local.session, so it was not sent",
          );
        }
        res = await deps.send({
          url: sentUrl,
          method,
          headers: sentHeaders,
          ...(bytes !== undefined
            ? { body: bytes }
            : sentBody !== undefined
              ? { body: new TextEncoder().encode(sentBody) }
              : {}),
          timeoutMs: left,
          maxBodyBytes: limits.maxBodyBytes,
          allow,
          scope,
        });
      } catch (err) {
        if (scope.private) touched = true;
        // A secret, token or cookie was involved, so the request stays local whatever it was.
        if (err instanceof SecretRefusal) guarded = true;
        const shaped = asNotSent(err, url.hostname);
        throw hop > 0 ? afterRedirect(shaped) : shaped;
      }
      if (scope.private) touched = true;
      // Every hop's cookies go to the jar, so a login that sets its session on a redirect
      // keeps it; the server sees stand-ins (or, with no session, the lines scrubbed).
      const setCookies = vault ? vault.keepSetCookies(res.setCookies, sentUrl) : res.setCookies;
      const rawLocation = res.headers.find(([n]) => n.toLowerCase() === "location")?.[1];
      // A value the site echoed into a redirect is put back as its marker, so the next hop
      // fills it in only if its host is one that value is bound to.
      const location = rawLocation && vault ? vault.scrubText(rawLocation) : rawLocation;
      if (!REDIRECTS.has(res.status) || !location) {
        // Tokens first, so the scrub below already replaces each with its marker.
        if (vault) vault.captureTokens(hints, res, sentUrl);
        const answer = {
          ok: true as const,
          status: res.status,
          headers: vault
            ? scrubHeaders(answerHeaders(res.headers), vault)
            : answerHeaders(res.headers),
          setCookies,
          finalUrl: vault ? vault.scrubText(url.href) : url.href,
          bodyBase64: toBase64(vault ? vault.scrubBytes(res.body) : res.body),
          ms: ms(),
        };
        const frame = frameBytes(answer);
        if (frame > LOCAL_FRAME_MAX_BYTES - FRAME_SLACK_BYTES) {
          throw new RelayFailure(
            `answer too large: ${frame} bytes once encoded for the channel, over its ${LOCAL_FRAME_MAX_BYTES}-byte frame`,
          );
        }
        return answer;
      }
      if (hop >= LOCAL_MAX_REDIRECTS) {
        throw new RelayFailure(`more than ${LOCAL_MAX_REDIRECTS} redirects`);
      }
      let next: URL;
      try {
        next = new URL(location, url);
      } catch {
        throw new RelayFailure("a redirect named a URL that does not parse");
      }
      // Fetch's own rules: 303 (and 301/302 after a POST) become a body-less GET.
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
        if (method !== "HEAD") method = "GET";
        body = undefined;
        bytes = undefined;
        headers = withoutBodyHeaders(headers);
      }
      // A credential the server set for one origin is not sent to another.
      if (next.origin !== url.origin) {
        const { authorization: _a, cookie: _c, ...rest } = headers;
        headers = rest;
      }
      url = next;
    }
  } catch (err) {
    let text = failureText(err, limits.timeoutMs);
    if (vault) text = vault.scrubText(text);
    return {
      ok: false,
      error: touched ? keptPrivate(text) : guarded ? keptLocal(text) : text,
      ms: ms(),
    };
  }
}

/** A failure of a request that carried a secret or a cookie this process keeps, or of any
 * request on a run whose session lives here. Like `private:`, the `protected:` prefix is read
 * by none of the server's `local-first` fallbacks, so it is never resent from Bowmark's
 * servers, which hold neither the values nor the session. */
export function keptLocal(text: string): string {
  return `protected: ${text} (this request uses a credential or session your own process keeps, so it is never sent from Bowmark's servers instead)`;
}

function scrubHeaders(h: Record<string, string>, vault: LocalVault): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) out[k] = vault.scrubText(v);
  return out;
}

/** A failure of a request the allowlist touched. The `private:` prefix is read by none of
 * the server's `local-first` fallbacks (`LINK_FIRST_FALLBACK` / `LINK_FIRST_READ_FALLBACK`
 * in `packages/browser/src/caller-browser-route.ts`), so it is never resent from Bowmark's
 * servers, which cannot reach the caller's network and must not be handed its URLs. */
export function keptPrivate(text: string): string {
  return `private: ${text} (this request is to a host or address your allowPrivate list opens, so it is never sent from Bowmark's servers instead)`;
}

/** Room left in a frame for the JSON around the fields `frameBytes` counts. */
const FRAME_SLACK_BYTES = 64 * 1024;

/** The bytes one answer takes as a websocket frame: the base64 body plus everything else
 * the frame carries, measured in UTF-8. */
function frameBytes(answer: { bodyBase64: string } & Record<string, unknown>): number {
  const { bodyBase64, ...rest } = answer;
  return bodyBase64.length + new TextEncoder().encode(JSON.stringify(rest)).length;
}

function withoutBodyHeaders(h: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) {
    if (k === "content-type" || k === "content-encoding" || k === "content-language") continue;
    if (k === "content-location") continue;
    out[k] = v;
  }
  return out;
}

/** Answer headers, minus what no longer describes the body the server receives (it gets
 * decoded bytes, so `content-encoding` and `content-length` would lie). */
function answerHeaders(raw: [string, string][]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of raw) {
    const lower = name.toLowerCase();
    if (lower === "set-cookie" || lower === "content-encoding" || lower === "content-length")
      continue;
    if (lower === "transfer-encoding") continue;
    out[lower] = out[lower] === undefined ? value : `${out[lower]}, ${value}`;
  }
  return out;
}

function failureText(err: unknown, timeoutMs: number): string {
  if (
    err instanceof RelayRefusal ||
    err instanceof RelayNotSent ||
    err instanceof RelayFailure ||
    err instanceof SecretRefusal
  )
    return err.message;
  const e = err as {
    name?: string;
    message?: string;
    code?: string;
    cause?: { code?: string; message?: string };
  };
  if (e?.name === "TimeoutError" || e?.name === "AbortError") {
    return `timed out after ${timeoutMs}ms`;
  }
  const code = e?.code ?? e?.cause?.code;
  const message = e?.message ?? String(err);
  return code ? `the request failed (${code})` : `the request failed (${message.slice(0, 200)})`;
}

/** A request's `init.bodyBase64`, decoded. Refused (nothing sent) when it is not a string,
 * not canonical base64, or arrives beside a text `body` (which one would be sent is a guess). */
function bodyFromBase64(encoded: unknown, text: unknown): Uint8Array {
  if (typeof encoded !== "string") {
    throw new RelayFailure("refused: the request's bodyBase64 is not a string");
  }
  if (text !== undefined) {
    throw new RelayFailure("refused: the request carries both body and bodyBase64");
  }
  if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
    throw new RelayFailure("refused: the request's bodyBase64 is not valid base64");
  }
  const s = atob(encoded);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** Bytes as one character each, so an ASCII marker inside binary data reads as itself. */
function latin1(bytes: Uint8Array): string {
  let s = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    s += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return s;
}

function toBase64(bytes: Uint8Array): string {
  let s = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    s += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(s);
}

// ── Senders ─────────────────────────────────────────────────────────────────────────────

type LookupResult = { address: string; family: number };
type Resolve = (host: string) => Promise<LookupResult[]>;

// biome-ignore lint/suspicious/noExplicitAny: Node builtins are typed locally, see the header.
type Any = any;

async function nodeModule(name: string): Promise<Any> {
  return import(name);
}

/** The DNS resolver both senders use: every address a name has, all of which must pass. */
export async function defaultResolve(): Promise<Resolve> {
  const dns = await nodeModule("node:dns");
  return (host) =>
    new Promise((resolve, reject) => {
      dns.lookup(host, { all: true, verbatim: true }, (err: unknown, addrs: LookupResult[]) =>
        err ? reject(err) : resolve(addrs),
      );
    });
}

/** Resolve `host` and refuse it if ANY of its addresses is not one the relay may reach.
 * `allow` is the caller's own list; `scope.private` is set when one address is reachable only
 * because the list opened it. */
export async function checkedAddresses(
  host: string,
  resolve: Resolve,
  allow?: PrivateAllowlist | null,
  scope?: { private: boolean },
): Promise<LookupResult[]> {
  let addrs: LookupResult[];
  try {
    addrs = await resolve(host);
  } catch (err) {
    const code = (err as { code?: string }).code;
    throw new RelayNotSent(
      `${host} did not resolve on this machine (${code ?? "DNS lookup failed"})`,
    );
  }
  if (!addrs.length) throw new RelayNotSent(`${host} did not resolve on this machine (no address)`);
  let opened = false;
  for (const a of addrs) {
    const kind = addressKind(a.address, host, allow);
    if (kind === "never" || kind === "private") throw addressRefusal(kind, host, a.address);
    if (kind === "opened") opened = true;
  }
  if (opened && scope) scope.private = true;
  return addrs;
}

/** The addresses one hop may connect to: an IP literal (checked again here, whatever the
 * caller checked), or the checked resolution of a name. */
async function pinnedAddresses(
  url: URL,
  resolve: Resolve,
  allow?: PrivateAllowlist | null,
  scope?: { private: boolean },
): Promise<LookupResult[]> {
  const literal = ipLiteral(url);
  if (!literal) return checkedAddresses(url.hostname, resolve, allow, scope);
  const kind = addressKind(literal, literal, allow);
  if (kind === "never" || kind === "private") throw addressRefusal(kind, literal, literal);
  if (kind === "opened" && scope) scope.private = true;
  return [{ address: literal, family: literal.includes(":") ? 6 : 4 }];
}

/** The plain-Node sender: `node:http` / `node:https`, connecting ONLY to the address that
 * passed the check (the socket's lookup is answered from it), so a name cannot resolve to
 * a public address for the check and a private one for the connection. Decodes gzip,
 * deflate and br itself, and stops reading past the body cap. */
export async function nodeSender(
  resolve?: Resolve,
  /** Test seam: stand-ins for `node:http`, `node:https`, `node:zlib`, `node:net`, `node:tls`. */
  modules?: { http?: Any; https?: Any; zlib?: Any; net?: Any; tls?: Any },
  /** HTTPS through the pinning proxy (and so through the caller's `proxy` chained behind it):
   * the TLS handshake is still this process's own, end to end to the site. Plain http is the
   * caller's to refuse (`refusePlainWithProxy`). */
  opts: { via?: PinningProxy } = {},
): Promise<Sender> {
  const http = modules?.http ?? (await nodeModule("node:http"));
  const https = modules?.https ?? (await nodeModule("node:https"));
  const zlib = modules?.zlib ?? (await nodeModule("node:zlib"));
  const via = opts.via;
  const net = via ? (modules?.net ?? (await nodeModule("node:net"))) : null;
  const tls = via ? (modules?.tls ?? (await nodeModule("node:tls"))) : null;
  const lookupAll = resolve ?? (await defaultResolve());
  return async (req) => {
    const literal = ipLiteral(req.url);
    const host = req.url.hostname;
    const cap = req.maxBodyBytes ?? LOCAL_BODY_CAP_BYTES;
    const pinned = await pinnedAddresses(req.url, lookupAll, req.allow, req.scope);
    const lib = req.url.protocol === "https:" ? https : http;
    const tunnelled = via && req.url.protocol === "https:";
    const hostPort = `${host.includes(":") ? `[${host}]` : host}:${req.url.port || "443"}`;
    const started = Date.now();
    if (tunnelled) via.pin(hostPort, pinned);
    // The connection: a CONNECT to the pinning proxy, then TLS over it to the site's name.
    const createConnection = tunnelled
      ? (_o: unknown, oncreate: (err: Error | null, sock?: Any) => void) => {
          const proxyUrl = new URL(via.url);
          const auth = `Basic ${btoa(`${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`)}`;
          const sock = net.connect({ host: "127.0.0.1", port: Number(proxyUrl.port) });
          let buf = "";
          const failed = (fallback: string) => {
            sock.destroy();
            const why = via.notSentSince(hostPort, started);
            oncreate(
              why && /^refused: /.test(why)
                ? new RelayRefusal(why.replace(/^refused: /, ""))
                : new RelayNotSent((why ?? fallback).replace(/^not sent: /, "")),
            );
          };
          sock.once("connect", () =>
            sock.write(
              `CONNECT ${hostPort} HTTP/1.1\r\nHost: ${hostPort}\r\nProxy-Authorization: ${auth}\r\n\r\n`,
            ),
          );
          const onData = (chunk: Uint8Array) => {
            buf += new TextDecoder("latin1").decode(chunk);
            const end = buf.indexOf("\r\n\r\n");
            if (end < 0) {
              if (buf.length > 16_384) {
                sock.off("data", onData);
                failed("the local tunnel sent no answer");
              }
              return;
            }
            sock.off("data", onData);
            if (!/^HTTP\/1\.[01] 200[ \r]/.test(buf)) {
              failed("the proxy did not open a tunnel");
              return;
            }
            oncreate(null, tls.connect({ socket: sock, servername: literal ? undefined : host }));
          };
          sock.on("data", onData);
          sock.on("error", () => failed("could not reach the local tunnel"));
        }
      : undefined;
    return new Promise<RawResponse>((resolveRes, reject) => {
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      const r = lib.request(
        {
          protocol: req.url.protocol,
          hostname: literal ?? host,
          port: req.url.port || undefined,
          path: `${req.url.pathname}${req.url.search}`,
          method: req.method,
          headers: {
            ...req.headers,
            ...(req.body ? { "content-length": String(req.body.length) } : {}),
          },
          servername: literal ? undefined : host,
          // Through the tunnel, a one-request agent whose only way to connect is the tunnel:
          // `createConnection` on the request itself is ignored once any agent is set, and
          // `agent: false` sets one, which would dial the site straight from this machine.
          agent: createConnection
            ? Object.assign(new https.Agent({ keepAlive: false }), { createConnection })
            : false,
          // The connection's own lookup is answered from the checked addresses only.
          lookup: (_h: string, opts: { all?: boolean }, cb: (...a: unknown[]) => void) => {
            if (opts?.all) cb(null, pinned);
            else cb(null, pinned[0]?.address, pinned[0]?.family);
          },
        },
        (res: Any) => {
          const chunks: Uint8Array[] = [];
          let size = 0;
          res.on("data", (c: Uint8Array) => {
            size += c.length;
            if (size > cap) {
              res.destroy();
              r.destroy();
              done(() => reject(new RelayFailure(tooLarge(cap))));
              return;
            }
            chunks.push(c);
          });
          res.on("error", (e: unknown) => done(() => reject(e)));
          res.on("end", () =>
            done(() => {
              try {
                const raw = concat(chunks);
                const encoding = String(res.headers["content-encoding"] ?? "")
                  .toLowerCase()
                  .trim();
                const bodyBytes = decode(zlib, raw, encoding, cap);
                const headers: [string, string][] = [];
                const setCookies: string[] = [];
                const list: string[] = res.rawHeaders ?? [];
                for (let i = 0; i + 1 < list.length; i += 2) {
                  const name = list[i] as string;
                  const value = list[i + 1] as string;
                  if (name.toLowerCase() === "set-cookie") setCookies.push(value);
                  else headers.push([name, value]);
                }
                resolveRes({ status: res.statusCode ?? 0, headers, setCookies, body: bodyBytes });
              } catch (e) {
                reject(e);
              }
            }),
          );
        },
      );
      const timer = setTimeout(() => {
        r.destroy();
        // Named like an abort, so the answer states the request's whole timeout.
        const timedOut = Object.assign(new Error("timed out"), { name: "TimeoutError" });
        done(() => reject(timedOut));
      }, req.timeoutMs);
      r.on("error", (e: unknown) => done(() => reject(e)));
      if (req.body) r.write(req.body);
      r.end();
    });
  };
}

function tooLarge(cap: number): string {
  return `answer too large: over ${cap} bytes`;
}

function concat(chunks: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const c of chunks) n += c.length;
  const out = new Uint8Array(n);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/** Decode a body by its content-encoding, capped at the body limit so a small compressed
 * answer cannot expand past it. */
function decode(zlib: Any, raw: Uint8Array, encoding: string, cap: number): Uint8Array {
  if (!encoding || encoding === "identity" || raw.length === 0) return raw;
  const opts = { maxOutputLength: cap };
  let out = raw;
  // Several codings apply in the order listed, so they are undone in reverse.
  for (const coding of encoding
    .split(",")
    .map((c) => c.trim())
    .reverse()) {
    try {
      if (coding === "gzip" || coding === "x-gzip") out = zlib.gunzipSync(out, opts);
      else if (coding === "deflate") {
        try {
          out = zlib.inflateSync(out, opts);
        } catch {
          out = zlib.inflateRawSync(out, opts);
        }
      } else if (coding === "br") out = zlib.brotliDecompressSync(out, opts);
      else if (coding === "zstd" && typeof zlib.zstdDecompressSync === "function") {
        out = zlib.zstdDecompressSync(out, opts);
      } else if (coding === "identity" || coding === "") continue;
      else
        throw new RelayFailure(`the answer used an encoding this relay cannot decode (${coding})`);
    } catch (err) {
      if (err instanceof RelayFailure) throw err;
      if ((err as { code?: string }).code === "ERR_BUFFER_TOO_LARGE")
        throw new RelayFailure(tooLarge(cap));
      throw new RelayFailure(`the answer's ${coding} body did not decode`);
    }
  }
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

/** A loopback CONNECT proxy the fingerprint sender routes HTTPS through, so the add-on's
 * connection goes ONLY to an address this package checked: the add-on resolves names on its
 * own and takes no resolver, and without this a name could resolve to a public address for
 * the check and a private one for the connection (DNS rebinding). TLS is tunnelled, so the
 * handshake stays the add-on's. It takes a random credential and nothing but CONNECT. */
export interface PinningProxy {
  /** `http://<credential>@127.0.0.1:<port>`, for the add-on's `proxy` option. */
  url: string;
  /** Record the addresses checked for `host:port`; the tunnel connects only to these. */
  pin(hostPort: string, addrs: LookupResult[]): void;
  /** Why the last tunnel to `host:port` opened after `since` never reached it, if it did
   * not: the site was never asked. */
  notSentSince(hostPort: string, since: number): string | null;
  close(): void;
}

const PIN_TTL_MS = 60_000;
/** How long the caller's `local.proxy` has to answer one CONNECT. */
export const UPSTREAM_CONNECT_ANSWER_MS = 15_000;

export async function startPinningProxy(
  resolve: Resolve,
  /** Test seam: stand-ins for `node:http` and `node:net`. */
  modules?: { http?: Any; net?: Any },
  /** The caller's `allowPrivate` list, for a tunnel whose pin expired and is checked again. */
  allow?: PrivateAllowlist | null,
  /** The caller's `local.proxy`: each checked address is reached through it with a CONNECT of
   * its own, so the site sees the proxy's address and the add-on's TLS. */
  upstream?: UpstreamProxy | null,
): Promise<PinningProxy> {
  const http = modules?.http ?? (await nodeModule("node:http"));
  const net = modules?.net ?? (await nodeModule("node:net"));
  const credential = `${newInstallId().slice(6)}:x`;
  const expected = `Basic ${btoa(credential)}`;
  const pins = new Map<string, { addrs: LookupResult[]; at: number }>();
  const failures = new Map<string, { reason: string; at: number }>();
  const sockets = new Set<Any>();
  const server = http.createServer((_req: Any, res: Any) => {
    res.writeHead(405, { connection: "close" });
    res.end();
  });
  const refuse = (sock: Any, status: string) => {
    try {
      sock.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    } catch {
      sock.destroy();
    }
  };
  server.on("connect", async (req: Any, client: Any, head: Uint8Array) => {
    sockets.add(client);
    client.on("close", () => sockets.delete(client));
    client.on("error", () => client.destroy());
    if (req.headers["proxy-authorization"] !== expected) {
      refuse(client, "407 Proxy Authentication Required");
      return;
    }
    const target = String(req.url ?? "");
    const m = /^(\[[^\]]+\]|[^:]+):(\d{1,5})$/.exec(target);
    if (!m) {
      refuse(client, "400 Bad Request");
      return;
    }
    const host = (m[1] as string).replace(/^\[|\]$/g, "");
    const port = Number(m[2]);
    let addrs: LookupResult[];
    try {
      const pinned = pins.get(target);
      if (pinned && Date.now() - pinned.at < PIN_TTL_MS) addrs = pinned.addrs;
      else if (parseIPv4(host) || parseIPv6(host)) {
        const kind = addressKind(host, host, allow);
        if (kind === "never" || kind === "private") throw addressRefusal(kind, host, host);
        addrs = [{ address: host, family: host.includes(":") ? 6 : 4 }];
      } else addrs = await checkedAddresses(host, resolve, allow);
    } catch (err) {
      failures.set(target, { reason: (err as Error).message, at: Date.now() });
      refuse(client, "403 Forbidden");
      return;
    }
    const first = addrs[0] as LookupResult;
    const fail = (reason: string) => {
      failures.set(target, { reason, at: Date.now() });
      refuse(client, "502 Bad Gateway");
    };
    const dialHost = upstream ? upstream.host : first.address;
    const dialPort = upstream ? upstream.port : port;
    const conn = net.connect({
      host: dialHost,
      port: dialPort,
      ...(upstream ? {} : { family: first.family }),
    });
    sockets.add(conn);
    conn.on("close", () => sockets.delete(conn));
    // Through the caller's proxy the tunnel is open only once the proxy says 200 to our own
    // CONNECT; until then nothing of the site's request has left, so a failure is "not sent".
    let open = false;
    let settled = false;
    const notSent = (reason: string) => {
      if (open || settled) return;
      settled = true;
      clearTimeout(answerTimer);
      fail(reason);
      conn.destroy();
    };
    // The caller's proxy must answer our CONNECT in time; one that accepts and goes quiet
    // would otherwise hold the request for its whole timeout and end as a bare timeout.
    const answerTimer = upstream
      ? setTimeout(
          () =>
            notSent(
              `the proxy ${upstream.label} did not answer CONNECT within ${UPSTREAM_CONNECT_ANSWER_MS / 1000} s`,
            ),
          UPSTREAM_CONNECT_ANSWER_MS,
        )
      : undefined;
    (answerTimer as { unref?: () => void } | undefined)?.unref?.();
    // The add-on hanging up first: nothing more is wanted from the proxy.
    client.on("close", () => {
      clearTimeout(answerTimer);
      if (!open) conn.destroy();
    });
    const established = (rest?: Uint8Array) => {
      if (settled) return;
      settled = true;
      clearTimeout(answerTimer);
      open = true;
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (rest?.length) client.write(rest);
      if (head?.length) conn.write(head);
      conn.pipe(client);
      client.pipe(conn);
    };
    conn.once("connect", () => {
      if (!upstream) {
        established();
        return;
      }
      const authority =
        first.family === 6 ? `[${first.address}]:${port}` : `${first.address}:${port}`;
      conn.write(
        `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n` +
          (upstream.authorization ? `Proxy-Authorization: ${upstream.authorization}\r\n` : "") +
          "\r\n",
      );
      let buf = new Uint8Array(0);
      const onData = (chunk: Uint8Array) => {
        const next = new Uint8Array(buf.length + chunk.length);
        next.set(buf);
        next.set(chunk, buf.length);
        buf = next;
        const text = new TextDecoder("latin1").decode(buf);
        const end = text.indexOf("\r\n\r\n");
        if (end < 0) {
          if (buf.length > 16_384) {
            conn.off("data", onData);
            notSent(`the proxy ${upstream.label} sent no answer to CONNECT`);
          }
          return;
        }
        conn.off("data", onData);
        const status = /^HTTP\/1\.[01] (\d{3})(?= |\r)/.exec(text)?.[1];
        if (status !== "200") {
          notSent(
            `the proxy ${upstream.label} answered ${status ?? "something that is not HTTP"} to CONNECT${status === "407" ? " (its credential was refused)" : ""}`,
          );
          return;
        }
        established(buf.subarray(end + 4));
      };
      conn.on("data", onData);
    });
    conn.on("close", () => {
      if (upstream)
        notSent(`the proxy ${upstream.label} closed the connection before answering CONNECT`);
    });
    conn.on("error", (err: { code?: string }) => {
      if (!open) {
        notSent(
          upstream
            ? `could not connect to the proxy ${upstream.label} (${err.code ?? "connection failed"})`
            : `could not connect to ${host} (${err.code ?? "connection failed"})`,
        );
      } else client.destroy();
      conn.destroy();
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  server.unref?.();
  const port = server.address().port as number;
  return {
    url: `http://${credential}@127.0.0.1:${port}`,
    pin(hostPort, addrs) {
      pins.set(hostPort, { addrs, at: Date.now() });
    },
    notSentSince(hostPort, since) {
      const f = failures.get(hostPort);
      return f && f.at >= since ? f.reason : null;
    },
    close() {
      for (const sock of sockets) sock.destroy();
      server.close();
    },
  };
}

/** With `local.proxy` set, a plain http request is refused before it is sent: only HTTPS
 * tunnels through the proxy. */
function refusePlainWithProxy(proxy: UpstreamProxy): Sender {
  return async (req) => {
    throw new RelayRefusal(
      `${req.url.host} is plain http, and local.proxy (${proxy.label}) carries only HTTPS`,
    );
  };
}

/** The fingerprint sender: the add-on sends HTTPS with a Chrome TLS fingerprint and never
 * follows a redirect itself. With a pinning proxy the address is checked and the add-on's
 * connection goes only to that address; plain HTTP (no TLS, so no fingerprint) goes through
 * `plain`, the pinned Node sender. */
export function fingerprintSender(
  fetchFp: FingerprintFetch,
  resolve: Resolve,
  opts: { proxy?: PinningProxy; plain?: Sender } = {},
): Sender {
  return async (req) => {
    if (req.url.protocol === "http:" && opts.plain) return opts.plain(req);
    const cap = req.maxBodyBytes ?? LOCAL_BODY_CAP_BYTES;
    const addrs = await pinnedAddresses(req.url, resolve, req.allow, req.scope);
    const port = req.url.port || (req.url.protocol === "https:" ? "443" : "80");
    const hostPort = `${req.url.hostname}:${port}`;
    opts.proxy?.pin(hostPort, addrs);
    const started = Date.now();
    let res: Response;
    try {
      res = await fetchFp(req.url.href, {
        method: req.method,
        headers: req.headers,
        ...(req.body ? { body: req.body } : {}),
        timeoutMs: req.timeoutMs,
        ...(opts.proxy ? { proxy: opts.proxy.url } : {}),
      });
    } catch (err) {
      const notSent = opts.proxy?.notSentSince(hostPort, started);
      if (notSent) {
        throw /^refused: /.test(notSent)
          ? new RelayRefusal(notSent.replace(/^refused: /, ""))
          : new RelayNotSent(notSent.replace(/^not sent: /, ""));
      }
      throw err;
    }
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > cap) {
      await res.body?.cancel().catch(() => undefined);
      throw new RelayFailure(tooLarge(cap));
    }
    const body = new Uint8Array(await res.arrayBuffer());
    if (body.length > cap) throw new RelayFailure(tooLarge(cap));
    const headers: [string, string][] = [];
    res.headers.forEach((value, name) => {
      if (name.toLowerCase() !== "set-cookie") headers.push([name, value]);
    });
    const getSetCookie = (res.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
    const setCookies = getSetCookie ? getSetCookie.call(res.headers) : [];
    return { status: res.status, headers, setCookies, body };
  };
}

/** The add-on, when installed. Loaded by name so this package never depends on it. */
export async function loadFingerprint(
  /** Test seam: how the add-on is imported. */
  importer: (name: string) => Promise<unknown> = (name) => import(name),
): Promise<FingerprintFetch | null> {
  try {
    const mod = (await importer("@bowmark/fingerprint")) as {
      fingerprintFetch?: FingerprintFetch;
    };
    return typeof mod.fingerprintFetch === "function" ? mod.fingerprintFetch : null;
  } catch {
    return null;
  }
}

// ── The channel ─────────────────────────────────────────────────────────────────────────

/** The smallest WebSocket surface the channel uses (the WHATWG one Node 22+ has built in). */
export interface SocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (ev: Any) => void): void;
}
export type SocketCtor = new (url: string) => SocketLike;

export interface LocalRelayHandle {
  /** The id the run names this channel by (`x-bowmark-link-install`). */
  install: string;
  client: LocalRelayClient;
  close(): void;
  /** The host whose LATEST relayed answer was a refusal (401, 403 or 429), the most recent
   * such host first, or null. What `run()` diagnoses after a failed local run. */
  refusedHost(): string | null;
  /** The path of the last GET on `host` that was refused, as Bowmark's server wrote it (no
   * query, no fragment), or `"/"`. A site can serve its root to an address it walls everywhere
   * else (Hilton, 2026-12-13: the root loads from a datacenter address, every hotel page and
   * the GraphQL answer 403), so the control asks for the page that was refused. */
  refusedPath(host: string): string;
  /** One cookie-free GET of `https://<host><path>` (default `/`) from this process, with the
   * relay's own client. Never throws: no answer is status 0. */
  control(host: string, path?: string): Promise<LocalControl>;
}

/** A path segment that looks like a token (a one-time link, a session id): 20+ URL-safe
 * characters mixing letters and digits. Sending its GET again could spend it. */
const TOKEN_SEGMENT = /^(?=[^/]*\d)(?=[^/]*[A-Za-z])[A-Za-z0-9_.~%-]{20,}$/;

/** The path a control may GET: `/`-rooted, no query or fragment, no secret marker or cookie
 * stand-in, no token-like segment, plain URL characters only, at most 512 characters. Anything
 * else is `"/"`. */
export function controlPath(raw: unknown): string {
  if (typeof raw !== "string") return "/";
  let path: string;
  try {
    path = new URL(raw).pathname;
  } catch {
    return "/";
  }
  if (
    !path.startsWith("/") ||
    path.startsWith("//") ||
    path.length > 512 ||
    !/^[A-Za-z0-9/._~%!$&'()*+,;=:@-]*$/.test(path) ||
    LocalVault.carriesMarker(path) ||
    LocalVault.carriesMarker(decodeOr(path)) ||
    path.split("/").some((seg) => TOKEN_SEGMENT.test(seg))
  ) {
    return "/";
  }
  return path;
}

function decodeOr(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/** What a control GET answered: the status (0 for none) and the body text, capped. */
export interface LocalControl {
  status: number;
  body: string;
}

/** The statuses a site answers a requester it refuses with. */
const REFUSAL_STATUSES = new Set([401, 403, 429]);
const CONTROL_TIMEOUT_MS = 10_000;
const CONTROL_BODY_CAP_BYTES = 2 * 1024 * 1024;
/** The server judges a body for a wall and ignores one past 512 KB; 256K characters stays under
 * its 1 MiB request limit even when every character is three UTF-8 bytes. */
const CONTROL_BODY_MAX_CHARS = 256_000;

/** A cookie-free, secret-free GET of a host's public root (or `path`) through `send`. No cookie jar, no
 * caller header, no redirect followed: the first answer is the control. */
export async function sendControl(
  send: Sender,
  client: LocalRelayClient,
  host: string,
  path = "/",
): Promise<LocalControl> {
  try {
    const url = new URL(`https://${host}${controlPath(`https://${host}${path}`)}`);
    if (url.hostname !== host.toLowerCase()) return { status: 0, body: "" };
    const res = await send({
      url,
      method: "GET",
      headers: requestHeaders({}, client),
      timeoutMs: CONTROL_TIMEOUT_MS,
      maxBodyBytes: CONTROL_BODY_CAP_BYTES,
    });
    const body = new TextDecoder().decode(res.body).slice(0, CONTROL_BODY_MAX_CHARS);
    return { status: res.status, body };
  } catch {
    return { status: 0, body: "" };
  }
}

/** The relay's client and sender, built the way `openLocalRelay` builds them, for a control
 * GET outside a run (`diagnose()`). `close` stops the pinning proxy. */
export async function openControlSender(): Promise<{
  client: LocalRelayClient;
  send: Sender;
  close(): void;
}> {
  const fp = await loadFingerprint();
  const resolve = await defaultResolve();
  const plain = await nodeSender(resolve);
  if (!fp) return { client: "node-fetch", send: plain, close: () => {} };
  const pinning = await startPinningProxy(resolve);
  return {
    client: "fingerprint",
    send: fingerprintSender(fp, resolve, { proxy: pinning, plain }),
    close: () => pinning.close(),
  };
}

/** The websocket URL of the API's relay endpoint. */
export function relaySocketUrl(baseUrl: string): string {
  const u = new URL(`${baseUrl.replace(/\/+$/, "")}/v1/link/agent`);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  return u.href;
}

/** A fresh channel id: `local-` and 32 hex characters. */
export function newInstallId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return `local-${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** Open the channel, authenticate it with the run's API key, and resolve once the server
 * has accepted it. Rejects with a plain sentence when it could not be opened. */
export async function openLocalRelay(opts: {
  baseUrl: string;
  apiKey: string;
  onLog?: (line: string) => void;
  /** The caller's `local` option, resolved (`resolveLocalOptions`). Default: the defaults. */
  limits?: LocalLimits;
  /** Test seams. `fingerprint: null` stands for "the add-on is not installed". */
  WebSocket?: SocketCtor;
  send?: Sender;
  client?: LocalRelayClient;
  fingerprint?: FingerprintFetch | null;
}): Promise<LocalRelayHandle> {
  const limits = opts.limits ?? DEFAULT_LOCAL_LIMITS;
  const Ctor = opts.WebSocket ?? (globalThis as { WebSocket?: SocketCtor }).WebSocket;
  if (!Ctor) {
    throw new Error(
      'egress "local" needs a built-in WebSocket, which Node has from version 22. Upgrade Node, or use egress "default".',
    );
  }
  let client: LocalRelayClient;
  let send: Sender;
  let pinning: PinningProxy | null = null;
  if (opts.send && opts.client) {
    client = opts.client;
    send = opts.send;
  } else {
    const fp = opts.fingerprint !== undefined ? opts.fingerprint : await loadFingerprint();
    const resolve = await defaultResolve();
    const plain = await nodeSender(resolve);
    client = fp ? "fingerprint" : "node-fetch";
    if (fp) {
      pinning = await startPinningProxy(resolve, undefined, limits.allow, limits.proxy);
      send = fingerprintSender(fp, resolve, {
        proxy: pinning,
        // Plain http cannot go through the tunnel, and sending it from here would leave from
        // the address the caller set a proxy to avoid.
        plain: limits.proxy ? refusePlainWithProxy(limits.proxy) : plain,
      });
    } else if (limits.proxy) {
      // No add-on: plain Node, still through the address check and then the caller's proxy.
      pinning = await startPinningProxy(resolve, undefined, limits.allow, limits.proxy);
      const tunnelled = await nodeSender(resolve, undefined, { via: pinning });
      const refusePlain = refusePlainWithProxy(limits.proxy);
      send = (req) => (req.url.protocol === "http:" ? refusePlain(req) : tunnelled(req));
    } else send = plain;
  }
  // With no add-on, a request that expects a Chrome fingerprint gets a plain-Node answer
  // only if the server allowed it (it does not send one: it falls back or refuses), so the
  // plain sender is also the safe answer to a mislabelled one.
  // The caller's saved cookies, loaded before the first request can need them.
  const vault = limits.vault ?? null;
  const store = limits.cookieStore ?? null;
  if (vault?.session && store) {
    try {
      const rows = await store.get();
      if (Array.isArray(rows)) vault.loadCookies(rows);
    } catch (err) {
      opts.onLog?.(
        `[bowmark] local.cookieStore.get() failed (${err instanceof Error ? err.message : String(err)}); starting with an empty cookie jar`,
      );
    }
  }
  let saved = false;
  const saveCookies = () => {
    if (saved || !vault?.session || !store) return;
    saved = true;
    try {
      const pending = store.set(vault.persistentCookies());
      if (pending && typeof (pending as Promise<void>).catch === "function") {
        (pending as Promise<void>).catch((err: unknown) =>
          opts.onLog?.(
            `[bowmark] local.cookieStore.set() failed (${err instanceof Error ? err.message : String(err)})`,
          ),
        );
      }
    } catch (err) {
      opts.onLog?.(
        `[bowmark] local.cookieStore.set() failed (${err instanceof Error ? err.message : String(err)})`,
      );
    }
  };
  const install = newInstallId();
  // Each host's latest answer status, most recent last: `refusedHost()` reads it.
  const lastStatus = new Map<string, number>();
  // Each host's last REFUSED GET path, as the server wrote it: `refusedPath()` reads it.
  const refusedGet = new Map<string, string>();
  const noteAnswer = (rawUrl: unknown, method: unknown, answer: LocalFetchAnswer) => {
    if (!answer.ok) return;
    let host: string;
    try {
      host = new URL(answer.finalUrl || String(rawUrl)).hostname.toLowerCase();
    } catch {
      return;
    }
    // A host the caller's allowPrivate list opened is never diagnosed: that would hand its name
    // to Bowmark's servers, which must never be asked to reach it.
    if (limits.allow && hostListed(limits.allow, host)) return;
    lastStatus.delete(host);
    lastStatus.set(host, answer.status);
    if (lastStatus.size > 64) lastStatus.delete(lastStatus.keys().next().value as string);
    const get = method === undefined || String(method).toUpperCase() === "GET";
    if (get && REFUSAL_STATUSES.has(answer.status)) {
      let sameHost = false;
      try {
        sameHost = new URL(String(rawUrl)).hostname.toLowerCase() === host;
      } catch {}
      // A redirect to another host refused there: its path is not one the server wrote.
      if (sameHost) {
        refusedGet.delete(host);
        refusedGet.set(host, controlPath(rawUrl));
        if (refusedGet.size > 64) refusedGet.delete(refusedGet.keys().next().value as string);
      }
    }
  };
  const ws = new Ctor(relaySocketUrl(opts.baseUrl));
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    saveCookies();
    pinning?.close();
    try {
      ws.close(1000, "run finished");
    } catch {
      // already closed
    }
  };
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      close();
      reject(new Error(`the local relay channel did not open within ${LOCAL_CHANNEL_OPEN_MS}ms`));
    }, LOCAL_CHANNEL_OPEN_MS);
    let welcomed = false;
    ws.addEventListener("open", () => {
      ws.send(
        // The timeout goes to the server, which waits that long for each answer (clamped on
        // its side too). The allowlist and the body cap never leave this process. Of the
        // secrets, only the NAMES go, so the server can hand out markers; of the session,
        // only whether this process keeps it.
        JSON.stringify({
          type: "auth",
          token: opts.apiKey,
          install,
          relay: "local",
          client,
          timeoutMs: limits.timeoutMs,
          // This relay sends `init.bodyBase64` as its decoded bytes. A relay from before that
          // ignored it and sent the POST empty, so the hub refuses a binary body to any relay
          // that does not say this.
          binaryBody: true,
          ...(vault ? { secrets: vault.names(), session: vault.session } : {}),
        }),
      );
    });
    ws.addEventListener("message", (ev: { data: unknown }) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
      } catch {
        return;
      }
      if (!welcomed) {
        if (msg.type === "welcome") {
          welcomed = true;
          clearTimeout(timer);
          resolve();
        }
        return;
      }
      if (typeof msg.id !== "string" || typeof msg.cmd !== "string") return;
      const id = msg.id;
      void performLocalFetch(msg as unknown as LocalFetchCommand, { client, send, limits }).then(
        (answer) => {
          noteAnswer(msg.url, (msg.init as { method?: unknown } | undefined)?.method, answer);
          if (closed || ws.readyState !== 1) return;
          try {
            ws.send(JSON.stringify({ id, ...answer }));
          } catch {
            // the channel closed while the request was out; the server times it out
          }
        },
      );
    });
    ws.addEventListener("close", (ev: { code?: number; reason?: string }) => {
      closed = true;
      saveCookies();
      if (!welcomed) {
        clearTimeout(timer);
        reject(
          new Error(
            `the local relay channel was closed by the server (${ev?.code ?? "no code"}${ev?.reason ? `: ${ev.reason}` : ""})`,
          ),
        );
      } else {
        opts.onLog?.("[bowmark] the local relay channel closed");
      }
    });
    ws.addEventListener("error", () => {
      // "close" follows and carries the reason.
    });
  });
  // Keep the channel warm through idle proxies while a long run is out.
  const keepalive = setInterval(() => {
    if (closed) return clearInterval(keepalive);
    try {
      ws.send(JSON.stringify({ type: "keepalive" }));
    } catch {
      clearInterval(keepalive);
    }
  }, 20_000);
  (keepalive as { unref?: () => void }).unref?.();
  return {
    install,
    client,
    close: () => {
      clearInterval(keepalive);
      close();
    },
    refusedHost: () => {
      const hosts = [...lastStatus.entries()].reverse();
      return hosts.find(([, status]) => REFUSAL_STATUSES.has(status))?.[0] ?? null;
    },
    refusedPath: (host) => refusedGet.get(host) ?? "/",
    control: (host, path) => sendControl(send, client, host, path),
  };
}
