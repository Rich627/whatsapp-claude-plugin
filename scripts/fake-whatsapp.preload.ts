// TEST ONLY. Loaded with `bun --preload` by scripts/linked-server-harness.ts:
// swaps Baileys' socket for one that talks to files, so the real server.ts can
// be driven as a linked device with no WhatsApp connection. Everything else
// Baileys exports (jid helpers, protobuf, auth state) is the real thing.
//
//   wa-in.jsonl       the test appends {event, data}; each is emitted once
//   wa-out.jsonl      every call that would have reached WhatsApp
//   wa-fixture.json   {user, groups, lids}: who we are, joined groups, @lid map
import { plugin } from "bun";
import { EventEmitter } from "node:events";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as real from "../node_modules/@whiskeysockets/baileys/lib/index.js";

const dir = process.env.FAKE_WHATSAPP_DIR!;
const read = (name: string) =>
  existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "";
const fixture = () => JSON.parse(read("wa-fixture.json") || "{}");
const out = (call: string, args: unknown) =>
  appendFileSync(
    join(dir, "wa-out.jsonl"),
    JSON.stringify({ call, args }) + "\n",
  );

let consumed = 0;
let sent = 0;
let timer: ReturnType<typeof setInterval> | undefined;

function fakeSocket() {
  const ev = new EventEmitter();
  // A reconnect makes a new socket: only the newest one gets the events.
  clearInterval(timer);
  timer = setInterval(() => {
    const lines = read("wa-in.jsonl").split("\n").filter(Boolean);
    for (; consumed < lines.length; consumed++) {
      const { event, data } = JSON.parse(
        lines[consumed]!,
        real.BufferJSON.reviver,
      );
      ev.emit(event, data);
    }
  }, 20);
  // After the caller has attached its listeners.
  setTimeout(() => ev.emit("connection.update", { connection: "open" }), 10);
  return {
    ev,
    user: fixture().user,
    authState: { keys: { set: async () => {} } },
    signalRepository: {
      lidMapping: {
        getPNForLID: async (lid: string) => fixture().lids?.[lid] ?? null,
        // The real one answers with a device suffix, and null for no match.
        getPNsForLIDs: async (lids: string[]) => {
          const pairs = lids
            .filter((lid) => fixture().lids?.[lid])
            .map((lid) => ({
              lid,
              pn: fixture().lids[lid].replace("@", ":0@"),
            }));
          return pairs.length ? pairs : null;
        },
      },
    },
    sendMessage: async (jid: string, content: unknown) => {
      out("sendMessage", { jid, content });
      return { key: { remoteJid: jid, fromMe: true, id: `SENT${++sent}` } };
    },
    readMessages: async (keys: unknown) => out("readMessages", { keys }),
    sendPresenceUpdate: async (type: string, jid?: string) =>
      out("sendPresenceUpdate", { type, jid }),
    groupFetchAllParticipating: async () => fixture().groups ?? {},
    groupMetadata: async (jid: string) => {
      out("groupMetadata", { jid });
      const group = fixture().groups?.[jid];
      if (!group) throw new Error("forbidden");
      return group;
    },
    resyncAppState: async () => {},
    end: () => clearInterval(timer),
  };
}

plugin({
  name: "fake-whatsapp",
  setup(build) {
    build.module("@whiskeysockets/baileys", () => ({
      exports: {
        ...real,
        default: fakeSocket,
        makeWASocket: fakeSocket,
        fetchLatestWaWebVersion: async () => ({
          version: [2, 3000, 1],
          isLatest: true,
        }),
      },
      loader: "object",
    }));
  },
});
