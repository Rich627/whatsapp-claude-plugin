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
 *  only when it is a pictograph: one whole emoji, ZWJ sequences and skin
 *  tones included, never a letter or a sentence. */
export function reactionEmoji(raw: string | null | undefined): string {
  const text = safeName(raw)?.trim() ?? "";
  const first = graphemes.segment(text)[Symbol.iterator]().next().value;
  const emoji = first?.segment ?? "";
  if (!/^\p{Extended_Pictographic}/u.test(emoji)) return "";
  return emoji.length > MAX_EMOJI_LENGTH ? "" : emoji;
}

/**
 * The text of the message a reaction points at, when that message is one the
 * agent sent to this same chat; undefined otherwise. The reacted-to id is
 * whatever the reactor's client put in the stanza, so it is only ever a
 * lookup into our own log: only an agent-sent line (not an inbound message,
 * not one the owner typed by hand) whose chat is the chat the reaction
 * arrived in. A reply sent as several WhatsApp messages (text chunks, each
 * photo) has one line, under its first id with the rest in `part_ids`, so a
 * reaction on any part finds it. `key` maps a jid to its comparable form
 * (server.ts's contactKey), since one chat is known as a phone jid and as an
 * @lid.
 */
export function reactedOwnMessage(
  logText: string,
  messageId: string,
  chatId: string,
  key: (jid: string) => string,
): string | undefined {
  if (!messageId || !chatId) return undefined;
  // Cheap filter before parsing; the parsed fields below are what decide.
  const quoted = JSON.stringify(messageId);
  for (const line of logText.split("\n")) {
    if (!line.includes(quoted)) continue;
    try {
      const entry = JSON.parse(line) as Record<string, unknown>;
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
        return entry.text;
    } catch {}
  }
  return undefined;
}

/** The text the agent receives for one reaction: who, which emoji, and the
 *  end of the message it was put on (where the question usually is). */
export function reactionText(
  reactor: string,
  emoji: string,
  message: string,
): string {
  const flat = Array.from(message.replace(/\s+/g, " ").trim());
  const quote =
    flat.length > MAX_QUOTE_CHARS
      ? "…" + flat.slice(-MAX_QUOTE_CHARS).join("")
      : flat.join("");
  return `[Reaction] ${reactor} reacted ${emoji} to your message: "${quote}"`;
}
