// What the saved history must never cost and never lose, against the real
// server: a message that comes in while history.db cannot be used, a second
// window beside the first, and what WhatsApp tells only once. How the history
// is searched, paged and shown is in scripts/history-server.test.ts.
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { OWN, pause, startLinkedServer, until } from "./linked-server-harness";

type Server = Awaited<ReturnType<typeof startLinkedServer>>;
type Options = NonNullable<Parameters<typeof startLinkedServer>[1]>;

const ASHA = "886911111111@s.whatsapp.net";
const KIRAN = "886944444444@s.whatsapp.net"; // nobody the user saved
const NOBODY = "886922222222@s.whatsapp.net"; // no chat, not saved
const LID = "600000000000001@lid"; // the other id of whoever a test says
const KIRANS_LID = "600000000000002@lid";
const TEAM = "120363000000000004@g.us";

const readAll = {
  dmPolicy: "allowlist",
  allowFrom: [OWN],
  groups: {},
  pending: {},
  readAll: true,
};
const { readAll: _on, ...readAllOff } = readAll;
const contacts = { [ASHA]: { name: "Asha" } };

const DAY = 24 * 60 * 60;

/** One message the way the phone's history carries it. */
const past = (
  id: string,
  key: { remoteJid: string; participant?: string },
  text: string,
  daysAgo: number,
  more: Record<string, unknown> = {},
) => ({
  key: { fromMe: false, ...key, id },
  message: { conversation: text },
  messageTimestamp: Math.floor(Date.now() / 1000 - daysAgo * DAY),
  ...more,
});

/** Asks until `text` is in the answer: history is saved a moment after the
 *  phone has sent it, and nothing says when. */
async function shows(
  server: Pick<Server, "tool">,
  tool: string,
  args: Record<string, unknown>,
  text: string,
): Promise<string> {
  const deadline = Date.now() + 10000;
  for (;;) {
    const answer = (await server.tool(tool, args)).text;
    if (answer.includes(text)) return answer;
    if (Date.now() > deadline)
      throw new Error(
        `${tool} ${JSON.stringify(args)} never showed "${text}", but:\n${answer}`,
      );
    await pause(100);
  }
}

/** The chats an answer has something of. */
const chatsIn = (answer: string) =>
  [
    ...new Set([...answer.matchAll(/chat_id=([^\s)]+)/g)].map(([, id]) => id)),
  ].sort();

const historyFile = ({ dir }: { dir: string }) => join(dir, "history.db");

/** What is in the file itself, whatever the tools say. */
function savedIds(server: Server): string[] {
  const db = new Database(historyFile(server), { readonly: true });
  try {
    const rows = db.query("SELECT id FROM messages ORDER BY ts").values();
    return rows.flat() as string[];
  } finally {
    db.close();
  }
}

const newFolder = () => mkdtempSync(join(tmpdir(), "wa-linked-server-"));

/** Has the server run this before its own code. The harness has the only
 *  --preload on the command line, but Bun takes one more from here. */
function runFirst(dir: string, code: string): Options["env"] {
  const file = join(dir, "run-first.ts");
  writeFileSync(file, code);
  return { BUN_OPTIONS: `--preload ${file}` };
}

/** A new process on the same state directory. */
async function restart(
  server: Server,
  options: Options = {},
  access: Record<string, unknown> = readAll,
): Promise<Server> {
  await server.close({ keep: true });
  return startLinkedServer(access, { ...options, dir: server.dir });
}

// ─── A history.db that cannot be used ───────────────────────────────────

test.concurrent(
  "while the history cannot be written, a message still reaches Claude and can be answered",
  async () => {
    const server = await startLinkedServer(
      { ...readAll, allowFrom: [OWN, ASHA] },
      { contacts },
    );
    const asha = { remoteJid: ASHA };
    try {
      server.linkHistory([past("OLD", asha, "long ago", 1000)]);
      await shows(server, "search_messages", { chat: "asha" }, "long ago");
      // SQLite writes nothing without a journal, and a folder is in its place.
      const journal = `${historyFile(server)}-journal`;
      mkdirSync(journal);

      const id = server.receive(asha, "are you there?");
      expect(await server.logged(id)).toMatchObject({
        text: "are you there?",
        replied: false,
      });
      await until(
        () => server.pushed().includes("are you there?"),
        "the message in the session",
      );
      const waiting = async () => (await server.tool("unreplied")).text;
      expect(await waiting()).toContain("are you there?");
      // An error here would make Claude send the same answer again.
      const answer = await server.tool("reply", {
        chat_id: ASHA,
        text: "yes, here",
      });
      expect(answer.isError, answer.text).toBe(false);
      expect(server.calls("sendMessage")).toHaveLength(1);
      expect(await waiting()).not.toContain("are you there?");

      rmdirSync(journal);
      expect(savedIds(server)).toEqual(["OLD"]); // it was in the way
      // The log still has what is missing, and the next message brings it in.
      server.receive({ remoteJid: KIRAN }, "hello from me");
      const talk = { chat: "asha" };
      await shows(server, "search_messages", talk, "are you there?");
      await shows(server, "search_messages", talk, "yes, here");
    } finally {
      await server.close();
    }
  },
  60000,
);

