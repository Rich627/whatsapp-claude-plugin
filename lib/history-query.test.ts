import { describe, expect, test } from "bun:test";
import { searchWords, sinceTime, typeFilter, untilTime } from "./history-query";

const utc = (iso: string) => new Date(iso).toISOString();
/** Midnight at the start of a day on this computer's clock. */
const midnight = (day: string) => new Date(`${day}T00:00`).getTime();

/** [since, until] of each value on a computer in `zone`, as UTC times. Asked in
 *  a process of its own: TZ changed in here would stay changed for the test
 *  files that run after this one. */
function inZone(
  zone: string,
  values: string[],
  now = "2024-03-05T20:30:00Z",
): string[][] {
  const code = `
    import { sinceTime, untilTime } from "./history-query";
    const now = new Date("${now}");
    const spans = ${JSON.stringify(values)}.map((value) =>
      [sinceTime(value, now), untilTime(value, now)].map((ms) =>
        new Date(ms).toISOString()));
    console.log(JSON.stringify(spans));`;
  const child = Bun.spawnSync([process.execPath, "-e", code], {
    cwd: import.meta.dir,
    env: { ...process.env, TZ: zone },
  });
  if (!child.success) throw new Error(child.stderr.toString());
  return JSON.parse(child.stdout.toString());
}

