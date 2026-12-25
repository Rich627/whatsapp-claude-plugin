// What the history tools' arguments mean (no I/O). A model writes
// `since: "2024-03"` and `type: "photos"`; the store compares epoch times and
// attachment kinds. A value that could mean two things is refused with the
// forms that are accepted: the model then asks again, where a guess would
// show the user the wrong month without a word.

import type { HistoryFilter } from "./history-store";

type TypeFilter = Pick<HistoryFilter, "kinds" | "attachment" | "links">;

const TIME_FORMS =
  "Use a year (2024), a month (2024-03), a day (2024-03-05), a minute (2024-03-05 18:30), an exact time (2024-03-05T18:30:00+05:30), today, yesterday, or how long ago (30 days, 2 weeks, 3 months, 1 year).";

// A date as far as it goes, and with a full one the time, the fraction of its
// second and its offset from UTC. Only years somebody can mean: "1225" is
// Christmas or a slip, and as a year it would quietly match all or nothing.
const WRITTEN =
  /^((?:19|20)\d\d)(?:-(\d\d)(?:-(\d\d)(?:[t ](\d\d):(\d\d)(?::(\d\d)(?:\.(\d{1,9}))?)?(z|[+-](?:0\d|1[0-4])(?::?[0-5]\d)?)?)?)?)?$/;
const AGO = /^(?:last )?(\d{1,5}) ?(day|week|month|year)s?(?: ago)?$/;

/** A text argument without the blanks around it, "" when it was left out. */
function asText(value: unknown, forms: string): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value.trim();
  const got = Array.isArray(value) ? "array" : typeof value;
  throw new Error(`Expected text, got ${got}. ${forms}`);
}

/** What was given, for an error: on one line, and never a page of it. */
const quoted = (given: string): string =>
  JSON.stringify(given.length > 40 ? `${given.slice(0, 40)}…` : given);

/** The moment a date names, given as far as it goes ([2024, 2] is the start of
 *  March), on a clock `ahead` minutes ahead of UTC or else on this computer's.
 *  Made from calendar parts, never by adding hours: a day the clocks change on
 *  has 23 or 25 of them, and in some places it starts at 01:00. */
function moment(parts: number[], ahead?: number): number {
  const [year = 0, month = 0, day = 1, hour = 0, min = 0, sec = 0] = parts;
  return ahead === undefined
    ? new Date(year, month, day, hour, min, sec).getTime()
    : Date.UTC(year, month, day, hour, min, sec) - ahead * 60_000;
}

/** A written date's parts, or undefined when there is no such date. */
function dateParts(match: RegExpExecArray): number[] | undefined {
  const written = match.slice(1, 7).filter(Boolean);
  const parts = written.map((part, i) => Number(part) - (i === 1 ? 1 : 0));
  // Date reads the 30th of February as the 1st of March. Only a date that
  // comes out as it went in was a real one.
  const real = new Date(moment(parts, 0)).toISOString().replace(/\D/g, "");
  return real.startsWith(written.join("")) ? parts : undefined;
}

/** The day that "today", "yesterday" or "3 months ago" names, as date parts. */
function dayAgo(text: string, now: Date): number[] | undefined {
  const [year, month, day] = [now.getFullYear(), now.getMonth(), now.getDate()];
  if (text === "today") return [year, month, day];
  if (text === "yesterday") return [year, month, day - 1];
  const [, count, unit] = AGO.exec(text) ?? [];
  if (!unit) return undefined;
  const n = Number(count);
  if (unit === "day") return [year, month, day - n];
  if (unit === "week") return [year, month, day - 7 * n];
  const then = month - (unit === "year" ? 12 * n : n);
  // A month before the 31st of March is the last of February, not early March.
  const last = new Date(Date.UTC(year, then + 1, 0)).getUTCDate();
  return [year, then, Math.min(day, last)];
}

