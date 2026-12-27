// Reactions on the agent's own messages. server.ts connects to WhatsApp on
// import, so whether the feature is on, which message a reaction may point
// at, and the text the agent receives are decided here, where that is
// testable on its own; server.ts does the access gate and the delivery.

import type { WAMessageKey } from "@whiskeysockets/baileys";
import { safeName } from "./sanitize";

// Off unless WHATSAPP_REACTIONS=1. Every forwarded reaction is a turn for the
// agent, and starting that for each 👍 is the owner's call, not a default an
// update should flip for them.
export function reactionsEnabled(raw: string | undefined): boolean {
  return raw?.trim() === "1";
}

/** What an emoji on a permission request answers; undefined for no answer.
 *  👍🏽 is 👍 plus a skin-tone character, so tones are dropped before comparing.
 *  A reaction taken back has no text. */
export function permissionAnswer(
  raw: string | null | undefined,
): "allow" | "deny" | undefined {
  const emoji = (raw ?? "").replace(/\p{Emoji_Modifier}/gu, "");
  if (["👍", "✅", "👌", "🆗"].includes(emoji)) return "allow";
  if (["👎", "❌", "🚫", "✋"].includes(emoji)) return "deny";
  return undefined;
}

/** Who put a reaction on a message, from the reaction's own key; "" when it
 *  does not say. ||, not ??: outside a group Baileys leaves the participant
 *  as "", and the chat is the person. */
export function reactorOf(key: WAMessageKey | null | undefined): string {
  return key?.participant || key?.remoteJid || "";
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
 *  is the part as sent; "around-edit" means it was too close to tell. */
export interface ReactedMessage {
  text: string;
  edit?: "edited" | "before-edit" | "around-edit";
}

type LogEntry = Record<string, unknown>;
type Edit = { text: string; at: number };

/** One WhatsApp message of a reply (a text chunk, a file): its own text,
 *  which is what a reaction on it is about, and its edits, oldest first. A
 *  reply's log line keeps these by message id in `parts` once it has more
 *  than one part or an edit. Only an explicit single-message source lets
 *  us quote the top-level text when there is no map. */
export interface Part {
  text: string;
  edits?: Edit[];
}

/** `part` with the edit `text` made at `at` (ms) in time order: an edit
 *  replayed late (from a backlog) lands before any newer one, and one
 *  already recorded at that time is replaced, not repeated. */
function withEdit(part: Part, text: string, at: number): Part {
  const edits = (part.edits ?? []).filter((edit) => edit.at !== at);
  edits.push({ text, at });
  edits.sort((a, b) => a.at - b.at);
  return { ...part, edits };
}

/** Part `messageId` of a log line, or undefined when it has none. */
function partOf(entry: LogEntry, messageId: string): Part | undefined {
  const parts = entry.parts as Record<string, Part> | null | undefined;
  if (
    parts &&
    typeof parts === "object" &&
    Object.hasOwn(parts, messageId) &&
    typeof parts[messageId]?.text === "string"
  ) {
    const { text, edits } = parts[messageId];
    return {
      text,
      edits: (Array.isArray(edits) ? edits : [])
        .filter(
          (edit): edit is Edit =>
            typeof edit?.text === "string" && typeof edit?.at === "number",
        )
        .sort((a, b) => a.at - b.at),
    };
  }
  // Older logs stored the whole reply under its first id. Never infer
  // a single message from a missing (or incomplete) parts map.
  return entry.reactionSource === "single" &&
    parts === undefined &&
    entry.id === messageId &&
    typeof entry.text === "string"
    ? { text: entry.text }
    : undefined;
}

/** The agent-sent line for `messageId` in this chat (any part of a reply),
 *  its index in `lines` and that part; undefined when there is none. */
function findOwnLine(
  lines: string[],
  messageId: string,
  chatId: string,
  key: (jid: string) => string,
): { index: number; entry: LogEntry; part: Part } | undefined {
  if (!messageId || !chatId) return undefined;
  // Cheap filter before parsing; the parsed fields below are what decide.
  const quoted = JSON.stringify(messageId);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (!line.includes(quoted)) continue;
    try {
      const entry = JSON.parse(line) as LogEntry;
      const part = partOf(entry, messageId);
      if (
        part &&
        entry.direction === "out" &&
        entry.by !== "owner" &&
        typeof entry.chat_id === "string" &&
        key(entry.chat_id) === key(chatId)
      )
        return { index, entry, part };
    } catch {}
  }
  return undefined;
}

