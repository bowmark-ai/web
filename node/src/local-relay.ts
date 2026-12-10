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
//     and again on every redirect hop;
//   - its answer is larger than `LOCAL_BODY_CAP_BYTES`, or it takes longer than
//     `LOCAL_REQUEST_TIMEOUT_MS`.
// The channel authenticates with the run's own API key, and the server sends a channel only
// the requests of the run that named it.
//
// The module is reached only from Node (`egress: "local"` is a Node option), so every Node
// builtin is loaded with a dynamic `import()` and typed locally: this package compiles with
// no Node types, and a browser bundle that never sets the option never loads them.

/** The HTTP client this process reports when the channel opens. */
export type LocalRelayClient = "fingerprint" | "node-fetch";

/** The largest answer body the relay carries back, in bytes (after decoding). */
export const LOCAL_BODY_CAP_BYTES = 8 * 1024 * 1024;
/** How long one request may take, redirects included. The server waits 30 s. */
export const LOCAL_REQUEST_TIMEOUT_MS = 25_000;
/** How many redirects one request may follow. */
export const LOCAL_MAX_REDIRECTS = 10;
/** How long the channel may take to open and be accepted. */
export const LOCAL_CHANNEL_OPEN_MS = 10_000;

/** One request the server asks this process to make. */
export interface LocalFetchCommand {
  id: string;
  cmd: string;
  url?: unknown;
  init?: { method?: unknown; headers?: unknown; body?: unknown };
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
  if (err instanceof RelayRefusal) return new RelayFailure(`redirect ${err.message}`);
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

function parseIPv4(s: string): number[] | null {
  const parts = s.split(".");
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

function parseIPv6(input: string): number[] | null {
  let s = input.startsWith("[") && input.endsWith("]") ? input.slice(1, -1) : input;
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  if (!s.includes(":")) return null;
  // A trailing dotted IPv4 counts as two words.
  let tail: number[] = [];
  const lastColon = s.lastIndexOf(":");
  const maybeV4 = s.slice(lastColon + 1);
  if (maybeV4.includes(".")) {
    const v4 = parseIPv4(maybeV4);
    if (!v4) return null;
    tail = [((v4[0] ?? 0) << 8) | (v4[1] ?? 0), ((v4[2] ?? 0) << 8) | (v4[3] ?? 0)];
    s = `${s.slice(0, lastColon + 1)}0:0`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string): number[] | null => {
    if (part === "") return [];
    const words: number[] = [];
    for (const w of part.split(":")) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(w)) return null;
      words.push(Number.parseInt(w, 16));
    }
    return words;
  };
  const head = parse(halves[0] ?? "");
  const rest = halves.length === 2 ? parse(halves[1] ?? "") : [];
  if (!head || !rest) return null;
  let words: number[];
  if (halves.length === 2) {
    const fill = 8 - head.length - rest.length;
    if (fill < 1) return null;
    words = [...head, ...new Array<number>(fill).fill(0), ...rest];
  } else {
    words = head;
  }
  if (words.length !== 8) return null;
  if (tail.length) words.splice(6, 2, ...tail);
  return words;
}

/** The URL's host as an IP literal, or null when it is a name. */
export function ipLiteral(url: URL): string | null {
  const host = url.hostname;
  if (host.startsWith("[")) return host.slice(1, -1);
  return parseIPv4(host) ? host : null;
}

/** Refuse a URL whose scheme or literal address is not allowed. Names are judged where
 * they resolve, by the sender. */
