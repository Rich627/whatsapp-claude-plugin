import { Database } from "bun:sqlite";
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  HistoryStore,
  type HistoryFilter,
  type SavedMessage,
} from "./history-store";

const ASHA = "886911111111@s.whatsapp.net";
const ASHA_LID = "100000000000001@lid";
const RAVI = "886922222222@s.whatsapp.net";
const OWNER = "886900000000@s.whatsapp.net";
const FAMILY = "120363000000000001@g.us";

const root = mkdtempSync(join(tmpdir(), "history-store-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const opened: HistoryStore[] = [];
afterEach(() => {
  for (const store of opened.splice(0)) store.close();
});

let folders = 0;
/** In a folder of its own, so a test sees every file the store makes. */
function newPath(): string {
  const folder = join(root, String(++folders));
  mkdirSync(folder);
  return join(folder, "history.db");
}
function open(path = newPath()): HistoryStore {
  const store = new HistoryStore(path);
  opened.push(store);
  return store;
}
function storeWith(...messages: SavedMessage[]): HistoryStore {
  const store = open();
  store.add(messages);
  return store;
}

/** The time `seconds` after a made-up start. */
const at = (seconds: number) => Date.UTC(2024, 2, 2, 12, 50) + seconds * 1000;
/** From Asha, in her own chat, unless `over` says otherwise. */
const msg = (
  id: string,
  seconds = 0,
  over: Partial<SavedMessage> = {},
): SavedMessage => ({
  id,
  chat_id: ASHA,
  user: "Asha",
  user_id: ASHA,
  ts: at(seconds),
  direction: "in",
  text: `message ${id}`,
  ...over,
});
const sent = (id: string, seconds = 0, over: Partial<SavedMessage> = {}) =>
  msg(id, seconds, {
    user: "Owner Name",
    user_id: "self",
    direction: "out",
    ...over,
  });
const file = (...bytes: number[]) => new Uint8Array(bytes);
const everything = (store: HistoryStore) =>
  store.page({}, Infinity).messages.map(({ id }) => id);
const mode = (path: string) => statSync(path).mode & 0o777;

describe("add", () => {
  test("a message comes back as it went in, and what it lacks stays absent", () => {
    const photo = msg("PHOTO", 1, {
      chat_id: FAMILY,
      attachment_kind: "image",
      group_name: "Family",
      wire_chat: FAMILY,
      media: file(0, 1, 255),
    });
    const typed = sent("TYPED", 2, { by: "owner" });
    const plain = msg("PLAIN", 3);
    const store = storeWith(photo, typed, {
      ...plain,
      by: undefined,
      attachment_kind: undefined,
      group_name: undefined,
      wire_chat: undefined,
      media: undefined,
    });
    expect(store.page({}, 10).messages).toStrictEqual([photo, typed, plain]);
  });

  test("returns how many were new, a message twice in one call included", () => {
    const store = open();
    expect(store.add([])).toBe(0);
    expect(store.add([msg("A", 1), msg("B", 2), msg("A", 1)])).toBe(2);
    expect(store.add([msg("B", 2), msg("C", 3)])).toBe(1);
    expect(everything(store)).toEqual(["A", "B", "C"]);
  });

  test("the same id in two chats is two messages", () => {
    const store = storeWith(
      msg("SAME", 1),
      msg("SAME", 2, { chat_id: RAVI, user: "Ravi", user_id: RAVI }),
    );
    expect(store.page({}, 10).messages.map((m) => m.chat_id)).toEqual([
      ASHA,
      RAVI,
    ]);
  });

  test("nobody hides another member's message by reusing its id", () => {
    const first = msg("SAME", 1, { chat_id: FAMILY, text: "lunch at noon" });
    const second = msg("SAME", 5, {
      chat_id: FAMILY,
      user: "Ravi",
      user_id: RAVI,
      text: "no lunch today",
    });
    const store = open();
    expect(store.add([first, second])).toBe(2);
    expect(store.page({ chats: [FAMILY] }, 10).messages).toStrictEqual([
      first,
      second,
    ]);
    expect(store.find("SAME")).toStrictEqual([first, second]);
  });

  test("nor one of the user's own, not even without a sender", () => {
    const store = storeWith(
      sent("SAME", 1),
      msg("SAME", 2),
      msg("SAME", 3, { user_id: "" }),
    );
    expect(store.find("SAME").map((m) => m.direction)).toEqual([
      "out",
      "in",
      "in",
    ]);
  });

  test("what the user sent is one message, whichever way they are named", () => {
    const reply = sent("REPLY", 1);
    const store = open();
    expect(store.add([reply])).toBe(1);
    expect(store.add([{ ...reply, user_id: OWNER }])).toBe(0);
    expect(store.find("REPLY")).toStrictEqual([reply]);
  });

  test("a repeat fills what was missing, and changes nothing that is there", () => {
    const heard = msg("VOICE", 1, { text: "(voice) call me back" });
    const synced: SavedMessage = {
      ...heard,
      user: "~asha",
      text: "(voice)",
      attachment_kind: "voice",
      group_name: "Family",
      wire_chat: ASHA_LID,
      media: file(1),
    };
    const store = storeWith(heard);
    store.add([synced]);
    const filled = { ...synced, user: heard.user, text: heard.text };
    expect(store.find("VOICE")).toStrictEqual([filled]);

    const again: SavedMessage = {
      ...synced,
      attachment_kind: "audio",
      group_name: "Friends",
      wire_chat: ASHA,
      media: file(2),
    };
    store.add([again, heard]);
    expect(store.find("VOICE")).toStrictEqual([filled]);
    // The phone's own record can have a newer address of the file.
    store.add([again], true);
    expect(store.find("VOICE")).toStrictEqual([{ ...filled, media: file(2) }]);
    store.add([heard], true); // knows less, takes nothing away
    expect(store.find("VOICE")).toStrictEqual([{ ...filled, media: file(2) }]);
  });

  test("a message nobody said to Claude stays marked as that", () => {
    const chatter = msg("A", 1, { chat_id: FAMILY, routed: false });
    const store = storeWith(chatter, msg("B", 2, { chat_id: FAMILY }));
    store.add([msg("B", 2, { chat_id: FAMILY, routed: false })]);
    const saved = [chatter, msg("B", 2, { chat_id: FAMILY })];
    expect(store.page({}, 10).messages).toStrictEqual(saved);
    expect(store.find("A")).toStrictEqual([chatter]);
    expect(store.oldest(FAMILY)).toStrictEqual(chatter);
  });

  test("a line without a text does not cost the others", () => {
    const broken = { ...msg("A"), text: undefined } as unknown as SavedMessage;
    expect(open().add([broken, msg("B")])).toBeGreaterThan(0);
  });

  test("a file's name is kept, and found like a word of the text", () => {
    const pdf = { attachment_kind: "document", file_name: "José_Müller.pdf" };
    const store = storeWith(
      msg("A", 1, pdf),
      msg("B", 2, { ...pdf, chat_id: ASHA_LID, user_id: ASHA_LID }),
      msg("C", 3, { attachment_kind: "document", text: "for jose" }),
    );
    const found = (word: string) =>
      store.page({ words: [word] }, 10).messages.map(({ id }) => id);
    expect(store.find("A")).toStrictEqual([msg("A", 1, pdf)]);
    expect(found("jose")).toEqual(["A", "B", "C"]);
    expect(found("muller.PDF")).toEqual(["A", "B"]);

    // It came in with the phone's history, after the line without it.
    store.add([msg("C", 3, { ...pdf, file_name: "Letter.pdf" })]);
    expect(found("letter")).toEqual(["C"]);
    expect(found("for jose")).toEqual(["C"]);
    // And only once: a repeat does not give it another name.
    store.add([msg("C", 3, { ...pdf, file_name: "Virus.exe" })], true);
    expect(found("virus")).toEqual([]);
    expect(store.find("C")[0]!.file_name).toBe("Letter.pdf");

    store.merge([[ASHA_LID, ASHA]]);
    expect(found("muller")).toEqual(["A", "B"]);
  });

  // Sorting the marks on one letter takes the square of their number: 65,536
  // of them, one message, kept the server busy for seconds.
  test("a text of nothing but accents does not hold up the rest", () => {
    const marks = "\u0301".repeat(32768) + "\u0316".repeat(32768);
    // Two letters that become marks only when the text is taken apart.
    const kana = ["\uff9e", "\uff9f"].map((letter) =>
      ("\u0301".repeat(30) + letter).repeat(8000),
    );
    const start = performance.now();
    const store = storeWith(
      ...[marks, ...kana].map((text, i) =>
        msg(`ZALGO${i}`, 1, { text: `caf\u00e9 a${text}` }),
      ),
    );
    expect(performance.now() - start).toBeLessThan(500);
    expect(store.page({ words: ["cafe"] }, 10).total).toBe(3);
  });

  test("half an emoji costs only itself, not the letter after it", () => {
    const store = storeWith(msg("A", 1, { text: "rent \ud83ddue" }));
    expect(store.find("A")[0]!.text).toBe("rent \ufffddue");
    expect(store.page({ words: ["due"] }, 10).total).toBe(1);
  });

  test("all of a call is saved or none of it", () => {
    const store = open();
    function* interrupted() {
      yield msg("A");
      throw new Error("cut off");
    }
    expect(() => store.add(interrupted())).toThrow("cut off");
    expect(everything(store)).toEqual([]);
    expect(store.add([msg("A")])).toBe(1);
  });

  test("a message without a time does not cost the others", () => {
    const store = open();
    const lost = { ...msg("LOST"), ts: NaN };
    expect(store.add([msg("A", 1), lost, msg("B", 2)])).toBe(2);
    expect(everything(store)).toEqual(["A", "B"]);
  });
});

describe("page", () => {
  test("the newest ones, oldest first, and how many came before", () => {
    const store = storeWith(
      msg("C", 3),
      msg("A", 1),
      msg("D", 4),
      msg("B", 2),
      msg("R", 9, { chat_id: RAVI }),
    );
    const page = store.page({ chats: [ASHA] }, 2);
    expect(page.messages.map(({ id }) => id)).toEqual(["C", "D"]);
    expect(page).toMatchObject({ total: 4, older: 2 });
    expect(store.page({ chats: [ASHA] }, 4)).toMatchObject({
      total: 4,
      older: 0,
    });
  });

  test("the newest of each side, in the order they were saved", () => {
    const store = storeWith(
      ...["A", "B", "C", "D", "E"].map((id, i) => msg(id, i)),
      sent("F", 4),
      msg("G", 4),
      sent("H", 1),
      sent("I", 0),
    );
    const { messages, total, older } = store.page({}, 2, true);
    expect(messages.map(({ id }) => id)).toEqual(["H", "E", "F", "G"]);
    expect([total, older]).toEqual([9, 5]);
    // A side with nothing on it takes nothing from the other.
    const received = store.page({ direction: "in" }, 2, true);
    expect(received.messages.map(({ id }) => id)).toEqual(["E", "G"]);
    expect(open().page({}, 2, true)).toEqual({
      messages: [],
      total: 0,
      older: 0,
    });
  });

  test("never cuts through a second", () => {
    // WhatsApp stamps whole seconds, the plugin its own sends to the
    // millisecond, and the user is shown seconds to page with.
    const store = storeWith(
      msg("A", 1.9),
      msg("B", 2),
      sent("C", 2.25),
      msg("D", 2),
      sent("E", 2.75),
      msg("F", 3),
    );
    const page = store.page({}, 2);
    expect(page.messages.map(({ id }) => id)).toEqual([
      "B",
      "D",
      "C",
      "E",
      "F",
    ]);
    expect(page).toMatchObject({ total: 6, older: 1 });
  });

  test("reading back page by page meets every match exactly once", () => {
    const early = Array.from({ length: 25 }, (_, i) => msg(`early ${i}`, i));
    const burst = Array.from({ length: 40 }, (_, i) => msg(`burst ${i}`, 30));
    const late = Array.from({ length: 25 }, (_, i) => msg(`late ${i}`, 40 + i));
    const all = [...early, ...burst, ...late];
    const store = storeWith(
      ...all,
      ...all.map((m) => ({ ...m, chat_id: RAVI, user_id: RAVI })),
    );
    for (const filter of [{ chats: [ASHA] }, { senders: [ASHA] }])
      for (const limit of [1, 7, 30, 64, 65, 90, 500]) {
        const read: string[] = [];
        let before: number | undefined;
        for (let older = 1; older;) {
          const page = store.page({ ...filter, before }, limit);
          expect(page.total).toBe(all.length - read.length);
          read.unshift(...page.messages.map(({ id }) => id));
          before = page.messages[0]!.ts;
          older = page.older;
        }
        expect(read).toEqual(all.map(({ id }) => id));
      }
  });

  test("nothing found, nothing asked for, and no limit", () => {
    const nothing = { messages: [], total: 0, older: 0 };
    expect(open().page({}, 10)).toEqual(nothing);
    const store = storeWith(msg("A", 1), msg("B", 2));
    expect(store.page({ chats: [RAVI] }, 10)).toEqual(nothing);
    expect(store.page({}, 0)).toEqual({ messages: [], total: 2, older: 2 });
    expect(store.page({}, Infinity).messages).toHaveLength(2);
  });
});

describe("filters", () => {
  test("alone and together", () => {
    const store = storeWith(
      msg("A", 1, { text: "the rent is due" }),
      sent("B", 2, { text: "paid: https://bank.example/r/1" }),
      msg("C", 3, { chat_id: FAMILY, attachment_kind: "image" }),
      msg("D", 4, {
        chat_id: FAMILY,
        user_id: RAVI,
        attachment_kind: "voice",
        text: "(voice) rent a car",
      }),
      msg("E", 5, {
        chat_id: RAVI,
        user_id: RAVI,
        text: "see HTTP://EXAMPLE.COM",
      }),
      msg("F", 6, {
        chat_id: RAVI,
        user_id: RAVI,
        attachment_kind: "video",
        text: "http is no link, nor is example.com",
      }),
    );
    const notGiven: HistoryFilter = {
      chats: undefined,
      exceptChats: undefined,
      words: undefined,
      senders: undefined,
      direction: undefined,
      since: undefined,
      before: undefined,
      kinds: undefined,
      attachment: undefined,
      links: undefined,
    };
    const cases: [HistoryFilter, string][] = [
      [{}, "ABCDEF"],
      [notGiven, "ABCDEF"],
      [{ ...notGiven, chats: [ASHA] }, "AB"],
      [{ chats: [ASHA, RAVI] }, "ABEF"],
      [{ chats: [] }, ""],
      [{ exceptChats: [FAMILY] }, "ABEF"],
      [{ exceptChats: [FAMILY, RAVI] }, "AB"],
      [{ exceptChats: [] }, "ABCDEF"],
      [{ chats: [ASHA, FAMILY], exceptChats: [FAMILY] }, "AB"],
      [{ senders: [ASHA] }, "AC"],
      [{ senders: [ASHA, RAVI] }, "ACDEF"],
      [{ senders: [] }, ""],
      [{ direction: "out" }, "B"],
      [{ direction: "in" }, "ACDEF"],
      [{ since: at(3) }, "CDEF"],
      [{ before: at(3) }, "AB"],
      [{ since: at(2), before: at(4) }, "BC"],
      [{ since: -Infinity, before: Infinity }, "ABCDEF"],
      [{ kinds: ["image"] }, "C"],
      [{ kinds: ["image", "video"] }, "CF"],
      [{ kinds: [] }, ""],
      [{ attachment: true }, "CDF"],
      [{ attachment: false }, "ABE"],
      [{ links: true }, "BE"],
      [{ words: ["rent"] }, "AD"],
      [{ words: [] }, "ABCDEF"],
      [{ words: ["rent"], attachment: false }, "A"],
      [{ links: true, direction: "in" }, "E"],
      [{ kinds: ["voice"], senders: [ASHA] }, ""],
      [
        {
          chats: [ASHA, FAMILY],
          exceptChats: [ASHA],
          words: ["car", "voice"],
          senders: [RAVI],
          direction: "in",
          since: at(1),
          before: at(6),
          kinds: ["voice", "audio"],
          attachment: true,
        },
        "D",
      ],
    ];
    for (const [filter, want] of cases) {
      const { messages, total } = store.page(filter, 100);
      const found = messages.map(({ id }) => id).join("");
      expect([filter, found, total]).toEqual([filter, want, want.length]);
    }
  });

  test("lists of any length", () => {
    const store = storeWith(msg("A", 1), msg("B", 2, { chat_id: FAMILY }));
    const others = Array.from({ length: 40_000 }, (_, i) => `${i}@lid`);
    const found = (filter: HistoryFilter) => store.page(filter, 10).total;
    expect(found({ chats: [...others, ASHA] })).toBe(1);
    expect(found({ exceptChats: [...others, ASHA] })).toBe(1);
    expect(found({ senders: [...others, ASHA] })).toBe(2);
    expect(found({ kinds: others })).toBe(0);
  });
});

describe("words", () => {
  const finds = (words: string[], text: string) =>
    storeWith(msg("A", 1, { text })).page({ words }, 10).total === 1;
  const check = (cases: [string[], string, boolean][]) => {
    for (const [words, text, want] of cases)
      expect([words, text, finds(words, text)]).toEqual([words, text, want]);
  };

  test("any case, any accent, any script, also inside a word", () => {
    check([
      [["RENT"], "for the parents", true],
      [["jose"], "José is here", true],
      [["JOSÉ"], "jose is here", true],
      [["jose\u0301"], "Jos\u00e9", true],
      [["привет"], "ПРИВЕТ, как дела?", true],
      [["елка"], "Ёлка", true],
      [["गाड़ी"], "मेरी गाड़ी खराब है", true],
      [["\u095c"], "गा\u0921\u093cी", true], // one letter, written two ways
      [["你好"], "你好吗", true],
      [["ｐｉｚｚａ"], "Pizza?", true],
    ]);
  });

  test("letters whose small and capital forms do not pair up", () => {
    check([
      [["ΟΔΥΣ"], "Οδυσσέας", true],
      [["STRASSE"], "Straße 5", true],
      [["straße"], "STRAẞE 5", true],
      [["ışık"], "Işık kapandı", true],
    ]);
  });

  test("a mark that makes another word is not an accent", () => {
    check([
      [["की"], "की", true],
      [["की"], "कि", false],
      [["गाड़ी"], "गड़ी", false],
      [["が"], "が", true],
      [["か"], "が", false],
    ]);
  });

  test("%, _ and quotes are ordinary characters", () => {
    check([
      [["100%"], "100% sure", true],
      [["100%"], "100 people", false],
      [["a_b"], "a_b.txt", true],
      [["a_b"], "axb.txt", false],
      [["it's"], "it's late", true],
      [['"ok"'], 'she said "ok"', true],
      [["\\"], "C:\\files", true],
    ]);
  });

  test("all of them, in any order; one with a space in it is a phrase", () => {
    check([
      [["due", "rent"], "The rent is due", true],
      [["rent", "paid"], "The rent is due", false],
      [["rent is"], "The rent is due", true],
      [["is rent"], "The rent is due", false],
      [["rent due"], "The rent is due", false],
    ]);
  });

  test("a phrase is found across a line break or any other gap", () => {
    check([
      [["new flat"], "look at my new\nflat", true],
      [["new flat"], "new \r\n\t flat", true],
      [["new flat"], "new\u00a0\u2028flat", true],
      [["new\n\nflat"], "new flat", true],
      [["new flat"], "newflat", false],
      [["new flat"], "new\nbig flat", false],
    ]);
  });
});

describe("chats", () => {
  const store = () =>
    storeWith(
      msg("A1", 1),
      sent("A2", 2),
      msg("A3", 2), // the same second as the user's own: not after it
      msg("A4", 3),
      msg("A5", 4),
      msg("F1", 5, { chat_id: FAMILY }),
      msg("F2", 6, { chat_id: FAMILY, user_id: RAVI }),
      msg("R1", 0, { chat_id: RAVI, user_id: RAVI }),
      sent("R2", 9, { chat_id: RAVI }),
    );
  const row = (
    chat_id: string,
    messages: number,
    oldest: number,
    newest: number,
    fresh: number,
  ) => ({
    chat_id,
    messages,
    oldest: at(oldest),
    newest: at(newest),
    fresh,
  });

  test("newest first; fresh is what came in since the user last wrote there", () => {
    expect(store().chats()).toEqual([
      row(RAVI, 2, 0, 9, 0),
      row(FAMILY, 2, 5, 6, 2),
      row(ASHA, 5, 1, 4, 2),
    ]);
    expect(open().chats()).toEqual([]);
  });

  test("and nothing up to freshSince is fresh", () => {
    const fresh = store().chats({}, at(3));
    expect(fresh.map((chat) => chat.fresh)).toEqual([0, 2, 1]);
  });

  test("a filter narrows what is counted", () => {
    expect(store().chats({ since: at(3), before: at(6) })).toEqual([
      row(FAMILY, 1, 5, 5, 1),
      row(ASHA, 2, 3, 4, 2),
    ]);
    expect(store().chats({ chats: [ASHA], words: ["a4"] })).toEqual([
      row(ASHA, 1, 3, 3, 1),
    ]);
    expect(store().chats({ chats: [] })).toEqual([]);
  });

  test("but not what the user has answered", () => {
    // R1 was answered by R2 and A1 by A2, both outside these filters.
    expect(store().chats({ before: at(2) })).toEqual([
      row(ASHA, 1, 1, 1, 0),
      row(RAVI, 1, 0, 0, 0),
    ]);
    expect(store().chats({ chats: [RAVI], direction: "in" })).toEqual([
      row(RAVI, 1, 0, 0, 0),
    ]);
  });

  test("chatIds has every chat once", () => {
    expect(store().chatIds().sort()).toEqual([FAMILY, ASHA, RAVI].sort());
    expect(open().chatIds()).toEqual([]);
  });

  test("people has everyone who wrote, under every name they went by", () => {
    const people = storeWith(
      msg("A", 1),
      msg("B", 2, { chat_id: FAMILY }),
      msg("C", 3, { user: "Asha Rao" }),
      msg("D", 4, { chat_id: RAVI, user: "Ravi", user_id: RAVI }),
      sent("E", 5),
    ).people();
    expect(people.map((p) => `${p.user} ${p.user_id}`).sort()).toEqual([
      `Asha ${ASHA}`,
      `Asha Rao ${ASHA}`,
      "Owner Name self",
      `Ravi ${RAVI}`,
    ]);
    expect(open().people()).toEqual([]);
  });
});

describe("one message", () => {
  test("find has every message with that id, oldest first", () => {
    const late = msg("SAME", 9);
    const early = msg("SAME", 2, { chat_id: RAVI, user_id: RAVI });
    const store = storeWith(late, early, msg("OTHER", 5));
    expect(store.find("SAME")).toStrictEqual([early, late]);
    expect(store.find("NONE")).toEqual([]);
  });

  test("oldest is the first of its chat", () => {
    const first = msg("A", 2, { media: file(1) });
    const store = storeWith(
      msg("B", 3),
      first,
      msg("C", 2),
      msg("R", 1, { chat_id: RAVI }),
    );
    expect(store.oldest(ASHA)).toStrictEqual(first);
    expect(store.oldest(FAMILY)).toBeUndefined();
  });

  test("setMedia reaches the message it was given and no other", () => {
    const ashas = msg("SAME", 1, { chat_id: FAMILY, media: file(1) });
    const ravis = msg("SAME", 2, { chat_id: FAMILY, user_id: RAVI });
    const mine = sent("SAME", 3, { chat_id: FAMILY });
    const store = storeWith(ashas, ravis, mine);
    const files = () => store.find("SAME").map(({ media }) => media);

    store.setMedia(ravis, file(2));
    expect(files()).toEqual([file(1), file(2), undefined]);
    store.setMedia({ ...mine, user_id: OWNER }, file(3));
    store.setMedia(ashas, file(4));
    expect(files()).toEqual([file(4), file(2), file(3)]);
    store.setMedia(msg("SAME", 1), file(5)); // of another chat: not on record
    expect(files()).toEqual([file(4), file(2), file(3)]);
  });
});

describe("merge", () => {
  const BEN_LID = "100000000000002@lid";

  test("the @lid becomes the phone, as chat and as sender", () => {
    const direct = msg("A", 1, { chat_id: ASHA_LID, user_id: ASHA_LID });
    const answer = sent("B", 2, { chat_id: ASHA_LID, wire_chat: ASHA_LID });
    const inGroup = msg("C", 3, { chat_id: FAMILY, user_id: ASHA_LID });
    const known = msg("D", 4);
    const other = msg("E", 5, { chat_id: BEN_LID, user_id: BEN_LID });
    const store = storeWith(direct, answer, inGroup, known, other);
    store.merge(new Map([[ASHA_LID, ASHA]]));
    expect(store.page({}, 10).messages).toStrictEqual([
      { ...direct, chat_id: ASHA, user_id: ASHA },
      { ...answer, chat_id: ASHA },
      { ...inGroup, user_id: ASHA },
      known,
      other,
    ]);
    expect(store.page({ senders: [ASHA] }, 10).total).toBe(3);
    expect(store.chatIds()).not.toContain(ASHA_LID);
  });

  test("a message on both sides becomes one: the first text, the first file", () => {
    const live = msg("VOICE", 1, {
      chat_id: ASHA_LID,
      user_id: ASHA_LID,
      text: "(voice) call me back",
      media: file(1),
    });
    const synced = msg("VOICE", 1, {
      text: "(voice)",
      attachment_kind: "voice",
      wire_chat: ASHA_LID,
      media: file(2),
    });
    const own = sent("SENT", 2, { chat_id: ASHA_LID, by: "owner" });
    const ownSynced = sent("SENT", 2, { user_id: OWNER, media: file(3) });
    const onlyThere = msg("LID", 3, { chat_id: ASHA_LID, user_id: ASHA_LID });
    const onlyHere = msg("PHONE", 4);

    const lidFirst = storeWith(live, own, onlyThere, synced, ownSynced);
    lidFirst.add([onlyHere]);
    lidFirst.merge([[ASHA_LID, ASHA]]);
    expect(lidFirst.page({}, 10)).toStrictEqual({
      messages: [
        { ...synced, text: live.text, media: live.media },
        { ...own, chat_id: ASHA, media: file(3) },
        { ...onlyThere, chat_id: ASHA, user_id: ASHA },
        onlyHere,
      ],
      total: 4,
      older: 0,
    });

    const phoneFirst = storeWith(synced, ownSynced, onlyHere, live, own);
    phoneFirst.merge([[ASHA_LID, ASHA]]);
    expect(phoneFirst.page({}, 10).messages).toStrictEqual([
      synced,
      ownSynced,
      onlyHere,
    ]);
  });

  test("so does a group message on record under both names of its sender", () => {
    const byLid = msg("G", 1, { chat_id: FAMILY, user_id: ASHA_LID });
    const byPhone = msg("G", 1, { chat_id: FAMILY, text: "said again" });
    const ravis = msg("G", 2, { chat_id: FAMILY, user_id: RAVI });
    const store = storeWith(byLid, byPhone, ravis);
    store.merge([[ASHA_LID, ASHA]]);
    expect(store.find("G")).toStrictEqual([{ ...byLid, user_id: ASHA }, ravis]);
  });

  test("three times on record is still one message", () => {
    const store = storeWith(
      msg("A", 1, { user_id: ASHA_LID, media: file(1) }),
      msg("A", 1, { chat_id: ASHA_LID, attachment_kind: "image" }),
      msg("A", 1, { chat_id: ASHA_LID, user_id: ASHA_LID, media: file(3) }),
    );
    store.merge([[ASHA_LID, ASHA]]);
    expect(store.page({}, 10).messages).toStrictEqual([
      msg("A", 1, { attachment_kind: "image", media: file(1) }),
    ]);
  });

  test("the chat's name moves along, and one the phone has stays", () => {
    const store = open();
    store.nameChats([
      [ASHA_LID, "Asha"],
      [BEN_LID, "~ben"],
      [RAVI, "Ravi"],
    ]);
    store.merge([
      [ASHA_LID, ASHA],
      [BEN_LID, RAVI],
    ]);
    expect(store.chatNames()).toEqual(
      new Map([
        [ASHA, "Asha"],
        [RAVI, "Ravi"],
      ]),
    );
  });

  test("a pair of the same jid twice loses nothing", () => {
    const store = storeWith(msg("A", 1));
    store.nameChats([[ASHA, "Asha"]]);
    store.merge([[ASHA, ASHA]]);
    expect(everything(store)).toEqual(["A"]);
    expect(store.chatNames().get(ASHA)).toBe("Asha");
  });

  test("half a pair does not throw people together", () => {
    const saved = [
      msg("A", 1, { chat_id: ASHA_LID }),
      msg("B", 2, { chat_id: BEN_LID }),
      msg("C", 3, { chat_id: FAMILY, user_id: "" }),
    ];
    const store = storeWith(...saved);
    store.merge([
      [ASHA_LID, ""],
      [BEN_LID, ""],
      ["", ASHA],
    ]);
    expect(store.page({}, 10).messages).toStrictEqual(saved);
  });

  test("all pairs or none", () => {
    const store = storeWith(msg("A", 1, { chat_id: ASHA_LID }));
    function* interrupted(): Generator<[string, string]> {
      yield [ASHA_LID, ASHA];
      throw new Error("cut off");
    }
    expect(() => store.merge(interrupted())).toThrow("cut off");
    expect(store.chatIds()).toEqual([ASHA_LID]);
  });

  test("thousands of pairs that match nothing are quick", () => {
    const store = open();
    store.add(
      Array.from({ length: 30_000 }, (_, i) =>
        msg(`M${i}`, i, { chat_id: `8869${i % 300}@s.whatsapp.net` }),
      ),
    );
    const pairs = Array.from({ length: 5_000 }, (_, i): [string, string] => [
      `${i}@lid`,
      `8860${i}@s.whatsapp.net`,
    ]);
    const start = performance.now();
    store.merge(pairs);
    // About 10 ms. Reading every message for every pair takes many seconds.
    expect(performance.now() - start).toBeLessThan(2_000);
    expect(store.summary().messages).toBe(30_000);
  });
});

describe("names, totals and age", () => {
  test("a chat goes by the last name it was given", () => {
    const store = open();
    expect(store.chatNames()).toEqual(new Map());
    store.nameChats([
      [ASHA, "Asha"],
      [FAMILY, "Family"],
    ]);
    store.nameChats(new Map([[FAMILY, "Family 2024"]]));
    expect(store.chatNames()).toEqual(
      new Map([
        [ASHA, "Asha"],
        [FAMILY, "Family 2024"],
      ]),
    );
  });

  test("summary", () => {
    expect(open().summary()).toStrictEqual({ messages: 0, chats: 0, media: 0 });
    const store = storeWith(
      msg("B", 5, { attachment_kind: "image" }), // no file to open
      msg("A", 1, { attachment_kind: "image", media: file(1) }),
      msg("C", 9, { chat_id: RAVI }),
    );
    expect(store.summary()).toStrictEqual({
      messages: 3,
      chats: 2,
      media: 1,
      oldest: at(1),
      newest: at(9),
    });
    expect(store.summary([ASHA])).toStrictEqual({
      messages: 1,
      chats: 1,
      media: 0,
      oldest: at(9),
      newest: at(9),
    });
  });

  test("prune deletes what is older and says how much that was", () => {
    const store = storeWith(msg("A", 1), msg("B", 2), msg("C", 3), msg("D", 4));
    expect(store.prune(at(1))).toBe(0);
    expect(store.prune(at(3))).toBe(2);
    expect(everything(store)).toEqual(["C", "D"]);
    expect(store.add([msg("A", 1)])).toBe(1);
  });

  test("prune forgets the name of a chat that has nothing left", () => {
    const store = storeWith(msg("A", 1), msg("B", 5, { chat_id: RAVI }));
    store.nameChats([
      [ASHA, "Asha"],
      [RAVI, "Ravi"],
    ]);
    store.prune(at(3));
    expect(store.chatNames()).toEqual(new Map([[RAVI, "Ravi"]]));
  });
});

describe("the file", () => {
  test("only the user can read it and its journal, from the first byte", () => {
    const umask = process.umask(0);
    try {
      const path = newPath();
      const store = open(path);
      expect(mode(path)).toBe(0o600);
      function* whileWriting() {
        yield msg("A");
        expect(mode(`${path}-journal`)).toBe(0o600);
        yield msg("B");
      }
      expect(store.add(whileWriting())).toBe(2);
      expect(mode(path)).toBe(0o600);
    } finally {
      process.umask(umask);
    }
  });

  test("one that others can read is closed to them", () => {
    const path = newPath();
    open(path).close();
    chmodSync(path, 0o644);
    open(path);
    expect(mode(path)).toBe(0o600);
  });

  test("keeps everything when it is closed and opened again", () => {
    const path = newPath();
    const saved = msg("A", 1, { text: "José", media: file(1, 2) });
    const store = open(path);
    store.add([saved]);
    store.nameChats([[ASHA, "Asha"]]);
    store.close();
    const again = open(path);
    expect(again.page({ words: ["jose"] }, 10).messages).toStrictEqual([saved]);
    expect(again.chatNames().get(ASHA)).toBe("Asha");
    expect(again.add([saved])).toBe(0);
  });

  test("is one file, with nothing beside it", () => {
    const path = newPath();
    expect(open(path).add([msg("A")])).toBe(1);
    expect(readdirSync(dirname(path))).toEqual(["history.db"]);
  });

  test("also after another program gave it a write-ahead log", () => {
    const path = newPath();
    open(path).close();
    const other = new Database(path);
    other.run("PRAGMA journal_mode = WAL");
    other.close();
    expect(open(path).add([msg("A")])).toBe(1);
    expect(existsSync(`${path}-wal`)).toBe(false);
  });

  test("one from a newer version is refused and left as it was", () => {
    const path = newPath();
    const store = open(path);
    store.add([msg("A")]);
    store.close();
    const newer = new Database(path);
    const { user_version } = newer.query("PRAGMA user_version").get() as {
      user_version: number;
    };
    newer.run(`PRAGMA user_version = ${user_version + 1}`);
    newer.close();
    const bytes = readFileSync(path);
    expect(() => new HistoryStore(path)).toThrow(/newer version/);
    expect(readFileSync(path).equals(bytes)).toBe(true);
    expect(readdirSync(dirname(path))).toEqual(["history.db"]);
  });

  test("a deleted message is gone from it, not only from view", () => {
    const path = newPath();
    const store = open(path);
    const old = Array.from({ length: 300 }, (_, i) =>
      msg(`OLD${i}`, i, { text: `old secret ${i}` }),
    );
    const inFile = (text: string) =>
      readFileSync(path, "latin1").toLowerCase().includes(text);
    store.add([...old, msg("NEW", 999, { text: "a new one" })]);
    expect(inFile("old secret")).toBe(true);
    expect(store.prune(at(900))).toBe(300);
    expect(inFile("old secret")).toBe(false);
    expect(inFile("a new one")).toBe(true);
  });

  test("is not written to when there is nothing new", () => {
    const path = newPath();
    const saved = [
      msg("A", 1, { attachment_kind: "image", media: file(1) }),
      sent("B", 2),
    ];
    const store = open(path);
    store.add(saved);
    store.nameChats([[ASHA, "Asha"]]);
    const bytes = readFileSync(path);
    store.add(saved);
    store.nameChats([[ASHA, "Asha"]]);
    store.merge([[ASHA_LID, ASHA]]);
    expect(readFileSync(path).equals(bytes)).toBe(true);
    store.add([msg("C", 3)]);
    expect(readFileSync(path).equals(bytes)).toBe(false);
  });

  test("waits while another program is writing to it", async () => {
    const path = newPath();
    const store = open(path);
    store.add([msg("A", 1, { chat_id: ASHA_LID })]);
    const writes: (() => void)[] = [
      () => store.add([msg("B", 2)]),
      () => store.merge([[ASHA_LID, ASHA]]),
    ];
    for (const write of writes) {
      const other = Bun.spawn(
        [
          process.execPath,
          "-e",
          `import { Database } from "bun:sqlite";
           const db = new Database(${JSON.stringify(path)});
           db.run("BEGIN IMMEDIATE");
           console.log("writing");
           await Bun.sleep(200);
           db.run("COMMIT");`,
        ],
        { stdout: "pipe" },
      );
      await other.stdout.getReader().read();
      write();
      expect(await other.exited).toBe(0);
    }
    expect(store.page({ chats: [ASHA] }, 10).total).toBe(2);
  });
});
