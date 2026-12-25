import { Boom } from "@hapi/boom";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  mock,
  spyOn,
  test,
} from "bun:test";
import { createCipheriv, randomBytes } from "node:crypto";
import {
  assertMediaContent,
  decodeMediaRetryNode,
  downloadMediaMessage,
  encryptMediaRetryRequest,
  getMediaKeys,
  proto,
  type MediaType,
  type WAMessage,
} from "@whiskeysockets/baileys";
import {
  fetchMedia,
  mediaFile,
  fileToFetch,
  packMedia,
  unpackMedia,
} from "./saved-media";

const ASHA = "886911111111@s.whatsapp.net";
const ME = "886933333333@s.whatsapp.net";
const FAMILY = "120363000000000001@g.us";

const OLD = `/v/t62.7118-24/${"1".repeat(60)}_n.enc?ccb=11-4&oh=${"a".repeat(60)}&oe=65F0C0DE&_nc_sid=5e03e0`;
const address = (path: string) => `https://mmg.whatsapp.net${path}`;

/** WhatsApp's file servers: what is stored at an address, or the HTTP error it
 *  answers with. Everything on this side of the network is Baileys' own. */
const servers = new Map<string, Buffer | number>();

let network: ReturnType<typeof spyOn>;
beforeEach(() => {
  servers.clear();
  network = spyOn(globalThis, "fetch");
  network.mockImplementation((async (url: string) => {
    const answer = servers.get(url) ?? 404;
    return typeof answer === "number"
      ? new Response("", { status: answer })
      : new Response(new Uint8Array(answer));
  }) as unknown as typeof fetch);
});
afterEach(() => network.mockRestore());

/** Puts a file on the servers the way the sender's phone does, and returns the
 *  fields its message carries. */
async function uploaded(file: string, as: MediaType = "image") {
  const mediaKey = randomBytes(32);
  const { cipherKey, iv } = await getMediaKeys(mediaKey, as);
  const cipher = createCipheriv("aes-256-cbc", cipherKey, iv);
  const sealed = [cipher.update(file), cipher.final(), Buffer.alloc(10)];
  servers.set(address(OLD), Buffer.concat(sealed));
  return {
    url: address(OLD),
    directPath: OLD,
    mediaKey,
    fileSha256: Buffer.alloc(32, 1),
    fileEncSha256: Buffer.alloc(32, 2),
    fileLength: file.length,
  };
}

/** The message as it reaches this server: decoded from WhatsApp's own format. */
function received(message: proto.IMessage, extra: Partial<WAMessage> = {}) {
  const msg = {
    key: { remoteJid: ASHA, id: "3EB0A1", fromMe: false },
    messageTimestamp: 1_709_400_000,
    pushName: "Asha",
    message,
    ...extra,
  };
  return proto.WebMessageInfo.decode(
    proto.WebMessageInfo.encode(msg).finish(),
  ) as WAMessage;
}

/** Into the database and out again. */
function saved(msg: WAMessage): WAMessage {
  const bytes = packMedia(msg);
  expect(bytes).toBeDefined();
  return unpackMedia(new Uint8Array(bytes!));
}

const download = (msg: WAMessage) => downloadMediaMessage(msg, "buffer", {});

/** What a message holds, field by field: bytes as base64, numbers as numbers. */
const plain = (msg: WAMessage) =>
  proto.Message.toObject(msg.message as proto.Message, {
    bytes: String,
    longs: Number,
  });

/** Who the phone is told the message is from, in Baileys' own request. */
function askedFor(msg: WAMessage) {
  const { mediaKey } = assertMediaContent(msg.message);
  const receipt = encryptMediaRetryRequest(msg.key, mediaKey!, ME);
  const parts = receipt.content as { tag: string; attrs: object }[];
  return {
    id: receipt.attrs.id,
    ...parts.find((part) => part.tag === "rmr")!.attrs,
  };
}

