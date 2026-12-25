import { describe, expect, test } from "bun:test";
import { proto } from "@whiskeysockets/baileys";
import {
  formatChatList,
  indentLines,
  localTime,
  messageText,
  namesChat,
  nameToGive,
  olderPage,
  withoutRepeats,
} from "./read-all";

describe("times", () => {
  test("are shown on the user's own clock, and stay exact times", () => {
    const at = "2026-12-25T20:24:52.000Z";
    expect(localTime(at, 330)).toBe("2026-12-26T01:54:52+05:30");
    expect(localTime(at, -210)).toBe("2026-12-25T16:54:52-03:30");
    expect(localTime(at, 0)).toBe("2026-12-25T20:24:52+00:00");
    expect(Date.parse(localTime(at))).toBe(Date.parse(at));
  });

  test("a stored time that is not one is shown as it is", () => {
    expect(localTime("yesterday")).toBe("yesterday");
  });
});

describe("indentLines", () => {
  test("every kind of line break is pushed off the margin", () => {
    expect(indentLines("a\nb\r\nc\rd\u2028e\u2029f\u0085g")).toBe(
      ["a", "b", "c", "d", "e", "f", "g"].join("\n    "),
    );
  });

  test("one line is left alone", () => {
    expect(indentLines("see you at 8 [maybe]")).toBe("see you at 8 [maybe]");
  });
});

describe("formatChatList", () => {
  const line = (ts: string, direction: "in" | "out" = "in") => ({
    ts: `2026-12-25T${ts}:00.000Z`,
    direction,
  });
  const asha = {
    chatId: "919800001234@s.whatsapp.net",
    name: "Asha",
    // Stored out of order, as a history import does.
    entries: [
      line("09:30"),
      line("08:00"),
      line("09:00", "out"),
      line("08:30"),
    ],
  };
  const family = {
    chatId: "120363000000000001@g.us",
    name: "Family",
    entries: [line("10:00"), line("07:00")],
  };
  const done = {
    chatId: "919800005678@s.whatsapp.net",
    name: "Ravi",
    entries: [line("06:00"), line("06:30", "out")],
  };

  test("newest chat first, counting what came in since the user last wrote", () => {
    const rows = formatChatList([asha, done, family], 20, 7).split("\n");
    expect(rows[0]).toContain("3 chats with messages in the last 7 days");
    expect(rows.slice(1)).toEqual([
      `Family [group] 120363000000000001@g.us — 2 new, last ${localTime("2026-12-25T10:00:00.000Z")}`,
      `Asha [DM] •••••1234 — 1 new, last ${localTime("2026-12-25T09:30:00.000Z")}`,
      `Ravi [DM] •••••5678 — 0 new, last ${localTime("2026-12-25T06:30:00.000Z")}`,
    ]);
  });

  test("what the limit leaves out is counted, never silently dropped", () => {
    const text = formatChatList([asha, done, family], 1, 7);
    expect(text).toContain("Family");
    expect(text).not.toContain("Asha");
    expect(text).toContain("2 more");
  });

  test("nothing on record says so", () => {
    expect(formatChatList([], 20, 7)).toBe(
      "No messages on record in the last 7 days.",
    );
  });
});

describe("olderPage", () => {
  const at = (seconds: number, n: string) => ({
    ts: new Date(1_800_000_000_000 + seconds * 1000).toISOString(),
    n,
  });
  const names = (lines: { n: string }[]) =>
    lines.map((line) => line.n).join("");
  const chat = [at(3, "d"), at(1, "b"), at(0, "a"), at(2, "c")];

  test("the newest lines before the cursor, oldest first", () => {
    expect(names(olderPage(chat, 2, at(3, "").ts))).toBe("bc");
  });

  test("lines sent in the same second stay on one page, or paging would skip them", () => {
    const burst = [at(0, "a"), at(5, "b"), at(5, "c"), at(5, "d"), at(9, "e")];
    const page = olderPage(burst, 2, at(10, "").ts);
    expect(names(page)).toBe("bcde");
    expect(names(olderPage(burst, 2, page[0]!.ts))).toBe("a");
  });

  test("nothing older is an empty page", () => {
    expect(olderPage(chat, 5, at(0, "").ts)).toEqual([]);
  });
});

