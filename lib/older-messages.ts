// Reading further back than what is saved: asks the phone for the messages
// before the oldest known one, a page at a time. The phone does not reply to
// the request itself. Its messages come later, as a piece of history of their
// own, or never when it is off: so what comes in has to be matched with what
// was asked, and every wait needs an end. The request and the answers are
// injected, so this is testable without server.ts's connect-on-import side
// effects.

/** The oldest message known in a chat: the phone sends what came before it. */
export type Anchor = {
  chat: string;
  id: string;
  fromMe: boolean;
  ts: number; // epoch ms
};

/** One ON_DEMAND history answer, already saved. */
export type OlderAnswer = {
  session?: string; // the request's id, when the phone gives it
  chats: string[]; // wire jids it is about
  oldest?: Anchor; // the oldest message in it, also one with nothing to read
  saved: number; // messages that were new
  end: boolean; // the phone says there is nothing before these
};

export type OlderResult = {
  saved: number;
  why: "enough" | "start" | "silent" | "time"; // start: beginning of the chat
};

const PAGE = 50; // WhatsApp's own page size

export class OlderMessages {
  private last: Promise<unknown> = Promise.resolve();
  private hear?: (answer: OlderAnswer) => void; // set while a request is open

  constructor(
    private readonly deps: {
      /** Sends one request, and resolves to its id. */
      ask(count: number, anchor: Anchor): Promise<string | undefined>;
      /** How long one answer may take. */
      answerMs: number;
      /** How long one fetch may take, from its own turn on. */
      totalMs: number;
      now?: () => number;
    },
  ) {}

  /** Asks for older messages until `enough` says so, or there is no more to
   *  get. One fetch at a time: an answer that comes without a session could
   *  belong to either of two. */
  fetch(
    from: Anchor,
    enough: (state: { saved: number; oldest: Anchor }) => boolean,
  ): Promise<OlderResult> {
    const result = this.last.then(() => this.run(from, enough));
    this.last = result.catch(() => {}); // a failed one must not stop the next
    return result;
  }

  /** The server hands over every ON_DEMAND answer here, after saving it. */
  answered(answer: OlderAnswer): void {
    this.hear?.(answer);
  }

  private async run(
    from: Anchor,
    enough: (state: { saved: number; oldest: Anchor }) => boolean,
  ): Promise<OlderResult> {
    const { answerMs, totalMs, now = Date.now } = this.deps;
    const deadline = now() + totalMs;
    const answeredFrom = new Set<string>(); // message ids
    let oldest = from;
    let saved = 0;
    let left = totalMs;
    while (!enough({ saved, oldest })) {
      if (left <= 0) return { saved, why: "time" };
      const answer = await this.page(oldest, Math.min(answerMs, left));
      // A phone that did answer before and got less than its full time for
      // this page is not silent, the fetch is out of time.
      if (!answer)
        return {
          saved,
          why: answeredFrom.size && left < answerMs ? "time" : "silent",
        };
      answeredFrom.add(oldest.id);
      saved += answer.saved;
      const next = answer.oldest;
      // The same second can still be further back: WhatsApp stamps whole
      // seconds, and forwards arrive in bursts. Not a message asked from
      // before, though, or two of one second would send this in circles.
      const older =
        next &&
        (next.ts < oldest.ts ||
          (next.ts === oldest.ts && !answeredFrom.has(next.id)));
      if (!older || answer.end) return { saved, why: "start" };
      oldest = next;
      left = deadline - now();
    }
    return { saved, why: "enough" };
  }

  /** One request and its answer. Undefined when none came within `ms`. */
  private async page(
    anchor: Anchor,
    ms: number,
  ): Promise<OlderAnswer | undefined> {
    const { promise, resolve } = Promise.withResolvers<
      OlderAnswer | undefined
    >();
    // An answer can overtake the request's own id, so everything heard is
    // kept until there is an id to compare it with.
    const heard: OlderAnswer[] = [];
    let request: { id?: string } | undefined;
    const match = () => {
      if (!request) return;
      const { id } = request;
      const mine = heard.find(({ session, chats }) =>
        id && session ? session === id : chats.includes(anchor.chat),
      );
      if (mine) resolve(mine);
    };
    this.hear = (answer) => {
      heard.push(answer);
      match();
    };
    const timer = setTimeout(resolve, ms);
    try {
      const sent = this.deps.ask(PAGE, anchor).then((id) => {
        request = { id };
        match();
      });
      // Whichever is first: a request can hang on a dead connection.
      await Promise.race([sent, promise]);
      return await promise;
    } finally {
      clearTimeout(timer);
      this.hear = undefined;
    }
  }
}