/** What the model reads when a value is refused. */
function refusal(ask: () => unknown): string {
  try {
    ask();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("it was accepted");
}

describe("since and until", () => {
  // [value, its first moment, the first moment after it] on the local clock.
  // W and S: the offset the zone has in winter and in summer.
  const NAMED = [
    ["2024", "2024-01-01T00:00W", "2025-01-01T00:00W"],
    ["2024-03", "2024-03-01T00:00W", "2024-04-01T00:00S"],
    ["2024-12", "2024-12-01T00:00W", "2025-01-01T00:00W"],
    ["2024-02", "2024-02-01T00:00W", "2024-03-01T00:00W"],
    ["2024-03-05", "2024-03-05T00:00W", "2024-03-06T00:00W"],
    ["2024-02-28", "2024-02-28T00:00W", "2024-02-29T00:00W"],
    ["2024-02-29", "2024-02-29T00:00W", "2024-03-01T00:00W"],
    ["2023-02-28", "2023-02-28T00:00W", "2023-03-01T00:00W"],
    ["2024-12-31", "2024-12-31T00:00W", "2025-01-01T00:00W"],
    ["2024-03-05 18:30", "2024-03-05T18:30W", "2024-03-05T18:31W"],
    ["2024-07-05T18:30", "2024-07-05T18:30S", "2024-07-05T18:31S"],
    ["2024-12-31 23:59", "2024-12-31T23:59W", "2025-01-01T00:00W"],
    ["2024-03-05 18:30:15", "2024-03-05T18:30:15W", "2024-03-05T18:30:16W"],
    ["2024-12-31T23:59:59", "2024-12-31T23:59:59W", "2025-01-01T00:00W"],
  ] as const;

  // The same moment whatever clock the computer has.
  const EXACT = [
    ["2024-03-02T18:20:00+05:30", "2024-03-02T12:50:00Z"],
    ["2024-03-02T12:50:00Z", "2024-03-02T12:50:00Z"],
    ["2024-03-02T12:50:00.000Z", "2024-03-02T12:50:00Z"],
    ["2024-03-02 18:20:00+0530", "2024-03-02T12:50:00Z"],
    ["2024-03-02T09:20:00-03:30", "2024-03-02T12:50:00Z"],
    ["2024-03-02T14:50:00+02", "2024-03-02T12:50:00Z"],
    ["2024-01-01T01:00:00+05:30", "2023-12-31T19:30:00Z"],
  ] as const;

  test.each([
    ["UTC", "Z", "Z"],
    ["Asia/Kolkata", "+05:30", "+05:30"],
    ["America/New_York", "-05:00", "-04:00"],
  ])("are the start of the named time and its end, in %s", (zone, W, S) => {
    const local = (time: string) => utc(time.replace("W", W).replace("S", S));
    expect(
      inZone(
        zone,
        [...NAMED, ...EXACT].map(([value]) => value),
      ),
    ).toEqual([
      ...NAMED.map(([, since, until]) => [local(since), local(until)]),
      ...EXACT.map(([, at]) => [
        utc(at),
        new Date(Date.parse(at) + 1000).toISOString(),
      ]),
    ]);
  });

  test("a day the clocks change on is one day, not 24 hours", () => {
    expect(
      inZone("America/New_York", ["2024-03-10", "2024-11-03", "2024-11"]),
    ).toEqual([
      [utc("2024-03-10T00:00-05:00"), utc("2024-03-11T00:00-04:00")],
      [utc("2024-11-03T00:00-04:00"), utc("2024-11-04T00:00-05:00")],
      [utc("2024-11-01T00:00-04:00"), utc("2024-12-01T00:00-05:00")],
    ]);
  });

  // Brazil changed its clocks at midnight, until 2019.
  test("a day without a midnight starts at one o'clock", () => {
    // From 23:59:59 on the 14th straight to 01:00 on the 15th.
    expect(inZone("America/Sao_Paulo", ["2017-10-14", "2017-10-15"])).toEqual([
      [utc("2017-10-14T00:00-03:00"), utc("2017-10-15T01:00-02:00")],
      [utc("2017-10-15T01:00-02:00"), utc("2017-10-16T00:00-02:00")],
    ]);
  });

  test("a day whose last hour comes twice ends after the second one", () => {
    // From 23:59:59 on the 17th back to 23:00 on the 17th.
    expect(
      inZone("America/Sao_Paulo", ["2018-02-17", "2018-02-17 23:59"]),
    ).toEqual([
      [utc("2018-02-17T00:00-02:00"), utc("2018-02-18T00:00-03:00")],
      [utc("2018-02-17T23:59-02:00"), utc("2018-02-18T00:00-03:00")],
    ]);
  });

  test("a minute with an offset is that whole minute", () => {
    expect(sinceTime("2024-03-02T18:20+05:30")).toBe(
      Date.parse("2024-03-02T12:50:00Z"),
    );
    expect(untilTime("2024-03-02T18:20+05:30")).toBe(
      Date.parse("2024-03-02T12:51:00Z"),
    );
  });

  test("a fraction of a second: since is that instant, until the end of the second", () => {
    expect(sinceTime("2024-03-02T12:50:00.250Z")).toBe(
      Date.parse("2024-03-02T12:50:00.250Z"),
    );
    expect(sinceTime("2024-03-02T12:50:00.123456Z")).toBe(
      Date.parse("2024-03-02T12:50:00.123Z"),
    );
    expect(sinceTime("2024-03-02T12:50:00.5Z")).toBe(
      Date.parse("2024-03-02T12:50:00.500Z"),
    );
    expect(untilTime("2024-03-02T12:50:00.250Z")).toBe(
      Date.parse("2024-03-02T12:50:01Z"),
    );
  });

  test("small letters and blanks around a value do not matter", () => {
    const at = Date.parse("2024-03-02T12:50:00Z");
    expect(sinceTime(" 2024-03-02t12:50:00z\n")).toBe(at);
    expect(sinceTime("\t2024-03-05  ")).toBe(midnight("2024-03-05"));
    expect(sinceTime("2024-03-05  00:00")).toBe(midnight("2024-03-05"));
  });

  test("the usual ways to say from the very start and without an end", () => {
    expect(sinceTime("1970-01-01")).toBe(midnight("1970-01-01"));
    expect(sinceTime("1900")).toBe(midnight("1900-01-01"));
    expect(untilTime("2099-12-31")).toBe(midnight("2100-01-01"));
  });

  test("nothing given is no limit", () => {
    for (const nothing of [undefined, null, "", "  \t\n"]) {
      expect(sinceTime(nothing)).toBeUndefined();
      expect(untilTime(nothing)).toBeUndefined();
    }
  });
});

describe("how long ago", () => {
  const now = new Date("2024-03-05T12:00"); // this computer's noon

  test.each([
    ["today", "2024-03-05", "2024-03-06"],
    ["yesterday", "2024-03-04", "2024-03-05"],
    ["0 days", "2024-03-05", "2024-03-06"],
    ["1 day ago", "2024-03-04", "2024-03-05"],
    ["7 days", "2024-02-27", "2024-02-28"],
    ["30 days ago", "2024-02-04", "2024-02-05"],
    ["last 30 days", "2024-02-04", "2024-02-05"],
    ["2 weeks", "2024-02-20", "2024-02-21"],
    ["1 week ago", "2024-02-27", "2024-02-28"],
    ["3 months", "2023-12-05", "2023-12-06"],
    ["1 year", "2023-03-05", "2023-03-06"],
  ])(
    "%s names one whole day: since its start, until its end",
    (value, start, end) => {
      expect(sinceTime(value, now)).toBe(midnight(start));
      expect(untilTime(value, now)).toBe(midnight(end));
    },
  );

  test("any case and spacing", () => {
    const at = midnight("2024-02-27");
    for (const value of [
      " 7 Days ",
      "7 DAYS AGO",
      "7  days\tago",
      "7days",
      "Last 7 Days",
    ])
      expect(sinceTime(value, now)).toBe(at);
    expect(sinceTime(" Today", now)).toBe(midnight("2024-03-05"));
    expect(sinceTime("YESTERDAY", now)).toBe(midnight("2024-03-04"));
  });

  test("the hour it is now makes no difference", () => {
    for (const hour of ["00:00:00.000", "23:59:59.999"]) {
      const late = new Date(`2024-03-05T${hour}`);
      expect(sinceTime("today", late)).toBe(midnight("2024-03-05"));
      expect(untilTime("yesterday", late)).toBe(midnight("2024-03-05"));
    }
  });

  test.each([
    ["1 month", "2024-03-31", "2024-02-29", "2024-03-01"],
    ["1 month", "2023-03-31", "2023-02-28", "2023-03-01"],
    ["1 month", "2024-05-31", "2024-04-30", "2024-05-01"],
    ["2 months", "2024-01-31", "2023-11-30", "2023-12-01"],
    ["3 months", "2024-01-31", "2023-10-31", "2023-11-01"],
    ["12 months", "2024-12-31", "2023-12-31", "2024-01-01"],
    ["1 year", "2024-02-29", "2023-02-28", "2023-03-01"],
    ["4 years", "2024-02-29", "2020-02-29", "2020-03-01"],
  ])("%s before %s stays in the right month", (value, today, start, end) => {
    const then = new Date(`${today}T12:00`);
    expect(sinceTime(value, then)).toBe(midnight(start));
    expect(untilTime(value, then)).toBe(midnight(end));
  });

  test("the day is the user's, not UTC's", () => {
    // 20:30 UTC: past midnight in India, still the afternoon in New York.
    const values = ["today", "yesterday"];
    expect(inZone("Asia/Kolkata", values)).toEqual([
      [utc("2024-03-06T00:00+05:30"), utc("2024-03-07T00:00+05:30")],
      [utc("2024-03-05T00:00+05:30"), utc("2024-03-06T00:00+05:30")],
    ]);
    expect(inZone("America/New_York", values)).toEqual([
      [utc("2024-03-05T00:00-05:00"), utc("2024-03-06T00:00-05:00")],
      [utc("2024-03-04T00:00-05:00"), utc("2024-03-05T00:00-05:00")],
    ]);
  });

  test("counting back over a clock change lands on the right day", () => {
    // Just after and just before midnight on the 20th of March, where 24
    // hours too few or too many would end up on another day.
    for (const now of ["2024-03-20T00:30-04:00", "2024-03-20T23:30-04:00"])
      expect(
        inZone("America/New_York", ["30 days", "10 days", "1 month"], now),
      ).toEqual([
        [utc("2024-02-19T00:00-05:00"), utc("2024-02-20T00:00-05:00")],
        [utc("2024-03-10T00:00-05:00"), utc("2024-03-11T00:00-04:00")],
        [utc("2024-02-20T00:00-05:00"), utc("2024-02-21T00:00-05:00")],
      ]);
  });

  test("however far back, it is a time", () => {
    expect(sinceTime("99999 years", now)).toBeNumber();
    expect(sinceTime("99999 years", now)).toBeLessThan(0);
  });

  test("counts from now when no other time is given", () => {
    const today = () => new Date().setHours(0, 0, 0, 0);
    const before = today();
    const since = sinceTime("today");
    expect([before, today()]).toContain(since); // midnight may pass in between
  });
});

describe("a time that is refused", () => {
  const FORMS = "a day (2024-03-05)";

  test.each([
    "2024-13",
    "2024-00",
    "2024-02-30",
    "2023-02-29",
    "1900-02-29",
    "2024-04-31",
    "2024-03-00",
    "2024-03-32",
    "2024-03-05 24:00",
    "2024-03-05 18:60",
    "2024-03-05 18:30:60",
    "2024-02-30T10:00:00Z",
    "2024-03-05T18:30:00+19:00",
    "2024-03-05T18:30:00+05:75",
  ])("%s does not exist and is not moved to one that does", (value) => {
    for (const time of [sinceTime, untilTime]) {
      expect(() => time(value)).toThrow(`"${value}"`);
      expect(() => time(value)).toThrow(FORMS);
    }
  });

  test.each([
    "03/04/2024",
    "5 March 2024",
    "24-03-05",
    "2024-3-5",
    "2024/03/05",
    "20240305",
    "1709600000",
    "1225",
    "0130",
    "2204-03-05",
    "0024-03-05",
    "2024-03-05x",
    "2024-03-05 6:30 pm",
    "2024-03-05+05:30",
    "last week",
    "next 3 days",
    "-5 days",
    "1.5 days",
    "days",
    "3 decades",
    "9999999999 years",
    "soon",
  ])("%s is not guessed at", (value) => {
    for (const time of [sinceTime, untilTime]) {
      expect(() => time(value)).toThrow(`"${value}"`);
      expect(() => time(value)).toThrow(FORMS);
    }
  });

  test.each([[2024], [1709600000000], [NaN], [true], [{}], [["2024"]]])(
    "%p is not text",
    (value) => {
      for (const time of [sinceTime, untilTime]) {
        expect(() => time(value)).toThrow("text");
        expect(() => time(value)).toThrow(FORMS);
      }
    },
  );

  test("every example the error gives is accepted", () => {
    const examples = [
      ...refusal(() => sinceTime("soon")).matchAll(/\(([^)]+)\)/g),
    ].flatMap(([, list]) => list!.split(", "));
    expect(examples).toEqual([
      "2024",
      "2024-03",
      "2024-03-05",
      "2024-03-05 18:30",
      "2024-03-05T18:30:00+05:30",
      "30 days",
      "2 weeks",
      "3 months",
      "1 year",
    ]);
    for (const example of [...examples, "today", "yesterday"])
      expect(sinceTime(example)).toBeNumber();
  });
});