test.concurrent(
  "a history.db that would not open is tried again, and then has what came in meanwhile",
  async () => {
    const dir = newFolder();
    mkdirSync(historyFile({ dir })); // a folder is no file to open
    // The server waits a minute before it tries again. This moves its clock.
    const env = runFirst(
      dir,
      `import { existsSync } from "node:fs";
       const later = process.env.WHATSAPP_STATE_DIR + "/a-minute-later";
       const now = Date.now;
       Date.now = () => now() + (existsSync(later) ? 61_000 : 0);`,
    );
    const server = await startLinkedServer(readAll, { dir, contacts, env });
    try {
      const id = server.receive({ remoteJid: ASHA }, "hello in between");
      await server.logged(id);
      rmdirSync(historyFile(server));
      writeFileSync(join(dir, "a-minute-later"), "");
      await shows(server, "search_messages", { chat: "asha" }, "in between");
      expect(savedIds(server)).toEqual([id]);
    } finally {
      await server.close();
    }
  },
  60000,
);

// ─── A second window ────────────────────────────────────────────────────

/** Another terminal's server on the same state directory. The harness cannot
 *  start one: it waits for a connection, and only the first server gets it. */
async function secondWindow(dir: string) {
  const client = new Client({ name: "second-window", version: "1" });
  const transport = new StdioClientTransport({
    command: "bun",
    args: [
      "--preload",
      join(import.meta.dir, "fake-whatsapp.preload.ts"),
      join(import.meta.dir, "..", "server.ts"),
    ],
    env: {
      ...(process.env as Record<string, string>),
      WHATSAPP_STATE_DIR: dir,
      FAKE_WHATSAPP_DIR: dir,
      WHATSAPP_PROVIDER: "baileys",
      WHATSAPP_QUIET: "1",
    },
    stderr: "ignore",
  });
  await client.connect(transport);
  return {
    async tool(name: string, args: unknown = {}) {
      const { content, isError } = (await client.callTool({
        name,
        arguments: args as Record<string, unknown>,
      })) as CallToolResult;
      return {
        text: content
          .map((item) => (item.type === "text" ? item.text : ""))
          .join("\n"),
        isError: isError === true,
      };
    },
    close: () => client.close(),
  };
}

test.concurrent(
  "a second window reads the history through the first, and opens the file only once it takes over",
  async () => {
    const server = await startLinkedServer(readAll, { contacts });
    let second: Awaited<ReturnType<typeof secondWindow>> | undefined;
    try {
      const old = past("OLD", { remoteJid: ASHA }, "moving to Taipei", 1000);
      server.linkHistory([old]);
      const taipei = { query: "taipei" };
      await shows(server, "search_messages", taipei, "Taipei");

      // Opening the file makes it private again, so this mode stays for as
      // long as nobody opens it.
      const mode = () => statSync(historyFile(server)).mode & 0o777;
      chmodSync(historyFile(server), 0o640);
      second = await secondWindow(server.dir);
      for (const [tool, args] of [
        ["search_messages", taipei],
        ["catch_up", { chat: "asha" }],
      ] as const) {
        const { text } = await second.tool(tool, args);
        expect(text, tool).toContain("moving to Taipei");
      }
      expect((await second.tool("list_chats")).text).toContain("Asha");
      expect(mode()).toBe(0o640);

      // The fake phone would play what is in there to the next one again.
      rmSync(join(server.dir, "wa-in.jsonl"), { force: true });
      await server.close({ keep: true });
      await until(() => mode() === 0o600, "the second window's turn", 20000);
      await shows(second, "search_messages", taipei, "moving to Taipei");
    } finally {
      await second?.close();
      await server.close();
    }
  },
  60000,
);