/** What a reaction made at `reactedAt` (ms) on `part` was put on: the part
 *  as it stood then, the last edit before then or its text as sent. */
export function quotePart(part: Part, reactedAt: number): ReactedMessage {
  const edits = part.edits ?? [];
  if (!edits.length) return { text: part.text };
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
    : { text: part.text, edit: "before-edit" };
}

/**
 * The message a reaction points at, when it is one the agent sent to this
 * same chat; undefined otherwise. The reacted-to id is whatever the reactor's
 * client put in the stanza, so it is only ever a lookup into our own log:
 * only an agent-sent line (not an inbound message, not one the owner typed by
 * hand) whose chat is the chat the reaction arrived in. A reply sent as
 * several WhatsApp messages (text chunks, each photo) has one line, with
 * each part under its own id in `parts`, and a reaction quotes the part it
 * was put on: what the reactor saw, not the parts sent after it.
 * `key` maps a jid to its comparable form (server.ts's contactKey), since one
 * chat is known as a phone jid and as an @lid.
 *
 * An edited part (recordEdit) is quoted as it stood at `reactedAt` (ms):
 * see quotePart.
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
  const target = quotePart(found.part, reactedAt);
  // 0.34.0 could create a one-id map by editing a pre-upgrade row.
  // Its edits are specific to that id, but its original may be combined.
  if (
    target.edit === "before-edit" &&
    found.entry.reactionSource === undefined &&
    Object.keys(found.entry.parts as object).length === 1
  )
    return undefined;
  return target;
}

/**
 * `logText` with an edit of `messageId` (`at`: ms) added to its part on the
 * agent-sent line it belongs to (see withEdit). Undefined when no such line
 * is in the log. The line keeps the text as sent, which is what catch_up
 * shows.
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
  const parts = {
    ...(found.entry.parts as object | undefined),
    [messageId]: withEdit(found.part, text, at),
  };
  lines[found.index] = JSON.stringify({ ...found.entry, parts });
  return lines.join("\n");
}

/**
 * The parts of replies still being sent. A reply logs its one line only
 * after its last part has gone out (or a send failed), and a reaction or an
 * edit can reach a part before that (a long text in chunks, a photo
 * uploading). A part is here from its send until take() hands it to the
 * reply's line, so it is always in one of the two.
 */
export class RepliesInFlight {
  readonly #parts = new Map<string, { chatId: string; part: Part }>();
  constructor(private readonly key: (jid: string) => string) {}

  /** Part `id` of a reply to `chatId` has gone out, saying `text`. */
  add(id: string, chatId: string, text: string): void {
    this.#parts.set(id, { chatId, part: { text } });
  }

  /** Part `id`, when it is still sending in this chat. */
  get(id: string, chatId: string): Part | undefined {
    const found = this.#parts.get(id);
    return found && this.key(found.chatId) === this.key(chatId)
      ? found.part
      : undefined;
  }

  /** Records an edit of part `id` (see withEdit); false when it is not one
   *  still sending in this chat. */
  edit(id: string, chatId: string, text: string, at: number): boolean {
    const part = this.get(id, chatId);
    if (!part) return false;
    this.#parts.get(id)!.part = withEdit(part, text, at);
    return true;
  }

  /** Stops tracking these parts, returning them by id for the reply's line. */
  take(ids: string[]): Record<string, Part> {
    const parts: Record<string, Part> = {};
    for (const id of ids) {
      const found = this.#parts.get(id);
      if (found) parts[id] = found.part;
      this.#parts.delete(id);
    }
    return parts;
  }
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
