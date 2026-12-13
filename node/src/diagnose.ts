// Is a site blocking THIS machine's IP? `diagnose(url)` and the after-run check `run()` does on a
// failed `egress: "local"` run both answer it the same way: one cookie-free GET of the page that
// was refused (the URL's path for `diagnose(url)`, the last refused GET's path after a run; the
// host's public root when there is none) from this process (with the relay's own client), posted to `POST /v1/diagnose`,
// which sends the same GET from a Bowmark exit and looks up who owns the address this request
// came from. The server decides (`apps/api/src/egress-diagnose.ts`), so the wall recognisers live
// in one place.

import {
  controlPath,
  type LocalControl,
  type LocalRelayHandle,
  openControlSender,
  sendControl,
} from "./local-relay.js";
import {
  BowmarkError,
  type ClientOptions,
  type EgressDiagnosis,
  postDiagnose,
  type ResolvedClient,
  type RunEnvelope,
  resolveClient,
} from "./transport.js";

/** The host of `url` (a URL or a bare hostname), lower-cased, or null. */
export function hostOf(url: string): string | null {
  const raw = url.trim();
  if (!raw) return null;
  try {
    return (
      new URL(
        /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`,
      ).hostname.toLowerCase() || null
    );
  } catch {
    return null;
  }
}

/**
 * Ask whether `url`'s site blocks this machine's IP. Sends one cookie-free GET of `url`'s path
 * (no query; the site's root for a bare hostname) from this process (with `@bowmark/fingerprint` when installed) and asks Bowmark to
 * send the same GET from its own exit. Resolves an `EgressDiagnosis`; `verdict: "ip"` means the
 * address is the difference, and `message` says so with the IP, its network and both results.
 */
export async function diagnose(url: string, opts: ClientOptions = {}): Promise<EgressDiagnosis> {
  const host = hostOf(url);
  if (!host) {
    throw new BowmarkError(`diagnose() takes a URL or hostname, and got ${JSON.stringify(url)}`, {
      code: "diagnose_bad_url",
    });
  }
  const resolved = resolveClient(opts);
  const path = controlPath(
    /^[a-z][a-z0-9+.-]*:\/\//i.test(url.trim()) ? url.trim() : `https://${url.trim()}`,
  );
  const sender = await openControlSender();
  let local: LocalControl;
  try {
    local = await sendControl(sender.send, sender.client, host, path);
  } finally {
    sender.close();
  }
  return postDiagnose(resolved, {
    host,
    client: sender.client,
    local,
    ...(path !== "/" ? { path } : {}),
  });
}

/** The longest a failed run's answer waits on its diagnosis. A caller on a short function
 * timeout (AWS Lambda) must still get the run's own error. */
const DIAGNOSE_BUDGET_MS = 20_000;

function withinBudget<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ms}ms`)), ms);
    (timer as { unref?: () => void }).unref?.();
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** Does the run's error name `host`, or its name without a leading `www.`? */
function mentionsHost(error: string | null | undefined, host: string): boolean {
  if (!error) return false;
  const text = error.toLowerCase();
  return text.includes(host) || text.includes(host.replace(/^www\./, ""));
}

/** After a local run that did not succeed: diagnose the host that last refused this process,
 * and put the answer on the envelope. An `ip` verdict replaces `error` with the
 * `egress_ip_blocked:` sentence (the run's own error kept after it); a `client` verdict adds its
 * advice. Never throws: a diagnosis that fails leaves the envelope as it was. */
export async function diagnoseAfterRun<T>(
  resolved: ResolvedClient,
  handle: Pick<LocalRelayHandle, "client" | "refusedHost" | "refusedPath" | "control">,
  envelope: RunEnvelope<T>,
): Promise<RunEnvelope<T>> {
  if (envelope.ok && envelope.status !== "partial") return envelope;
  if (envelope.status === "running" || envelope.status === "needs_user") return envelope;
  const host = handle.refusedHost();
  if (!host) return envelope;
  try {
    const path = handle.refusedPath(host);
    const d = await withinBudget(
      (async () => {
        const local = await handle.control(host, path);
        return postDiagnose(resolved, {
          host,
          client: handle.client,
          local,
          ...(path !== "/" ? { path } : {}),
        });
      })(),
      DIAGNOSE_BUDGET_MS,
    );
    envelope.diagnosis = d;
    // An API from before `path` judged the ROOT from Bowmark's side against this process's
    // refused page: a served root there says nothing about that page, so no sentence leads.
    if (path !== "/" && d.path !== path) return envelope;
    // The sentence leads the error only when the run failed ABOUT this host: a script that read a
    // refused analytics host and then threw on its own bug keeps its own error first.
    if (
      !envelope.ok &&
      (d.verdict === "ip" || d.verdict === "country" || d.verdict === "client") &&
      mentionsHost(envelope.error, host)
    ) {
      envelope.error = `${d.message} Run error: ${envelope.error}`;
    }
  } catch (err) {
    resolved.onLog?.(
      `[bowmark] could not diagnose ${host} (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  return envelope;
}
