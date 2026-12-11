// The address rules of the local relay (`egress: "local"` / `"local-first"`), and the
// caller's own `local.allowPrivate` list that opens a part of them.
//
// Three tiers, and an address is in exactly one:
//   - PUBLIC: anything not below. The relay reaches it.
//   - PRIVATE: loopback, RFC 1918, CGNAT, unique-local IPv6, site-local IPv6. Refused, unless
//     the caller's own `allowPrivate` list opens it (by the request's host name, or by the
//     address itself falling in a listed range).
//   - NEVER: cloud metadata (169.254.169.254, fd00:ec2::254, 100.100.100.200), the rest of
//     169.254.0.0/16 and fe80::/10 link-local, 0.0.0.0/8 and `::`, multicast and reserved.
//     Refused whatever the list says, because a metadata endpoint hands out the machine's
//     cloud credentials and no intranet page lives there.
//
// The list lives ONLY in the caller's process. It is parsed here from `run()`'s options, it
// is never sent on the channel, and nothing the server sends is read as a list entry.
//
// Pure and dependency-free: no Node builtin, so it typechecks with this package's no-Node
// types and runs in any test.

/** The most entries one `allowPrivate` list may carry. */
export const ALLOW_PRIVATE_MAX_ENTRIES = 256;

export function parseIPv4(s: string): number[] | null {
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

/** Eight 16-bit words, or null. Takes brackets, a zone id and a trailing dotted IPv4. */
export function parseIPv6(input: string): number[] | null {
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

/** The IPv4 address an IPv6 one carries: IPv4-mapped (`::ffff:a.b.c.d`), IPv4-compatible
 * (`::a.b.c.d`, never `::` or `::1`) and NAT64 (`64:ff9b::a.b.c.d`). Null for any other. */
export function embeddedV4(v6: number[]): number[] | null {
  const w = (i: number) => v6[i] ?? 0;
  const v4 = () => [w(6) >> 8, w(6) & 0xff, w(7) >> 8, w(7) & 0xff];
  const zeros = [0, 1, 2, 3, 4].every((i) => w(i) === 0);
  if (zeros && w(5) === 0xffff) return v4();
  if (zeros && w(5) === 0 && w(6) !== 0) return v4();
  if (w(0) === 0x0064 && w(1) === 0xff9b && [2, 3, 4, 5].every((i) => w(i) === 0)) return v4();
  return null;
}

/** The address as 16 bytes, an IPv4 one (or an IPv6 form carrying one) as `::ffff:a.b.c.d`,
 * so one range check covers every spelling of the same IPv4 address. */
function toBytes(address: string): Uint8Array | null {
  const v4 = parseIPv4(address);
  if (v4) return mapped(v4);
  const v6 = parseIPv6(address);
  if (!v6) return null;
  const inner = embeddedV4(v6);
  if (inner) return mapped(inner);
  const out = new Uint8Array(16);
  v6.forEach((word, i) => {
    out[i * 2] = word >> 8;
    out[i * 2 + 1] = word & 0xff;
  });
  return out;
}

function mapped(v4: number[]): Uint8Array {
  const out = new Uint8Array(16);
  out[10] = 0xff;
  out[11] = 0xff;
  out.set(v4, 12);
  return out;
}

function inRange(bytes: Uint8Array, net: Uint8Array, bits: number): boolean {
  let left = bits;
  for (let i = 0; i < 16 && left > 0; i++) {
    const take = Math.min(8, left);
    const mask = (0xff << (8 - take)) & 0xff;
    if (((bytes[i] ?? 0) & mask) !== ((net[i] ?? 0) & mask)) return false;
    left -= take;
  }
  return true;
}

/** A range in 16-byte form. An IPv4 range is stored IPv4-mapped, with 96 added to its bits. */
interface Range {
  net: Uint8Array;
  bits: number;
}

const range = (cidr: string): Range => {
  const r = parseRange(cidr);
  if (!r) throw new Error(`bad built-in range ${cidr}`);
  return r;
};

/** The addresses no list opens. */
const NEVER: readonly Range[] = [
  range("0.0.0.0/8"), // "this network", 0.0.0.0 included
  range("169.254.0.0/16"), // link-local; 169.254.169.254 is AWS, GCP, Azure and Oracle metadata
  range("100.100.100.200/32"), // Alibaba Cloud metadata
  range("224.0.0.0/3"), // multicast, reserved, broadcast
  range("::/128"), // unspecified
  range("fe80::/10"), // IPv6 link-local
  range("fd00:ec2::254/128"), // AWS metadata over IPv6
  range("ff00::/8"), // IPv6 multicast
];

/** Is `address` one the relay never reaches, whatever `allowPrivate` lists? Anything that
 * does not parse is. */
export function isNeverReachable(address: string): boolean {
  const bytes = toBytes(address);
  if (!bytes) return true;
  return NEVER.some((r) => inRange(bytes, r.net, r.bits));
}

/** `10.0.0.0/8`, `fd00::/8`, `127.0.0.1`, `[::1]` as a range, or null. */
function parseRange(text: string): Range | null {
  const slash = text.indexOf("/");
  const addr = slash >= 0 ? text.slice(0, slash) : text;
  const v4 = parseIPv4(addr);
  const v6 = v4 ? null : parseIPv6(addr);
  if (!v4 && !v6) return null;
  const max = v4 ? 32 : 128;
  let bits = max;
  if (slash >= 0) {
    const p = text.slice(slash + 1);
    if (!/^\d{1,3}$/.test(p)) return null;
    bits = Number(p);
    if (bits > max) return null;
  }
  const net = toBytes(addr);
  if (!net) return null;
  // An IPv6 spelling of an IPv4 address keeps its own prefix length (already over 128 bits).
  return { net, bits: v4 ? bits + 96 : bits };
}

/** True when every address in `r` is one no list opens. */
function wholeRangeNever(r: Range): boolean {
  return NEVER.some((n) => n.bits <= r.bits && inRange(r.net, n.net, n.bits));
}

/** Host names of cloud metadata services. Their addresses are refused anyway; listing one is
 * refused by name so the caller learns it at once rather than at the first request. */
const METADATA_NAMES = new Set([
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "instance-data.ec2.internal",
]);

/** The caller's parsed `allowPrivate` list. */
export interface PrivateAllowlist {
  /** The entries as given, for messages. */
  readonly entries: readonly string[];
  /** Exact host names, lowercased, no trailing dot. */
  readonly names: ReadonlySet<string>;
  /** `*.corp.internal` as `.corp.internal`: matches a name that ends with it. */
  readonly suffixes: readonly string[];
  readonly ranges: readonly Range[];
}

/** An `allowPrivate` entry that is not one, with the sentence saying why. */
export class AllowPrivateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AllowPrivateError";
  }
}

