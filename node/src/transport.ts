// The transport — `fetch` and nothing else.
//
// Three session endpoints plus the string surface. No connection pool, and no retry
// of anything a caller did not say is safe to repeat: a client that silently retries
// an `addToCart` is the bug the idempotency discussion in
// `docs/reference/building-capabilities.md` exists to prevent. The two exceptions are
// bounded and named: an edge 429 (never reached the api), and a transport reset on a
// request the caller declared `idempotent` or a session close (see `sendRequest`).
//
// ZERO RUNTIME DEPENDENCIES, permanently — including on `@bowmark/schema`. The
// envelope shapes below are hand-restated rather than imported, because importing a
// workspace package would make the published tarball uninstallable outside this repo.
// `tests/unit/bowmark-web-envelopes.test.ts` compares the two status vocabularies
// TEXTUALLY, because nothing typechecks `tests/unit/` — a `satisfies` there reads as
// a gate and is compiled away by esbuild. Adding a status on either side alone fails
// that test by name.

/** The subset of `fetch` this package uses. Declared structurally so a caller can
 * pass `undici`'s, a test double, or a proxying wrapper without a type assertion. */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** How a client reaches the api. Every field is optional; the defaults read the
 * environment the same way every other CLI-shaped client does. */
export interface ClientOptions {
  /** `bmk_…`, from https://bowmark.ai/dashboard/keys. **Required** — pass it here,
   * or set `BOWMARK_API_KEY`. Bowmark requires an account, so a client with neither
   * throws `BowmarkError` with `code: "no_api_key"` on its first call. */
  apiKey?: string;
  /** Defaults to `BOWMARK_API_URL`, else `https://api.bowmark.ai`. */
  baseUrl?: string;
  /** Defaults to `globalThis.fetch`. */
  fetch?: FetchLike;
  /** Merged into every request. Cannot override `authorization` or
   * `content-type` — a header that silently replaced the key would make a failed
   * call look like a permissions problem. */
  headers?: Record<string, string>;
  /** Aborts every request this client makes. */
  signal?: AbortSignal;
  /** Called with each call's server-side `logs`, and with anything the client
   * itself swallows (a failed close). Logs are otherwise dropped, because the
   * typed return value is the capability's return value and nothing else. */
  onLog?: (line: string) => void;
}

/** The wire shape one session call returns. Mirrors `SessionEnvelope` in
 * `apps/api/src/session-core.ts`.
 *
 * `needs_user` is a STATUS, not an error: the call paused for a human login and
 * **the session is still open**. That is the one thing this surface does that
 * `/v1/run` cannot, and it is why it maps to its own error subclass rather than
 * being folded into a generic failure. */
export interface CallEnvelope<T = unknown> {
  ok: boolean;
  status: "ok" | "error" | "needs_user";
  result?: T;
  logs?: string[];
  error?: string | null;
  /** Machine-branchable failure reason. Absent on success. */
  code?: string;
  ms?: number;
  needs?: AuthNeed[];
  meta?: { handoff?: Handoff };
  /** What the call said about an answer that is WHOLE (how it was reached, an argument
   * Bowmark adjusted, a caveat for one use of the content). Never a failure. */
  notes?: string[];
  /** Present when the function this package was generated with differs from the live
   * one: `changed` (the call ran; the types may be stale) or `removed` (the live
   * library no longer has it). Printed once per function per process. */
  drift?: { level: "warn" | "error"; kind: "changed" | "removed"; message: string };
}

/** The request header carrying this package's digest of the function being called. */
export const DIGEST_HEADER = "x-bowmark-fn-digest";

const driftReported = new Set<string>();

/** Print a drift notice ONCE per function and kind for the life of the process: a loop
 * calling one stale function 10,000 times must not print 10,000 lines. `console`, not
 * `onLog`, because `onLog` is off by default and this is the one thing a caller with
 * stale types needs to see. Exported for the tests. */
export function reportDrift(label: string, drift: CallEnvelope["drift"]): void {
  if (!drift || typeof drift.message !== "string") return;
  const key = `${label}\u0000${drift.kind}`;
  if (driftReported.has(key)) return;
  driftReported.add(key);
  // Never allowed to fail the call it rides on: a test setup that makes console.warn
  // throw must still get the result back.
  try {
    if (drift.level === "error") console.error(`[bowmark] ${drift.message}`);
    else console.warn(`[bowmark] ${drift.message}`);
  } catch {
    // The notice is advice; the call's own outcome is what the caller gets.
  }
}

/** Test seam: forget what was printed. */
export function resetDriftReports(): void {
  driftReported.clear();
}

/** The wire shape `POST /v1/run` returns. Mirrors `RunEnvelope` in
 * `apps/api/src/run-core.ts`. It carries a fourth status the session surface does
 * not have — `partial`, a fan-out one leg of which died — because a session call IS
 * one leg and cannot be partial. */
