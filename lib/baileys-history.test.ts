import { afterAll, describe, expect, test } from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import makeWASocket, {
  DEFAULT_CONNECTION_CONFIG,
  initAuthCreds,
  makeEventBuffer,
  proto,
  type SocketConfig,
} from "@whiskeysockets/baileys";
// Deep import on purpose: this is the very file patch-baileys.mjs changes.
import { generateRegistrationNode } from "@whiskeysockets/baileys/lib/Utils/validate-connection.js";

// What reading the whole history needs from the Baileys version in
// package.json, with patch-baileys.mjs on top (`bun install` runs it).
const ASHA = "886911111111@s.whatsapp.net";
const { FULL, INITIAL_BOOTSTRAP, ON_DEMAND, RECENT } =
  proto.HistorySync.HistorySyncType;
const quiet: any = {
  level: "silent",
  child: () => quiet,
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
};

describe("the history a new link asks the phone for", () => {
  const asked = (syncFullHistory: boolean) => {
    const { devicePairingData } = generateRegistrationNode(initAuthCreds(), {
      ...DEFAULT_CONNECTION_CONFIG,
      syncFullHistory,
    } as SocketConfig);
    return proto.DeviceProps.decode(devicePairingData!.deviceProps!);
  };

  test("is ten years with full history on", () => {
    const { requireFullSync, historySyncConfig } = asked(true);
    expect(requireFullSync).toBe(true);
    expect(historySyncConfig!.fullSyncDaysLimit).toBe(3650);
    expect(historySyncConfig!.fullSyncSizeMbLimit).toBe(102400);
  });

  // Not on the wire at all, so without read-all the pairing payload stays the
  // one Baileys sends. A decoded message only owns the fields that were sent.
  test("has no limits of ours with full history off", () => {
    const { requireFullSync, historySyncConfig } = asked(false);
    expect(requireFullSync).toBe(false);
    const sent = Object.keys(historySyncConfig!);
    expect(sent).toContain("storageQuotaMb");
    expect(sent).not.toContain("fullSyncDaysLimit");
    expect(sent).not.toContain("fullSyncSizeMbLimit");
  });
});

// Every history event goes through this buffer, which hands a chat or message
// over once per connection. Older messages are asked for page after page, so
// the second page would come without its chat, and one asked for again empty:
// that looks exactly like the beginning of the chat.
describe("history through Baileys' event buffer", () => {
  const {
    COMPLETE_ON_DEMAND_SYNC_BUT_MORE_MSG_REMAIN_ON_PRIMARY: MORE,
    COMPLETE_AND_NO_MORE_MESSAGE_REMAIN_ON_PRIMARY: NO_MORE,
  } = proto.Conversation.EndOfHistoryTransferType;

  /** One connection. Takes a piece of history in, and returns what the server
   *  gets to see of it. */
  function connection() {
    const ev = makeEventBuffer(quiet);
    let seen: unknown;
    ev.on("messaging-history.set", ({ chats, messages }) => {
      seen = {
        chats: chats.map((c) => [c.id, c.endOfHistoryTransferType]),
        messages: messages.map((m) => m.key.id),
      };
    });
    return (syncType: number, ids: string[], end = MORE) => {
      ev.buffer();
      ev.emit("messaging-history.set", {
        syncType,
        chats: [{ id: ASHA, endOfHistoryTransferType: end }],
        contacts: [],
        messages: ids.map((id) => ({
          key: { remoteJid: ASHA, id, fromMe: false },
        })),
      });
      ev.flush();
      return seen;
    };
  }

  test("each page of older messages names its chat, and says if it is the last", () => {
    const receive = connection();
    expect(receive(ON_DEMAND, ["MSG1", "MSG2"])).toEqual({
      chats: [[ASHA, MORE]],
      messages: ["MSG1", "MSG2"],
    });
    expect(receive(ON_DEMAND, ["MSG3"], NO_MORE)).toEqual({
      chats: [[ASHA, NO_MORE]],
      messages: ["MSG3"],
    });
  });

  test("a page asked for again comes in again", () => {
    const receive = connection();
    const page = { chats: [[ASHA, MORE]], messages: ["MSG1", "MSG2"] };
    receive(ON_DEMAND, ["MSG1", "MSG2"]);
    expect(receive(ON_DEMAND, ["MSG1", "MSG2"])).toEqual(page);
  });

  // Read-all turned on after linking: the server let these messages go by.
  test("so does a page that came while linking", () => {
    const receive = connection();
    receive(RECENT, ["MSG1", "MSG2"]);
    expect(receive(ON_DEMAND, ["MSG1", "MSG2"])).toEqual({
      chats: [[ASHA, MORE]],
      messages: ["MSG1", "MSG2"],
    });
  });

  for (const [name, syncType] of Object.entries({
    INITIAL_BOOTSTRAP,
    RECENT,
    FULL,
  }))
    test(`${name}, sent while linking, still comes in only once`, () => {
      const receive = connection();
      expect(receive(syncType, ["MSG1", "MSG2"])).toEqual({
        chats: [[ASHA, MORE]],
        messages: ["MSG1", "MSG2"],
      });
      receive(ON_DEMAND, ["MSG3"]);
      expect(receive(syncType, ["MSG2", "MSG3", "MSG4"])).toEqual({
        chats: [],
        messages: ["MSG4"],
      });
    });
});

