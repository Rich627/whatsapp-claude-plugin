// history.db: every message of the account in one SQLite file, which is what
// read-all mode searches and pages through. Who may be saved or shown is not
// decided here but in server.ts.

import { Database } from "bun:sqlite";
import { chmodSync, writeFileSync } from "node:fs";

export type SavedMessage = {
  id: string;
  /** One key per chat: the phone jid, the @lid while no number is known, or @g.us. */
  chat_id: string;
  user: string; // the sender's name as it came with the message
  user_id: string; // the sender's jid
  ts: number; // epoch ms
  direction: "in" | "out";
  by?: "owner"; // the user typed it on the phone; absent for the agent's own sends
  routed?: false; // nobody said it to the agent, in a chat where some do
  text: string;
  attachment_kind?: string; // image | video | voice | audio | document | sticker
  file_name?: string; // a document's, as its sender called it
  group_name?: string;
  /** The chat's jid exactly as WhatsApp wrote it in the message key. It can be an
   *  @lid where chat_id is the phone; older messages are asked for by this one. */
  wire_chat?: string;
  /** Media only: packMedia()'s bytes, all a download needs. */
  media?: Uint8Array;
};

export type HistoryFilter = {
  chats?: string[]; // only these; [] matches nothing
  exceptChats?: string[]; // never these
  words?: string[]; // every one is in the text: any case, any order, part of a word is enough
  senders?: string[]; // user_id is one of these; [] matches nothing
  direction?: "in" | "out";
  since?: number; // ts >= since
  before?: number; // ts < before
  kinds?: string[]; // attachment_kind is one of these
  attachment?: boolean; // true: only with one, false: only without
  links?: boolean; // true: the text has an http(s) link
};

export type HistoryPage = {
  messages: SavedMessage[]; // oldest first
  total: number; // every match of the filter
  older: number; // matches older than messages[0]
};

export type SavedChat = {
  chat_id: string;
  messages: number;
  oldest: number;
  newest: number;
  fresh: number; // see chats()
};

/** The file's user_version. A change to TABLES needs a new one, and a way from
 *  the old: the file holds what WhatsApp may never send again. */
const FORMAT = 1;

// The columns are SavedMessage's fields, plus `n`, the order of saving, and
// `folded`, the text and the file's name as fold() leaves them.
const TABLES = `
  CREATE TABLE IF NOT EXISTS messages (
    n INTEGER PRIMARY KEY,
    id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    user TEXT NOT NULL,
    user_id TEXT NOT NULL,
    ts INTEGER NOT NULL,
    direction TEXT NOT NULL,
    "by" TEXT,
    routed INTEGER,
    text TEXT NOT NULL,
    folded TEXT NOT NULL,
    attachment_kind TEXT,
    file_name TEXT,
    group_name TEXT,
    wire_chat TEXT,
    media BLOB
  );
  CREATE UNIQUE INDEX IF NOT EXISTS one_message
    ON messages (id, chat_id, direction, iif(direction = 'in', user_id, ''));
  CREATE INDEX IF NOT EXISTS by_chat ON messages (chat_id, ts, direction);
  CREATE INDEX IF NOT EXISTS by_time ON messages (ts);
  CREATE INDEX IF NOT EXISTS by_sender ON messages (user_id, user);
  CREATE TABLE IF NOT EXISTS names (
    chat_id TEXT PRIMARY KEY,
    name TEXT NOT NULL
  ) WITHOUT ROWID;
  PRAGMA user_version = ${FORMAT};
`;

const COLUMNS = [
  "id",
  "chat_id",
  "user",
  "user_id",
  "ts",
  "direction",
  "by",
  "routed",
  "text",
  "attachment_kind",
  "file_name",
  "group_name",
  "wire_chat",
  "media",
];
const FIELDS = COLUMNS.map((name) => `"${name}"`).join(", ");