describe("a saved message", () => {
  test.each<[string, string, MediaType, object]>([
    ["a photo", "imageMessage", "image", { mimetype: "image/jpeg" }],
    ["a video", "videoMessage", "video", { mimetype: "video/mp4" }],
    [
      "a voice note",
      "audioMessage",
      "audio",
      { mimetype: "audio/ogg; codecs=opus", ptt: true },
    ],
    ["an audio file", "audioMessage", "audio", { mimetype: "audio/mpeg" }],
    [
      "a document",
      "documentMessage",
      "document",
      { mimetype: "application/pdf", fileName: "Rent March.pdf" },
    ],
    ["a sticker", "stickerMessage", "sticker", { mimetype: "image/webp" }],
    ["a round video note", "ptvMessage", "ptv", { mimetype: "video/mp4" }],
  ])("%s can be downloaded and asked for again", async (_, type, as, own) => {
    const original = received(
      { [type]: { ...own, ...(await uploaded("the file itself", as)) } },
      {
        key: {
          remoteJid: FAMILY,
          id: "3EB0A1",
          fromMe: false,
          participant: ASHA,
        },
      },
    );
    const msg = saved(original);

    expect((await download(msg)).toString()).toBe("the file itself");
    expect(askedFor(msg)).toEqual({
      id: "3EB0A1",
      jid: FAMILY,
      from_me: "false",
      participant: ASHA,
    });
    // Baileys refuses to ask for a ptvMessage, so that one comes back as a video.
    const kept = type === "ptvMessage" ? "videoMessage" : type;
    expect(plain(msg)).toEqual({ [kept]: plain(original)[type] });
  });

  test("one the user sent is asked for as their own", async () => {
    const msg = received(
      { imageMessage: await uploaded("mine") },
      {
        key: { remoteJid: ASHA, id: "3EB0A1", fromMe: true },
      },
    );
    expect(askedFor(saved(msg))).toEqual({
      id: "3EB0A1",
      jid: ASHA,
      from_me: "true",
      participant: undefined,
    });
  });

  test("the sender is kept when only the message around the key names them", async () => {
    const msg = received(
      { imageMessage: await uploaded("from history") },
      {
        key: { remoteJid: FAMILY, id: "3EB0A1", fromMe: false },
        participant: ASHA,
      },
    );
    expect(askedFor(saved(msg))).toMatchObject({ participant: ASHA });
  });

  test.each<[string, (media: object) => proto.IMessage]>([
    [
      "a disappearing photo",
      (media) => ({ ephemeralMessage: { message: { imageMessage: media } } }),
    ],
    [
      "a photo in an album",
      (media) => ({
        messageContextInfo: { messageAssociation: { associationType: 1 } },
        associatedChildMessage: { message: { imageMessage: media } },
      }),
    ],
    [
      "a company's picture with text",
      (media) => ({
        templateMessage: {
          hydratedTemplate: {
            imageMessage: media,
            hydratedContentText: "Sale",
          },
        },
      }),
    ],
    [
      "a picture with buttons",
      (media) => ({
        buttonsMessage: { imageMessage: media, contentText: "Yes or no?" },
      }),
    ],
  ])("%s is taken out of what it is wrapped in", async (_, wrap) => {
    const msg = saved(received(wrap(await uploaded("inside"))));
    expect((await download(msg)).toString()).toBe("inside");
    expect(askedFor(msg)).toMatchObject({ id: "3EB0A1" });
  });

  test("a document sent with a caption, in a disappearing chat", async () => {
    const documentMessage = {
      ...(await uploaded("the lease", "document")),
      fileName: "Lease.pdf",
      caption: "sign here",
    };
    const msg = saved(
      received({
        ephemeralMessage: {
          message: {
            documentWithCaptionMessage: { message: { documentMessage } },
          },
        },
      }),
    );
    expect((await download(msg)).toString()).toBe("the lease");
    expect(msg.message?.documentMessage?.fileName).toBe("Lease.pdf");
  });

  test("takes a few hundred bytes, whatever else the message carries", async () => {
    const media = await uploaded("small");
    const bytes = packMedia(
      received({
        imageMessage: {
          ...media,
          mimetype: "image/jpeg",
          caption: "what a day ".repeat(300),
          jpegThumbnail: randomBytes(20_000),
          contextInfo: {
            stanzaId: "3EB0B2",
            participant: ASHA,
            quotedMessage: { conversation: "how was it? ".repeat(300) },
          },
        },
      }),
    )!;
    expect(bytes.length).toBeLessThan(1000);
    expect((await download(unpackMedia(bytes))).toString()).toBe("small");
  });

  test.each(["url", "directPath"] as const)(
    "one address is enough: %s",
    async (only) => {
      const { [only]: kept, mediaKey } = await uploaded("still there");
      const msg = received({ imageMessage: { [only]: kept, mediaKey } });
      expect((await download(saved(msg))).toString()).toBe("still there");
    },
  );
});