export function assertAllowedUrl(url: URL): void {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new RelayRefusal(`only http and https are allowed, not ${url.protocol.replace(":", "")}`);
  }
  if (url.username || url.password) throw new RelayRefusal("a URL carrying credentials");
  const literal = ipLiteral(url);
  if (literal !== null && isBlockedAddress(literal)) {
    throw new RelayRefusal(`${url.hostname} is a private, loopback or metadata address`);
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost")) {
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
 * and shape the answer. Never throws: every failure is an `{ ok: false, error }`. */
export async function performLocalFetch(
  command: LocalFetchCommand,
  deps: { client: LocalRelayClient; send: Sender; now?: () => number },
): Promise<LocalFetchAnswer> {
  const now = deps.now ?? Date.now;
  const started = now();
  const ms = () => now() - started;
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
    if (command.fingerprint === true && deps.client === "node-fetch") {
      throw new RelayFailure(
        "refused: the request expects a Chrome TLS fingerprint and @bowmark/fingerprint is not installed",
      );
    }
    const init = command.init ?? {};
    let method = typeof init.method === "string" ? init.method.toUpperCase() : "GET";
    let headers = requestHeaders(init.headers, deps.client);
    let body: Uint8Array | undefined =
      typeof init.body === "string" && method !== "GET" && method !== "HEAD"
        ? new TextEncoder().encode(init.body)
        : undefined;
    for (let hop = 0; ; hop++) {
      let res: RawResponse;
      try {
        assertAllowedUrl(url);
        const left = LOCAL_REQUEST_TIMEOUT_MS - ms();
        if (left <= 0) throw new RelayFailure(`timed out after ${LOCAL_REQUEST_TIMEOUT_MS}ms`);
        res = await deps.send({
          url,
          method,
          headers,
          ...(body ? { body } : {}),
          timeoutMs: left,
        });
      } catch (err) {
        const shaped = asNotSent(err, url.hostname);
        throw hop > 0 ? afterRedirect(shaped) : shaped;
      }
      const location = res.headers.find(([n]) => n.toLowerCase() === "location")?.[1];
      if (!REDIRECTS.has(res.status) || !location) {
        return {
          ok: true,
          status: res.status,
          headers: answerHeaders(res.headers),
          setCookies: res.setCookies,
          finalUrl: url.href,
          bodyBase64: toBase64(res.body),
          ms: ms(),
        };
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
    return { ok: false, error: failureText(err), ms: ms() };
  }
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

function failureText(err: unknown): string {
  if (err instanceof RelayRefusal || err instanceof RelayNotSent || err instanceof RelayFailure)
    return err.message;
  const e = err as {
    name?: string;
    message?: string;
    code?: string;
    cause?: { code?: string; message?: string };
  };
  if (e?.name === "TimeoutError" || e?.name === "AbortError") {
    return `timed out after ${LOCAL_REQUEST_TIMEOUT_MS}ms`;
  }
  const code = e?.code ?? e?.cause?.code;
  const message = e?.message ?? String(err);
  return code ? `the request failed (${code})` : `the request failed (${message.slice(0, 200)})`;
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

/** Resolve `host` and refuse it if ANY of its addresses is blocked. */
export async function checkedAddresses(host: string, resolve: Resolve): Promise<LookupResult[]> {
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
  const bad = addrs.find((a) => isBlockedAddress(a.address));
  if (bad) throw new RelayRefusal(`${host} resolves to a private, loopback or metadata address`);
  return addrs;
}

/** The plain-Node sender: `node:http` / `node:https`, connecting ONLY to the address that
 * passed the check (the socket's lookup is answered from it), so a name cannot resolve to
 * a public address for the check and a private one for the connection. Decodes gzip,
 * deflate and br itself, and stops reading past the body cap. */
export async function nodeSender(
  resolve?: Resolve,
  /** Test seam: stand-ins for `node:http`, `node:https` and `node:zlib`. */
  modules?: { http?: Any; https?: Any; zlib?: Any },
): Promise<Sender> {
  const http = modules?.http ?? (await nodeModule("node:http"));
  const https = modules?.https ?? (await nodeModule("node:https"));
  const zlib = modules?.zlib ?? (await nodeModule("node:zlib"));
  const lookupAll = resolve ?? (await defaultResolve());
  return async (req) => {
    const literal = ipLiteral(req.url);
    const host = req.url.hostname;
    const pinned = literal
      ? [{ address: literal, family: literal.includes(":") ? 6 : 4 }]
      : await checkedAddresses(host, lookupAll);
    const lib = req.url.protocol === "https:" ? https : http;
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
          agent: false,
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
            if (size > LOCAL_BODY_CAP_BYTES) {
              res.destroy();
              r.destroy();
              done(() => reject(new RelayFailure(tooLarge())));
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
                const bodyBytes = decode(zlib, raw, encoding);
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
        done(() => reject(new RelayFailure(`timed out after ${LOCAL_REQUEST_TIMEOUT_MS}ms`)));
      }, req.timeoutMs);
      r.on("error", (e: unknown) => done(() => reject(e)));
      if (req.body) r.write(req.body);
      r.end();
    });
  };
}

function tooLarge(): string {
  return `answer too large: over ${LOCAL_BODY_CAP_BYTES} bytes`;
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
function decode(zlib: Any, raw: Uint8Array, encoding: string): Uint8Array {
  if (!encoding || encoding === "identity" || raw.length === 0) return raw;
  const opts = { maxOutputLength: LOCAL_BODY_CAP_BYTES };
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
        throw new RelayFailure(tooLarge());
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

export async function startPinningProxy(
  resolve: Resolve,
  /** Test seam: stand-ins for `node:http` and `node:net`. */
  modules?: { http?: Any; net?: Any },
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
      else if (parseIPv4(host) || host.includes(":")) {
        if (isBlockedAddress(host))
          throw new RelayRefusal(`${host} is a private, loopback or metadata address`);
        addrs = [{ address: host, family: host.includes(":") ? 6 : 4 }];
      } else addrs = await checkedAddresses(host, resolve);
    } catch (err) {
      failures.set(target, { reason: (err as Error).message, at: Date.now() });
      refuse(client, "403 Forbidden");
      return;
    }
    const first = addrs[0] as LookupResult;
    const upstream = net.connect({ host: first.address, port, family: first.family });
    sockets.add(upstream);
    upstream.on("close", () => sockets.delete(upstream));
    upstream.once("connect", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on("error", (err: { code?: string }) => {
      if (!upstream.readyState || upstream.connecting) {
        failures.set(target, {
          reason: `could not connect to ${host} (${err.code ?? "connection failed"})`,
          at: Date.now(),
        });
        refuse(client, "502 Bad Gateway");
      } else client.destroy();
      upstream.destroy();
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
    const literal = ipLiteral(req.url);
    const addrs = literal
      ? [{ address: literal, family: literal.includes(":") ? 6 : 4 }]
      : await checkedAddresses(req.url.hostname, resolve);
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
    if (Number.isFinite(declared) && declared > LOCAL_BODY_CAP_BYTES) {
      await res.body?.cancel().catch(() => undefined);
      throw new RelayFailure(tooLarge());
    }
    const body = new Uint8Array(await res.arrayBuffer());
    if (body.length > LOCAL_BODY_CAP_BYTES) throw new RelayFailure(tooLarge());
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
  /** Test seams. */
  WebSocket?: SocketCtor;
  send?: Sender;
  client?: LocalRelayClient;
}): Promise<LocalRelayHandle> {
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
    const fp = await loadFingerprint();
    const resolve = await defaultResolve();
    const plain = await nodeSender(resolve);
    client = fp ? "fingerprint" : "node-fetch";
    if (fp) {
      pinning = await startPinningProxy(resolve);
      send = fingerprintSender(fp, resolve, { proxy: pinning, plain });
    } else send = plain;
  }
  // With no add-on, a request that expects a Chrome fingerprint gets a plain-Node answer
  // only if the server allowed it (it does not send one: it falls back or refuses), so the
  // plain sender is also the safe answer to a mislabelled one.
  const install = newInstallId();
  const ws = new Ctor(relaySocketUrl(opts.baseUrl));
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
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
        JSON.stringify({ type: "auth", token: opts.apiKey, install, relay: "local", client }),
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
      void performLocalFetch(msg as unknown as LocalFetchCommand, { client, send }).then(
        (answer) => {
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
  };
}
