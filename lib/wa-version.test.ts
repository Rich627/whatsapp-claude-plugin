import { describe, expect, test } from "bun:test";
import {
  makeWaVersionResolver,
  WA_VERSION_RETRY_MS,
  WA_VERSION_TTL_MS,
  type VersionSource,
  type WaVersion,
} from "./wa-version";

const PIN: WaVersion = [2, 3000, 1];
const ok =
  (v: unknown): VersionSource =>
  async () => ({ version: v, isLatest: true });
// What a Baileys fetcher returns on failure: its stale default, flagged.
const failed: VersionSource = async () => ({
  version: [2, 3000, 999],
  isLatest: false,
});
const throws: VersionSource = async () => {
  throw new Error("network");
};

function clock() {
  let t = 1_000_000;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe("makeWaVersionResolver", () => {
  test("uses the first source that answers", async () => {
    const r = makeWaVersionResolver({
      sources: [ok([2, 3000, 5]), ok([2, 3000, 6])],
      pinned: PIN,
    });
    expect(await r()).toEqual({
      version: [2, 3000, 5],
      fetched: true,
      changed: true,
    });
  });

  test("falls through a failed or throwing source to the next", async () => {
    const r = makeWaVersionResolver({
      sources: [failed, throws, ok([2, 3000, 7])],
      pinned: PIN,
    });
    expect((await r()).version).toEqual([2, 3000, 7]);
  });

  test("never uses a fetcher's isLatest:false default", async () => {
    const r = makeWaVersionResolver({ sources: [failed], pinned: PIN });
    expect(await r()).toEqual({ version: PIN, fetched: false, changed: true });
  });

  test("rejects malformed versions", async () => {
    const r = makeWaVersionResolver({
      sources: [ok([2, 3000]), ok("2.3000.5"), ok([2, 3000, -1])],
      pinned: PIN,
    });
    expect((await r()).version).toEqual(PIN);
  });

  test("gives up on a source that hangs and tries the next", async () => {
    const hangs: VersionSource = () => new Promise(() => {});
    const r = makeWaVersionResolver({
      sources: [hangs, ok([2, 3000, 8])],
      pinned: PIN,
      sourceTimeoutMs: 20,
    });
    expect((await r()).version).toEqual([2, 3000, 8]);
  });

  test("caches a fetched version for the TTL", async () => {
    const c = clock();
    let calls = 0;
    const r = makeWaVersionResolver({
      sources: [
        async () => {
          calls++;
          return { version: [2, 3000, 10 + calls], isLatest: true };
        },
      ],
      pinned: PIN,
      now: c.now,
    });
    await r();
    c.advance(WA_VERSION_TTL_MS - 1);
    expect(await r()).toEqual({
      version: [2, 3000, 11],
      fetched: true,
      changed: false,
    });
    expect(calls).toBe(1);
    c.advance(1);
    expect((await r()).version).toEqual([2, 3000, 12]);
    expect(calls).toBe(2);
  });

  // The 2026-12-05 outage: the only source 404'd, the stale pin was used, and
  // the failure was cached for the full 6h TTL while every login got 405.
  test("retries soon after a failure instead of holding the fallback for the TTL", async () => {
    const c = clock();
    let up = false;
    const r = makeWaVersionResolver({
      sources: [
        async () =>
          up
            ? { version: [2, 3000, 42], isLatest: true }
            : { version: [0, 0, 0], isLatest: false },
      ],
      pinned: PIN,
      now: c.now,
    });
    expect((await r()).fetched).toBe(false);
    up = true;
    c.advance(WA_VERSION_RETRY_MS - 1);
    expect((await r()).version).toEqual(PIN);
    c.advance(1);
    expect(await r()).toEqual({
      version: [2, 3000, 42],
      fetched: true,
      changed: true,
    });
  });

  test("keeps the last fetched version, not the pin, when sources later fail", async () => {
    const c = clock();
    let up = true;
    const r = makeWaVersionResolver({
      sources: [
        async () =>
          up
            ? { version: [2, 3000, 50], isLatest: true }
            : { version: [0, 0, 0], isLatest: false },
      ],
      pinned: PIN,
      now: c.now,
    });
    await r();
    up = false;
    c.advance(WA_VERSION_TTL_MS);
    expect(await r()).toEqual({
      version: [2, 3000, 50],
      fetched: false,
      changed: false,
    });
  });
});