/** Minutes ahead of UTC: 330 for "+05:30", 0 for "z". */
function minutesAhead(zone: string): number {
  const [hours = 0, minutes = 0] = (zone.match(/\d\d/g) ?? []).map(Number);
  return (hours * 60 + minutes) * (zone.startsWith("-") ? -1 : 1);
}

/** The first ms of the named time and the first ms after it. */
function span(
  value: unknown,
  now = new Date(),
): { start: number; end: number } | undefined {
  const given = asText(value, TIME_FORMS);
  if (!given) return undefined;
  const text = given.replace(/\s+/g, " ").toLowerCase();
  const match = WRITTEN.exec(text);
  const parts = match ? dateParts(match) : dayAgo(text, now);
  if (!parts)
    throw new Error(`Not a valid time: ${quoted(given)}. ${TIME_FORMS}`);
  const [fraction = "", zone] = match?.slice(7) ?? [];
  const ahead = zone === undefined ? undefined : minutesAhead(zone);
  return {
    start: moment(parts, ahead) + Number(fraction.padEnd(3, "0").slice(0, 3)),
    // A year ends where the next year starts, a minute where the next minute
    // does: one more of the last part that was given.
    end: moment(parts.with(-1, parts.at(-1)! + 1), ahead),
  };
}

/** Start of the named time, epoch ms. Accepts 2024, 2024-03, 2024-03-05,
 *  "2024-03-05 18:30", a full ISO time, today, yesterday, and "30 days",
 *  "2 weeks", "3 months", "1 year": the day that long ago, with or without
 *  "ago" or "last". Local time unless the value says otherwise. Undefined when
 *  nothing was given; throws on anything else. */
export function sinceTime(value: unknown, now?: Date): number | undefined {
  return span(value, now)?.start;
}

/** The first ms AFTER the named time, so `until: 2024-03-05` includes that
 *  whole day, 2024-03 the month, 2024 the year and "30 days ago" that day. An
 *  exact time includes that very second: WhatsApp stamps whole ones. */
export function untilTime(value: unknown, now?: Date): number | undefined {
  return span(value, now)?.end;
}

// A Map, so that a type called "constructor" is not found on a prototype.
const TYPES = new Map<string, TypeFilter>([
  ["photo", { kinds: ["image"] }],
  ["image", { kinds: ["image"] }],
  ["video", { kinds: ["video"] }],
  ["voice", { kinds: ["voice"] }],
  ["audio", { kinds: ["audio", "voice"] }], // whoever says audio means voice notes too
  ["document", { kinds: ["document"] }],
  ["file", { kinds: ["document"] }],
  ["sticker", { kinds: ["sticker"] }],
  ["media", { attachment: true }],
  ["link", { links: true }],
  ["text", { attachment: false }],
  ["any", {}],
]);
const TYPE_FORMS = `Use one of: ${[...TYPES.keys()].join(", ")}.`;

/** search_messages' `type`, as a filter. */
export function typeFilter(value: unknown): TypeFilter {
  const given = asText(value, TYPE_FORMS);
  if (!given) return {};
  const filter = TYPES.get(given.toLowerCase().replace(/s$/, ""));
  if (!filter) throw new Error(`Unknown type ${quoted(given)}. ${TYPE_FORMS}`);
  return structuredClone(filter); // the caller's own, to add to
}

const MAX_WORDS = 50;

/** The words to look for. "quoted words" stay one phrase; a quote that is
 *  never closed is ordinary text, like the inch mark in 5" pipe. */
export function searchWords(query: unknown): string[] {
  const text = asText(
    typeof query === "number" ? String(query) : query,
    'query is the words to look for, "a phrase" in quotes.',
  );
  const words = [...text.matchAll(/["“”]([^"“”]*)["“”]|\S+/g)]
    .map(([word, phrase = word]) => phrase.trim().replace(/\s+/g, " "))
    .filter((word) => !/^["“”'‘’]*$/.test(word));
  if (words.length > MAX_WORDS)
    throw new Error(
      `query has ${words.length} words, and a message must have all of them. Give a few of them, at most ${MAX_WORDS}.`,
    );
  return words;
}
