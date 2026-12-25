// TEST ONLY: casts a poll vote the way WhatsApp does.
import { randomBytes } from "node:crypto";
import { aesEncryptGCM, hmacSign, proto } from "@whiskeysockets/baileys";
import { optionHash } from "./polls";

// What a voter's phone does: seal the picked options' hashes with a key
// derived from the poll's secret and the creator/voter jids as it sees them.
export function sealVote(
  picked: string[],
  ctx: { pollId: string; creator: string; voter: string; secret: Buffer },
): proto.Message.IPollEncValue {
  const sign = Buffer.concat([
    Buffer.from(ctx.pollId),
    Buffer.from(ctx.creator),
    Buffer.from(ctx.voter),
    Buffer.from("Poll Vote"),
    new Uint8Array([1]),
  ]);
  const key = hmacSign(sign, hmacSign(ctx.secret, new Uint8Array(32)));
  const iv = randomBytes(12);
  const plain = proto.Message.PollVoteMessage.encode({
    selectedOptions: picked.map(optionHash),
  }).finish();
  return {
    encPayload: aesEncryptGCM(
      plain,
      key,
      iv,
      Buffer.from(`${ctx.pollId}\u0000${ctx.voter}`),
    ),
    encIv: iv,
  };
}
