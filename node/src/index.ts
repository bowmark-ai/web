/// <reference path="./generated/library.d.ts" />

// @bowmark/web — real TypeScript for the whole `bowmark.*` surface, plus the client
// that executes it on our servers.
//
// The declarations under `generated/` are AMBIENT and are referenced, never
// imported. An `import` of them would make them a module and every global below
// would stop resolving. They ship INSIDE this package rather than beside it —
// `npm i @bowmark/web` and nothing else is the promise, and it is what the
// acceptance criteria are written against (`docs/decisions/2026-08-06-the-public-client-is-one-manifest-two-languages.md`).
//
// ── The same declarations describe TWO implementations, deliberately ──
//
// `bowmark` exported here is a real Proxy over HTTP, running in the caller's
// process. `bowmark` inside a `run()` script string is the sandbox's own global,
// running in an isolate on ours. The types are generated once and describe both, so
// the two must stay in sync — see `packages/runtime/src/namespace.ts`.

import { diagnoseAfterRun } from "./diagnose.js";
import {
  type LocalLimits,
  LocalOptionError,
  type LocalRelayHandle,
  openLocalRelay,
  resolveLocalOptions,
} from "./local-relay.js";
import { client } from "./session.js";
import {
  BowmarkError,
  type ClientOptions,
  postCollect,
  postRun,
  type ResolvedClient,
  type RunEgress,
  type RunEnvelope,
  type RunOptions,
  resolveClient,
} from "./transport.js";

export { diagnose } from "./diagnose.js";
export { type WireProblem, wireProblem } from "./guard.js";
export {
  type ConnectionsApi,
  client,
  openManagedSession,
  type SessionHandle,
  session,
} from "./session.js";
export {
  type AuthNeed,
  BowmarkError,
  BowmarkNeedsUserError,
  type CallEnvelope,
  type ClientOptions,
  type ClosedSession,
  type ConnectionSummary,
  type DiagnosisControl,
  type EgressDiagnosis,
  type FetchLike,
  type Handoff,
  type OpenedSession,
  type RunEgress,
  type RunEnvelope,
  type RunLocalCookie,
  type RunLocalOptions,
  type RunOptions,
} from "./transport.js";

/** The whole callable library, typed. `await bowmark.music.search("aphex twin")`.
 *
 * Each call opens its own one-shot session, which is right for ONE call and wrong
 * for several: two calls get two instances and two cookie jars, so a cart filled by
 * the first does not exist for the second. Reach for `session()` the moment a flow
 * has a second step.
 *
 * Configuration comes from `BOWMARK_API_KEY` and `BOWMARK_API_URL`, read at CALL
 * time. `client({ apiKey })` is the explicit form. */
export const bowmark: BowmarkLibrary = client();

/** Run a SCRIPT, as a string, in our sandbox — the agent path, and the
 * zero-dependency `curl` path given a client.
 *
 * Not deprecated and not hidden: an LLM emits text natively, so a tool call carrying
 * a script is the right shape for one. It is also **untyped by construction** — a
 * template literal gets no typechecking, so the generated types cover `session()`
 * and `bowmark`, never this. A person writing TypeScript wants `session()`.
 *
 * Returns the envelope rather than throwing: a script is composite, so `status`,
 * `logs` and `result` are read together. `needs_user` carries a handoff URL in
 * `meta.handoff`.
 *
 * A NON-string is refused here, before anything is sent. A function does not
 * serialize, so it reached the server as a missing `script` and came back as an
 * envelope saying to send raw HTTP — a message that points at the wrong layer, in
 * a return value a script never reads. A function belongs in `session()`. */
