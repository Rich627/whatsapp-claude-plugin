// Writing "@12345" in the text is not enough: WhatsApp only renders a mention —
// and only notifies the person — when the message also carries a `mentions`
// array of JIDs. Without it the @ is inert text. The tool's contract (see the
// `reply` schema in server.ts) tells the caller to write "@<id>" using the
// exact id it passed in the `mentions` array, so that literal id — not
// whatever JID we resolve it to internally — is what a later text match must
// look for.
import { maskNumber } from "../scripts/mask";
import { resolveByName, type ContactsMap } from "../scripts/contacts";

// The array normalizeMentionJids returns can hold the same jid twice under
// two different `input` spellings (a LID and its phone number for one
// person, see the test for that case) - deliberately not deduped here,
// since both spellings must stay independently matchable against text.
// Any caller building an actual outgoing mentions list from this needs to
// dedupe at the jid level itself; mentionsForChunk's own [...new Set()]
// does this at output time, and so does server.ts's document-mode preview
// path. A future caller that skips that step will get duplicate/aliased
// jids - this was a real, working guarantee of the pre-refactor API that
// moving to pairs deliberately traded away for the input-matching fix.
// `inChat` is set by mentionsInChat for a person who is a member of the chat
// being sent to; only those get their "@<input>" text rewritten.
export type MentionPair = { input: string; jid: string; inChat?: boolean };

// Two saved contacts sharing a display name is not something to guess a
// winner for — the caller must fall back to the real id for that name.
// Message is built with masked numbers so the ambiguity is resolvable by a
// human without a raw number ever needing to reach whatever surfaces this
// error (this is a plain Error, not a special type, because server.ts's
// tool-call handler already formats any thrown Error into a clean tool
// failure — no special-casing needed at the call site).
function ambiguousNameError(name: string, candidates: string[]): Error {
  const masked = candidates.map((c) => maskNumber(c)).join(", ");
  return new Error(
    `"${name}" matches more than one contact (${masked}) — use the number directly, or rename one in your phone.`,
  );
}

// A phone-form jid's LID form, when lid-mapping.update has already told us
// one. WhatsApp's `mentions` array must carry the LID identity for a
// mention to actually attach/notify in a LID-addressed group - a name
// resolved straight from contacts.json (keyed under its phone-form jid, see
// server.ts's contactKey) used to skip this entirely, rendering "@Name" as
// inert text with no error and no notification even though the numeric
// path right below already handled the same case correctly.
function preferLid(jid: string, lidMap: Record<string, string>): string {
  if (jid.endsWith("@lid")) return jid;
  const lidKey = Object.keys(lidMap).find((k) => lidMap[k] === jid);
  return lidKey ?? jid;
}