export interface RunEnvelope<T = unknown> {
  ok: boolean;
  /** `running`: a `maxSeconds` run is still executing; collect it with `collect(runId)`. */
  status?: "ok" | "error" | "partial" | "needs_user" | "running";
  /** Set on a `running` answer (and on others): pass it to `collect()`. */
  runId?: string;
  result?: T;
  logs?: string[];
  error?: string | null;
  /** The failure in structure, on a failed run (and on a `partial` one its script's own error
   * cut short): whose side has to act (absent when nothing proves one), whether sending the same
   * script again can help, and the next step. Branch on this, not on `error`'s wording. `kind`
   * is an open set (`script-threw`, `call-threw`, `refused-before-running`, `sign-in`, ...). */
  errorVerdict?: {
    kind: string;
    side?: "bowmark" | "site" | "caller" | "account";
    retry?: "now" | "later" | "no";
    /** The failing call, on `call-threw`. */
    path?: string;
    next: string;
  };
  ms?: number;
  needs?: AuthNeed[];
  incomplete?: { summary: string; [key: string]: unknown };
  /** What each call said about an answer that is WHOLE. Never moves `status`: a note is
   * not a reason for `partial`, which is what `incomplete` is for. */
  notes?: { path: string; notes: string[] }[];
  meta?: { handoff?: Handoff; wwwAuthenticate?: string };
  /** The egress the run used, echoed when the request named one. */
  egress?: RunEgress;
  /** With `egress: "local"` or `"local-first"`: the HTTP client this process relayed with,
   * `"fingerprint"` (the `@bowmark/fingerprint` add-on, a Chrome TLS fingerprint) or
   * `"node-fetch"` (plain Node). Absent when no local channel served the run. */
  localClient?: "fingerprint" | "node-fetch";
  /** `"caller-proxy"` on a run given `proxy`: every request of it went through your own
   * proxy, and nothing went any other way. Never the proxy's host or login. */
  egressRoute?: "caller-proxy";
  /** With `egress: "local"` or `"local-first"`, after a failed run on which a site refused
   * this process: whether it was this machine's IP, its HTTP client, or the site for everyone.
   * On an `ip` verdict `error` starts with `egress_ip_blocked:`. See `diagnose()`. */
  diagnosis?: EgressDiagnosis;
  /** Present when the account owner has not accepted Bowmark's current Terms or
   * Privacy Policy. The run is unaffected; `notice.message` is informational. */
  notice?: {
    kind: "legal_update";
    message: string;
    acceptUrl: string;
    documents: { slug: string; title: string; version: string; url: string }[];
  };
}

/** What `POST /v1/diagnose` answers (`apps/api/src/egress-diagnose.ts`). */
export interface EgressDiagnosis {
  host: string;
  /** The path both controls GET, when it was not the root (the page the site refused). */
  path?: string;
  /** `ip`: this machine's address is blocked (Bowmark's exit was served, your Chrome-fingerprint
   * GET was refused). `client`: plain Node TLS was refused; install `@bowmark/fingerprint`.
   * `everyone`: walled or down for every requester. `none`: your address is served. `unknown`:
   * a control got no answer. `country`: a CDN refuses the COUNTRY your address is in. */
  verdict: "ip" | "country" | "client" | "everyone" | "none" | "unknown";
  vendor: string | null;
  callerIp: string | null;
  asn: string | null;
  org: string | null;
  ipType: "datacenter" | "not-hosting" | "unknown";
  client: "fingerprint" | "node-fetch";
  control: {
    caller: DiagnosisControl;
    bowmark: DiagnosisControl;
  };
  message: string;
}

export interface DiagnosisControl {
  status: number;
  wall: { vendor: string; kind: "challenge" | "exit-block" } | null;
  refused: boolean;
  country?: true;
}

/** `POST /v1/diagnose`: judge a control GET this process made, against Bowmark's own. */
export async function postDiagnose(
  client: ResolvedClient,
  body: {
    host: string;
    client: "fingerprint" | "node-fetch";
    local: { status: number; body: string };
    /** The path both controls GET, when not the root. */
    path?: string;
  },
): Promise<EgressDiagnosis> {
  const { status, payload } = await postJson<EgressDiagnosis & { error?: string }>(
    client,
    "/v1/diagnose",
    body,
  );
  if (status !== 200 || typeof payload?.verdict !== "string") {
    throw new BowmarkError(
      `diagnose failed (HTTP ${status}): ${payload?.error ?? "no diagnosis in the answer"}`,
      { code: "diagnose_failed" },
    );
  }
  return payload;
}