export function run<T = unknown>(script: string, opts: RunOptions = {}): Promise<RunEnvelope<T>> {
  if (typeof script !== "string") {
    return Promise.reject(
      new BowmarkError(
        `run() takes the script as a STRING, and got ${describeValue(script)}. ` +
          "Write the script as text, e.g. run(\"return await bowmark.music.search('x')\"). " +
          "bowmark.read.page, bowmark.read.pages and bowmark.web_form_fields decide per call whether they need a " +
          "browser, so they work ONLY as text inside run(), e.g. run(\"return await bowmark.read.page({ url: 'https://…' })\"). " +
          "For every other function you can write code in your own file with session(async (bm) => …), which takes a function.",
        { code: "run_not_a_string" },
      ),
    );
  }
  const unknown = Object.keys(opts).filter((k) => !RUN_OPTION_KEYS.has(k));
  if (unknown.length > 0) {
    // A dropped option is a silent wrong answer (a `maxSeconds` that never reached the
    // server cut a long run at 90s with no error), so an unknown key is refused here.
    return Promise.reject(
      new BowmarkError(
        `run() does not take ${unknown.map((k) => `"${k}"`).join(", ")}. ` +
          `Its options are: ${[...RUN_OPTION_KEYS].join(", ")}. ` +
          "To let a run last longer than 90 seconds, pass maxSeconds (100 to 900) and collect the rest with collect(runId).",
        { code: "run_unknown_option" },
      ),
    );
  }
  const isLocal = opts.egress === "local" || opts.egress === "local-first";
  if (opts.local !== undefined && !isLocal) {
    return Promise.reject(
      new BowmarkError(
        `run() takes "local" only with egress "local" or "local-first", and egress is ${opts.egress === undefined ? "not set" : `"${opts.egress}"`}. ` +
          'Its limits apply to requests your own process performs; add egress: "local" or remove local.',
        { code: "run_local_needs_local_egress" },
      ),
    );
  }
  if (opts.proxy !== undefined) {
    const refused = refuseProxyOption(opts);
    if (refused) return Promise.reject(refused);
  }
  const resolved = resolveClient(opts);
  if (opts.egress === "local" || opts.egress === "local-first") {
    let limits: LocalLimits;
    try {
      // `proxy` with egress "local" is `local.proxy`: this process uses it, Bowmark never sees it.
      const local =
        opts.proxy !== undefined ? { ...opts.local, proxy: opts.proxy as string } : opts.local;
      limits = resolveLocalOptions(local, resolved.onLog);
    } catch (err) {
      if (!(err instanceof LocalOptionError)) throw err;
      return Promise.reject(new BowmarkError(err.message, { code: "run_local_option_invalid" }));
    }
    const envelope = runWithLocalRelay<T>(resolved, script, opts, opts.egress, limits);
    return limits.proxy
      ? envelope.then((e) => ({ ...e, egressRoute: "caller-proxy" as const }))
      : envelope;
  }
  return postRun<T>(resolved, script, {
    idempotent: opts.idempotent,
    maxSeconds: opts.maxSeconds,
    egress: opts.egress,
    ...(opts.proxy !== undefined ? { proxy: opts.proxy } : {}),
  });
}

/** `proxy` beside an option it cannot go with: the sentence saying why, or null. Never quotes
 * the value, which holds a password. */
function refuseProxyOption(opts: RunOptions): BowmarkError | null {
  const proxy = opts.proxy;
  const code = "run_proxy_option_invalid";
  if (opts.egress === "local") {
    if (typeof proxy !== "string") {
      return new BowmarkError(
        'run() with egress "local" takes proxy as the URL itself ("http://user:pass@host:port"): this process uses it, and a saved secret is on Bowmark\'s side.',
        { code },
      );
    }
    if (opts.local?.proxy !== undefined && opts.local.proxy !== proxy) {
      return new BowmarkError(
        "run() got two different proxies, in proxy and local.proxy. Pass one.",
        {
          code,
        },
      );
    }
    return null;
  }
  if (opts.egress !== undefined && opts.egress !== "default") {
    return new BowmarkError(
      `run() takes proxy only with egress "local", "default" or none, and egress is "${opts.egress}". ` +
        "A run with your proxy sends every request through it and nothing else.",
      { code },
    );
  }
  const isSecret =
    typeof proxy === "object" &&
    proxy !== null &&
    typeof (proxy as { secret?: unknown }).secret === "string";
  if (typeof proxy !== "string" && !isSecret) {
    return new BowmarkError(
      'run() takes proxy as a URL ("http://user:pass@host:port") or { secret: "<name>" }.',
      { code },
    );
  }
  return null;
}

/** The header naming the run's local relay channel. */
const LOCAL_INSTALL_HEADER = "x-bowmark-link-install";

/** Channels held open for a run that answered `running`, by run id, so `collect()` can
 * close them when the run ends. Each also closes on its own after the run's longest life. */
const openRelays = new Map<
  string,
  { handle: LocalRelayHandle; timer: ReturnType<typeof setTimeout> }
>();

/** `egress: "local"` / `"local-first"`: open the channel, send the run naming it, and keep
 * it open exactly as long as the run is out. */