describe("nothing is kept of", () => {
  const media = {
    url: address(OLD),
    directPath: OLD,
    mediaKey: Buffer.alloc(32, 7),
    mimetype: "image/jpeg",
  };
  const photo = { imageMessage: media };

  test("(the photo these are made from is one that is kept)", () => {
    expect(packMedia(received(photo))).toBeDefined();
  });

  test.each<[string, proto.IMessage]>([
    ["wrapped, first kind", { viewOnceMessage: { message: photo } }],
    ["wrapped, second kind", { viewOnceMessageV2: { message: photo } }],
    [
      "wrapped, voice note",
      { viewOnceMessageV2Extension: { message: { audioMessage: media } } },
    ],
    [
      "in a disappearing chat",
      {
        ephemeralMessage: {
          message: { viewOnceMessageV2: { message: photo } },
        },
      },
    ],
    ["marked photo", { imageMessage: { ...media, viewOnce: true } }],
    ["marked video", { videoMessage: { ...media, viewOnce: true } }],
    ["marked voice note", { audioMessage: { ...media, viewOnce: true } }],
    [
      "marked photo in a disappearing chat",
      {
        ephemeralMessage: {
          message: { imageMessage: { ...media, viewOnce: true } },
        },
      },
    ],
  ])("media sent to be seen once: %s", (_, message) => {
    expect(packMedia(received(message))).toBeUndefined();
  });

  test.each<[string, proto.IMessage | undefined]>([
    ["a text", { conversation: "hi" }],
    ["a message that could not be decrypted", undefined],
    ["a photo without its key", { imageMessage: { ...media, mediaKey: null } }],
    [
      "a photo with an empty key",
      { imageMessage: { ...media, mediaKey: Buffer.alloc(0) } },
    ],
    [
      "a photo without an address",
      { imageMessage: { ...media, url: null, directPath: null } },
    ],
    [
      "a photo with an empty address",
      { imageMessage: { ...media, url: "", directPath: "" } },
    ],
  ])("%s", (_, message) => {
    expect(packMedia(received(message as proto.IMessage))).toBeUndefined();
  });
});

describe("a photo that answers one sent to be seen once", () => {
  test("is kept: the mark is on the other message", async () => {
    const msg = received({
      imageMessage: {
        ...(await uploaded("mine to keep")),
        contextInfo: {
          quotedMessage: {
            viewOnceMessageV2: {
              message: { imageMessage: { viewOnce: true } },
            },
          },
        },
      },
    });
    expect((await download(saved(msg))).toString()).toBe("mine to keep");
  });
});

