import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { OlderMessages, type Anchor, type OlderAnswer } from "./older-messages";

const ASHA = "886911111111@s.whatsapp.net";
const ASHA_LID = "100000000000001@lid";
const RAVI = "886922222222@s.whatsapp.net";
const LIMITS = { answerMs: 30_000, totalMs: 120_000 };

/** The n-th message back in a chat, one a minute. */
const back = (n: number, chat = ASHA): Anchor => ({
  chat,
  id: `MSG${n}`,
  fromMe: n % 20 === 0,
  ts: Date.UTC(2024, 2, 5, 18, 30) - n * 60_000,
});

/** A full page of new messages that ends at the n-th message back. */
const page = (n: number, more: Partial<OlderAnswer> = {}) => ({
  oldest: back(n),
  saved: 50,
  ...more,
});

const answer = (more: Partial<OlderAnswer>): OlderAnswer => ({
  session: "REQ1",
  chats: [ASHA],
  saved: 0,
  end: false,
  ...more,
});

const never = () => false;

/** A phone that gives its n-th page to the n-th request, `takes` ms later, and
 *  is off after the last one. */
function phone(
  pages: Partial<OlderAnswer>[],
  {
    takes = 0,
    ...limits
  }: {
    takes?: number;
    answerMs?: number;
    totalMs?: number;
    now?: () => number;
  } = {},
  asked: [count: number, anchor: Anchor][] = [],
) {
  const older: OlderMessages = new OlderMessages({
    ...LIMITS,
    ...limits,
    ask: async (count, anchor) => {
      const nth = asked.push([count, anchor]);
      const session = `REQ${nth}`;
      const next = pages[nth - 1];
      if (next)
        setTimeout(
          () =>
            older.answered(answer({ session, chats: [anchor.chat], ...next })),
          takes,
        );
      return session;
    },
  });
  return { older, asked };
}

describe("asking page after page", () => {
  test("each request starts from the oldest message so far", async () => {
    const { older, asked } = phone([
      page(50),
      // The session decides, whatever the phone calls the chat.
      page(100, { saved: 48, chats: [ASHA_LID] }),
      page(150),
      page(200),
    ]);
    expect(await older.fetch(back(0), ({ saved }) => saved >= 120)).toEqual({
      saved: 148,
      why: "enough",
    });
    expect(asked).toEqual([
      [50, back(0)],
      [50, back(50)],
      [50, back(100)],
    ]);
  });

  test("enough can be a date: it sees how far back the pages go", async () => {
    const { older, asked } = phone([page(50), page(100), page(150)]);
    const since = back(80).ts;
    expect(
      await older.fetch(back(0), ({ oldest }) => oldest.ts <= since),
    ).toEqual({ saved: 100, why: "enough" });
    expect(asked).toHaveLength(2);
  });

  test("nothing is asked when there is enough already", async () => {
    const { older, asked } = phone([page(50)]);
    const seen: unknown[] = [];
    expect(await older.fetch(back(0), (state) => seen.push(state) > 0)).toEqual(
      { saved: 0, why: "enough" },
    );
    expect(seen).toEqual([{ saved: 0, oldest: back(0) }]);
    expect(asked).toEqual([]);
  });

  test("a page of nothing readable goes on from its oldest message", async () => {
    const { older, asked } = phone([
      page(50, { saved: 0 }),
      page(100, { saved: 0 }),
      page(130, { saved: 30, end: true }),
    ]);
    expect(await older.fetch(back(0), never)).toEqual({
      saved: 30,
      why: "start",
    });
    expect(asked.map(([, anchor]) => anchor)).toEqual([
      back(0),
      back(50),
      back(100),
    ]);
  });
});

describe("the start of the chat", () => {
  for (const [what, last, saved] of [
    ["an empty answer", { chats: [] }, 50],
    ["an answer with only the message asked from", page(50, { saved: 0 }), 50],
    ["an answer with nothing older", page(10, { saved: 0 }), 50],
    ["the phone saying so", page(70, { saved: 20, end: true }), 70],
  ] as const)
    test(`is ${what}`, async () => {
      const { older, asked } = phone([page(50), { ...last } as {}, page(200)]);
      expect(await older.fetch(back(0), never)).toEqual({
        saved,
        why: "start",
      });
      expect(asked).toHaveLength(2);
    });

  // The caller tells the user "there is more" after "enough".
  test("is said even when there is enough by then", async () => {
    const { older } = phone([page(50, { end: true })]);
    expect(await older.fetch(back(0), ({ saved }) => saved >= 50)).toEqual({
      saved: 50,
      why: "start",
    });
  });

  // WhatsApp stamps whole seconds, and forwards arrive in bursts.
  const sameSecond = (id: string): Anchor => ({ ...back(0), id });

  test("is not a page from the very second it was asked from", async () => {
    const { older } = phone([
      { oldest: sameSecond("B"), saved: 50 },
      page(20, { saved: 20, end: true }),
    ]);
    expect(await older.fetch(sameSecond("A"), never)).toEqual({
      saved: 70,
      why: "start",
    });
  });

  // The sender's app picks the id, so an older message can have the same one.
  test("is not an older message whose id came by before", async () => {
    const { older, asked } = phone([
      page(50),
      { oldest: { ...back(100), id: back(0).id }, saved: 50 },
      page(130, { saved: 30, end: true }),
    ]);
    expect(await older.fetch(back(0), never)).toEqual({
      saved: 130,
      why: "start",
    });
    expect(asked).toHaveLength(3);
  });

  test("ends a phone that sends the same messages round and round", async () => {
    const round = ["B", "C", "A", "B", "C", "A"];
    const { older, asked } = phone(
      round.map((id) => ({ oldest: sameSecond(id) })),
    );
    expect(await older.fetch(sameSecond("A"), never)).toEqual({
      saved: 0,
      why: "start",
    });
    expect(asked.map(([, { id }]) => id)).toEqual(["A", "B", "C"]);
  });
});