async function runWithLocalRelay<T>(
  resolved: ResolvedClient,
  script: string,
  opts: RunOptions,
  egress: Extract<RunEgress, "local" | "local-first">,
  limits: LocalLimits,
): Promise<RunEnvelope<T>> {
  if (!resolved.apiKey) {
    // postRun refuses with the full sign-up steps; reach it with nothing opened.
    return postRun<T>(resolved, script, { egress });
  }
  let handle: LocalRelayHandle | null = null;
  try {
    handle = await openLocalRelay({
      baseUrl: resolved.baseUrl,
      apiKey: resolved.apiKey,
      onLog: resolved.onLog,
      limits,
    });
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    // With an allowPrivate list, a run that falls back to Bowmark's connection would send
    // the requests meant for your own network from Bowmark's servers, which cannot reach
    // them and must not be handed their URLs. So it fails as `local` does.
    // Likewise with local secrets or a local session: Bowmark's servers hold neither the
    // values nor the cookies, and must never be handed them.
    if (egress === "local" || limits.allow || limits.vault) {
      throw new BowmarkError(`egress "${egress}" could not open its channel: ${why}`, {
        code: "local_relay_unavailable",
        cause: err instanceof Error ? err : undefined,
      });
    }
    resolved.onLog?.(
      `[bowmark] the local relay did not open (${why}); running on Bowmark's connection`,
    );
  }
  let envelope: RunEnvelope<T>;
  try {
    envelope = await postRun<T>(resolved, script, {
      idempotent: opts.idempotent,
      maxSeconds: opts.maxSeconds,
      egress,
      ...(handle ? { extraHeaders: { [LOCAL_INSTALL_HEADER]: handle.install } } : {}),
    });
  } catch (err) {
    handle?.close();
    throw err;
  }
  if (handle && envelope.status === "running" && envelope.runId) {
    keepRelayFor(envelope.runId, handle, opts.maxSeconds);
  } else if (handle) {
    // A site refused this process and the run did not succeed: say whether it was this
    // machine's IP, its client, or the site for everyone, before the channel closes.
    try {
      envelope = await diagnoseAfterRun(resolved, handle, envelope);
    } finally {
      handle.close();
    }
  }
  return envelope;
}

function keepRelayFor(runId: string, handle: LocalRelayHandle, maxSeconds?: number): void {
  // The run cannot outlive its own budget; a minute on top covers the last answer.
  const lifeMs = ((maxSeconds ?? 900) + 60) * 1000;
  const timer = setTimeout(() => releaseRelay(runId), lifeMs);
  (timer as { unref?: () => void }).unref?.();
  openRelays.set(runId, { handle, timer });
}

function releaseRelay(runId: string): void {
  const held = openRelays.get(runId);
  if (!held) return;
  clearTimeout(held.timer);
  held.handle.close();
  openRelays.delete(runId);
}

const RUN_OPTION_KEYS = new Set([
  "apiKey",
  "baseUrl",
  "fetch",
  "headers",
  "signal",
  "onLog",
  "idempotent",
  "maxSeconds",
  "egress",
  "local",
  "proxy",
]);

/** Collect a run that answered `status: "running"` (a `run()` given `maxSeconds`).
 * Each call waits under 90 seconds; repeat while `status` is `running`:
 *
 *   let env = await run(script, { maxSeconds: 300 });
 *   while (env.status === "running") env = await collect(env.runId!);
 */
export function collect<T = unknown>(
  runId: string,
  opts: ClientOptions = {},
): Promise<RunEnvelope<T>> {
  if (typeof runId !== "string" || runId === "") {
    return Promise.reject(
      new BowmarkError(
        `collect() takes the runId string from a "running" envelope, and got ${describeValue(runId)}.`,
        {
          code: "collect_bad_run_id",
        },
      ),
    );
  }
  return postCollect<T>(resolveClient(opts), runId).then((envelope) => {
    // The run ended, so a local relay channel held open for it closes.
    if (envelope.status !== "running") releaseRelay(runId);
    return envelope;
  });
}

function describeValue(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "function") return "a function";
  return Array.isArray(value) ? "an array" : `a ${typeof value}`;
}

// ALIASES, not re-exports. A global from an ambient file is not a local declaration,
// so `export type { BowmarkLibrary }` is `TS2661`. Aliasing is what lets a consumer
// name the type without the ambient file being on their `types` path — which is the
// whole point of the client half being importable and the catalog half being ambient.
export type Library = BowmarkLibrary;
export type Providers = BowmarkProviders;