describe("messageText", () => {
  const poll = {
    name: "Lunch?",
    options: [{ optionName: "Pizza" }, { optionName: "Dosa" }],
  };
  const vcard = (name: string, ...tel: string[]) =>
    ["BEGIN:VCARD", "VERSION:3.0", `FN:${name}`, ...tel, "END:VCARD"].join(
      "\n",
    );
  const plumber = {
    displayName: "Plumber",
    vcard: vcard(
      "Plumber",
      "item1.TEL;waid=919800001234:+91 98000 01234",
      "TEL;type=HOME:011 2345",
    ),
  };

  test.each<[string, Record<string, unknown>, string]>([
    ["plain text", { conversation: "hi" }, "hi"],
    ["a caption", { imageMessage: { caption: "the beach" } }, "the beach"],
    [
      "a disappearing message",
      {
        ephemeralMessage: {
          message: { extendedTextMessage: { text: "psst" } },
        },
      },
      "psst",
    ],
    ["a poll", { pollCreationMessageV3: poll }, "(poll) Lunch? [Pizza / Dosa]"],
    [
      "a poll one level down",
      { pollCreationMessageV4: { message: { pollCreationMessage: poll } } },
      "(poll) Lunch? [Pizza / Dosa]",
    ],
    [
      "a place",
      {
        locationMessage: {
          degreesLatitude: 28.6129,
          degreesLongitude: 77.2295,
          name: "India Gate",
          address: "New Delhi",
        },
      },
      "(location) India Gate, New Delhi [28.6129, 77.2295]",
    ],
    [
      "a live location",
      {
        liveLocationMessage: {
          degreesLatitude: 1,
          degreesLongitude: 2,
          caption: "on my way",
        },
      },
      "(live location) on my way [1, 2]",
    ],
    [
      "a contact card, with its numbers",
      { contactMessage: plumber },
      "(contact) Plumber: +91 98000 01234, 011 2345",
    ],
    [
      "several contact cards",
      {
        contactsArrayMessage: {
          contacts: [plumber, { displayName: "Ravi", vcard: vcard("Ravi") }],
        },
      },
      "(contact) Plumber: +91 98000 01234, 011 2345; Ravi",
    ],
    [
      "an event",
      {
        eventMessage: {
          name: "Diwali party",
          startTime: 1_800_000_000,
          location: { name: "Home" },
          description: "bring sweets",
        },
      },
      `(event) Diwali party, ${localTime("2027-01-15T08:00:00.000Z")}, at Home: bring sweets`,
    ],
    [
      "a cancelled event",
      { eventMessage: { name: "Picnic", isCanceled: true } },
      "(cancelled event) Picnic",
    ],
    [
      "a group invite",
      { groupInviteMessage: { groupName: "Goa trip", caption: "join us" } },
      "(group invite) Goa trip: join us",
    ],
    [
      "a bank's template message",
      {
        templateMessage: {
          hydratedTemplate: {
            imageMessage: {},
            hydratedTitleText: "Your bank",
            hydratedContentText: "Rs 500 was debited",
          },
        },
      },
      "Your bank\nRs 500 was debited",
    ],
    [
      "a shop's button message",
      {
        buttonsMessage: {
          contentText: "Out for delivery",
          buttons: [
            { buttonText: { displayText: "Track" } },
            { buttonText: { displayText: "Help" } },
          ],
        },
      },
      "Out for delivery [Track / Help]",
    ],
    [
      "an interactive message",
      {
        interactiveMessage: {
          header: { title: "Order 12" },
          body: { text: "Shipped today" },
        },
      },
      "Order 12\nShipped today",
    ],
    [
      "a carousel",
      {
        interactiveMessage: {
          body: { text: "New in" },
          carouselMessage: {
            cards: [{ body: { text: "Shoes" } }, { body: { text: "Bags" } }],
          },
        },
      },
      "New in\nShoes\nBags",
    ],
    [
      "a list to choose from",
      {
        listMessage: {
          title: "Slots",
          description: "Pick one",
          sections: [{ rows: [{ title: "9 am" }, { title: "10 am" }] }],
        },
      },
      "Slots\nPick one [9 am / 10 am]",
    ],
    [
      "a tapped button",
      { buttonsResponseMessage: { selectedDisplayText: "Yes" } },
      "Yes",
    ],
    ["a chosen row", { listResponseMessage: { title: "9 am" } }, "9 am"],
    [
      "an animated sticker",
      { lottieStickerMessage: { message: { stickerMessage: {} } } },
      "(sticker)",
    ],
    ["a round video note", { ptvMessage: {} }, "(video note)"],
    ["a photo with no words", { imageMessage: {} }, "(image)"],
    [
      "an edit",
      {
        editedMessage: {
          message: {
            protocolMessage: {
              type: 14,
              editedMessage: { conversation: "at 8, not 7" },
            },
          },
        },
      },
      "(edited) at 8, not 7",
    ],
    [
      "something only the phone can open",
      { placeholderMessage: { type: 0 } },
      "(can only be opened on the phone)",
    ],
    [
      "a type nobody has taught it yet",
      { messageContextInfo: {}, productMessage: {} },
      "(unsupported message: productMessage)",
    ],
  ])("%s", (_name, content, text) => {
    expect(messageText(content as any)).toBe(text);
  });

  test.each<[string, Record<string, unknown> | undefined]>([
    ["no content at all", undefined],
    ["a reaction", { reactionMessage: { text: "👍" } }],
    ["a poll vote", { pollUpdateMessage: {} }],
    ["an encryption key", { senderKeyDistributionMessage: {} }],
    ["a deletion", { protocolMessage: { type: 0 } }],
    ["a pin", { pinInChatMessage: {} }],
    // The photos of an album follow as messages of their own.
    ["an album's header", { albumMessage: { expectedImageCount: 3 } }],
  ])("nothing to read in %s", (_name, content) => {
    expect(messageText(content as any)).toBe("");
  });

  test("the same after a trip through WhatsApp's own encoding", () => {
    const sent = (content: proto.IMessage) =>
      messageText(proto.Message.decode(proto.Message.encode(content).finish()));
    expect(sent({ messageContextInfo: {}, pollCreationMessageV3: poll })).toBe(
      "(poll) Lunch? [Pizza / Dosa]",
    );
    // Its time comes back as a 64-bit object there, not as a number.
    expect(sent({ eventMessage: { name: "Picnic", startTime: 1.8e9 } })).toBe(
      `(event) Picnic, ${localTime("2027-01-15T08:00:00.000Z")}`,
    );
    expect(
      sent({ ephemeralMessage: { message: { conversation: "psst" } } }),
    ).toBe("psst");
    expect(sent({ reactionMessage: { text: "👍" } })).toBe("");
    expect(sent({})).toBe("");
  });

  test("a message wrapped in itself does not hang the server", () => {
    const loop: any = {};
    loop.ephemeralMessage = { message: loop };
    expect(messageText(loop)).toBe("");
  });
});