describe("mediaFile", () => {
  const PDF = "application/pdf";
  const ZIP = "application/zip";
  const file = (message: proto.IMessage) => mediaFile(received(message));
  const document = (fileName: string | undefined, mimetype: string) =>
    file({ documentMessage: { fileName, mimetype } })?.ext;

  test.each<[string, proto.IMessage, [string, string, string]]>([
    [
      "a photo",
      { imageMessage: { mimetype: "image/png" } },
      ["image", "image/png", ".png"],
    ],
    [
      "a video",
      { videoMessage: { mimetype: "video/quicktime" } },
      ["video", "video/quicktime", ".mov"],
    ],
    [
      "a round video note",
      { ptvMessage: { mimetype: "video/mp4" } },
      ["video", "video/mp4", ".mp4"],
    ],
    [
      "a voice note",
      { audioMessage: { mimetype: "audio/ogg; codecs=opus", ptt: true } },
      ["voice", "audio/ogg; codecs=opus", ".ogg"],
    ],
    [
      "an audio file",
      { audioMessage: { mimetype: "audio/mpeg" } },
      ["audio", "audio/mpeg", ".mp3"],
    ],
    [
      "a document",
      { documentMessage: { mimetype: PDF, fileName: "Rent March.pdf" } },
      ["document", PDF, ".pdf"],
    ],
    [
      "a sticker",
      { stickerMessage: { mimetype: "image/webp" } },
      ["sticker", "image/webp", ".webp"],
    ],
    [
      "a disappearing photo",
      {
        ephemeralMessage: {
          message: { imageMessage: { mimetype: "image/jpeg" } },
        },
      },
      ["image", "image/jpeg", ".jpg"],
    ],
    [
      "a photo that does not say its type",
      { imageMessage: {} },
      ["image", "image/jpeg", ".jpg"],
    ],
    [
      "a video that does not",
      { videoMessage: {} },
      ["video", "video/mp4", ".mp4"],
    ],
    [
      "a voice note that does not",
      { audioMessage: { ptt: true } },
      ["voice", "audio/ogg; codecs=opus", ".ogg"],
    ],
    [
      "a sticker that does not",
      { stickerMessage: {} },
      ["sticker", "image/webp", ".webp"],
    ],
    [
      "a document that does not",
      { documentMessage: {} },
      ["document", "application/octet-stream", ".bin"],
    ],
  ])("%s", (_, message, [kind, mime, ext]) => {
    expect(file(message)).toMatchObject({ kind, mime, ext });
  });

  test("nothing for a message without a file", () => {
    expect(file({ conversation: "photo.jpg" })).toBeUndefined();
  });

  test("a saved message is named like the one that came in", async () => {
    const audioMessage = {
      ...(await uploaded("hello", "audio")),
      mimetype: "audio/ogg; codecs=opus",
      ptt: true,
    };
    const documentMessage = { fileName: "Route plan.pdf" };
    expect(mediaFile(received({ documentMessage }))?.name).toBe(
      "Route plan.pdf",
    );
    expect(mediaFile(saved(received({ audioMessage })))).toEqual({
      kind: "voice",
      mime: "audio/ogg; codecs=opus",
      ext: ".ogg",
    });
  });

  test("a nameless document goes by its type", () => {
    const office = "application/vnd.openxmlformats-officedocument";
    const want = {
      "image/jpeg": ".jpg",
      "image/png": ".png",
      "image/webp": ".webp",
      "image/gif": ".gif",
      "image/heic": ".heic",
      "image/svg+xml": ".svg",
      "video/mp4": ".mp4",
      "video/3gpp": ".3gp",
      "video/quicktime": ".mov",
      "video/webm": ".webm",
      "video/x-matroska": ".mkv",
      "audio/ogg": ".ogg",
      "audio/mpeg": ".mp3",
      "audio/mp4": ".m4a",
      "audio/aac": ".aac",
      "audio/amr": ".amr",
      "audio/wav": ".wav",
      [PDF]: ".pdf",
      [`${office}.wordprocessingml.document`]: ".docx",
      [`${office}.spreadsheetml.sheet`]: ".xlsx",
      [`${office}.presentationml.presentation`]: ".pptx",
      "application/msword": ".doc",
      "application/vnd.ms-excel": ".xls",
      "application/vnd.ms-powerpoint": ".ppt",
      "application/vnd.oasis.opendocument.text": ".odt",
      "application/rtf": ".rtf",
      "text/plain": ".txt",
      "text/csv": ".csv",
      "text/comma-separated-values": ".csv",
      "text/html": ".html",
      "text/vcard": ".vcf",
      "text/x-vcard": ".vcf",
      "text/calendar": ".ics",
      "application/json": ".json",
      "application/xml": ".xml",
      [ZIP]: ".zip",
      "application/x-zip-compressed": ".zip",
      "application/vnd.rar": ".rar",
      "application/x-7z-compressed": ".7z",
      "application/gzip": ".gz",
      "application/vnd.android.package-archive": ".apk",
      "Text/CSV; charset=utf-8": ".csv",
      "application/x-nobody-knows": ".bin",
    };
    const got = Object.keys(want).map((mime) => [
      mime,
      document(undefined, mime),
    ]);
    expect(Object.fromEntries(got)).toEqual(want);
  });

  test.each([
    ["notes.md", ".md"],
    ["Budget 2024.XLSX", ".XLSX"],
    ["backup.tar.gz", ".gz"],
    ["photos.7z", ".7z"],
    ["scan.jpeg2000", ".jpeg2000"],
  ])("a document keeps its own extension: %s", (name, ext) => {
    expect(document(name, "text/plain")).toBe(ext);
  });

  test("a date at the end of its name is not one", () => {
    expect(document("Invoice 12.05.2024", PDF)).toBe(".pdf");
    // With no known type there is nothing better: part 1 of a split archive.
    expect(document("backup.zip.001", "application/octet-stream")).toBe(".001");
  });

  // The sender chooses the name, and this ends up in a path.
  test.each([
    "../../x",
    "a.pdf/../../b",
    "a.pdf\\..\\b",
    "a.pdf/",
    "report",
    "report.",
    "..",
    "",
    "a.p\ndf",
    "a.pdf\n",
    "a.pdf\0",
    "a.pdf\0.p/x",
    "a.\u202efdp",
    "a.\uff30\uff24\uff26", // full-width letters
    "a.\u212a", // the Kelvin sign: a k to a match that is blind to case
    "a.extension", // nine letters
    `a.${"x".repeat(60)}`,
  ])("a name without a plain extension gives nothing: %j", (name) => {
    expect(document(name, ZIP)).toBe(".zip");
    expect(document(name, "application/octet-stream")).toBe(".bin");
  });

  test.each(["constructor", "__proto__", "image/../../x", "image/png/../x"])(
    "nor does a type that is none: %s",
    (mimetype) => {
      expect(file({ imageMessage: { mimetype } })?.ext).toBe(".bin");
    },
  );
});