// OR IGNORE also passes over a row that lacks what it must have, a time above
// all: one broken message must not take a whole chunk of history with it.
const INSERT = `INSERT OR IGNORE INTO messages (n, folded, ${FIELDS})
  VALUES ($n, $folded, ${COLUMNS.map((name) => `$${name}`).join(", ")})`;

// The message on record that this one repeats. The sender's app chooses the
// id, so for an inbound one it counts only together with who sent it. What the
// user sent comes both as "self" and under their own jid.
const SAME = `id = $id AND chat_id = $chat_id AND direction = $direction
  AND (direction = 'out' OR user_id = $user_id)`;

// What a repeat may change: only what was missing. Another address for a file is
// taken from the phone alone, whose newest one is sure to work: the sender could
// put another file under an old message with it.
const FILL = `UPDATE messages SET
    attachment_kind = coalesce(attachment_kind, $attachment_kind),
    folded = folded || iif(file_name IS NULL, $foldedName, ''),
    file_name = coalesce(file_name, $file_name),
    group_name = coalesce(group_name, $group_name),
    wire_chat = coalesce(wire_chat, $wire_chat),
    media = iif($fromPhone, coalesce($media, media), coalesce(media, $media))
  WHERE ${SAME}`;

/** The form in which texts and words are compared. The accents of Latin, Greek
 *  and Cyrillic go; every other mark stays, because in Hindi or Japanese it
 *  makes another word. Any gap is one space, so that a phrase is also found
 *  across a line break. Lower case alone would keep σ from ς, ß from SS and
 *  the Turkish ı from I; from there to capitals they meet.
 *  First of all, marks past the 30 that Unicode allows on one letter in a text
 *  stream go: sorting them takes the square of their number, and one message
 *  full of them would hold up everything for seconds. The two half-wide kana
 *  marks count as well: no marks yet, but NFKD makes them some. */
const fold = (text: string): string =>
  text
    .replace(/[\p{M}\uff9e\uff9f]{31,}/gu, (marks) =>
      [...marks].slice(0, 30).join(""),
    )
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .normalize("NFKC")
    .toLowerCase()
    .toUpperCase();

type Saved = SavedMessage & { n: number };

/** A row without its NULLs: a message lacks the fields it has no value for. */
const present = <T>(row: object): T =>
  Object.fromEntries(
    Object.entries(row).filter(([, value]) => value !== null),
  ) as T;

/** SQLite has no false, only 0. */
function asMessage(row: object): SavedMessage {
  const message = present<SavedMessage>(row);
  return "routed" in message ? { ...message, routed: false } : message;
}

/** The filter as SQL. `reads`: it needs the messages themselves, where an index
 *  is enough for chats and times. */
function condition(filter: HistoryFilter) {
  const values: Record<string, string | number> = {};
  const give = (value: string | number): string => {
    const name = `f${Object.keys(values).length}`;
    values[name] = value;
    return `$${name}`;
  };
  // A list goes in as JSON: SQLite takes only so many values one by one. A
  // single one is compared as it is, which lets an index give the order too.
  const oneOf = (column: string, list: string[]): string =>
    list.length === 1
      ? `${column} = ${give(list[0]!)}`
      : `${column} IN (SELECT value FROM json_each(${give(JSON.stringify(list))}))`;

  const where: string[] = [];
  if (filter.chats) where.push(oneOf("chat_id", filter.chats));
  if (filter.exceptChats?.length)
    where.push(`NOT (${oneOf("chat_id", filter.exceptChats)})`);
  if (filter.since !== undefined) where.push(`ts >= ${give(filter.since)}`);
  if (filter.before !== undefined) where.push(`ts < ${give(filter.before)}`);
  const indexed = where.length;

  if (filter.senders) where.push(oneOf("user_id", filter.senders));
  if (filter.direction) where.push(`direction = ${give(filter.direction)}`);
  if (filter.kinds) where.push(oneOf("attachment_kind", filter.kinds));
  if (filter.attachment !== undefined)
    where.push(`attachment_kind IS ${filter.attachment ? "NOT NULL" : "NULL"}`);
  if (filter.links)
    where.push("(instr(folded, 'HTTP://') OR instr(folded, 'HTTPS://'))");
  for (const word of filter.words ?? [])
    where.push(`instr(folded, ${give(fold(word))})`);
  return {
    where: where.join(" AND ") || "true",
    values,
    reads: where.length > indexed,
  };
}