describe("typeFilter", () => {
  test.each([
    ["photo", { kinds: ["image"] }],
    ["image", { kinds: ["image"] }],
    ["video", { kinds: ["video"] }],
    ["voice", { kinds: ["voice"] }],
    ["audio", { kinds: ["audio", "voice"] }],
    ["document", { kinds: ["document"] }],
    ["file", { kinds: ["document"] }],
    ["sticker", { kinds: ["sticker"] }],
    ["media", { attachment: true }],
    ["link", { links: true }],
    ["text", { attachment: false }],
    ["any", {}],
  ])("%s, one or many, in any case", (type, filter) => {
    for (const said of [
      type,
      `${type}s`,
      type.toUpperCase(),
      `${type.toUpperCase()}S`,
      `  ${type}\n`,
    ])
      expect(typeFilter(said)).toEqual(filter);
  });

  test("nothing given is every type", () => {
    for (const nothing of [undefined, null, "", "  "])
      expect(typeFilter(nothing)).toEqual({});
  });

  test("an unknown type is refused with the ones there are", () => {
    const message = refusal(() => typeFilter("gif"));
    expect(message).toContain('"gif"');
    expect(message).toContain(
      "photo, image, video, voice, audio, document, file, sticker, media, link, text, any",
    );
    // The last three are names every JavaScript object answers to.
    for (const type of [
      "photoss",
      "s",
      "photo, video",
      "constructor",
      "__proto__",
      "toString",
    ])
      expect(() => typeFilter(type)).toThrow("photo, image, video");
    for (const type of [1, true, {}, ["photo"]])
      expect(() => typeFilter(type)).toThrow("photo, image, video");
  });

  test("what the caller adds to one filter is not in the next", () => {
    typeFilter("photo").kinds!.push("video");
    expect(typeFilter("photo")).toEqual({ kinds: ["image"] });
  });
});