describe("fetchMedia", () => {
  const NEW = "/v/t62.7118-24/2_n.enc?oe=66F0C0DE";
  const gone = (statusCode: number) =>
    new Boom("Failed to fetch stream", { statusCode });

  /** An old message whose file the servers have dropped, and a phone that still
   *  has it. The phone is asked the way Baileys' updateMediaMessage does it: the
   *  new address is written into the very message that was handed over. */
  async function dropped({
    status = 410,
    as = "image" as MediaType,
    wrap = (media: object): proto.IMessage => ({ imageMessage: media }),
  } = {}) {
    const msg = received(wrap(await uploaded("an old photo", as)));
    const file = servers.get(address(OLD))!;
    servers.set(address(OLD), status);
    const source = {
      download: mock(download),
      askPhone: mock(async (asked: WAMessage) => {
        const content = assertMediaContent(asked.message);
        encryptMediaRetryRequest(asked.key, content.mediaKey!, ME);
        content.directPath = NEW;
        content.url = address(NEW);
        servers.set(address(NEW), file);
        return asked;
      }),
      phoneWaitMs: 30_000,
    };
    return { msg, source };
  }

  test("a file the servers still have: the phone is left alone", async () => {
    const { source } = await dropped();
    const msg = received({ imageMessage: await uploaded("a new photo") });
    const got = await fetchMedia(msg, source);
    expect(got.data.toString()).toBe("a new photo");
    expect(got.asked).toBe(false);
    expect(got.message).toBe(msg);
    expect(source.askPhone).not.toHaveBeenCalled();
  });

  test.each([403, 404, 410])(
    "HTTP %i: the phone is asked once, and the new address handed back",
    async (status) => {
      const { msg, source } = await dropped({ status });
      const got = await fetchMedia(msg, source);
      expect(got.data.toString()).toBe("an old photo");
      expect(got.asked).toBe(true);
      expect(source.askPhone).toHaveBeenCalledTimes(1);
      // Saved again, it opens without the phone.
      expect((await download(saved(got.message))).toString()).toBe(
        "an old photo",
      );
    },
  );

  test.each([403, 404, 410])(
    "%i in the error's own status counts too",
    async (status) => {
      const { msg, source } = await dropped();
      const download = mock(async (msg: WAMessage) => {
        if (!source.askPhone.mock.calls.length)
          throw Object.assign(new Error("gone"), { status });
        return source.download(msg);
      });
      const got = await fetchMedia(msg, { ...source, download });
      expect(got.data.toString()).toBe("an old photo");
      expect(source.askPhone).toHaveBeenCalledTimes(1);
    },
  );

  test.each<[string, Error]>([
    ["HTTP 500", gone(500)],
    ["no network", new TypeError("fetch failed")],
    ["a message Baileys cannot download", new Boom("not a media message")],
  ])("%s is passed on without asking the phone", async (_, error) => {
    const { msg, source } = await dropped();
    const download = async () => {
      throw error;
    };
    const failure = fetchMedia(msg, { ...source, download });
    expect(await failure.catch((err) => err)).toBe(error);
    expect(source.askPhone).not.toHaveBeenCalled();
  });

  test("a file dropped again right after the upload is not asked for twice", async () => {
    const { msg, source } = await dropped();
    const askPhone = mock(async (asked: WAMessage) => {
      const fresh = await source.askPhone(asked);
      servers.set(address(NEW), 410);
      return fresh;
    });
    await expect(fetchMedia(msg, { ...source, askPhone })).rejects.toThrow(NEW);
    expect(askPhone).toHaveBeenCalledTimes(1);
    expect(source.download).toHaveBeenCalledTimes(2);
  });

  test("the caller's message keeps its old address", async () => {
    const { msg, source } = await dropped({
      wrap: (media) => ({
        ephemeralMessage: { message: { imageMessage: media } },
      }),
    });
    const before = plain(msg);
    const { message } = await fetchMedia(msg, source);
    expect(plain(message)).not.toEqual(before);
    expect(plain(msg)).toEqual(before);
  });

  test("a round video note that is not saved yet can be asked for", async () => {
    const { msg, source } = await dropped({
      as: "ptv",
      wrap: (media) => ({ ptvMessage: media }),
    });
    const got = await fetchMedia(msg, source);
    expect(got.data.toString()).toBe("an old photo");
    expect((await download(saved(got.message))).toString()).toBe(
      "an old photo",
    );
  });

  test("a photo sent to be seen once is still not kept after asking", async () => {
    const { msg, source } = await dropped({
      wrap: (media) => ({
        viewOnceMessageV2: { message: { imageMessage: media } },
      }),
    });
    const got = await fetchMedia(msg, source);
    expect(got.data.toString()).toBe("an old photo");
    expect(packMedia(got.message)).toBeUndefined();
  });

  describe("when the phone does not send it", () => {
    beforeEach(() => void jest.useFakeTimers());
    afterEach(() => void jest.useRealTimers());

    const settle = async () => {
      for (let i = 0; i < 20; i++) await Promise.resolve();
    };
    /** fetchMedia for a dropped file, with only the phone's part to fill in. */
    const ask = (askPhone: () => Promise<WAMessage>) => {
      const result: { error?: Error } = {};
      const download = async () => {
        throw gone(410);
      };
      void fetchMedia(received({ imageMessage: {} }), {
        download,
        askPhone,
        phoneWaitMs: 30_000,
      }).catch((error) => (result.error = error));
      return result;
    };

    test("a silent phone gets phoneWaitMs, then the user is told what to do", async () => {
      const result = ask(() => new Promise(() => {}));
      await settle();
      jest.advanceTimersByTime(29_999);
      await settle();
      expect(result.error).toBeUndefined();

      jest.advanceTimersByTime(1);
      await settle();
      expect(result.error?.message).toMatch(/phone did not answer.*try again/);
      expect(jest.getTimerCount()).toBe(0);
    });

    test("a phone that fails after that troubles nobody", async () => {
      let fail!: (error: Error) => void;
      const result = ask(() => new Promise((_, reject) => (fail = reject)));
      await settle();
      jest.advanceTimersByTime(30_000);
      await settle();
      // Unhandled, this would fail the run.
      fail(new Error("Connection Closed"));
      await settle();
      expect(result.error?.message).toContain("did not answer");
    });

    test.each<[string, Error]>([
      [
        "in its answer",
        new Boom("Media re-upload failed by device (NOT_FOUND)", {
          statusCode: 404,
        }),
      ],
      [
        "with an error code",
        decodeMediaRetryNode({
          tag: "notification",
          attrs: { id: "3EB0A1" },
          content: [
            { tag: "rmr", attrs: { jid: ASHA, from_me: "false" } },
            { tag: "error", attrs: { code: "2" } },
          ],
        }).error!,
      ],
    ])("a phone without the file says so %s", async (_, error) => {
      const result = ask(() => Promise.reject(error));
      await settle();
      expect(result.error?.message).toMatch(/phone no longer has it/);
      expect(result.error?.cause).toBe(error);
      expect(jest.getTimerCount()).toBe(0);
    });

    test.each<[string, Error]>([
      [
        "another failure of the phone",
        new Boom("Media re-upload failed by device (GENERAL_ERROR)", {
          statusCode: 418,
        }),
      ],
      [
        "a connection that closed",
        new Boom("Connection Closed", { statusCode: 428 }),
      ],
    ])("%s is passed on as it is", async (_, error) => {
      const result = ask(() => Promise.reject(error));
      await settle();
      expect(result.error).toBe(error);
      expect(jest.getTimerCount()).toBe(0);
    });

    test("no timer is left once the phone has answered", async () => {
      const { msg, source } = await dropped();
      expect((await fetchMedia(msg, source)).asked).toBe(true);
      expect(jest.getTimerCount()).toBe(0);
    });
  });
});

