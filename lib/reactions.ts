// Reactions on the agent's own messages. server.ts connects to WhatsApp on
// import, so whether the feature is on, which message a reaction may point
// at, and the text the agent receives are decided here, where that is
// testable on its own; server.ts does the access gate and the delivery.

import { safeName } from "./sanitize";

// Off unless WHATSAPP_REACTIONS=1. Every forwarded reaction is a turn for the
// agent, and starting that for each 👍 is the owner's call, not a default an
// update should flip for them.
export function reactionsEnabled(raw: string | undefined): boolean {
  return raw?.trim() === "1";
}

const MAX_EMOJI_LENGTH = 32;
const MAX_QUOTE_CHARS = 80;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** The emoji to show, or "" for none (a removed reaction arrives as empty
 *  text). The text is sender-chosen, so only its first grapheme is kept, and
 *  only when it is one whole emoji, never a letter or a sentence: a
 *  pictograph (ZWJ sequences, skin tones and tag flags start with one), a
 *  country flag (two regional indicators) or a keycap (1️⃣, #️⃣). */
export function reactionEmoji(raw: string | null | undefined): string {
  const text = safeName(raw)?.trim() ?? "";
  const first = graphemes.segment(text)[Symbol.iterator]().next().value;
  const emoji = first?.segment ?? "";
  if (emoji.length > MAX_EMOJI_LENGTH) return "";
  return /^\p{Extended_Pictographic}/u.test(emoji) ||
    /^\p{Regional_Indicator}{2}$/u.test(emoji) ||
    /^[0-9#*]\uFE0F?\u20E3$/u.test(emoji)
    ? emoji
    : "";
}

/** Within this many ms of an edit, a reaction may have been made on either
 *  version: the two times come from different clocks. */
const EDIT_AMBIGUOUS_MS = 5_000;

/** What a reaction was put on: the text to quote, and how it relates to an
 *  edit of that message. "edited" means the reaction came after the edit and
 *  `text` is the edited text; "before-edit" means it came before and `text`
 *  is the reply as sent; "around-edit" means it was too close to tell. */
export interface ReactedMessage {
  text: string;
  edit?: "edited" | "before-edit" | "around-edit";
}

type LogEntry = Record<string, unknown>;
type Edit = { text: string; at: number };

/** The recorded edits of `messageId` on its line, oldest first. */
function editsOf(entry: LogEntry, messageId: string): Edit[] {
  const list = (entry.edits as Record<string, unknown> | null | undefined)?.[
    messageId
  ];
  // A lone object: a line written when only the latest edit was kept.
  const all = Array.isArray(list) ? list : list ? [list] : [];
  return all
    .filter(
      (edit): edit is Edit =>
        typeof edit?.text === "string" && typeof edit?.at === "number",
    )
    .sort((a, b) => a.at - b.at);
}

/** The agent-sent line for `messageId` in this chat (any part of a reply),
 *  and its index in `lines`; undefined when there is none. */
function findOwnLine(
  lines: string[],
  messageId: string,
  chatId: string,
  key: (jid: string) => string,
): { index: number; entry: LogEntry } | undefined {
  if (!messageId || !chatId) return undefined;
  // Cheap filter before parsing; the parsed fields below are what decide.
  const quoted = JSON.stringify(messageId);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (!line.includes(quoted)) continue;
    try {
      const entry = JSON.parse(line) as LogEntry;
      const isPart =
        Array.isArray(entry.part_ids) && entry.part_ids.includes(messageId);
      if (
        (entry.id === messageId || isPart) &&
        entry.direction === "out" &&
        entry.by !== "owner" &&
        typeof entry.chat_id === "string" &&
        typeof entry.text === "string" &&
        key(entry.chat_id) === key(chatId)
      )
        return { index, entry };
    } catch {}
  }
  return undefined;
}

/**
 * The message a reaction points at, when it is one the agent sent to this
 * same chat; undefined otherwise. The reacted-to id is whatever the reactor's
 * client put in the stanza, so it is only ever a lookup into our own log:
 * only an agent-sent line (not an inbound message, not one the owner typed by
 * hand) whose chat is the chat the reaction arrived in. A reply sent as
 * several WhatsApp messages (text chunks, each photo) has one line, under its
 * first id with the rest in `part_ids`, so a reaction on any part finds it.
 * `key` maps a jid to its comparable form (server.ts's contactKey), since one
 * chat is known as a phone jid and as an @lid.
 *
 * An edited message (recordEdit) is quoted as it stood at `reactedAt` (ms):
 * the last edit before then, or the text as sent if there was none. Only the
 * part edited is affected: a reaction on another part of the same reply is
 * quoted as usual.
 */
export function reactedOwnMessage(
  logText: string,
  messageId: string,
  chatId: string,
  key: (jid: string) => string,
  reactedAt = Number.POSITIVE_INFINITY,
): ReactedMessage | undefined {
  const found = findOwnLine(logText.split("\n"), messageId, chatId, key);
  if (!found) return undefined;
  const sent = found.entry.text as string;
  const edits = editsOf(found.entry, messageId);
  if (!edits.length) return { text: sent };
  // Too close to an edit to tell which side the reaction was on: quote the
  // newer version, flagged.
  if (edits.some((edit) => Math.abs(reactedAt - edit.at) <= EDIT_AMBIGUOUS_MS))
    return {
      text: edits
        .filter((edit) => edit.at <= reactedAt + EDIT_AMBIGUOUS_MS)
        .at(-1)!.text,
      edit: "around-edit",
    };
  const shown = edits.filter((edit) => edit.at < reactedAt).at(-1);
  return shown
    ? { text: shown.text, edit: "edited" }
    : { text: sent, edit: "before-edit" };
}

/**
 * `logText` with an edit of `messageId` (`at`: ms) added to the edits kept on
 * the agent-sent line it belongs to, in time order: an edit replayed late
 * (from a backlog) lands before any newer one, and one already recorded at
 * that time is replaced, not repeated. Undefined when no such line is in the
 * log. The line keeps the text as sent, which is what catch_up shows.
 */
export function recordEdit(
  logText: string,
  messageId: string,
  chatId: string,
  key: (jid: string) => string,
  text: string,
  at: number,
): string | undefined {
  const lines = logText.split("\n");
  const found = findOwnLine(lines, messageId, chatId, key);
  if (!found) return undefined;
  const versions = editsOf(found.entry, messageId).filter(
    (edit) => edit.at !== at,
  );
  versions.push({ text, at });
  versions.sort((a, b) => a.at - b.at);
  const edits = {
    ...(found.entry.edits as object | undefined),
    [messageId]: versions,
  };
  lines[found.index] = JSON.stringify({ ...found.entry, edits });
  return lines.join("\n");
}

const EDIT_WORDS = {
  edited: "your edited message",
  "before-edit": "your message before you edited it",
  "around-edit": "your message, which was edited around then",
};

/** The text the agent receives for one reaction: who, which emoji, and the
 *  end of the message it was put on (where the question usually is). An
 *  edit says so, so a ✅ on "£50?" is not read as approving the "£80?" it
 *  was edited to. */
export function reactionText(
  reactor: string,
  emoji: string,
  target: ReactedMessage,
): string {
  const flat = Array.from(target.text.replace(/\s+/g, " ").trim());
  const quote =
    flat.length > MAX_QUOTE_CHARS
      ? "…" + flat.slice(-MAX_QUOTE_CHARS).join("")
      : flat.join("");
  const what = target.edit ? EDIT_WORDS[target.edit] : "your message";
  return `[Reaction] ${reactor} reacted ${emoji} to ${what}: "${quote}"`;
}