describe("searchWords", () => {
  test("splits at every kind of blank and leaves the words as they are", () => {
    expect(
      searchWords("  Rent \t due\r\nMARCH\u00a02024\u2028flat\u3000Pune "),
    ).toEqual(["Rent", "due", "MARCH", "2024", "flat", "Pune"]);
    expect(searchWords("50% snake_case :) 👍🏽 don't 'maybe'")).toEqual([
      "50%",
      "snake_case",
      ":)",
      "👍🏽",
      "don't",
      "'maybe'",
    ]);
  });

  test("quoted words stay one phrase, with straight and with curly quotes", () => {
    expect(searchWords('rent "new flat"')).toEqual(["rent", "new flat"]);
    expect(searchWords("“new flat” rent")).toEqual(["new flat", "rent"]);
    expect(searchWords('"new flat" "old car"')).toEqual([
      "new flat",
      "old car",
    ]);
    expect(searchWords('"new flat"“old car”')).toEqual(["new flat", "old car"]);
    expect(searchWords('" new \n\t flat "')).toEqual(["new flat"]);
    expect(searchWords('"rent"')).toEqual(["rent"]);
  });

  test("a quote that is never closed is ordinary text", () => {
    expect(searchWords('rent "new flat')).toEqual(["rent", '"new', "flat"]);
    expect(searchWords("rent “new flat")).toEqual(["rent", "“new", "flat"]);
    expect(searchWords('5" pipe')).toEqual(['5"', "pipe"]);
    expect(searchWords('"new flat" 5" pipe')).toEqual([
      "new flat",
      '5"',
      "pipe",
    ]);
  });

  test("any language", () => {
    expect(searchWords("किराया देना है")).toEqual(["किराया", "देना", "है"]);
    expect(searchWords('"नया घर" किराया')).toEqual(["नया घर", "किराया"]);
    expect(searchWords("新房子 “租金 多少”")).toEqual(["新房子", "租金 多少"]);
  });

  test("nothing to look for is no words", () => {
    for (const nothing of [
      undefined,
      null,
      "",
      " \t\n",
      '"',
      '""',
      '"""',
      '" "',
      '" " "',
      "“”",
      "“ ”",
      "“",
      "'",
      "''",
    ])
      expect(searchWords(nothing)).toEqual([]);
  });

  // SQLite takes only so many conditions, and nobody means them all.
  test("a whole letter is no search", () => {
    const words = (count: number) => Array(count).fill("word").join(" ");
    expect(searchWords(words(50))).toHaveLength(50);
    expect(() => searchWords(words(1200))).toThrow(/1200 words.*at most 50/);
  });

  test("a number is looked for as it is written", () => {
    expect(searchWords(4500)).toEqual(["4500"]);
  });

  test("anything else is refused, not taken for an empty search", () => {
    for (const query of [["rent"], { words: "rent" }, true])
      expect(() => searchWords(query)).toThrow("query");
  });
});