// The sender's app writes the address. A server outside WhatsApp would learn
// the user's IP address, and one in their own network could be reached.
describe("fileToFetch", () => {
  const photo = (media: proto.Message.IImageMessage) =>
    received({ imageMessage: { mediaKey: randomBytes(32), ...media } });

  test.each([
    "https://files.example/x",
    "https://192.168.0.1/x",
    "http://mmg.whatsapp.net/x",
    "https://mmg.whatsapp.net.files.example/x",
    "https://mmg.whatsapp.net@files.example/x",
    "https://notwhatsapp.net/x",
    "no address at all",
  ])("%s is not used", (url) => {
    expect(fileToFetch(photo({ url, directPath: OLD })).host).toBe(
      "mmg.whatsapp.net",
    );
    expect(() => fileToFetch(photo({ url })).host).toThrow(
      "WhatsApp's servers",
    );
  });

  test.each(["@files.example/x", ".files.example/x", ":x@files.example/x"])(
    "a path that would change the server is refused: %s",
    (directPath) => {
      for (const url of [undefined, address(OLD)])
        expect(() => fileToFetch(photo({ url, directPath })).host).toThrow(
          "WhatsApp's servers",
        );
    },
  );

  test("another server of WhatsApp's own is kept", () => {
    const url = "https://media-sin6-1.cdn.whatsapp.net/x";
    for (const directPath of [undefined, OLD])
      expect(fileToFetch(photo({ url, directPath })).host).toBe(
        "media-sin6-1.cdn.whatsapp.net",
      );
    expect(fileToFetch(photo({ directPath: OLD })).host).toBe(
      "mmg.whatsapp.net",
    );
  });

  test("a message without a file has none", () => {
    expect(() => fileToFetch(received({ conversation: "hi" })).host).toThrow(
      "no file",
    );
  });

  test("Baileys fetches the file from there", async () => {
    const media = await uploaded("a cat");
    const msg = received({
      imageMessage: { ...media, url: "https://files.example/cat" },
    });
    const { message, host } = fileToFetch(msg);
    const file = await downloadMediaMessage(message, "buffer", { host });
    expect(file.toString()).toBe("a cat");
    expect(network.mock.calls.map(([url]) => String(url))).toEqual([
      address(OLD),
    ]);
  });

  // Baileys takes the first part of a message, whatever else is in it.
  test("only the file that was looked at is fetched, not another one beside it", async () => {
    const media = await uploaded("a cat");
    const elsewhere = { url: "http://192.168.1.1/x", directPath: "@a.example" };
    const { key } = received({});
    const { message, host } = fileToFetch({
      key,
      message: {
        documentMessage: { ...media, ...elsewhere },
        imageMessage: media,
      },
    });
    const file = await downloadMediaMessage(message, "buffer", { host });
    expect(file.toString()).toBe("a cat");
    expect(network.mock.calls.map(([url]) => String(url))).toEqual([
      address(OLD),
    ]);
  });
});
