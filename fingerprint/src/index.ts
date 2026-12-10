// @bowmark/fingerprint: one fetch-like function that sends a request with a Chrome TLS
// fingerprint. It exists for `@bowmark/web`'s `egress: "local"`, which loads it by name when
// it is installed and otherwise uses plain Node.
//
// The profile is the same Chrome one Bowmark's own servers use for this rung, so a request
// a site accepts from Bowmark is accepted from the caller's machine with the same handshake.
// Redirects are never followed here: the caller walks them, so it can check every hop.

import { type HttpMethod, Impit } from "impit";

export interface FingerprintInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  /** Milliseconds before the request is abandoned. Default 25 000. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** An HTTP proxy URL (`http://user:pass@host:port`). HTTPS goes through it as a CONNECT
   * tunnel, so the Chrome handshake still reaches the site unchanged. */
  proxy?: string;
}

const DEFAULT_TIMEOUT_MS = 25_000;
const METHODS = new Set(["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"]);

const MAX_CLIENTS = 8;
const clients = new Map<string, Impit>();

/** One client per proxy (and one without): no cookie store (every request carries its own
 * cookies), no redirect following, Chrome's fingerprint. A few are kept; the oldest goes. */
function client(proxy?: string): Impit {
  const key = proxy ?? "";
  let c = clients.get(key);
  if (!c) {
    c = new Impit({
      browser: "chrome",
      followRedirects: false,
      ...(proxy ? { proxyUrl: proxy } : {}),
    });
    if (clients.size >= MAX_CLIENTS) clients.delete(clients.keys().next().value as string);
    clients.set(key, c);
  }
  return c;
}

/** Send one request with a Chrome TLS fingerprint and answer with a standard `Response`.
 * The body is already decoded, so `content-encoding` and `content-length` are removed from
 * the headers; every `Set-Cookie` is kept and readable with `headers.getSetCookie()`.
 * A redirect comes back as the 3xx itself. */
export async function fingerprintFetch(url: string, init: FingerprintInit = {}): Promise<Response> {
  const method = (init.method ?? "GET").toUpperCase();
  if (!METHODS.has(method)) {
    throw new TypeError(`@bowmark/fingerprint cannot send a ${method} request`);
  }
  const res = await client(init.proxy).fetch(url, {
    method: method as HttpMethod,
    ...(init.headers ? { headers: init.headers } : {}),
    ...(init.body !== undefined && method !== "GET" && method !== "HEAD"
      ? { body: init.body }
      : {}),
    timeout: init.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    redirect: "manual",
    ...(init.signal ? { signal: init.signal } : {}),
  });
  // A copy backed by a plain ArrayBuffer, which is what `Response` accepts as a body.
  const bytes = new Uint8Array(await res.bytes());
  const headers = new Headers();
  res.headers.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (lower === "content-encoding" || lower === "content-length") return;
    if (lower === "set-cookie") return; // re-added one by one below
    headers.append(name, value);
  });
  for (const cookie of res.headers.getSetCookie()) headers.append("set-cookie", cookie);
  const bodyless = res.status === 204 || res.status === 205 || res.status === 304;
  return new Response(bodyless ? null : bytes, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}