describe("the name a send gives", () => {
  const chat = (chatId: string, name: string) => ({ chatId, name });
  const mum = chat("886922222222@s.whatsapp.net", "Mum");
  const stranger = chat("886944444444@s.whatsapp.net", "~Mum");
  const ravi = chat("886933333333@s.whatsapp.net", "~Ravi");

  test("is the name as shown, the ~ of a self-chosen one included", () => {
    expect(namesChat(" mum ", mum, [mum, ravi])).toBe(true);
    expect(namesChat("~ravi", ravi, [mum, ravi])).toBe(true);
    expect(namesChat("Ravi", ravi, [mum, ravi])).toBe(false);
    expect(namesChat("Mum", ravi, [mum, ravi])).toBe(false);
    expect(namesChat("", ravi, [mum, ravi])).toBe(false);
  });

  test("is the whole row once a second chat goes by that name", () => {
    const all = [mum, stranger, ravi];
    expect(nameToGive(mum, all)).toBe("Mum [DM] •••••2222");
    expect(nameToGive(stranger, all)).toBe("~Mum [DM] •••••4444");
    expect(namesChat("Mum", mum, all)).toBe(false);
    expect(namesChat("~Mum", stranger, all)).toBe(false);
    expect(namesChat("Mum [DM] •••••2222", mum, all)).toBe(true);
    expect(namesChat("Mum [DM] •••••2222", stranger, all)).toBe(false);
  });
});

describe("withoutRepeats", () => {
  const phone = (jid: string) => jid.replace("@lid", "@s.whatsapp.net");
  const line = (user_id: string, text: string, replied: boolean) => ({
    id: "A",
    user_id,
    text,
    replied,
  });

  test("keeps the later copy of one message", () => {
    const live = line("1@s.whatsapp.net", "hi", false);
    expect(withoutRepeats([line("1@lid", "hi", true), live], phone)).toEqual([
      live,
    ]);
  });

  test("a second message under an old id never hides the first", () => {
    const lines = [
      line("1@lid", "I owe you 500", true),
      line("1@lid", "I owe you 50", true),
      line("2@lid", "I owe you 500", true),
    ];
    expect(withoutRepeats(lines, phone)).toEqual(lines);
  });
});

test("a time no calendar has does not break anything", () => {
  const latest = new Date(8.64e15).toISOString(); // the last one JavaScript has
  expect(localTime(latest, 330)).toBe(latest);
  for (const startTime of [9e15, 8.64e12, -1, Number.NaN])
    expect(
      messageText({ eventMessage: { name: "Picnic", startTime } }),
    ).toContain("(event) Picnic");
});