describe("a very long value", () => {
  // Long enough that a pattern which starts over at every character takes many
  // seconds, while one pass takes milliseconds.
  const long = (unit: string) => unit.repeat(200_000 / unit.length);

  test("is read in one pass", () => {
    const search = (query: string) => {
      try {
        searchWords(query);
      } catch {} // more words than it takes
    };
    const start = performance.now();
    for (const unit of ['"', '" ', "“", "“ ", '"a', "a ", " ", "\n", "a"]) {
      search(long(unit));
      search(`"${long(unit)}`);
      expect(() => sinceTime(`${long(unit)}x`)).toThrow();
      expect(() => typeFilter(`${long(unit)}x`)).toThrow();
    }
    for (const unit of ["9", "2024-", "1 ", "last ", "s"])
      expect(() => untilTime(`2024-03-05T18:30:00.${long(unit)}x`)).toThrow();
    expect(sinceTime(`${long(" ")}2024-03-05${long(" ")}`)).toBe(
      midnight("2024-03-05"),
    );
    expect(performance.now() - start).toBeLessThan(1000);
  });

  test("is named in the error, but not repeated in full", () => {
    for (const ask of [sinceTime, untilTime, typeFilter]) {
      const message = refusal(() => ask(long("9")));
      expect(message).toContain('"9999999999');
      expect(message.length).toBeLessThan(400);
    }
  });
});