describe("a phone that takes its time", () => {
  beforeEach(() => void jest.useFakeTimers());
  afterEach(() => void jest.useRealTimers());

  /** Lets time go by a second at a time, so that whatever waits on a promise
   *  gets its turn in between. */
  async function pass(seconds: number) {
    const settle = async () => {
      for (let i = 0; i < 50; i++) await null;
    };
    await settle();
    for (let s = 0; s < seconds; s++) {
      jest.advanceTimersByTime(1000);
      await settle();
    }
  }
  const now = (result: Promise<unknown>) =>
    Promise.race([result, "still waiting"]);

  test("gets the time for one answer, and is silent after that", async () => {
    const { older } = phone([]);
    const result = older.fetch(back(0), never);
    await pass(29);
    expect(await now(result)).toBe("still waiting");
    await pass(1);
    expect(await now(result)).toEqual({ saved: 0, why: "silent" });
  });

  test("gets it again for every page, and what came before is kept", async () => {
    const { older } = phone([page(50), page(100)], { takes: 20_000 });
    const result = older.fetch(back(0), never);
    await pass(69);
    expect(await now(result)).toBe("still waiting");
    await pass(1);
    expect(await now(result)).toEqual({ saved: 100, why: "silent" });
  });

  test("does not hold a fetch up past its time", async () => {
    const { older } = phone([page(50), page(100)], {
      takes: 20_000,
      totalMs: 35_000,
    });
    const result = older.fetch(back(0), never);
    await pass(34);
    expect(await now(result)).toBe("still waiting");
    await pass(1);
    expect(await now(result)).toEqual({ saved: 50, why: "time" });
  });

  // "time" tells the user there is more, which nobody knows here.
  test("is silent, not out of time, when it was never heard", async () => {
    const { older } = phone([], { totalMs: 10_000 });
    const result = older.fetch(back(0), never);
    await pass(10);
    expect(await now(result)).toEqual({ saved: 0, why: "silent" });
  });

  test("the time of a fetch that waits starts with its own turn", async () => {
    const { older } = phone([page(50), page(100), page(150)], {
      takes: 20_000,
      totalMs: 50_000,
    });
    const first = older.fetch(back(0), ({ saved }) => saved >= 100);
    const second = older.fetch(back(0), ({ saved }) => saved >= 50);
    await pass(60);
    expect(await now(first)).toEqual({ saved: 100, why: "enough" });
    expect(await now(second)).toEqual({ saved: 50, why: "enough" });
  });

  for (const late of ["goes through", "fails"])
    test(`a request that hangs is silence, also when it ${late} later`, async () => {
      const sent: PromiseWithResolvers<string>[] = [];
      const older = new OlderMessages({
        ...LIMITS,
        ask: () => {
          sent.push(Promise.withResolvers<string>());
          return sent.at(-1)!.promise;
        },
      });
      const first = older.fetch(back(0), never);
      await pass(30);
      expect(await now(first)).toEqual({ saved: 0, why: "silent" });

      const second = older.fetch(back(0), never);
      await pass(1);
      if (late === "fails") sent[0]!.reject(new Error("Connection Closed"));
      else sent[0]!.resolve("REQ1");
      sent[1]!.resolve("REQ2");
      await pass(1);
      older.answered(answer({ session: "REQ1", saved: 9, end: true }));
      older.answered(answer({ session: "REQ2", saved: 3, end: true }));
      await pass(1);
      expect(await now(second)).toEqual({ saved: 3, why: "start" });
    });

  test("leaves no timer behind, however a fetch ends", async () => {
    const timers: number[] = [];
    const ends = async (result: Promise<unknown>, seconds: number) => {
      const end = result.catch((err) => err.message);
      await pass(seconds);
      timers.push(jest.getTimerCount());
      return now(end);
    };
    const { older } = phone([page(50, { end: true })]);
    expect(await ends(older.fetch(back(0), never), 1)).toMatchObject({
      why: "start",
    });
    expect(await ends(older.fetch(back(0), never), 30)).toMatchObject({
      why: "silent",
    });
    const offline = new OlderMessages({
      ...LIMITS,
      ask: async () => {
        throw new Error("not connected");
      },
    });
    expect(await ends(offline.fetch(back(0), never), 0)).toBe("not connected");
    expect(timers).toEqual([0, 0, 0]);
  });
});

