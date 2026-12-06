// Which WA Web client version the linked device announces at login.
//
// WhatsApp rejects logins from client versions it considers too old: on
// 2026-07-14 Baileys rc.9's baked-in version started dying with 428, and on
// 2026-12-05 the 2026-07-18 pin started dying with 405 on every attempt. So the
// version is looked up at connect time, from more than one place:
//
//   1. web.whatsapp.com/sw.js — WhatsApp's own current client revision.
//   2. Baileys master's Defaults/index.ts — what upstream last tested. This one
//      returned 404 on 2026-12-05 (the file moved), which is how the stale pin
//      above ended up being used; it stays as a second source, not the only one.
//
// A Baileys fetcher never throws: on failure it returns its baked-in default
// with isLatest: false, which must never be used. When every source fails the
// resolver keeps the last version that was fetched, else the pin, and tries the
// sources again after RETRY_MS rather than holding the fallback for the full
// TTL: a fallback that WhatsApp rejects would otherwise loop on 405 for hours.
//
// The fetchers set no timeout of their own and the resolver runs before every
// connect, so each source gets SOURCE_TIMEOUT_MS: a hung lookup must cost a
// slower login, not a server that never connects.

export type WaVersion = [number, number, number];
export type VersionSource = () => Promise<{
  version: unknown;
  isLatest: boolean;
}>;

export const WA_VERSION_TTL_MS = 6 * 60 * 60 * 1000;
export const WA_VERSION_RETRY_MS = 5 * 60 * 1000;
export const WA_VERSION_SOURCE_TIMEOUT_MS = 10 * 1000;

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("version source timed out")), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

function asVersion(v: unknown): WaVersion | null {
  if (!Array.isArray(v) || v.length !== 3) return null;
  if (!v.every((n) => Number.isInteger(n) && n >= 0)) return null;
  return [v[0], v[1], v[2]];
}

export type Resolved = {
  version: WaVersion;
  fetched: boolean;
  changed: boolean;
};

export function makeWaVersionResolver(opts: {
  sources: VersionSource[];
  pinned: WaVersion;
  now?: () => number;
  ttlMs?: number;
  retryMs?: number;
  sourceTimeoutMs?: number;
}): () => Promise<Resolved> {
  const now = opts.now ?? Date.now;
  const ttl = opts.ttlMs ?? WA_VERSION_TTL_MS;
  const retry = opts.retryMs ?? WA_VERSION_RETRY_MS;
  const sourceTimeout = opts.sourceTimeoutMs ?? WA_VERSION_SOURCE_TIMEOUT_MS;
  let current: WaVersion | null = null;
  let lastFetched: WaVersion | null = null;
  let validUntil = 0;
  let currentIsFetched = false;

  return async () => {
    if (current && now() < validUntil)
      return { version: current, fetched: currentIsFetched, changed: false };
    let fetched: WaVersion | null = null;
    for (const source of opts.sources) {
      try {
        const { version, isLatest } = await withTimeout(
          source(),
          sourceTimeout,
        );
        const v = isLatest ? asVersion(version) : null;
        if (v) {
          fetched = v;
          break;
        }
      } catch {}
    }
    if (fetched) lastFetched = fetched;
    const next = fetched ?? lastFetched ?? opts.pinned;
    const changed = !current || next.join(".") !== current.join(".");
    current = next;
    currentIsFetched = fetched !== null;
    validUntil = now() + (fetched ? ttl : retry);
    return { version: next, fetched: currentIsFetched, changed };
  };
}