// The years before the last few months come as FULL chunks. In read-all mode
// the server accepts them with a shouldSyncHistoryMessage of its own, because
// left alone Baileys throws them away.
test("Baileys itself refuses FULL history, and takes the other kinds", () => {
  const takes = (syncType: number) =>
    DEFAULT_CONNECTION_CONFIG.shouldSyncHistoryMessage({ syncType });
  expect(takes(FULL)).toBe(false);
  expect([INITIAL_BOOTSTRAP, RECENT, ON_DEMAND].map(takes)).toEqual([
    true,
    true,
    true,
  ]);
});

// A message's own time is in seconds. Passed on like that it reads as a day in
// January 1970, and no phone has anything older.
test("fetchMessageHistory sends its time as it is, so it takes milliseconds", async () => {
  let request:
    proto.Message.IPeerDataOperationRequestMessage | null | undefined;
  const sock = makeWASocket({
    auth: {
      creds: {
        ...initAuthCreds(),
        me: { id: "886900000000:7@s.whatsapp.net", name: "Owner Name" },
      },
      keys: { get: async () => ({}), set: async () => {} },
    },
    logger: quiet,
    waWebSocketUrl: "ws://127.0.0.1:1", // nobody there, and nothing is sent
    patchMessageBeforeSending: (message) => {
      request = message.protocolMessage?.peerDataOperationRequestMessage;
      throw new Error("seen enough");
    },
  });
  try {
    const key = { remoteJid: ASHA, id: "MSG1", fromMe: false };
    const ts = Date.UTC(2024, 2, 5, 18, 30);
    await expect(sock.fetchMessageHistory(50, key, ts)).rejects.toThrow(
      "seen enough",
    );
  } finally {
    sock.end(undefined);
  }
  expect(request?.historySyncOnDemandRequest).toEqual({
    chatJid: ASHA,
    oldestMsgId: "MSG1",
    oldestMsgFromMe: false,
    oldestMsgTimestampMs: 1709663400000,
    onDemandMsgCount: 50,
  });
});

describe("patch-baileys.mjs", () => {
  // The places it changes, as rc14 ships them.
  const SHIPPED = {
    "validate-connection.js": `
        passive: true,
        pull: true,
        lidDbMigrated: false
        historySyncConfig: {
            storageQuotaMb: 10240,`,
    "event-buffer.js": `
                if (!existingChat && !historyCache.has(id)) {
                if (!existingMsg && !historyCache.has(key)) {`,
  };
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  /** A fresh install with only those places in it, next to the script. */
  function install(edit = (text: string) => text) {
    const dir = mkdtempSync(join(tmpdir(), "patch-baileys-"));
    dirs.push(dir);
    const utils = join(dir, "node_modules/@whiskeysockets/baileys/lib/Utils");
    mkdirSync(utils, { recursive: true });
    for (const [name, text] of Object.entries(SHIPPED))
      writeFileSync(join(utils, name), edit(text));
    const script = join(dir, "patch-baileys.mjs");
    copyFileSync(join(import.meta.dir, "..", "patch-baileys.mjs"), script);
    return {
      run() {
        const { exitCode, stdout } = Bun.spawnSync([process.execPath, script]);
        return { exitCode, said: stdout.toString() };
      },
      files: () =>
        Object.keys(SHIPPED).map((name) =>
          readFileSync(join(utils, name), "utf8"),
        ),
    };
  }

  test("patches a fresh install, and leaves a patched one as it is", () => {
    const { run, files } = install();
    const first = run();
    expect(first.said).toContain("  patched: ");
    expect(first.said).not.toMatch(/ERROR|already patched/);
    expect(first.exitCode).toBe(0);
    const patched = files();
    const second = run();
    expect(second.said).toContain("(already patched)");
    expect(second.said).not.toMatch(/ERROR| patched: /);
    expect(second.exitCode).toBe(0);
    expect(files()).toEqual(patched);
  });

  for (const gone of ["historySyncConfig", "existingChat", "existingMsg"])
    test(`fails the install when a new Baileys has no ${gone} to patch`, () => {
      const { run } = install((text) => text.replace(gone, "renamed"));
      const { exitCode, said } = run();
      expect(said.match(/ERROR: .*patch NOT applied/g)).toHaveLength(1);
      expect(exitCode).toBe(1);
    });
});