test.concurrent(
  "a second window that takes over knows whose @lid it is, and forgets nobody's",
  async () => {
    const server = await startLinkedServer(readAll, { contacts });
    let second: Awaited<ReturnType<typeof secondWindow>> | undefined;
    const pairs = () => readFileSync(join(server.dir, "lid-map.json"), "utf8");
    try {
      second = await secondWindow(server.dir);
      // Learned by the first window, after the second one has started.
      server.emit("lid-mapping.update", { lid: LID, pn: ASHA });
      await until(() => pairs().includes(LID), "the pair to be noted");
      server.linkHistory([
        past("LID", { remoteJid: LID }, "a hidden hello", 400),
        past("PHONE", { remoteJid: ASHA }, "hello from my number", 399),
      ]);
      const hello = { query: "hello" };
      await shows(server, "search_messages", hello, "from my number");

      // The fake phone would play what is in there to the next one again.
      rmSync(join(server.dir, "wa-in.jsonl"), { force: true });
      await server.close({ keep: true });
      await shows(second, "status", {}, "Connected as");
      server.receive({ remoteJid: LID }, "hello again");
      const found = await shows(second, "search_messages", hello, "again");
      expect(chatsIn(found)).toEqual([ASHA]);
      server.emit("lid-mapping.update", { lid: KIRANS_LID, pn: KIRAN });
      await until(() => pairs().includes(KIRANS_LID), "the next pair");
      expect(pairs()).toContain(LID);
    } finally {
      await second?.close();
      await server.close();
    }
  },
  60000,
);

test.concurrent(
  "a server that ends closes history.db while no other one can take over yet",
  async () => {
    // The two happen in the same moment, so the closing itself has to say
    // whether the lock was still there.
    const dir = newFolder();
    const closed = join(dir, "closed");
    writeFileSync(closed, "never");
    const env = runFirst(
      dir,
      `import { Database } from "bun:sqlite";
       import { existsSync, writeFileSync } from "node:fs";
       const dir = process.env.WHATSAPP_STATE_DIR;
       const { close } = Database.prototype;
       Database.prototype.close = function () {
         const locked = existsSync(dir + "/.server.lock");
         writeFileSync(dir + "/closed", locked ? "in time" : "too late");
         close.call(this);
       };`,
    );
    const server = await startLinkedServer(readAll, { dir, contacts, env });
    try {
      server.linkHistory([past("OLD", { remoteJid: ASHA }, "long ago", 1000)]);
      await shows(server, "search_messages", { chat: "asha" }, "long ago");
      await server.close({ keep: true });
      expect(readFileSync(closed, "utf8")).toBe("in time");
    } finally {
      await server.close();
    }
  },
  60000,
);

// ─── Who can be written to ──────────────────────────────────────────────

test.concurrent(
  "a chat that is only in the saved history can be written to, a number without a chat cannot",
  async () => {
    const server = await startLinkedServer(readAll);
    try {
      server.linkHistory([
        past("OLD", { remoteJid: KIRAN }, "see you some day", 1000, {
          pushName: "Kiran",
        }),
      ]);
      await shows(server, "search_messages", { query: "day" }, "see you");
      expect(server.log()).toEqual([]); // nothing but the history knows Kiran
      const write = (chat_id: string, to: string) =>
        server.tool("reply", { chat_id, to, text: "how are you?" });
      const sent = await write(KIRAN, "~Kiran");
      expect(sent.isError, sent.text).toBe(false);
      // Named as the server would, so nothing else is in the way.
      const refused = await write(NOBODY, "•••••2222");
      expect(refused.isError, refused.text).toBe(true);
      expect(server.calls("sendMessage").map(({ jid }) => jid)).toEqual([
        KIRAN,
      ]);
    } finally {
      await server.close();
    }
  },
  60000,
);

// ─── What WhatsApp tells only once ──────────────────────────────────────

