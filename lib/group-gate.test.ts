import { describe, expect, test } from "bun:test";
import { groupGate } from "./group-gate";

describe("groupGate", () => {
  const friend = "15551230002@s.whatsapp.net";
  const stranger = "15551230003@s.whatsapp.net";
  const isAllowed = (jid: string, list: string[]) => list.includes(jid);
  const notMentioned = () => false;
  // What pollVoteAllowed (poll votes and reactions) accepts: anything a
  // message would get through, minus the mention.
  const answerAllowed = (result: ReturnType<typeof groupGate>) =>
    result.action === "deliver" ||
    (result.action === "drop" && result.reason === "no-mention");

  test("a mention-gated group drops an unmentioned message as no-mention", () => {
    const result = groupGate(
      { requireMention: true, allowFrom: [] },
      stranger,
      notMentioned,
      isAllowed,
    );
    expect(result).toEqual({
      action: "drop",
      reason: "no-mention",
      keepContext: true,
    });
    expect(answerAllowed(result)).toBe(true);
  });

  test("a mention-gated group with restricted senders refuses the rest outright", () => {
    const policy = { requireMention: true, allowFrom: [friend] };
    const fromStranger = groupGate(policy, stranger, () => true, isAllowed);
    expect(fromStranger).toEqual({ action: "drop" });
    expect(answerAllowed(fromStranger)).toBe(false);
    // Unmentioned, from an allowed sender: a reaction or vote still counts.
    expect(
      answerAllowed(groupGate(policy, friend, notMentioned, isAllowed)),
    ).toBe(true);
    expect(groupGate(policy, friend, () => true, isAllowed)).toEqual({
      action: "deliver",
    });
  });

  test("an ungated group delivers, and the mention is never read", () => {
    const mentioned = () => {
      throw new Error("read");
    };
    expect(
      groupGate({ allowFrom: [] }, stranger, mentioned, isAllowed),
    ).toEqual({ action: "deliver" });
  });

  test("context: false keeps nothing of a no-mention drop", () => {
    expect(
      groupGate(
        { requireMention: true, context: false },
        friend,
        notMentioned,
        isAllowed,
      ),
    ).toMatchObject({ reason: "no-mention", keepContext: false });
  });
});
