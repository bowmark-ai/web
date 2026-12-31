# @bowmark/web

[![Add to Cursor](https://cursor.com/deeplink/mcp-install-dark.svg)](cursor://anysphere.cursor-deeplink/mcp/install?name=bowmark&config=eyJ1cmwiOiJodHRwczovL2FwaS5ib3dtYXJrLmFpL21jcC9iYWRnZS1jdXJzb3IifQ==)
[![Install in VS Code](https://img.shields.io/badge/VS_Code-Install_Bowmark-0098FF?style=flat-square&logo=visualstudiocode&logoColor=white)](https://vscode.dev/redirect/mcp/install?name=bowmark&config=%7B%22name%22%3A%22bowmark%22%2C%22type%22%3A%22http%22%2C%22url%22%3A%22https%3A%2F%2Fapi.bowmark.ai%2Fmcp%2Fbadge-vscode%22%7D)

[![MCP](https://img.shields.io/badge/MCP-server-000000?style=flat-square)](https://api.bowmark.ai/mcp/r/pkg-bowmark-web)
[![npm](https://img.shields.io/npm/v/%40bowmark%2Fmcp?style=flat-square&label=%40bowmark%2Fmcp)](https://www.npmjs.com/package/@bowmark/mcp)
[![PyPI](https://img.shields.io/pypi/v/bowmark-mcp?style=flat-square)](https://pypi.org/project/bowmark-mcp/)
[![License](https://img.shields.io/badge/license-MIT-A3E635?style=flat-square)](https://opensource.org/licenses/MIT)

<sub>**LM Studio** — GitHub strips a raw `lmstudio:` link, so this one is a paste, not a button. Copy it into your browser's address bar:</sub>

```
lmstudio://add_mcp?name=bowmark&config=eyJ1cmwiOiJodHRwczovL2FwaS5ib3dtYXJrLmFpL21jcC9iYWRnZS1sbXN0dWRpbyJ9
```

```sh
npm i @bowmark/web
```

**You need an API key.** Sign up at https://bowmark.ai/sign-up (new accounts start
with 300 free runs), create a key at
https://bowmark.ai/dashboard/keys, and pass it in:

```ts
import { session } from "@bowmark/web";

const total = await session(async (bm) => (await bm.music.search("aphex twin")).length, {
  apiKey: "bmk_…",   // or set BOWMARK_API_KEY and omit this
});
```

A client with no key throws `BowmarkError` with `code: "no_api_key"` on its first call,
before anything is sent.

**There is a Python client too**, from this same directory tree and the same generated
surface: `pip install "bowmark-web>=1" "bowmark-web-stubs>=1"`
([`../python/README.md`](../python/README.md)). One `LibraryManifest` produces the
declarations below AND the `.pyi`, `gate:public-types` asserts the two languages type the
same functions, and all three packages ship at one version — so a caller in either
language is looking at the same library.

---

## Using this package — start here

This is everything you need to write code that calls Bowmark:

- **[The session is the surface](#the-session-is-the-surface)** — How to use `session()` to keep your control flow on your machine
- **[The three other entry points](#the-three-other-entry-points)** — `bowmark`, `client()`, `openManagedSession()`, `run()` and when to use each
- **[Signing in](#signing-in--login-connection-and-bmconnections)** — How `login()` and `{ connection }` work
- **[Error handling](#what-it-throws)** — What exceptions to expect and how to handle them
- **[Configuration](#configuration)** — How to pass your API key and other options

Stop here if you just need to call the library. What exists to call is typed in
[`library.d.ts`](https://raw.githubusercontent.com/bowmark-ai/web/main/node/src/generated/library.d.ts)
(your editor completes it) and listed by website in
[`covered-functions.txt`](https://raw.githubusercontent.com/bowmark-ai/web/main/covered-functions.txt) — absolute
URLs, because this README is read on npm where a relative link resolves to nothing.

---

## The session is the surface

```ts
import { session } from "@bowmark/web";

const itemCount = await session(async (bm) => {
  const found = await bm.providers.gymshark.search({ query: "hoodie" });
  await bm.providers.gymshark.addToCart({ variantId: found.products[0].variantId });
  return (await bm.providers.gymshark.getCart()).itemCount;   // 1
});
```

Your control flow stays on your machine. Real `if`, real `for`, real closures, real
autocomplete, and **no script string**. Each capability call is one round trip into one
live instance on ours — that is stated rather than hidden, because a surface that looks
like a local function call and is actually stateful is how a caller writes an N+1
without noticing. The session closes in a `finally`, so a throw inside the callback
still releases it.

**The callback is never stringified and never shipped.** `toString()` on your function
returns whatever your build tooling emitted — istanbul's `cov_…f[2]++`, esbuild's
`__name`, TypeScript downleveling's `tslib_1` — so a failure would live in a toolchain
we cannot see. Playwright was asked to fix that class of bug and formally declined.

### The three other entry points

```ts
import { bowmark, client, openManagedSession, run } from "@bowmark/web";

await bowmark.music.search("aphex twin", 25);        // one-shot: its OWN session, opened and closed
const bm = client({ apiKey: "bmk_…" });              // the same, configured
const held = await openManagedSession();             // a session with the `finally` moved to you
const envelope = await run("return await bowmark.music.search('x')");   // the agent path
```

**`bowmark` and `client()` are correct for ONE call and wrong for several.** Two calls
get two instances and two cookie jars, so a cart filled by the first does not exist for
the second — and the failure is silent: a store's cart endpoint answers `POST /cart/add.js` with 200 and
the added line echoed back, then reports `item_count: 0`. Reach for `session()` the
moment a flow has a second step.

**`run(string)` is untyped by construction** and stays as the agent path. A template
literal gets no typechecking, so the generated types cover `session()` and `bowmark`
and never this. It returns the envelope rather than throwing, because a script is
composite: `status`, `logs` and `result` are read together. A NON-string is refused before
anything is sent: `run(async () => …)` rejects with a `BowmarkError` (`code: "run_not_a_string"`)
that names the run-only functions (`read.page`, `read.pages`, `web_form_fields`, which no session can serve) and `session()` for the rest. Before 2026-11-16 it came back as an envelope about raw HTTP bodies, and
a script that printed only that envelope exited 0 with no output.

**A polling `run()` passes `{ idempotent: true }`.** Pass it only when the script is safe
to send twice: a read, a status poll, or a `stop()` of a session that may already be stopped.
Then a connection reset that returns no response is retried, three attempts in about a second.
Left unset, a reset throws `network_error` at once, because the request may already have started
a billed action, and a retry would start it again. A response is never retried, whatever its status.

```ts
const polled = await run(`return bowmark.browser_agent.status("${id}", { waitMs: 45000 })`, {
  idempotent: true,
});
```

**A run longer than 90 seconds passes `{ maxSeconds }`** (100-900), the `/v1/run` body field.
It answers within about 80 s with `status: "running"` and a `runId`; `collect(runId)` fetches
the rest. `egress` is forwarded the same way. Any other option key is refused
(`run_unknown_option`): until 2026-11-30 `maxSeconds` was dropped silently and a long run was
cut at 90 s with no error.

### Sending a run's requests from your own machine: `egress: "local"`

`run(script, { egress: "local" })` sends the run's web requests from the Node process that
called `run()`, so a site sees your address instead of Bowmark's. While the run is out, this
package holds a channel to Bowmark (authenticated with your API key) and Bowmark sends it each
request: method, URL, headers and body. Your process makes the request and sends back the
status, headers, every `Set-Cookie`, the final URL and the raw body. The function's own code
stays on Bowmark's servers; only the HTTP requests reach your machine.

```ts
import { run } from "@bowmark/web";

const res = await run("return await bowmark.read.page('https://example.com')", {
  egress: "local",
});
res.egress;      // "local"
res.localClient; // "node-fetch", or "fingerprint" with the add-on below
```

- **`"local"` is strict.** If the channel cannot open, `run()` throws `local_relay_unavailable`
  and nothing runs. A request your process cannot make fails; it is never sent from Bowmark.
- **`"local-first"` falls back.** With no channel the run goes out Bowmark's connection and the
  envelope echoes `egress: "default"`. A request that never left your machine (refused before
  sending, a name your machine could not resolve, a connection it could not open) is sent from
  Bowmark's side, whatever its method. A request that may have reached the site (a failed
  redirect hop, a dropped connection, a timeout) is sent again only when it is a read
  (GET or HEAD), so a write is never repeated.
- **It needs Node 22 or later** (a global `WebSocket`).
- **Only the run's own requests reach your process.** The channel is named on that one run, and
  it carries plain requests only: no browser page, no login.
- **Your process refuses private addresses.** Loopback, private ranges, link-local, CGNAT and
  cloud metadata addresses (IPv4 and IPv6) are refused after DNS and again on every redirect.
  The connection goes to the checked address itself, so a name cannot answer one address for
  the check and another for the connection. With the add-on that is done by a CONNECT proxy on
  `127.0.0.1` inside your process, with a random credential, because the add-on resolves names
  on its own and takes no resolver; plain `http` with the add-on goes through plain Node.
  Only `http` and `https`. Redirects are followed by this package one hop at a time, at most 10.
  By default a body is capped at 8 MiB and a request at 25 seconds.
- **`local` tunes the limits, and opens private hosts you name.** Accepted only with
  `egress: "local"` or `"local-first"`; with any other egress `run()` throws
  `run_local_needs_local_egress`, so a typo cannot drop your limits silently.

  ```ts
  await run(script, {
    egress: "local",
    local: { timeoutMs: 60_000, maxBodyBytes: 10 * 1024 * 1024, allowPrivate: ["wiki.corp.example"] },
  });
  ```

  | Option | Default | Range |
  |---|---|---|
  | `timeoutMs` | 25 000 | 1 000 to 120 000 (the longest a run may take). Sent when the channel opens, and Bowmark clamps it again on its side |
  | `maxBodyBytes` | 8 MiB | 1 to 11 MiB (an answer travels base64-encoded over a 16 MiB channel frame) |
  | `allowPrivate` | none | up to 256 entries |

  Over a ceiling is lowered to it with a logged line; under a minimum, a wrong type or an
  unknown key throws `run_local_option_invalid`. The redirect cap stays 10.

  A request body is text (`init.body`) or binary (`init.bodyBase64`, sent as exactly the decoded
  bytes, never both). Secret markers and cookie stand-ins are filled in text bodies only: a binary
  body that carries one is refused unsent, as is a `bodyBase64` that is not valid base64. The
  channel's auth frame says `binaryBody: true`; the hub refuses a binary body unsent to a relay
  that does not (an SDK from before it sent the POST empty and reported success).

  `allowPrivate` entries are an exact name (`wiki.corp.example`), a wildcard (`*.corp.internal`,
  subdomains only), or an IPv4/IPv6 address or CIDR range (`10.0.0.0/8`, `fd00::/8`, `127.0.0.1`,
  `[::1]`). A name entry opens whatever private address that name resolves to; an address entry
  opens that address whatever name led there. `localhost` opens only when listed by name. Every
  resolved address must pass, on every redirect hop, and the connection is pinned to the checked
  address exactly as above (also through the add-on's CONNECT proxy). **Cloud metadata and
  link-local stay blocked even when listed** (`169.254.0.0/16`, `fd00:ec2::254`, `fe80::/10`, and
  names such as `metadata.google.internal`); listing one throws, and a wide range like `0.0.0.0/0`
  is accepted with those still blocked inside it. **The list never leaves your process**: it is not
  in the channel's auth frame, and a command from Bowmark cannot widen it.

  **A request the list opened never falls back.** Its failures start `private: ` and are never sent
  from Bowmark under `"local-first"`, because Bowmark cannot reach your network and the URL would
  leave your machine. A private address you did not list is still refused before sending and falls
  back as before. With `allowPrivate` set, `"local-first"` also throws `local_relay_unavailable`
  when the channel cannot open, rather than running on Bowmark's route.

- **`local.proxy` sends the run's requests through your own HTTP proxy**
  (`"http://user:pass@host:port"`), for a process whose own address a site refuses: an AWS Lambda
  or any datacenter IP on hilton.com's search and hotel pages. The pinning proxy still checks each
  address first and then asks YOUR proxy to `CONNECT` to that checked address (never the name), so
  the site sees the proxy's address and `@bowmark/fingerprint`'s own TLS handshake end to end.
  Only `http://` proxies (the tunnel keeps the site's HTTPS encrypted); plain `http:` requests are
  refused rather than sent around it. Without `@bowmark/fingerprint` the plain Node sender tunnels
  through the same pinning proxy, so `https:` still reaches the site only through your proxy.
  Your proxy refusing the credential or not answering is `not sent:` (the site was never asked),
  named by `host:port` only. The URL never leaves your process. `diagnose()` still measures this
  machine's own address.

  ```ts
  await run(`return await bowmark.providers.hilton.getHotel({ ctyhocn: "NYCMHHH" })`, {
    egress: "local",
    local: { proxy: process.env.RESIDENTIAL_PROXY_URL },
  });
  ```

- **`run(script, { proxy })` sends every request of the run through your own proxy**, hosted or
  local. With `egress: "local"` it is the same as `local.proxy` (an `http://` URL, kept in your
  process). Without it, Bowmark's servers take the URL or a saved secret's name
  (`{ secret: "MY_PROXY" }`), hold it for that run only, and reach your proxy from one of their
  own fixed addresses, so your proxy never sees a Bowmark server. If your proxy fails, the run
  fails and says so: nothing is sent any other way. Allowed proxy ports are 80, 443, 1080, 3128,
  8000, 8080 and 8888. It cannot be combined with another `egress`, and `"local-first"` is refused
  because it would fall back. The envelope carries `egressRoute: "caller-proxy"`; the proxy's
  host and login never appear in it.

  ```ts
  await run(`return await bowmark.read.page({ url: "https://example.com" })`, {
    proxy: { secret: "MY_PROXY" },
  });
  ```

- **`local.secrets`, `local.session` and `local.cookieStore` keep credentials, cookies and session
  tokens in your process** (`src/local-secrets.ts`). Bowmark's servers learn only the secret NAMES
  (in the channel's auth frame) and whether the session is kept. A script's
  `bowmark.secret("name")` resolves to a marker, `BOWMARK-SECRET.<name>.END`; this process swaps it
  for the value just before sending, in the URL, the headers (Basic auth decoded and re-encoded)
  and the body (form-encoded in a form body, JSON-escaped in a JSON one), and only when the
  request's host and port match that secret's `hosts` AND the request is `https:`. A pattern with
  no port (`*.hilton.com`) matches only the default port; `host:port` and `[v6]:port` name another.
  Plain `http:` carries a value only to a host on the caller's `allowPrivate` list. Every redirect
  hop is checked again, so an https → http downgrade refuses. An unknown or
  malformed marker is refused, never sent literally. Answers are scrubbed back to markers in the
  headers, the final URL and the body (raw, URL-encoded, form-encoded, base64, JSON-escaped and
  HTML-escaped forms). With `session`, Set-Cookie stays in the jar and Bowmark sees
  `BOWMARK-COOKIE.<id>.END` stand-ins; a stand-in sent to a host the cookie does not belong to, or
  over plain http, is refused, and the jar attaches nothing to a plain http request. Captured
  tokens are https-only too and bound to the port that answered them; a token hint may not name a
  port. A provider can name tokens to keep with the `x-bowmark-local-tokens` request header
  (stripped before sending), and response headers named like a session token are kept without one.
  **Under a `session`, answer bodies are default-deny too:** before an answer leaves your process,
  every JWT, every value under a key named like a credential (`access_token`, `refreshToken`,
  `sessionId`, `csrf`, `apiKey`, ...) that is shaped like one, a random-looking string beside such a
  key, a base64 or URL-encoded string wrapping one, and the same in HTML (inline scripts, escaped
  JSON, JSON in an HTML attribute, `<input name="csrf_token">`, `<meta name="csrf-token">`, a
  cookie line inside JSON) is kept here as a token bound to the answering site (`auth.site.example`
  binds `site.example` and the hosts under it, never a public suffix like `co.uk`), and Bowmark
  gets its marker, which works when sent back. An answer bringing more than 200 new such values is
  refused, never passed on, and a request may name at most 32 token hints.
  **A failure here starts `protected: ` and never falls back** under `"local-first"`, and with a
  vault the channel failing to open throws `local_relay_unavailable`.

  ```ts
  await run(`return await bowmark.providers.hilton.getLoyaltyAccount()`, {
    egress: "local",
    local: { session: true, cookieStore: { get: loadCookies, set: saveCookies } },
  });
  ```

  On the server side a kept session means no Bowmark grant or saved login rides the run: a unit's
  `requireSession` gets an empty grant (connection id `local-session`) and the site refusing the
  cookies is a plain error, never a sign-in pause. **The limit:** a value the site returns that is
  not a JWT, sits under a key that does not name a credential and beside none (an opaque id in a
  field called `ref`, a token cut into pieces under ordinary names, a value inside a URL's query
  string), passes through as page content. A function that must READ a token's contents (decode a
  JWT's claims) gets the stand-in instead, so under a session it cannot. With no `session`, bodies
  are not searched: only hinted tokens and token-named headers are kept.
  Cookie values under 4 characters are not scrubbed (they would scrub ordinary words).
  A digits-only cookie value (a timestamp, a CFID) is scrubbed only where it stands as its own
  number: digits glued to more digits are another number and are left alone (so two numeric
  cookies printed back to back pass through), and one standing as a whole JSON number becomes a
  quoted stand-in so the answer still parses.

**Some sites refuse a client whose TLS handshake is not a browser's.** For those, install the
optional add-on and this package uses it automatically:

```sh
npm i @bowmark/fingerprint
```

Without it, requests go out through plain Node, and the `sec-ch-ua*` headers and any Chrome
user agent are removed, because a Chrome identity over a Node handshake is easy for a site to
spot. A request Bowmark marks as needing the fingerprint then falls back to
Bowmark's connection under `"local-first"`, and under `"local"` fails with a message telling
you to install the add-on. See the add-on's own README for bundling and AWS Lambda.

**When a site refuses your machine, `run()` says whose fault it was.** After a local run that
did not succeed, if a site answered this process 401, 403 or 429, `run()` sends one GET of that
site's home page from your machine (no cookies, no secrets), asks Bowmark to load the same page
from its own connection, and puts the answer on `res.diagnosis`:

```ts
const res = await run(script, { egress: "local" });
res.diagnosis?.verdict; // "ip" | "country" | "client" | "everyone" | "none" | "unknown"
res.error;              // on "ip": "egress_ip_blocked: www.example.com (akamai) is blocking your IP 3.91.x.x (AS14618 Amazon.com, Inc., a datacenter address). ..."
```

Both checks ask for the page the site refused (its path, never its query), not only the site's
root: a site can serve its home page to an address it walls everywhere else. `"ip"` means your
address is the difference (send the run through `local.proxy`, run from another network, or use
egress `"default"`); `"country"` means a CDN refuses your address's country; `"client"` means plain Node was refused, so install `@bowmark/fingerprint` first;
`"everyone"` means the site is walled or down for everyone right now. `diagnose(url)` asks the
same question on its own, outside a run. The check waits at most 20 seconds, skips any host your
`allowPrivate` list opened, and leads `res.error` only when the run's own error names that host.

**`run()` is designed for agents, not for you.** If you're writing code in your editor,
use `session()` instead, with one exception: **reading a page**. `read.page`, `read.pages`,
`browser_agent` and `web_form_fields` cannot run inside a `session()` (each call there is
refused with `rung_undeclared`), so call them through `run()`:

```ts
import { run } from "@bowmark/web";

const res = await run(`return bowmark.read.page(${JSON.stringify(url)})`, { apiKey: "bmk_…" });
const page = res.result; // { status, text, … }
```

### Hilton Honors from cookies you hold — `@bowmark/web/hilton`

For a service that keeps its members' Hilton sessions itself: plain typed functions that take
an opaque `HiltonSession`, each one a `run()` with `egress: "local"` and a local session
underneath. The requests to hilton.com leave from your process and the cookies never leave
it; Bowmark sees each cookie's name with a stand-in value. Install `@bowmark/fingerprint` too:
from a datacenter address Hilton refuses plain Node's TLS (measured 2026-12-11).

```ts
import { HiltonSession, checkSession, getAccount, listActivity } from "@bowmark/web/hilton";

const session = HiltonSession.fromCookies(cookiesFromTheMembersBrowser); // hilton.com cookies only
if ((await checkSession(session)).valid) {
  const account = await getAccount(session);          // also listMyOffers, getProfile
  const { items } = await listActivity(session, { range: "past6Months" });
}
await save(session); // updated in place: Hilton re-sets cookies, so store it after every call
```

- `token` is the cookies, base64url-encoded, **not encrypted**: store it as you would the
  cookies themselves. `memberNumber` is empty until the first `getAccount`; `expiresAt` is when
  Hilton's `webGuestToken` cookie lapses (about 45 minutes), a best estimate.
- A failure throws `BowmarkError` with `code` `hilton_signed_out` (the session is gone: sign
  the member in again), `egress_ip_blocked` (your address, see above), `hilton_session_invalid`
  / `hilton_session_no_cookies` (not a session this module made), or `hilton_call_failed`
  (anything else; `err.envelope` carries the run, its `runId` and `diagnosis`), or
  `hilton_bad_arguments` (Hilton's function refused the argument as written, e.g. an empty
  query or a check-out before check-in; the message says what it wants). A `partial` answer throws rather than returning a narrower object as whole.
- Each function takes an optional last argument (`apiKey`, `baseUrl`, `fetch`, `headers`,
  `signal`, `onLog`); any other key is dropped, so it cannot change the egress or the session.
- Concurrent READS on one session are safe: each merges the cookies Hilton re-set into the
  session as it is when the call ends, and a cookie the run did not re-set is kept. A `probe`
  is the exception (below): run it alone.

**Keep the session alive: `probe(session)`** (also `HiltonSession.probe`). Two requests, both
sent from your process: Hilton's own session refresh (`POST /dx-customer/auth/guests/refresh`,
bearing the session's access token), whose new token goes into the session at once, then one
read-only look at the account page's data loader. It never changes the account and never pauses
(a signed-out member is `alive: false`, not an error), and it answers `{ alive, reason?, memberNumber?, refreshed, extended, cookies, expiresAt, observedAt, recommendedEverySeconds }`;
`memberNumber` (the Honors number) says which member the session is, and `extended: true` says
Hilton issued a new token (about 45 more minutes). `alive: false` means Hilton signed the member
out; a bot-wall refusal throws instead, because it says nothing about the session. You schedule
it; Bowmark runs nothing for you. For example, a Lambda on an EventBridge `rate(10 minutes)` rule:

```ts
import { probe } from "@bowmark/web/hilton";

export const handler = async () => {
  for (const member of await membersWithSessions()) {
    const r = await probe(member.session).catch((err) => ({ alive: null, err }));
    if (r.alive === false) await markSignedOut(member); // ask them to sign in again
    await saveSession(member); // ALWAYS: the refresh retired the old token
  }
};
```

**The refresh retires the old token.** Save the session after every probe (even one that threw),
and do not run another call on the same session while its probe runs: a call that started with
the old token can come back signed out. Measured 2026-12-12: a session refreshed every 20 minutes
stayed signed in past two hours, while one left alone (Hilton's own page open, untouched) signed
out 30 minutes after sign-in. `recommendedEverySeconds` is 600. Hilton's `tokenValidate` is not
used: it answers 204 even after sign-out and never extends the session.

**The eight public reads, typed and routed.** `suggestPlaces`, `searchHotels`, `getHotel`,
`getRoomRates`, `quoteStay`, `listOffers`, `getOffer` and `listCreditCards` take the provider's
own argument types and need no session. Each picks where it runs: Hilton answers `getHotel`,
`getRoomRates`, `quoteStay` and a DATED `searchHotels` only inside a real browser (refused
browserless from a datacenter and a home IP alike, measured 2026-12-13), so those four go to
Bowmark's network; the rest run `egress: "local"` from your process. Every result carries
`meta: { route: "local" | "bowmark", runId?, ms?, fallbackFrom? }`.

```ts
import { suggestPlaces, getRoomRates, getHotel } from "@bowmark/web/hilton";

const [place] = await suggestPlaces({ query: "Midtown Manhattan" }); // runs local
const rates = await getRoomRates({
  hotel: "NYCNHHH",
  dates: { checkIn: "2027-03-01", checkOut: "2027-03-02" },
});
console.log(rates.meta.route); // "bowmark"
await getHotel({ hotel: "NYCNHHH" }, { route: "local" }); // force a route
```

- Leave `route` out (or `"auto"`) for the split above. With `auto`, a local read refused on this
  machine's address (`egress_ip_blocked`) runs once more on Bowmark's network and says so
  (`meta.fallbackFrom: "local"`); a route you named is never retried elsewhere. Hilton's bot
  defence refusing the browserless read your process made counts as that refusal, even though
  Hilton named no IP: it is `egress_ip_blocked`, never `hilton_bad_arguments`.
- `meta.caveats` is set when the answer is real but narrower than asked and no call failed
  (e.g. `usePoints` on `searchHotels` prices in cash; `fromPoints` is Points Explorer's lowest
  reward). A run where a call FAILED throws instead.
- On an array result (`suggestPlaces`, `listCreditCards`) `meta` is a property of the array:
  `console.log` shows it, `JSON.stringify` leaves it out.
- A failure throws `BowmarkError` (`egress_ip_blocked`, `hilton_call_failed`,
  `hilton_bad_arguments`) whose message names the route, with `err.meta` and `err.envelope`.

### A site's own tools — `bowmark.sites["<host>"].<tool>(args)`

Typed like any other function (`interface BowmarkSites` in `generated/library.d.ts`, from the committed tool snapshot in this package). The client sends each one as a one-line `run()` script, because no session resolves a site's own tool; so inside `session()` it is still its own call, and its state lives on the site.

```ts
const docs = await bowmark.sites["langfuse.com"].searchLangfuseDocs({ query: "what is a trace" });
```

### Signing in — `login()`, `{ connection }`, and `bm.connections.*`

```ts
import { session } from "@bowmark/web";

await session(async (bm) => {
  const a = await bm.providers.reddit.login({ username: "u1", password: "p1" });
  const b = await bm.providers.reddit.login({ username: "u2", password: "p2" });

  await bm.providers.reddit.vote({ id: "t3_x", direction: "up" }, { connection: a.connection });
  await bm.providers.reddit.vote({ id: "t3_y", direction: "up" }, { connection: b.connection });

  await bm.connections.update(a.connection, { keepAlive: { everyHours: 6 } });
  await bm.connections.logout(a.connection); // ends the site session, keeps the entry
  await bm.connections.delete(b.connection); // forgets the entry, site session untouched
});
```

**`login()` exists on any provider with login adapters, and every login is a NEW,
separate connection** — calling it twice never replaces the first. Pass `connection: id`
in its argument to sign back in to an existing one instead (its id and settings are kept; a
`logged_out` one is revived). The returned `connection` works on the very next call, and
`warnings` names your other connections to that site. Its `username` /
`password` / `totpCode` / `totpSeed` are plain strings, unlike the `bowmark.secret()`
references a `run()` script must use: this client's transport lifts each one into a
per-request `x-bowmark-credential-<name>` header before the call leaves your process,
so the value never rides in the request body a run row, a log or a trace could carry.
`keepAlive`/`expiresAt` are ordinary values and travel in the body unchanged — absent
means a 12-hour keep-alive.

**Every signed-in function accepts a trailing `{ connection }`.** Omit it and the call
uses the provider's default connection; several live and none marked default throws a
caller-fixable `ConnectionAmbiguous` error listing them. `login()`'s own return value
is `{ connection, account, expiresAt }` — pass `connection` straight into a later call.

**`bm.connections.list/logout/delete/update`** are REST over `/v1/connections`, not part
of the generic capability dispatch. `logout` drops Bowmark's cookies, ends the session on
the site where the provider can (`siteSignedOut: true` is checked, not assumed;
`siteLogout: "unsupported"` says the site offers no way), and KEEPS the entry as
`logged_out` so `login({ connection: id })` can revive it. `delete` forgets Bowmark's own
row and cookies; it does **not** sign the account out on the site.

**Python note:** `bowmark_web-stubs` types `login()` and `{ connection }` for parity,
but the Python **runtime** does not yet lift credentials into a header the way this
client does — see `packages/bowmark-web/python/README.md` if you hit this from Python.

### What it throws

| Class | When | What to do |
|---|---|---|
| `BowmarkNeedsUserError` | One call paused for a human login | Open `err.handoff.url`, then **call again — the session is still open** |
| `BowmarkError`, `code: "wire_refused"` | An argument the wire cannot carry | Fix the argument; the message names the exact path, `args[0].when.checkIn` |
| `BowmarkError`, `code: "bad_argument"` | An argument the declared signature does not accept | Same — the message names the path and what was expected |
| `BowmarkError`, `code: "unknown_function"` | A KNOWN unit, and no such function on it in this package's declarations | Check the name, or upgrade — the library may have grown it since this version |
| `BowmarkError`, `code: "aborted"` | Your own `signal` stopped the request before an answer arrived (e.g. a Lambda timeout) | Nothing failed between you and Bowmark. A run it started may still finish on Bowmark's side; call again if you still want the answer |
| `BowmarkError`, `code: "network_error"` | No response came back: the request may not have reached Bowmark | Retried already where it is safe (`run(…, { idempotent: true })`, a session close). Otherwise call again, after checking first if the call started anything billed |
| `BowmarkError`, any other `code` | The call failed, or the transport did | Branch on `code`; `error` is prose written for an agent, `code` is for your `catch` |

A session **close** never throws on a reset. `closeSession` retries it, and a close that still
cannot reach Bowmark returns `null` and is reported through `onLog`, because the caller's work is
finished by then and the session's TTL closes it.

`needs_user` is a **status, not an error**, and it is a separate class for that reason:
an agent that reads a failure retries, and retrying a login halt buys the same halt.

### When your installed version is behind

Each typed call sends this package's fingerprint of the function (`x-bowmark-fn-digest`), and
Bowmark compares it with the live one. You see at most one line per function per process:

```
[bowmark] bowmark.providers.soundcloud.search: something changed in this function's provider since your version. The call ran; update (npm i @bowmark/web@latest, …) to get the new types.
[bowmark] bowmark.providers.soundcloud.oldFn is no longer available: … Update your version …
```

The first is `console.warn` and the call returns as usual. The second is `console.error`, and the
call fails. A function this package does not declare at all is refused before any request is sent,
as `unknown_function` (above), and a newer version may have it.

### Configuration

Pass `{ apiKey, baseUrl, fetch, headers, signal, onLog }` explicitly — every entry point
takes them — or set `BOWMARK_API_KEY` and `BOWMARK_API_URL`, read at CALL time. **The key
is required**: without one the first call throws `code: "no_api_key"` and sends nothing.
A caller header cannot displace the key.

---

## For maintainers of this package

How `@bowmark/web` is built, generated and published — the generator, the guards, the
publish pipeline — now lives in [`CONTRIBUTING.md`](./CONTRIBUTING.md), not here.
Nothing past this point is needed to call the library.