/** `run()`'s options: the client options, plus the one thing only the caller knows. */
export interface RunOptions extends ClientOptions {
  /** Set `true` ONLY if the script can be sent again without doing anything twice: a
   * read, a poll, or a `stop()` of a session that may already be stopped. Then a
   * connection reset that returns no response is retried (3 attempts in about 1s).
   * Left unset, a reset throws `network_error` at once, because the request may have
   * started a billed action that a retry would start again. */
  idempotent?: boolean;
  /** Let this one run last this many seconds, 100 to 900, instead of the default 90.
   * The call still answers within about 80 seconds, with `status: "running"` and a
   * `runId`; collect the rest with `collect(runId)`, repeating while it says `running`. */
  maxSeconds?: number;
  /** Where the run's web requests leave from. `"default"` (Bowmark's connection),
   * `"link"` (only a person's Chrome with Bowmark Buddy), `"link-first"`, `"local"` (only
   * this Node process, over a channel `run()` holds open while the run is out) or
   * `"local-first"` (this process first, Bowmark's connection for what it cannot do) or
   * `"rotating"` (every public request from a new rotating residential IP, per-site throttles lifted:
   * only for a big batch on a site whose public reads are paced, like LinkedIn).
   * Left out, Bowmark picks. Same as the HTTP body field. `"local"` needs Node 22 or later. */
  egress?: RunEgress;
  /** Only with `egress: "local"` or `"local-first"` (any other egress is refused): the limits
   * this process applies to the requests it performs. `timeoutMs` per request (default 25000,
   * 1000 to 120000), `maxBodyBytes` per answer (default 8 MiB, at most 11 MiB), and
   * `allowPrivate`, hosts and addresses on your own network the relay may reach
   * (`"intranet.corp.example"`, `"*.corp.internal"`, `"10.0.0.0/8"`, `"fd00::/8"`). Cloud
   * metadata and link-local addresses stay blocked even when listed. A value over a ceiling
   * is clamped to it. The list never leaves this process. `secrets`, `session` and
   * `cookieStore` keep credentials, cookies and session tokens on this machine: Bowmark sees
   * markers and stand-ins, never values. */
  local?: RunLocalOptions;
  /** Your own proxy: every request of the run goes through it, and if it fails the run fails
   * (nothing is sent any other way). On Bowmark's servers (no `egress`, or `"default"`): a URL
   * `"http://user:pass@host:port"` (`http://`, `https://` or `socks5://`) or `{ secret: "<name>" }`
   * naming a secret you saved that holds one; Bowmark reaches it from one of its own fixed
   * addresses. With `egress: "local"`: a `http://` URL, used by this process, which never sends
   * it to Bowmark (the same as `local.proxy`). Not taken with any other `egress`. */
  proxy?: string | { secret: string };
}

/** `run()`'s `local` option. See `RunOptions.local`. */
export interface RunLocalOptions {
  timeoutMs?: number;
  maxBodyBytes?: number;
  allowPrivate?: readonly string[];
  /** Credentials this process fills in itself: `{ name: { value, hosts } }`. Bowmark learns
   * only the names; `bowmark.secret("name")` in a script is a marker this process replaces
   * with the value, and only on a request to one of `hosts` (`"login.example.com"`,
   * `"*.example.com"`). A request taking it anywhere else is refused before it is sent. */
  secrets?: Readonly<Record<string, { value: string; hosts: readonly string[] }>>;
  /** Keep the run's cookies in this process; Bowmark sees each cookie's name with a stand-in
   * value. Default: on when `secrets` is set. */
  session?: boolean;
  /** Load the cookie jar from here when the run starts and save its persistent cookies when
   * it ends. Needs `session`. */
  cookieStore?: {
    get(): RunLocalCookie[] | null | undefined | Promise<RunLocalCookie[] | null | undefined>;
    set(cookies: RunLocalCookie[]): void | Promise<void>;
  };
  /** An HTTP proxy the run's requests leave through, `"http://user:pass@host:port"`, for a
   * process whose own address a site refuses (a cloud function's datacenter IP). HTTPS is a
   * CONNECT tunnel, so TLS (and `@bowmark/fingerprint`'s handshake) stays this process's own;
   * plain http is refused. Works with and without `@bowmark/fingerprint`. The URL never
   * leaves this process. */
  proxy?: string;
}

/** One cookie in `local.cookieStore`. */
export interface RunLocalCookie {
  name: string;
  value: string;
  domain: string;
  hostOnly: boolean;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  expires?: number;
}

/** Every `egress` value `run()` takes. */
export type RunEgress = "default" | "link" | "link-first" | "local" | "local-first" | "rotating";

/** The run-level fields `postRun` puts in the `/v1/run` body beside `script`. */
export interface RunBodyFields {
  maxSeconds?: number;
  egress?: RunEgress;
  /** The caller's own proxy for a run on Bowmark's servers (`RunOptions.proxy`). */
  proxy?: string | { secret: string };
}

/** Which (capability, provider) pair has no live grant. */
export interface AuthNeed {
  capability: string;
  provider: string;
  providerTitle: string;
  kind: string;
  discoveredBy: "preflight" | "halt";
}

/** The relay URL to hand a human. */
export interface Handoff {
  ref: string;
  url: string;
  expiresAt: string;
}