// Accept ids in whatever shape the caller has (a known contact's name, bare
// number, @-prefixed, LID or phone, full JID) and normalise to a JID, while
// keeping the original input next to it so mentionsForChunk can still find
// "@<input>" as written. Name resolution is tried first: a saved contact's
// name always wins over treating the same string as a numeric id, since
// nobody is expected to have a contact named after a valid phone number.
export function normalizeMentionJids(
  raw: string[],
  lidMap: Record<string, string>,
  jidNormalizedUser: (jid: string) => string,
  contactsMap: ContactsMap = {},
): MentionPair[] {
  const out: MentionPair[] = [];
  for (const entry of raw) {
    const s = String(entry ?? "")
      .trim()
      .replace(/^@+/, "");
    if (!s) continue;

    const byName = resolveByName(contactsMap, s);
    if (byName.ok) {
      out.push({ input: s, jid: preferLid(byName.jid, lidMap) });
      continue;
    }
    if (byName.reason === "ambiguous") {
      throw ambiguousNameError(s, byName.candidates);
    }
    // resolveByName found nothing, and this isn't shaped like a number or a
    // JID either - it can only have been a name attempt (a typo, or a
    // self-reported name group_roster shows but resolveByName deliberately
    // never trusts, see its own comment). Falling through used to ship
    // "<name>@s.whatsapp.net" - a nonsense jid WhatsApp silently fails to
    // notify, with the tool call still reporting success.
    if (!s.includes("@") && !/^\d+$/.test(s)) {
      throw new Error(
        `"${s}" doesn't match any saved contact — use the number directly, or save it as a contact name.`,
      );
    }

    let jid: string;
    let input: string;
    if (s.includes("@")) {
      jid = jidNormalizedUser(s);
      // Derived from the already-normalized jid's own local part, not
      // re-parsed from `s` with a second regex - a full JID input still
      // matches "@<num>" in text, the same as a bare number does, since
      // nobody writes "@<num>@domain" in a chat message. This must strip
      // exactly what jidNormalizedUser strips (device suffix AND an
      // "_agent" suffix, see ranking.ts's normalizeJid), not a hand-rolled
      // subset - a match key computed by a second, less complete regex
      // used to silently diverge from jid for an agent-suffixed input,
      // the same bug class review caught for the device suffix.
      input = jid.split("@")[0];
    } else {
      // Group participants are LID-addressed, so prefer the LID form
      // whenever we know it — but the caller was told to type "@<s>" (the
      // input id), not "@<jid>", so mentionsForChunk must match on `s`.
      // Unlike the branch above, `jid` here can resolve to a COMPLETELY
      // different number (the LID), so input must stay tied to `s` itself,
      // never derived from jid.
      const asLid = `${s}@lid`;
      jid = lidMap[asLid] ? asLid : preferLid(`${s}@s.whatsapp.net`, lidMap);
      input = s;
    }
    // Not deduped here: two different input spellings that happen to
    // resolve to the same jid (a LID and its phone number) must both stay
    // matchable, since the text might use either spelling.
    out.push({ input, jid });
  }
  return out;
}

