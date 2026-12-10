// Reads a store's return policy from its own site when data/policies.json doesn't have it.
// Plain code, no AI: fetch a few common policy addresses on the store's own domain, turn the page
// into text, keep only the lines about returns and refunds, and cache the result per store.
//
// The text is treated exactly like a hand-copied policy: the checker may only quote it word for
// word (lib/check-core.ts verify), and anything it doesn't settle stays "couldn't check". If no page
// is found, nothing changes: the store is "not found" and the shopper is asked before paying.
// The page is untrusted text from the store, so it is shown to the AI as data, never as orders.

import type { Policy } from "./policy.ts";
import { diskGet, diskSet } from "./disk-cache.ts";

// Shopify stores publish their policy at /policies/refund-policy; the rest are common on other sites.
export const POLICY_PATHS = [
  "/policies/refund-policy",
  "/pages/return-policy",
  "/pages/returns",
  "/return-policy",
  "/returns",
  "/returns-policy",
  "/help/returns",
];

const TIMEOUT_MS = 4000;
const MAX_REDIRECTS = 3;
const MAX_HTML = 2_000_000; // characters read from one page
const MAX_EXCERPT = 4000; // characters shown to the checker (cost and tokens stay small)
const FOUND_TTL = 24 * 60 * 60 * 1000;
const MISSING_TTL = 60 * 60 * 1000;

// Hosts that never belong to a real store, so they are never fetched (no localhost, no IP addresses,
// no reserved names). A store domain comes from search results, so it is checked before any request.
const RESERVED = /(^|\.)(localhost|local|internal|example|test|invalid|onion)$/;
const HOSTNAME = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export function storeHost(store: string): string | null {
  const host = store.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  if (!HOSTNAME.test(host) || RESERVED.test(host)) return null;
  return host;
}

// A redirect may stay on the store's own site (nike.com ↔ www.nike.com, nike.com → help.nike.com),
// never leave it.
const bare = (h: string) => h.replace(/^www\./, "");
export function sameSite(from: string, to: string): boolean {
  const a = bare(from), b = bare(to);
  return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", ndash: "–", mdash: "—", hellip: "…", copy: "©", reg: "®", trade: "™" };

// The words a person sees on the page. Scripts, styles and comments are dropped: text a shopper can't
// see is not something the store told them.
export function htmlToText(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|template|head)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/?(p|div|section|article|li|ul|ol|h[1-6]|br|tr|td|th|table|header|footer|main|details|summary|dd|dt)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (m, name) => ENTITIES[name.toLowerCase()] ?? m)
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

// Only the lines about returns, refunds and exchanges, plus the line after each (where terms like
// "within 30 days" often continue). Navigation before a heading stays out.
export function returnsExcerpt(text: string): string {
  const lines = text.split("\n");
  const keep = new Set<number>();
  lines.forEach((line, i) => {
    if (/\b(returns?|returnable|refunds?|exchanges?|final sale)\b/i.test(line)) for (let j = i; j <= i + 1; j++) keep.add(j);
  });
  let out = "";
  for (let i = 0; i < lines.length; i++) {
    if (!keep.has(i)) continue;
    if (out.length + lines[i].length + 1 > MAX_EXCERPT) break;
    out += (out ? "\n" : "") + lines[i];
  }
  return out;
}

// A real return policy names returns or refunds and gives terms (a number of days, or says there are
// none). A home page or "page not found" that happens to mention returns once doesn't pass.
export function looksLikeReturnsPolicy(excerpt: string): boolean {
  return (
    excerpt.length >= 80 &&
    /\b(returns?|refunds?)\b/i.test(excerpt) &&
    /\b\d{1,3}[- ]?(calendar |business )?days?\b|final sale|non-?returnable|no returns|do not accept returns/i.test(excerpt)
  );
}

type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

// One address on the store's site: follows redirects only while they stay on that site.
async function readPage(host: string, pathName: string, fetcher: Fetcher): Promise<{ url: string; text: string } | null> {
  let url = `https://${host}${pathName}`;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let res: Response;
    try {
      res = await fetcher(url, {
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { "User-Agent": "Mozilla/5.0 (compatible; PolicyReader/0.1)", Accept: "text/html" },
      });
    } catch {
      return null;
    }
    if (res.status >= 300 && res.status < 400) {
      const next = res.headers.get("location");
      if (!next) return null;
      const target = new URL(next, url);
      if (target.protocol !== "https:" || !sameSite(host, target.hostname)) return null;
      url = target.toString();
      continue;
    }
    if (!res.ok || !/text\/html/i.test(res.headers.get("content-type") ?? "")) return null;
    const html = (await res.text()).slice(0, MAX_HTML);
    return { url, text: returnsExcerpt(htmlToText(html)) };
  }
  return null;
}

// Tries every address at once and keeps the first, in POLICY_PATHS order, that reads as a policy.
export async function fetchPolicy(store: string, opts: { fetcher?: Fetcher; now?: Date } = {}): Promise<Policy | null> {
  const host = storeHost(store);
  if (!host) return null;
  const fetcher = opts.fetcher ?? fetch;
  const pages = await Promise.all(POLICY_PATHS.map((p) => readPage(host, p, fetcher)));
  const page = pages.find((p) => p !== null && looksLikeReturnsPolicy(p.text));
  if (!page) return null;
  return {
    store: host,
    topic: "returns",
    text: page.text,
    url: page.url,
    retrieved: (opts.now ?? new Date()).toISOString().slice(0, 10),
    source: "fetched",
  };
}

// Per-store cache, shared by concurrent checks of the same store (one fetch, not six).
const cache = new Map<string, { at: number; value: Promise<Policy | null> }>();

export function cachedFetchPolicy(store: string, opts: { fetcher?: Fetcher; now?: Date } = {}): Promise<Policy | null> {
  const key = storeHost(store);
  if (!key) return Promise.resolve(null);
  const now = (opts.now ?? new Date()).getTime();
  const hit = cache.get(key);
  if (hit) {
    // A found policy is kept for a day; "not found" is retried after an hour.
    const fresh = hit.value.then((p) => now - hit.at < (p ? FOUND_TTL : MISSING_TTL));
    return fresh.then((ok) => (ok ? hit.value : refresh(key, now, opts)));
  }
  return refresh(key, now, opts);
}

// A found policy page is also kept on disk for a week (lib/disk-cache.ts), so a restart doesn't
// re-read every store. "Not found" is only kept in memory, so it is retried within the hour.
const DISK_TTL = 7 * 24 * 60 * 60 * 1000;

async function readOrFetch(key: string, now: number, opts: { fetcher?: Fetcher; now?: Date }): Promise<Policy | null> {
  const saved = await diskGet<Policy>("policy-page", key, DISK_TTL, now);
  if (saved) return saved;
  const fresh = await fetchPolicy(key, opts);
  if (fresh) await diskSet("policy-page", key, fresh, now);
  return fresh;
}

function refresh(key: string, now: number, opts: { fetcher?: Fetcher; now?: Date }): Promise<Policy | null> {
  const value = readOrFetch(key, now, opts).catch(() => null);
  cache.set(key, { at: now, value });
  return value;
}

export function clearPolicyCache() {
  cache.clear();
}