export interface OpenedSession {
  sessionId: string;
  expiresAt: string;
}

export interface ClosedSession {
  ok: true;
  calls: number;
  ms: number;
}

/** Anything this package throws.
 *
 * `code` is the field to branch on. The api sends prose in `error` written for an
 * agent to read, which is the wrong shape for a `catch` block — both are present and
 * neither replaces the other. */
export class BowmarkError extends Error {
  readonly code: string;
  /** HTTP status, or 0 when the request never reached us. */
  readonly httpStatus: number;
  readonly logs: readonly string[];
  /** The path that failed, as a caller writes it: `bowmark.music.search`. */
  readonly path?: string;

  override readonly cause?: Error;

  constructor(
    message: string,
    init: {
      code: string;
      httpStatus?: number;
      logs?: readonly string[];
      path?: string;
      cause?: Error;
    },
  ) {
    super(message);
    this.name = "BowmarkError";
    this.code = init.code;
    this.httpStatus = init.httpStatus ?? 0;
    this.logs = init.logs ?? [];
    this.path = init.path;
    this.cause = init.cause;
  }
}

/** One call paused for a human login. **The session is still open** and the same
 * call can be retried once the person has signed in at `handoff.url`.
 *
 * A subclass rather than a `code`, because the recovery is completely different: a
 * `BowmarkError` means stop or fix the call, and this means show a URL and wait. An
 * agent that reads a failure retries, and retrying a login halt buys the same halt. */
export class BowmarkNeedsUserError extends BowmarkError {
  readonly handoff?: Handoff;
  readonly needs: readonly AuthNeed[];

  constructor(
    message: string,
    init: {
      code: string;
      httpStatus?: number;
      logs?: readonly string[];
      path?: string;
      handoff?: Handoff;
      needs?: readonly AuthNeed[];
      cause?: Error;
    },
  ) {
    super(message, init);
    this.name = "BowmarkNeedsUserError";
    this.handoff = init.handoff;
    this.needs = init.needs ?? [];
  }
}

/** A `ClientOptions` with every default already applied, so nothing downstream has
 * to remember which fields were optional. */
export interface ResolvedClient {
  apiKey: string | null;
  baseUrl: string;
  fetch: FetchLike;
  headers: Record<string, string>;
  signal?: AbortSignal;
  onLog?: (line: string) => void;
}

const DEFAULT_BASE_URL = "https://api.bowmark.ai";

/** What a client with no key is told, before it sends anything. Worded like the
 * api's own refusal (`apps/api/src/account-required.ts`), minus the parts about
 * other clients. */
const NO_API_KEY_MESSAGE =
  "Bowmark needs an API key, and this client has none, so nothing was sent.\n" +
  "1. Sign up at https://bowmark.ai/sign-up (free).\n" +
  "2. Create an API key at https://bowmark.ai/dashboard/keys.\n" +
  '3. Pass it as `client({ apiKey: "<key>" })`, or set the `BOWMARK_API_KEY` environment variable.';

/** Read one environment variable without depending on `@types/node`.
 *
 * This package compiles with `"types": []` and must run in a browser, a worker and
 * Node alike, so `process` is reached through `globalThis` and its absence is a
 * normal answer rather than a crash. */
function envVar(name: string): string | undefined {
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  return proc?.env?.[name];
}

export function resolveClient(opts: ClientOptions = {}): ResolvedClient {
  const fetchImpl = opts.fetch ?? (globalThis as { fetch?: FetchLike }).fetch;
  if (!fetchImpl) {
    throw new BowmarkError(
      "no `fetch` available. Pass one as `{ fetch }` — Node 18+ and every browser have a global one.",
      { code: "no_fetch" },
    );
  }
  const baseUrl = (opts.baseUrl ?? envVar("BOWMARK_API_URL") ?? DEFAULT_BASE_URL).replace(
    /\/+$/,
    "",
  );
  return {
    apiKey: opts.apiKey ?? envVar("BOWMARK_API_KEY") ?? null,
    baseUrl,
    fetch: fetchImpl,
    headers: { ...(opts.headers ?? {}) },
    signal: opts.signal,
    onLog: opts.onLog,
  };
}

/** Send one request and parse JSON back. `postJson` and the `bm.connections.*` REST
 * calls both go through this — the only difference between them is the method and
 * whether there is a body.
 *
 * The caller's headers are merged FIRST, then `extraHeaders` — a PER-CALL addition
 * (multi-account connections' `login()` credential lift is the one caller today) —
 * so `authorization` and `content-type`, set last, always win. A header that
 * silently replaced the api key would make an unauthenticated call look like a
 * permissions problem on our side. */