// server.ts's `reply` handler treats a mentions-array entry of "all" as the
// reserved every-participant token (see mentionContent below) UNLESS a
// real saved contact is literally named "All" - name resolution always
// wins over a reserved keyword, the same precedence normalizeMentionJids
// already gives a saved name over treating it as a numeric id.
export function isReservedAllToken(
  entry: unknown,
  contactsMap: ContactsMap,
): boolean {
  // Same coercion normalizeMentionJids uses below - callers pass raw,
  // untyped `mentions` array entries (a JSON number or null survives JSON
  // parsing before any array element is actually checked), so this must
  // not assume `entry` is already a string.
  const s = String(entry ?? "")
    .trim()
    .replace(/^@+/, "");
  if (s.toLowerCase() !== "all") return false;
  return !resolveByName(contactsMap, s).ok;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Where a typed "@<input>" ends: not followed by a word character. ASCII on
// purpose. In a script written without spaces the character after a name is
// a letter ("@田中さん"), and a Unicode-aware boundary silently dropped that tag.
const NAME_END = "(?!\\w)";
const inputRe = (input: string, flags: string) =>
  new RegExp(`@${escapeRegExp(input)}${NAME_END}`, flags);

// The `reply` schema tells the caller to write "@<value>" with the exact
// value passed in `mentions`, so a full JID there arrives in the text as
// "@<num>@lid". The domain is consumed with the id, or it is left behind as
// a literal "@lid" next to the tag.
const JID_DOMAIN = "(?:@(?:lid|s\\.whatsapp\\.net|c\\.us))?";

// One pattern for every requested mention, longest input first, so "Sam"
// cannot claim the start of "@Sam Smith". Shared by the visible rewrite and
// by who gets notified, so the two can never disagree about who was named.
function pairMatcher(pairs: MentionPair[]) {
  const byLength = [...pairs].sort((a, b) => b.input.length - a.input.length);
  return {
    re: new RegExp(
      `@(${byLength.map((m) => escapeRegExp(m.input)).join("|")})${JID_DOMAIN}${NAME_END}`,
      "gi",
    ),
    pairOf: (input: string) =>
      byLength.find((m) => m.input.toLowerCase() === input.toLowerCase()),
  };
}

type Participant = { id: string; phoneNumber?: string; lid?: string };

// Marks the requested mentions that are members of this chat, and moves each
// onto the id the GROUP uses for that member (a LID in a LID-addressed group,
// whatever form we resolved the name to). Anyone else is returned untouched:
// their jid still rides in the hidden mentions array, as it always has, but
// mentionContent will not write their id into the visible text.
export function mentionsInChat(
  pairs: MentionPair[],
  participants: Participant[],
  jidNormalizedUser: (jid: string) => string,
): MentionPair[] {
  return pairs.map((m) => {
    const p = participants.find((p) =>
      [p.id, p.phoneNumber, p.lid].some(
        (j) => j && jidNormalizedUser(j) === m.jid,
      ),
    );
    return p ? { ...m, jid: jidNormalizedUser(p.id), inChat: true } : m;
  });
}

// What one outgoing text message must carry for its tags to render as tags.
//
// A person: WhatsApp draws a tag only where the text reads "@<user part of a
// jid in mentionedJid>", and swaps in the name each reader saved. So the
// "@<input>" the caller typed is rewritten to that user part - but ONLY for a
// member of this chat (`inChat`). For anyone else no tag can render, and the
// rewrite would print their raw number to people who could not see it.
//
// Everyone: the text keeps the literal "@all" and the message carries
// Baileys' `mentionAll` (contextInfo.nonJidMentions = 1); no member list.
// Where WhatsApp will not honour that tag the caller passes `allJids`, and
// the chunk that says "@all" carries that member list instead (as 0.26.2 did).
export function mentionContent(
  text: string,
  pairs: MentionPair[],
  all = false,
  allJids?: string[],
): { text: string; mentions?: string[]; mentionAll?: true } {
  let mentions = mentionsForChunk(text, pairs);
  // Matched against ALL pairs, rewritten only for members: a longer name
  // whose owner is not in the chat must still win its own text, or a
  // member's shorter name would be written into it. Anyone else keeps the
  // id exactly as typed, minus a JID domain (see JID_DOMAIN).
  if (pairs.length) {
    const { re, pairOf } = pairMatcher(pairs);
    text = text.replace(re, (_hit, input: string) => {
      const m = pairOf(input);
      return m?.inChat ? `@${m.jid.split("@")[0]}` : `@${input}`;
    });
  }
  const allRe = inputRe("all", "gi");
  const tagAll = all && allRe.test(text);
  const byList = tagAll && !!allJids?.length;
  if (byList) mentions = [...new Set([...(mentions ?? []), ...allJids])];
  return {
    text: tagAll ? text.replace(allRe, "@all") : text,
    ...(mentions && { mentions }),
    ...(tagAll && !byList && { mentionAll: true as const }),
  };
}

// A long reply is split into chunks; only attach a mention to the chunk whose
// text actually references it, so nobody gets pinged once per chunk. Matches
// against the original input the caller typed, not the resolved JID —
// resolution can silently swap a bare number for a cached LID with a
// different local part, and matching on that instead used to drop the
// mention from every chunk whenever a mapping happened to be cached. The
// match requires a word-character boundary after the input, not just a
// digit one: that covers a shorter numeric id that's a text-prefix of a
// longer one ("6123" vs "61234567") *and* a name that's a text-prefix of a
// longer word ("Akash" vs "Akashi") now that names go through this path too.
// Case-insensitive: resolveByName() matches a name regardless of casing, so
// the caller can resolve via "Akash" but write "@akash" mid-sentence
// without the mismatch silently dropping the mention - a gap that didn't
// exist before names, since digits have no case.
export function mentionsForChunk(
  text: string,
  all: MentionPair[],
): string[] | undefined {
  if (!all.length) return undefined;
  const { re, pairOf } = pairMatcher(all);
  const jids = [...text.matchAll(re)].flatMap((hit) => {
    const m = pairOf(hit[1]);
    return m ? [m.jid] : [];
  });
  return jids.length ? [...new Set(jids)] : undefined;
}
