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
    const { resolve } = makeWaVersionResolver({
      sources: [ok([2, 3000, 5]), ok([2, 3000, 6])],
      pinned: PIN,
    });
    expect(await resolve()).toEqual({
      version: [2, 3000, 5],
      fetched: true,
      changed: true,
    });
  });

  test("falls through a failed or throwing source to the next", async () => {
    const { resolve } = makeWaVersionResolver({
      sources: [failed, throws, ok([2, 3000, 7])],
      pinned: PIN,
    });
    expect((await resolve())?.version).toEqual([2, 3000, 7]);
  });

  test("never uses a fetcher's isLatest:false default", async () => {
    const { resolve } = makeWaVersionResolver({
      sources: [failed],
      pinned: PIN,
    });
    expect(await resolve()).toEqual({
      version: PIN,
      fetched: false,
      changed: true,
    });
  });

  test("rejects malformed versions", async () => {
    const { resolve } = makeWaVersionResolver({
      sources: [ok([2, 3000]), ok("2.3000.5"), ok([2, 3000, -1])],
      pinned: PIN,
    });
    expect((await resolve())?.version).toEqual(PIN);
  });

  test("gives up on a source that hangs and tries the next", async () => {
    const hangs: VersionSource = () => new Promise(() => {});
    const { resolve } = makeWaVersionResolver({
      sources: [hangs, ok([2, 3000, 8])],
      pinned: PIN,
      sourceTimeoutMs: 20,
    });
    expect((await resolve())?.version).toEqual([2, 3000, 8]);
  });

  test("caches a fetched version for the TTL", async () => {
    const c = clock();
    let calls = 0;
    const { resolve } = makeWaVersionResolver({
      sources: [
        async () => {
          calls++;
          return { version: [2, 3000, 10 + calls], isLatest: true };
        },
      ],
      pinned: PIN,
      now: c.now,
    });
    await resolve();
    c.advance(WA_VERSION_TTL_MS - 1);
    expect(await resolve()).toEqual({
      version: [2, 3000, 11],
      fetched: true,
      changed: false,
    });
    expect(calls).toBe(1);
    c.advance(1);
    expect((await resolve())?.version).toEqual([2, 3000, 12]);
    expect(calls).toBe(2);
  });

  // The 2026-12-05 outage: the only source 404'd, the stale pin was used, and
  // the failure was cached for the full 6h TTL while every login got 405.
  test("retries soon after a failure instead of holding the fallback for the TTL", async () => {
    const c = clock();
    let up = false;
    const { resolve } = makeWaVersionResolver({
      sources: [
        async () =>
          up
            ? { version: [2, 3000, 42], isLatest: true }
            : { version: [0, 0, 0], isLatest: false },
      ],
      pinned: PIN,
      now: c.now,
    });
    expect((await resolve())?.fetched).toBe(false);
    up = true;
    c.advance(WA_VERSION_RETRY_MS - 1);
    expect((await resolve())?.version).toEqual(PIN);
    c.advance(1);
    expect(await resolve()).toEqual({
      version: [2, 3000, 42],
      fetched: true,
      changed: true,
    });
  });

  test("a 405 before the TTL expires selects the second source, then the pin", async () => {
    const first: WaVersion = [2, 3000, 5];
    const second: WaVersion = [2, 3000, 6];
    const { resolve, rejectVersion } = makeWaVersionResolver({
      sources: [ok(first), ok(second)],
      pinned: PIN,
    });
    expect((await resolve())?.version).toEqual(first);
    rejectVersion([...first]);
    expect((await resolve())?.version).toEqual(second);
    rejectVersion(second);
    expect((await resolve())?.version).toEqual(PIN);
  });

  test("waits out the cooldown when both sources and pin share a rejected revision", async () => {
    const c = clock();
    const { resolve, rejectVersion } = makeWaVersionResolver({
      sources: [ok([...PIN]), ok([...PIN])],
      pinned: PIN,
      now: c.now,
    });
    expect((await resolve())?.version).toEqual(PIN);
    rejectVersion(PIN);
    expect(await resolve()).toBeNull();
    c.advance(WA_VERSION_RETRY_MS - 1);
    expect(await resolve()).toBeNull();
    c.advance(1);
    expect((await resolve())?.version).toEqual(PIN);
  });

  test("keeps the last fetched version, not the pin, when sources later fail", async () => {
    const c = clock();
    let up = true;
    const { resolve } = makeWaVersionResolver({
      sources: [
        async () =>
          up
            ? { version: [2, 3000, 50], isLatest: true }
            : { version: [0, 0, 0], isLatest: false },
      ],
      pinned: PIN,
      now: c.now,
    });
    await resolve();
    up = false;
    c.advance(WA_VERSION_TTL_MS);
    expect(await resolve()).toEqual({
      version: [2, 3000, 50],
      fetched: false,
      changed: false,
    });
  });
});