async function sendRequest<T>(
  client: ResolvedClient,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
  retryTransport = false,
): Promise<{ status: number; payload: T }> {
  const headers: Record<string, string> = {
    ...client.headers,
    ...extraHeaders,
    accept: "application/json",
  };
  if (body !== undefined) headers["content-type"] = "application/json";
  // Refused HERE rather than sent: the api would answer 401 with the same steps,
  // and a round trip that can only fail is a slower way to say it.
  if (!client.apiKey) throw new BowmarkError(NO_API_KEY_MESSAGE, { code: "no_api_key" });
  headers.authorization = `Bearer ${client.apiKey}`;

  for (let attempt = 0; ; attempt++) {
    await paceForEdge(client.baseUrl);
    let response: Response;
    try {
      response = await client.fetch(`${client.baseUrl}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: client.signal,
      });
    } catch (err) {
      // A transport failure is not a capability failure, and conflating the two is
      // how a caller comes to retry a DNS problem against a site.
      // Extract the underlying cause if available (e.g., from undici).
      const cause = err instanceof Error ? err : undefined;
      const causeMessage =
        cause?.cause instanceof Error ? `${cause.cause.message}` : cause?.message || String(err);
      // No response arrived, so the request may not have reached Bowmark at all. A
      // caller who declared this request safe to repeat gets the same bounded retry the
      // edge 429 gets. Responses are never retried here, whatever their status.
      if (retryTransport && attempt < TRANSPORT_ATTEMPTS - 1 && !client.signal?.aborted) {
        const wait = TRANSPORT_RETRY_WAITS_MS[attempt] ?? TRANSPORT_RETRY_WAITS_MS.at(-1) ?? 0;
        client.onLog?.(
          `[bowmark] ${path} did not reach Bowmark (${causeMessage}), retrying in ${wait}ms`,
        );
        await new Promise((resolve) => setTimeout(resolve, wait));
        continue;
      }
      // The caller's own signal ended it: nothing failed between here and Bowmark, and
      // "could not reach" would send them looking for an outage. A run already started may
      // still finish on Bowmark's side, so say that too.
      if (client.signal?.aborted) {
        throw new BowmarkError(
          `the request to ${client.baseUrl}${path} was stopped by your own abort signal before an answer arrived; a run it started may still finish on Bowmark's side`,
          { code: "aborted", cause },
        );
      }
      const message = `could not reach ${client.baseUrl}${path}: ${causeMessage}`;
      throw new BowmarkError(message, {
        code: "network_error",
        cause,
      });
    }

    const text = await response.text();
    let payload: unknown;
    let parsed = true;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      parsed = false;
    }

    // A 429 from the EDGE (Cloudflare's per-IP rate limit on `/v1/*`: 50 requests per
    // 10 seconds since 2026-10-05) never reached the api, so retrying it is safe and is the only thing
    // that helps. A bare `client()` call is THREE requests (open, call, close), so a
    // page that makes two or three calls trips it on its first click. The api's own
    // 429s carry a `code` (`rate_limited`, a metering refusal) and are NOT retried.
    const edge429 =
      response.status === 429 &&
      (!parsed || !(payload && typeof payload === "object" && "code" in payload));
    if (edge429 && attempt < EDGE_429_RETRIES) {
      const retryAfter = Number(response.headers?.get?.("retry-after"));
      const wait =
        Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(retryAfter * 1000, EDGE_429_MAX_WAIT_MS)
          : Math.min(2000 * 2 ** attempt, EDGE_429_MAX_WAIT_MS);
      client.onLog?.(`[bowmark] ${path} answered 429, retrying in ${wait}ms`);
      await new Promise((resolve) => setTimeout(resolve, wait));
      continue;
    }

    if (!parsed) {
      // A non-JSON body at this point is a proxy, a captive portal or an outage —
      // never us. Quote a bounded slice of it, because "unexpected token <" with no
      // body is the least actionable error in software.
      throw new BowmarkError(
        `${client.baseUrl}${path} answered ${response.status} with a non-JSON body: ${text.slice(0, 200)}`,
        { code: "bad_response", httpStatus: response.status },
      );
    }
    return { status: response.status, payload: payload as T };
  }
}

/** The edge allows 50 requests per 10 seconds per IP on the hosted api (raised from 10 on
 * 2026-10-05; the rule is dashboard state, recorded in the monorepo's `infra/README.md` §
 * Cloudflare rate-limit rules). Stay under it proactively (40 per 10s) instead of finding
 * out by being blocked: a retry costs a 10-second stall and a paginated read is dozens of
 * requests. Hosted api only, so a local or self-hosted api is never slowed. Per process,
 * which is per IP for a server.
 *
 * It read 8 until 2026-10-18, five per cent of what the edge allows, two weeks after the
 * edge was raised. That held any fan-out to ~0.8 runs a second: a 10,000-lookup bulk run
 * could never keep more than ~14 runs in flight whatever the server allowed. If the edge
 * rule changes again, change this number with it. */
const EDGE_WINDOW_MS = 10_000;
const EDGE_BUDGET = 40;
const recentSends: number[] = [];

