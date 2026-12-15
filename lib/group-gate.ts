// gate()'s rules for a message in a configured group, moved out of server.ts
// (which connects to WhatsApp on import) so they can be tested. Poll votes
// and reactions go through gate() too, and count a "no-mention" drop as
// allowed (server.ts's pollVoteAllowed), so these rules decide them as well.

export type GroupGateResult =
  | { action: "deliver" }
  | { action: "drop"; reason?: "no-mention"; keepContext?: boolean };

export function groupGate(
  policy: { requireMention?: boolean; allowFrom?: string[]; context?: boolean },
  senderJid: string,
  mentioned: () => boolean,
  isAllowed: (jid: string, allowList: string[]) => boolean,
): GroupGateResult {
  const groupAllowFrom = policy.allowFrom ?? [];
  if (groupAllowFrom.length > 0 && !isAllowed(senderJid, groupAllowFrom)) {
    return { action: "drop" };
  }
  const requireMention = policy.requireMention ?? false;
  if (requireMention && !mentioned()) {
    // The one drop the log CAN keep (see handleMessage): the group is
    // configured and the sender is allowed, the message just was not for us.
    // Unless the owner opted this group out (`context: false`), in which
    // case even this drop stores nothing - decided here, where the policy
    // is already in hand, so handleMessage never re-reads access for a drop.
    return {
      action: "drop",
      reason: "no-mention",
      keepContext: policy.context !== false,
    };
  }
  return { action: "deliver" };
}