test("no page is asked for once the time is up, by the clock it is given", async () => {
  // On this clock every request takes 50 seconds.
  const asked: [number, Anchor][] = [];
  const { older } = phone(
    [page(50), page(100), page(150), page(200)],
    { now: () => asked.length * 50_000 },
    asked,
  );
  expect(await older.fetch(back(0), never)).toEqual({
    saved: 150,
    why: "time",
  });
  expect(asked).toHaveLength(3);
});

describe("whose answer it is", () => {
  const some = ({ saved }: { saved: number }) => saved > 0;
  const requestIsOut = () => new Promise((resolve) => setTimeout(resolve, 0));

  test("another request's answer is not taken, nor another chat's", async () => {
    const { older } = phone([]);
    const result = older.fetch(back(0), some);
    await requestIsOut();
    older.answered(answer({ session: "REQ0", saved: 7, oldest: back(7) }));
    older.answered(
      answer({ session: undefined, chats: [RAVI], saved: 8, oldest: back(8) }),
    );
    older.answered(answer({ session: "REQ1", saved: 3, oldest: back(3) }));
    expect(await result).toEqual({ saved: 3, why: "enough" });
  });

  test("without a session the chat decides, by the phone's name for it", async () => {
    const { older, asked } = phone([]);
    const result = older.fetch(back(0), ({ saved }) => saved > 3);
    const answered = async (chats: string[], n: number) => {
      await requestIsOut();
      older.answered(
        answer({
          session: undefined,
          chats,
          saved: 3,
          oldest: back(n, ASHA_LID),
        }),
      );
    };
    await answered([RAVI, ASHA], 3);
    await answered([ASHA_LID], 6);
    expect(await result).toEqual({ saved: 6, why: "enough" });
    expect(asked[1]).toEqual([50, back(3, ASHA_LID)]);
  });

  test("the chat decides too when the request has no id to compare with", async () => {
    const older = new OlderMessages({ ...LIMITS, ask: async () => undefined });
    const result = older.fetch(back(0), some);
    await requestIsOut();
    older.answered(answer({ chats: [RAVI], saved: 8, oldest: back(8) }));
    older.answered(answer({ chats: [ASHA], saved: 3, oldest: back(3) }));
    expect(await result).toEqual({ saved: 3, why: "enough" });
  });

  test("an answer that overtakes the request's id still counts", async () => {
    const older: OlderMessages = new OlderMessages({
      ...LIMITS,
      ask: async () => {
        older.answered(answer({ session: "REQ0", saved: 9, oldest: back(9) }));
        older.answered(answer({ session: "REQ1", saved: 3, oldest: back(3) }));
        return "REQ1";
      },
    });
    expect(await older.fetch(back(0), some)).toEqual({
      saved: 3,
      why: "enough",
    });
  });

  test("an answer nobody waits for changes nothing", async () => {
    const { older } = phone([page(50)]);
    older.answered(answer({ saved: 9, end: true }));
    expect(await older.fetch(back(0), some)).toEqual({
      saved: 50,
      why: "enough",
    });
    older.answered(answer({ saved: 9, end: true }));
  });
});

describe("one fetch at a time", () => {
  test("a second one waits until the first is done", async () => {
    const { older, asked } = phone([
      page(50),
      page(100),
      { oldest: back(40, RAVI), saved: 40 },
    ]);
    expect(
      await Promise.all([
        older.fetch(back(0), ({ saved }) => saved >= 100),
        older.fetch(back(0, RAVI), ({ saved }) => saved >= 40),
      ]),
    ).toEqual([
      { saved: 100, why: "enough" },
      { saved: 40, why: "enough" },
    ]);
    expect(asked).toEqual([
      [50, back(0)],
      [50, back(50)],
      [50, back(0, RAVI)],
    ]);
  });

  for (const [how, fail] of [
    ["rejects", () => Promise.reject(new Error("not connected"))],
    [
      "throws",
      () => {
        throw new Error("not connected");
      },
    ],
  ] as const)
    test(`a request that ${how} fails its own fetch, not the next`, async () => {
      let calls = 0;
      const older: OlderMessages = new OlderMessages({
        ...LIMITS,
        ask: (): Promise<string> => {
          if (++calls === 1) return fail();
          older.answered(answer({ session: "REQ2", saved: 5, end: true }));
          return Promise.resolve("REQ2");
        },
      });
      const [first, second] = await Promise.allSettled([
        older.fetch(back(0), never),
        older.fetch(back(0), never),
      ]);
      expect(first).toMatchObject({
        status: "rejected",
        reason: { message: "not connected" },
      });
      expect(second).toMatchObject({ value: { saved: 5, why: "start" } });
    });
});