const LABEL = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/;

function validName(name: string): boolean {
  if (!name || name.length > 253) return false;
  return name.split(".").every((l) => LABEL.test(l));
}

/** A host as the list compares it: lowercased, brackets and a trailing dot dropped. */
export function normalHost(host: string): string {
  const h = host.toLowerCase();
  const unbracketed = h.startsWith("[") && h.endsWith("]") ? h.slice(1, -1) : h;
  return unbracketed.endsWith(".") ? unbracketed.slice(0, -1) : unbracketed;
}

/** Parse `allowPrivate`: exact host names (`intranet.corp.example`), wildcard subdomains
 * (`*.corp.internal`, which does NOT match `corp.internal` itself), and IP addresses or CIDR
 * ranges (`127.0.0.1`, `10.0.0.0/8`, `fd00::/8`). Throws `AllowPrivateError` on anything else,
 * and on an entry that names only addresses no list opens (cloud metadata, link-local). */
export function parseAllowPrivate(raw: unknown): PrivateAllowlist {
  if (!Array.isArray(raw)) {
    throw new AllowPrivateError(
      `allowPrivate must be an array of strings, like ["intranet.corp.example", "*.corp.internal", "10.0.0.0/8"], and got ${describe(raw)}.`,
    );
  }
  if (raw.length > ALLOW_PRIVATE_MAX_ENTRIES) {
    throw new AllowPrivateError(
      `allowPrivate takes at most ${ALLOW_PRIVATE_MAX_ENTRIES} entries, and got ${raw.length}. List a wildcard or a CIDR range instead of every host.`,
    );
  }
  const names = new Set<string>();
  const suffixes: string[] = [];
  const ranges: Range[] = [];
  const entries: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") {
      throw new AllowPrivateError(
        `every allowPrivate entry must be a string, and one is ${describe(entry)}.`,
      );
    }
    const text = entry.trim().toLowerCase();
    if (!text) throw new AllowPrivateError("an allowPrivate entry is empty.");
    entries.push(entry);
    if (/^[\d.]+(\/\d+)?$/.test(text) || text.includes(":") || text.startsWith("[")) {
      const r = parseRange(text);
      if (!r) {
        throw new AllowPrivateError(
          `allowPrivate entry "${entry}" is not an IP address or CIDR range (like 10.0.0.0/8 or fd00::/8), and a host name cannot carry a port or a colon.`,
        );
      }
      if (wholeRangeNever(r)) throw neverListed(entry);
      ranges.push(r);
      continue;
    }
    if (text.startsWith("*.")) {
      const rest = normalHost(text.slice(2));
      if (!validName(rest)) {
        throw new AllowPrivateError(
          `allowPrivate entry "${entry}" is not a wildcard like *.corp.internal.`,
        );
      }
      suffixes.push(`.${rest}`);
      continue;
    }
    const name = normalHost(text);
    if (!validName(name)) {
      throw new AllowPrivateError(
        `allowPrivate entry "${entry}" is not a host name (like intranet.corp.example), a wildcard (like *.corp.internal), or an IP address or CIDR range (like 10.0.0.0/8). A "*" may only open an entry, as "*.".`,
      );
    }
    if (METADATA_NAMES.has(name)) throw neverListed(entry);
    names.add(name);
  }
  return { entries, names, suffixes, ranges };
}

function neverListed(entry: string): AllowPrivateError {
  return new AllowPrivateError(
    `allowPrivate entry "${entry}" names a cloud metadata or link-local address (169.254.0.0/16, fe80::/10, fd00:ec2::254, 100.100.100.200) or another address the local relay never reaches. Those stay blocked even when listed, because a metadata service hands out this machine's cloud credentials. Remove the entry.`,
  );
}

/** Does the list open this host NAME? (An IP-literal host is matched by `addressListed`.) */
export function nameListed(list: PrivateAllowlist, host: string): boolean {
  const h = normalHost(host);
  if (list.names.has(h)) return true;
  return list.suffixes.some((s) => h.length > s.length && h.endsWith(s));
}

/** Does a listed range hold this address? */
export function addressListed(list: PrivateAllowlist, address: string): boolean {
  const bytes = toBytes(address);
  if (!bytes) return false;
  return list.ranges.some((r) => inRange(bytes, r.net, r.bits));
}

/** Does a request to `host` fall under the list at all: a listed name, or an IP literal in a
 * listed range? Such a request is never sent from Bowmark's servers instead. */
export function hostListed(list: PrivateAllowlist, host: string): boolean {
  const h = normalHost(host);
  if (parseIPv4(h) || h.includes(":")) return addressListed(list, h);
  return nameListed(list, h);
}

function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return `a ${typeof value}`;
}