export class HistoryStore {
  private db: Database;

  constructor(path: string) {
    // SQLite would create it readable by everyone. The journal gets the mode
    // the file has.
    writeFileSync(path, "", { flag: "a", mode: 0o600 });
    chmodSync(path, 0o600);
    this.db = new Database(path, { readwrite: true, strict: true });
    try {
      this.db.run("PRAGMA busy_timeout = 5000");
      const { user_version: format } = this.db
        .query("PRAGMA user_version")
        .get() as { user_version: number };
      if (format > FORMAT)
        throw new Error(
          `${path} was written by a newer version of this plugin (format ${format}, this one knows ${FORMAT}): update the plugin to use it`,
        );
      // One file, and nothing of a deleted message left in it or in a
      // temporary one.
      this.db.run("PRAGMA journal_mode = DELETE");
      this.db.run("PRAGMA secure_delete = ON");
      this.db.run("PRAGMA temp_store = MEMORY");
      if (format < FORMAT) this.write(() => this.db.run(TABLES));
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  /** All of it or nothing. The lock is taken before anything is read: SQLite
   *  waits for its turn to write only when it is not reading already. */
  private write(change: () => void): void {
    this.db.transaction(change).immediate();
  }

  /** Saves what is not on record yet and returns how many that were. Messages
   *  of the same second are shown in the order they were added. `fromPhone`:
   *  they are the phone's own record, not what a sender's app says now. */
  add(messages: Iterable<SavedMessage>, fromPhone = false): number {
    let added = 0;
    this.write(() => {
      for (const message of messages) if (this.put(message, fromPhone)) added++;
    });
    return added;
  }

  /** True when the message is new. See FILL for what a repeat changes. */
  private put(message: SavedMessage | Saved, fromPhone = false): boolean {
    // A text cut inside an emoji ends in half of one, and Bun would join that
    // with the letter after it.
    const text = (message.text ?? "").toWellFormed();
    const file_name = message.file_name?.toWellFormed() ?? null;
    const foldedName = file_name === null ? "" : ` ${fold(file_name)}`;
    const row = {
      n: null,
      by: null,
      routed: null,
      attachment_kind: null,
      group_name: null,
      wire_chat: null,
      media: null,
      ...message,
      text,
      file_name,
      folded: fold(text) + foldedName,
    };
    if (this.db.query(INSERT).run(row).changes) return true;
    this.db.query(FILL).run({ ...row, foldedName, fromPhone });
    return false;
  }

  /** The newest `limit` matches, oldest first; with `eachSide` that many of
   *  what came in and that many of what the user sent. The caller reads on with
   *  `before` = the first one's time, and times are whole seconds (WhatsApp's,
   *  and what the user is shown): so a second is never cut in two, even when
   *  that takes the page past `limit`. */
  page(filter: HistoryFilter, limit: number, eachSide = false): HistoryPage {
    const { where, values, reads } = condition(filter);
    const newest = (side: string) => `
      SELECT n FROM hit WHERE ${side} AND ts >= (
        SELECT min(ts) / 1000 * 1000
        FROM (SELECT ts FROM hit WHERE ${side} ORDER BY ts DESC LIMIT $limit)
      )`;
    const shown = eachSide
      ? ["direction = 'in'", "direction = 'out'"]
          .map(newest)
          .join(" UNION ALL ")
      : newest("true");
    // `hit` is used three times or more. When finding it means reading every
    // message, that has to happen once.
    const rows = this.db
      .query(
        `WITH hit AS ${reads ? "" : "NOT"} MATERIALIZED (
           SELECT n, ts, direction FROM messages WHERE ${where}
         )
         SELECT total, ${FIELDS} FROM (SELECT count(*) AS total FROM hit)
         LEFT JOIN messages ON n IN (${shown})
         ORDER BY ts, n`,
      )
      .all({ ...values, limit: Math.min(limit, 1e9) }) as {
      total: number;
      id: string | null;
    }[];
    const { total } = rows[0]!;
    const messages = rows
      .filter(({ id }) => id !== null) // the row that brings a total of 0
      .map(({ total, ...row }) => asMessage(row));
    return { messages, total, older: total - messages.length };
  }

  /** Every message with this id, oldest first: it can be another one in every
   *  chat, and for every sender. */
  find(id: string): SavedMessage[] {
    const rows = this.db
      .query(`SELECT ${FIELDS} FROM messages WHERE id = ? ORDER BY ts, n`)
      .all(id) as object[];
    return rows.map(asMessage);
  }

  oldest(chat_id: string): SavedMessage | undefined {
    const row = this.db
      .query(
        `SELECT ${FIELDS} FROM messages WHERE chat_id = ? ORDER BY ts, n LIMIT 1`,
      )
      .get(chat_id) as object | null;
    return row ? asMessage(row) : undefined;
  }

  /** The chats with a match, the newest first, counting only matches. `fresh`
   *  is what came in after `freshSince` and after the user last wrote there,
   *  whether or not that message of theirs is a match. */
  chats(filter: HistoryFilter = {}, freshSince = 0): SavedChat[] {
    const { where, values } = condition(filter);
    return this.db
      .query(
        `SELECT chat_id, count(*) AS messages, min(ts) AS oldest, max(ts) AS newest,
           sum(direction = 'in' AND ts > max($freshSince, ifnull(wrote, 0))) AS fresh
         FROM messages LEFT JOIN (
           SELECT chat_id, max(ts) AS wrote FROM messages
           WHERE direction = 'out' GROUP BY chat_id
         ) USING (chat_id)
         WHERE ${where} GROUP BY chat_id ORDER BY newest DESC`,
      )
      .all({ ...values, freshSince }) as SavedChat[];
  }

  /** Everyone who wrote, once for each name they went by. */
  people(exceptChats: string[] = []): { user_id: string; user: string }[] {
    const { where, values } = condition({ exceptChats });
    return this.db
      .query(`SELECT DISTINCT user_id, user FROM messages WHERE ${where}`)
      .all(values) as { user_id: string; user: string }[];
  }

  /** Every chat with a message in it. Hops through the index from one chat to
   *  the next, where DISTINCT would pass every message. */
  chatIds(): string[] {
    const rows = this.db
      .query(
        `WITH RECURSIVE chat (id) AS (
           SELECT min(chat_id) FROM messages
           UNION ALL
           SELECT (SELECT min(chat_id) FROM messages WHERE chat_id > chat.id)
           FROM chat WHERE id IS NOT NULL
         )
         SELECT id FROM chat WHERE id IS NOT NULL`,
      )
      .all() as { id: string }[];
    return rows.map(({ id }) => id);
  }

  /** Where the file of a message on record can be fetched from now. */
  setMedia(message: SavedMessage, media: Uint8Array): void {
    const { id, chat_id, direction, user_id } = message;
    this.db
      .query(`UPDATE messages SET media = $media WHERE ${SAME}`)
      .run({ id, chat_id, direction, user_id, media });
  }

  /** WhatsApp knows one person by an @lid and by a phone, and often tells later
   *  that they belong together. Everything under the @lid moves to the phone,
   *  as if it had been saved there. That cannot be undone, so half a pair (""
   *  is what Baileys makes of a jid it cannot read) moves nothing. */
  merge(pairs: Iterable<[lid: string, phone: string]>): void {
    this.write(() => {
      for (const [lid, phone] of pairs)
        if (lid && phone && lid !== phone && this.knows(lid))
          this.rename(lid, phone);
    });
  }

  private knows(jid: string): boolean {
    const row = this.db
      .query(
        `SELECT EXISTS (SELECT 1 FROM messages WHERE chat_id = $jid)
           OR EXISTS (SELECT 1 FROM messages WHERE user_id = $jid)
           OR EXISTS (SELECT 1 FROM names WHERE chat_id = $jid) AS yes`,
      )
      .get({ jid }) as { yes: number };
    return !!row.yes;
  }

  private rename(lid: string, phone: string): void {
    const run = (sql: string) => this.db.query(sql).run({ lid, phone });
    run("UPDATE OR IGNORE names SET chat_id = $phone WHERE chat_id = $lid");
    run("DELETE FROM names WHERE chat_id = $lid");
    run(
      `UPDATE OR IGNORE messages SET
         chat_id = iif(chat_id = $lid, $phone, chat_id),
         user_id = iif(user_id = $lid, $phone, user_id)
       WHERE chat_id = $lid OR user_id = $lid`,
    );
    // What is still there is on record under the phone too. Both are taken out
    // and saved again in the order they first were, as add() does it.
    const twice = this.db
      .query(
        `SELECT n, ${FIELDS} FROM messages WHERE chat_id = $lid OR user_id = $lid`,
      )
      .all({ lid }) as Saved[];
    const moved = (jid: string) => (jid === lid ? phone : jid);
    for (const row of twice) {
      const copy = {
        ...row,
        chat_id: moved(row.chat_id),
        user_id: moved(row.user_id),
      };
      const { id, chat_id, direction, user_id } = copy;
      const other = this.db
        .query(`SELECT n, ${FIELDS} FROM messages WHERE ${SAME}`)
        .get({ id, chat_id, direction, user_id }) as Saved;
      const both = [copy, other].sort((a, b) => a.n - b.n);
      for (const { n } of both)
        this.db.query("DELETE FROM messages WHERE n = ?").run(n);
      for (const one of both) this.put(one);
    }
  }

  nameChats(names: Iterable<[chat_id: string, name: string]>): void {
    const give = this.db.query(
      `INSERT INTO names VALUES (?, ?)
       ON CONFLICT (chat_id) DO UPDATE SET name = excluded.name`,
    );
    this.write(() => {
      for (const [chat_id, name] of names) give.run(chat_id, name);
    });
  }

  chatNames(): Map<string, string> {
    return new Map(
      this.db.query("SELECT chat_id, name FROM names").values() as [
        string,
        string,
      ][],
    );
  }

  /** `media` is how many have a file that can be fetched. */
  summary(exceptChats: string[] = []): {
    messages: number;
    chats: number;
    media: number;
    oldest?: number;
    newest?: number;
  } {
    const { where, values } = condition({ exceptChats });
    return present(
      this.db
        .query(
          `SELECT count(*) AS messages, count(DISTINCT chat_id) AS chats,
             count(media) AS media, min(ts) AS oldest, max(ts) AS newest
           FROM messages WHERE ${where}`,
        )
        .get(values) as object,
    );
  }

  /** Deletes what is older than this time and returns how many that were. A
   *  chat with nothing left loses its name too: that says who somebody knew. */
  prune(olderThan: number): number {
    const { changes } = this.db
      .query("DELETE FROM messages WHERE ts < ?")
      .run(olderThan);
    this.db.run(
      `DELETE FROM names WHERE NOT EXISTS
         (SELECT 1 FROM messages WHERE messages.chat_id = names.chat_id)`,
    );
    return changes;
  }

  close(): void {
    this.db.close();
  }
}