async function paceForEdge(baseUrl: string): Promise<void> {
  if (!/^https:\/\/api\.bowmark\.ai(\/|$)/.test(baseUrl)) return;
  for (;;) {
    const now = Date.now();
    while (recentSends.length && now - (recentSends[0] as number) >= EDGE_WINDOW_MS)
      recentSends.shift();
    if (recentSends.length < EDGE_BUDGET) {
      recentSends.push(now);
      return;
    }
    const wait = EDGE_WINDOW_MS - (now - (recentSends[0] as number)) + 25;
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}

/** Retries for an edge 429 (see `sendRequest`), and the longest single wait. The edge
 * block lasts 10 seconds, so 2s + 4s + 8s outlasts it. */
const EDGE_429_RETRIES = 3;
const EDGE_429_MAX_WAIT_MS = 10_000;

/** Attempts for a request the caller declared safe to repeat, when no response came
 * back (`retryTransport`), and the waits between them. Three attempts in 1.0s total:
 * a reset is usually one dropped socket, and a longer wait just holds a caller's
 * script open while the answer it already has goes unused. Responses are never
 * retried, so a request the origin answered is never sent twice by this path. */
const TRANSPORT_ATTEMPTS = 3;
const TRANSPORT_RETRY_WAITS_MS = [250, 750] as const;

/** POST JSON and parse JSON back. `extraHeaders` rides THIS call only — never
 * captured, never applied to a later call on the same client. */
async function postJson<T>(
  client: ResolvedClient,
  path: string,
  body: unknown,
  extraHeaders?: Record<string, string>,
  retryTransport = false,
): Promise<{ status: number; payload: T }> {
  return sendRequest<T>(client, "POST", path, body, extraHeaders, retryTransport);
}

export async function openSession(client: ResolvedClient): Promise<OpenedSession> {
  const { status, payload } = await postJson<OpenedSession & Partial<CallEnvelope>>(
    client,
    "/v1/session",
    {},
  );
  if (status !== 200 || !payload?.sessionId) {
    throw new BowmarkError(payload?.error ?? `could not open a session (HTTP ${status})`, {
      code: payload?.code ?? `http_${status}`,
      httpStatus: status,
    });
  }
  return { sessionId: payload.sessionId, expiresAt: payload.expiresAt };
}

/** Dispatch ONE call inside an open session, and unwrap it.
 *
 * Returns the capability's own return value, because that is what the generated
 * types promise. The envelope's other fields are not dropped: `logs` go to `onLog`,
 * and everything that is not `status: "ok"` becomes a throw carrying `code`. */
export async function callInSession(
  client: ResolvedClient,
  sessionId: string,
  path: readonly string[],
  args: readonly unknown[],
  extraHeaders?: Record<string, string>,
): Promise<unknown> {
  const label = ["bowmark", ...path].join(".");
  const { status, payload } = await postJson<CallEnvelope>(
    client,
    `/v1/session/${encodeURIComponent(sessionId)}/call`,
    { path, args },
    extraHeaders,
  );

  if (client.onLog) for (const line of payload?.logs ?? []) client.onLog(line);
  reportDrift(label, payload?.drift);

  if (payload?.status === "needs_user") {
    throw new BowmarkNeedsUserError(
      payload.error ??
        `${label} paused for a login. Open the handoff URL, sign in, then call it again — the session is still open.`,
      {
        code: payload.code ?? "needs_user",
        httpStatus: status,
        logs: payload.logs,
        path: label,
        handoff: payload.meta?.handoff,
        needs: payload.needs,
      },
    );
  }

  if (status !== 200 || !payload || payload.ok !== true) {
    throw new BowmarkError(payload?.error ?? `${label} failed (HTTP ${status})`, {
      code: payload?.code ?? `http_${status}`,
      httpStatus: status,
      logs: payload?.logs,
      path: label,
    });
  }

  return payload.result;
}

/** Close a session. Idempotent server-side, so a `finally` that runs twice is fine.
 *
 * A close is retried on a transport reset, and a close that still cannot reach Bowmark
 * RETURNS `null` (reported through `onLog`) rather than throwing. By the time it runs
 * the caller's work is done and its result is in hand, so a dropped socket here must
 * not turn a finished script into a failed one. The session's TTL reaps what was not
 * closed. Any other failure still throws. */
export async function closeSession(
  client: ResolvedClient,
  sessionId: string,
): Promise<ClosedSession | null> {
  let response: { status: number; payload: ClosedSession & Partial<CallEnvelope> };
  try {
    response = await postJson<ClosedSession & Partial<CallEnvelope>>(
      client,
      `/v1/session/${encodeURIComponent(sessionId)}/close`,
      {},
      undefined,
      true,
    );
  } catch (err) {
    if (err instanceof BowmarkError && err.code === "network_error") {
      client.onLog?.(`[bowmark] could not close session ${sessionId}: ${err.message}`);
      return null;
    }
    throw err;
  }
  const { status, payload } = response;
  if (status !== 200 || payload?.ok !== true) return null;
  return { ok: true, calls: payload.calls, ms: payload.ms };
}

// ── `bm.connections.*` — REST over `/v1/connections`, multi-account connections
// Phase 7 ─────────────────────────────────────────────────────────────────────
//
// Not part of the generic `bowmark.<unit>.<fn>` dispatch: these bypass
// `/v1/session/:id/call` entirely and hit the plain REST routes
// `apps/api/src/routes/connections.ts` already serves. A saved login is account
// state, not a capability call — there is no site to talk to and no session to
// hold open for it.

/** One saved login, as `GET /v1/connections` reports it. Mirrors the `.d.ts`'s
 * ambient `ConnectionSummary` — see `scripts/gen-public-types.ts`'s
 * `AMBIENT_DECLARATIONS`, which must stay in step with this by hand, the same way
 * `CallEnvelope` above already does. */
export interface ConnectionSummary {
  id: string;
  provider: string;
  scope: string;
  subject: string | null;
  status: string;
  method: string;
  replayLevel: string;
  expiresAt: string;
  validatedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
  keepAlive: { everyHours: number } | false;
  forcedExpiresAt: string | null;
}

/** `GET /v1/connections`. The route itself takes no filter — `provider` is applied
 * CLIENT-SIDE, after the fetch, which is cheap at the scale one account's saved
 * logins reach. */
export async function listConnections(
  client: ResolvedClient,
  filter: { provider?: string } = {},
): Promise<ConnectionSummary[]> {
  const { status, payload } = await sendRequest<{
    connections?: ConnectionSummary[];
    error?: string;
  }>(client, "GET", "/v1/connections", undefined, undefined, true);
  if (status !== 200 || !payload?.connections) {
    throw new BowmarkError(payload?.error ?? `could not list connections (HTTP ${status})`, {
      code: `http_${status}`,
      httpStatus: status,
    });
  }
  return filter.provider
    ? payload.connections.filter((c) => c.provider === filter.provider)
    : payload.connections;
}

/** What `POST /v1/connections/:id/logout` answers. */
export interface ConnectionLogout {
  loggedOut: string;
  provider: string;
  /** True only when the provider ended the session on the site AND Bowmark checked
   * the site no longer accepts it. */
  siteSignedOut: boolean;
  /** Whether this provider can end a site session at all. */
  siteLogout: "supported" | "unsupported";
  /** Why the site session could not be ended, when it could not. */
  siteError?: string;
}

/** `POST /v1/connections/:id/logout`. Drops the cookies Bowmark held, ends the
 * session on the site where the provider can, and KEEPS the entry as `logged_out`
 * so a later `login({ connection: id })` revives it. The other half of grill
 * decision 4 is `deleteConnection` below. */
export async function logoutConnection(
  client: ResolvedClient,
  id: string,
): Promise<ConnectionLogout> {
  const { status, payload } = await sendRequest<Partial<ConnectionLogout> & { error?: string }>(
    client,
    "POST",
    `/v1/connections/${encodeURIComponent(id)}/logout`,
  );
  if (status !== 200 || !payload?.loggedOut) {
    throw new BowmarkError(
      payload?.error ?? `could not log out connection ${id} (HTTP ${status})`,
      {
        code: `http_${status}`,
        httpStatus: status,
      },
    );
  }
  return {
    loggedOut: payload.loggedOut,
    provider: payload.provider ?? "",
    siteSignedOut: payload.siteSignedOut === true,
    siteLogout: payload.siteLogout === "supported" ? "supported" : "unsupported",
    ...(payload.siteError ? { siteError: payload.siteError } : {}),
  };
}

/** `DELETE /v1/connections/:id`. Forgets the entry and its cookies — it does NOT
 * sign out on the site. `logoutConnection` above is the action that does. */
export async function deleteConnection(
  client: ResolvedClient,
  id: string,
): Promise<{ revoked: string; provider: string; scope: string }> {
  const { status, payload } = await sendRequest<{
    revoked?: string;
    provider?: string;
    scope?: string;
    error?: string;
  }>(client, "DELETE", `/v1/connections/${encodeURIComponent(id)}`);
  if (status !== 200 || !payload?.revoked) {
    throw new BowmarkError(payload?.error ?? `could not delete connection ${id} (HTTP ${status})`, {
      code: `http_${status}`,
      httpStatus: status,
    });
  }
  return { revoked: payload.revoked, provider: payload.provider ?? "", scope: payload.scope ?? "" };
}

/** `PATCH /v1/connections/:id` — the two knobs `login({ keepAlive, expiresAt })`
 * sets at acquisition, changeable later. `undefined` leaves a field alone;
 * `expiresAt: null` clears a forced ceiling, `keepAlive: false` turns it off. */
export async function updateConnection(
  client: ResolvedClient,
  id: string,
  patch: { keepAlive?: { everyHours: number } | false; expiresAt?: string | null },
): Promise<{ updated: true }> {
  const { status, payload } = await sendRequest<{ updated?: boolean; error?: string }>(
    client,
    "PATCH",
    `/v1/connections/${encodeURIComponent(id)}`,
    patch,
  );
  if (status !== 200 || !payload?.updated) {
    throw new BowmarkError(payload?.error ?? `could not update connection ${id} (HTTP ${status})`, {
      code: `http_${status}`,
      httpStatus: status,
    });
  }
  return { updated: true };
}

/** The string surface. Returns the ENVELOPE rather than throwing, because a script
 * is composite: a `needs_user` or an `error` is a fact about the run that a caller
 * reads alongside `logs` and `result`, not an exception in their control flow. */
/** `bowmark.sites["<host>"].<tool>(args)` as the one-line `run()` script that serves it.
 *
 * A site's own tool is not a unit, so `/v1/session/:id/call` cannot resolve it (it answers
 * `unknown_path`), while a `run()` script reaches it through the sandbox's site dispatch.
 * The arguments travel as a JSON string literal parsed inside the script, so nothing the
 * caller passed is ever spliced into code. Exported for tests. */
export function siteToolScript(host: string, tool: string, args: readonly unknown[]): string {
  return (
    `return await bowmark.sites[${JSON.stringify(host)}][${JSON.stringify(tool)}]` +
    `(...JSON.parse(${JSON.stringify(JSON.stringify(args))}))`
  );
}

/** One site-tool call through `run()`. Its own one-shot run even inside `session()`: a
 * site tool keeps its state on the site, not in our session's cookie jar. Errors map the
 * way a session call's do (`callInSession`): the envelope's `code`, else `http_<status>`,
 * with the HTTP status, so a 429 or 402 reads the same whichever surface answered. */
export async function callSiteTool(
  client: ResolvedClient,
  path: readonly string[],
  args: readonly unknown[],
): Promise<unknown> {
  const label = `bowmark.sites[${JSON.stringify(path[1])}].${path[2]}`;
  // Trailing omitted arguments are dropped, so `tool()` and `tool(undefined)` send `[]`
  // rather than `[null]`: JSON has no undefined, and the site must see an omission.
  const sent = [...args];
  while (sent.length > 0 && sent[sent.length - 1] === undefined) sent.pop();
  const { status, payload } = await postJson<RunEnvelope & { code?: string }>(client, "/v1/run", {
    script: siteToolScript(path[1] as string, path[2] as string, sent),
  });
  if (client.onLog) for (const line of payload?.logs ?? []) client.onLog(line);
  if (payload?.status === "needs_user") {
    throw new BowmarkNeedsUserError(payload.error ?? `${label} paused for a login.`, {
      code: payload.code ?? "needs_user",
      httpStatus: status,
      logs: payload.logs,
      path: label,
      handoff: payload.meta?.handoff,
      needs: payload.needs,
    });
  }
  if (status !== 200 || !payload || payload.ok !== true) {
    throw new BowmarkError(payload?.error ?? `${label} failed (HTTP ${status})`, {
      code: payload?.code ?? `http_${status}`,
      httpStatus: status,
      logs: payload?.logs,
      path: label,
    });
  }
  return payload.result;
}

export async function postRun<T>(
  client: ResolvedClient,
  script: string,
  opts: { idempotent?: boolean; extraHeaders?: Record<string, string> } & RunBodyFields = {},
): Promise<RunEnvelope<T>> {
  const body: Record<string, unknown> = { script };
  if (opts.maxSeconds !== undefined) body.maxSeconds = opts.maxSeconds;
  if (opts.egress !== undefined) body.egress = opts.egress;
  if (opts.proxy !== undefined) body.proxy = opts.proxy;
  return postRunBody<T>(client, body, opts.idempotent === true, opts.extraHeaders);
}

/** Collect a run that answered `status: "running"`. Waits under 90 seconds per call;
 * repeat while it says `running`. Safe to retry: collecting does not start anything. */
export async function postCollect<T>(
  client: ResolvedClient,
  runId: string,
): Promise<RunEnvelope<T>> {
  return postRunBody<T>(client, { runId }, true);
}

async function postRunBody<T>(
  client: ResolvedClient,
  body: Record<string, unknown>,
  idempotent: boolean,
  extraHeaders?: Record<string, string>,
): Promise<RunEnvelope<T>> {
  // Retried on a transport reset ONLY when the caller says the script is safe to send
  // twice. The transport cannot tell from the text: a script that starts a billed
  // browser session and one that polls it are the same string shape, and a retry of
  // the first is a second session.
  const { status, payload } = await postJson<RunEnvelope<T>>(
    client,
    "/v1/run",
    body,
    extraHeaders,
    idempotent,
  );
  if (client.onLog) for (const line of payload?.logs ?? []) client.onLog(line);
  if (!payload) {
    throw new BowmarkError(`/v1/run answered ${status} with an empty body`, {
      code: `http_${status}`,
      httpStatus: status,
    });
  }
  return payload;
}
