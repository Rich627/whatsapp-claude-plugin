// TEST ONLY. Loaded with `bun --preload` by scripts/linked-server-harness.ts:
// swaps Baileys' socket for one that talks to files, so the real server.ts can
// be driven as a linked device with no WhatsApp connection. Everything else
// Baileys exports (jid helpers, protobuf, auth state) is the real thing.
//
//   wa-in.jsonl       the test appends {event, data}; each is emitted once
//   wa-out.jsonl      every call that would have reached WhatsApp
//   wa-fixture.json   {user, groups, lids}: who we are, joined groups, @lid map
//                     {older, silent, reuploads}: what the phone still has
//                     {files}: what WhatsApp's media servers still have
//                     {linking}: no phone has linked this device yet
//                     (the harness's Fixture type says what each one holds)
import { Boom } from "@hapi/boom";
import { plugin } from "bun";
import { EventEmitter } from "node:events";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as real from "../node_modules/@whiskeysockets/baileys/lib/index.js";

const dir = process.env.FAKE_WHATSAPP_DIR!;
const read = (name: string) =>
  existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "";
const fixture = () =>
  JSON.parse(read("wa-fixture.json") || "{}", real.BufferJSON.reviver);
const out = (call: string, args: unknown) =>
  appendFileSync(
    join(dir, "wa-out.jsonl"),
    JSON.stringify({ call, args }) + "\n",
  );

const { FULL, ON_DEMAND } = real.proto.HistorySync.HistorySyncType;
const { COMPLETE_AND_NO_MORE_MESSAGE_REMAIN_ON_PRIMARY: NOTHING_OLDER } =
  real.proto.Conversation.EndOfHistoryTransferType;

let consumed = 0;
let sent = 0;
let asked = 0;
let codes = 0;
let timer: ReturnType<typeof setInterval> | undefined;

/** History the way Baileys hands it over: decoded protobuf, where a time is a
 *  Long and a field nobody set is null instead of missing. */
function decoded(history: any) {
  const { WebMessageInfo } = real.proto;
  return {
    ...history,
    messages: history.messages.map((message: any) =>
      WebMessageInfo.decode(
        WebMessageInfo.encode(WebMessageInfo.fromObject(message)).finish(),
      ),
    ),
  };
}

/** Baileys' download, from the fixture's `files`. Like the real one it throws a
 *  Boom, whose code is in `output.statusCode` and not in `status`. */
async function downloadMediaMessage(message: any) {
  const content: any = real.extractMessageContent(message.message);
  const kind = real.getContentType(content);
  const media = kind && content[kind];
  out("downloadMediaMessage", {
    id: message.key.id,
    directPath: media?.directPath,
    mediaKey: Buffer.from(media?.mediaKey ?? "").toString("base64"),
  });
  if (!media || !("url" in media))
    throw new Boom(`"${kind}" message is not a media message`);
  const file = fixture().files?.[media.directPath] ?? 404;
  if (typeof file === "number")
    throw new Boom("Failed to fetch stream", { statusCode: file });
  return Buffer.from(file, "base64");
}

function fakeSocket(config: any = {}) {
  const ev = new EventEmitter();
  const takes = (syncType: number) =>
    config.shouldSyncHistoryMessage?.({ syncType });
  out("makeWASocket", {
    syncFullHistory: config.syncFullHistory,
    browser: config.browser,
    full: takes(FULL),
  });
  // A reconnect makes a new socket: only the newest one gets the events.
  clearInterval(timer);
  const events = setInterval(() => {
    const lines = read("wa-in.jsonl").split("\n").filter(Boolean);
    for (; consumed < lines.length; consumed++) {
      const { event, data } = JSON.parse(
        lines[consumed]!,
        real.BufferJSON.reviver,
      );
      // Only history that says which sync it is (the harness's linkHistory).
      ev.emit(event, data.syncType === undefined ? data : decoded(data));
    }
  }, 20);
  timer = events;
  // After the caller has attached its listeners. While linking, the test opens
  // it: that takes somebody typing the code on the phone.
  if (!fixture().linking)
    setTimeout(() => ev.emit("connection.update", { connection: "open" }), 10);
  let ended = false;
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
    /** Asks the phone for older messages. The answer comes on its own, as
     *  history, and never when the phone is off. */
    fetchMessageHistory: async (count: number, key: any, timestamp: number) => {
      const session = `ASKED${++asked}`;
      out("fetchMessageHistory", { count, key, timestamp });
      const { older = {}, silent = [] } = fixture();
      // Baileys drops every kind of history the server does not want.
      if (silent.includes(key.remoteJid) || takes(ON_DEMAND) === false)
        return session;
      const has: any[] = older[key.remoteJid] ?? []; // oldest first
      const place = has.findIndex((message) => message.key.id === key.id);
      const end =
        place >= 0
          ? place
          : has.filter((m) => m.messageTimestamp * 1000 < timestamp).length;
      const start = Math.max(0, end - count);
      setTimeout(
        () =>
          ev.emit(
            "messaging-history.set",
            decoded({
              messages: has.slice(start, end).reverse(),
              chats: [
                {
                  id: key.remoteJid,
                  ...(start ? {} : { endOfHistoryTransferType: NOTHING_OLDER }),
                },
              ],
              contacts: [],
              syncType: ON_DEMAND,
              peerDataRequestSessionId: session,
            }),
          ),
        20,
      );
      return session;
    },
    /** Asks the phone to upload a file again. Baileys waits for ever for a
     *  phone that is off. */
    updateMediaMessage: async (message: any) => {
      out("updateMediaMessage", { key: message.key });
      const media = real.assertMediaContent(message.message);
      const directPath = fixture().reuploads?.[message.key.id];
      if (!directPath) return new Promise(() => {});
      media.directPath = directPath;
      media.url = real.getUrlFromDirectPath(directPath);
      return message;
    },
    /** Registers the code to type on the phone: the given one, or a new one. */
    requestPairingCode: async (phone: string, code?: string) => {
      out("requestPairingCode", { phone, code });
      return code ?? `PAIRING${++codes}`;
    },
    /** Like the real one: a moment later it says that it is closed, once, and
     *  nothing after that. */
    end: async (error?: Error) => {
      if (ended) return;
      ended = true;
      clearInterval(events);
      await new Promise((resolve) => setTimeout(resolve, 10));
      ev.emit("connection.update", {
        connection: "close",
        lastDisconnect: { error, date: new Date() },
      });
      ev.removeAllListeners();
    },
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
        downloadMediaMessage,
        fetchLatestWaWebVersion: async () => ({
          version: [2, 3000, 1],
          isLatest: true,
        }),
      },
      loader: "object",
    }));
  },
});