test.concurrent(
  "whose @lid it is, learned while read-all was off, joins the two halves of a chat later",
  async () => {
    const server = await startLinkedServer(readAll, { contacts });
    try {
      server.linkHistory([
        past("LID", { remoteJid: LID }, "a hidden hello", 400),
        past("PHONE", { remoteJid: ASHA }, "hello from my number", 399),
      ]);
      const hello = { query: "hello" };
      const apart = await shows(server, "search_messages", hello, "hidden");
      expect(chatsIn(apart)).toEqual([LID, ASHA].sort());

      server.setAccess(readAllOff);
      server.emit("lid-mapping.update", { lid: LID, pn: ASHA });
      const pairs = () =>
        readFileSync(join(server.dir, "lid-map.json"), "utf8");
      await until(() => pairs().includes(LID), "the pair to be noted");
      server.setAccess(readAll);
      const whole = await shows(server, "search_messages", hello, "hidden");
      expect(whole).toContain("hello from my number");
      expect(chatsIn(whole)).toEqual([ASHA]);
    } finally {
      await server.close();
    }
  },
  60000,
);

test.concurrent(
  "whose @lid it is stays known for a chat with nothing but old messages",
  async () => {
    let server = await startLinkedServer(readAll);
    try {
      server.emit("lid-mapping.update", { lid: LID, pn: KIRAN });
      server.linkHistory([
        past("OLD", { remoteJid: LID }, "hello from long ago", 400),
      ]);
      const hello = { query: "hello" };
      await shows(server, "search_messages", hello, "long ago");
      // The hourly clean-up also runs when a server starts.
      server = await restart(server);
      server.receive({ remoteJid: LID }, "hello again");
      const found = await shows(server, "search_messages", hello, "again");
      expect(found).toContain("hello from long ago");
      expect(chatsIn(found)).toEqual([KIRAN]);
    } finally {
      await server.close();
    }
  },
  60000,
);

test.concurrent(
  "a group the user has left keeps the name that came with its old messages",
  async () => {
    // It is not among the fixture's groups: WhatsApp says nothing about it.
    let server = await startLinkedServer(readAll, { contacts });
    try {
      server.linkHistory(
        [
          past(
            "BYE",
            { remoteJid: TEAM, participant: ASHA },
            "goodbye, all of you",
            900,
          ),
        ],
        { contacts: [{ id: TEAM, name: "Old Team" }] },
      );
      const bye = { query: "goodbye" };
      expect(await shows(server, "search_messages", bye, "all of")).toContain(
        "Old Team",
      );
      server = await restart(server, { contacts });
      expect(await shows(server, "search_messages", bye, "all of")).toContain(
        "Old Team",
      );
      await shows(server, "catch_up", { chat: "old team" }, "goodbye, all");
    } finally {
      await server.close();
    }
  },
  60000,
);

// ─── How long it is kept ────────────────────────────────────────────────

test.concurrent(
  "a history that is on counts as used, also when nothing came in for weeks",
  async () => {
    let server = await startLinkedServer(readAll, { contacts });
    try {
      server.linkHistory([past("OLD", { remoteJid: ASHA }, "long ago", 1000)]);
      await shows(server, "search_messages", { chat: "asha" }, "long ago");
      await server.close({ keep: true });
      const weeksAgo = Date.now() / 1000 - 20 * DAY; // the last message
      utimesSync(historyFile(server), weeksAgo, weeksAgo);

      server = await restart(server, { contacts });
      // Turned off this minute: its days only start now.
      server = await restart(server, { contacts }, readAllOff);
      expect(existsSync(historyFile(server))).toBe(true);
      server.setAccess(readAll);
      await shows(server, "search_messages", { chat: "asha" }, "long ago");
    } finally {
      await server.close();
    }
  },
  60000,
);

// ─── Linking ────────────────────────────────────────────────────────────

test.concurrent(
  "read-all turned on does not cut off a device that the phone has just linked",
  async () => {
    // `registered` stays false after a QR code. That the phone has linked this
    // device shows in `account` alone.
    const dir = newFolder();
    mkdirSync(join(dir, ".baileys_auth"));
    writeFileSync(
      join(dir, ".baileys_auth/creds.json"),
      JSON.stringify({ registered: false, account: { details: "AA==" } }),
    );
    const server = await startLinkedServer(readAllOff, {
      dir,
      contacts,
      fixture: { linking: true },
    });
    try {
      server.emit("connection.update", { connection: "open" });
      server.setAccess(readAll);
      await pause(2500); // it looks once a second
      const id = server.receive({ remoteJid: ASHA }, "still connected?");
      await server.logged(id);
      expect(server.calls("makeWASocket")).toHaveLength(1);
    } finally {
      await server.close();
    }
  },
  60000,
);
