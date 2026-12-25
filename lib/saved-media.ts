// The files of old messages: photos, videos, voice notes, documents. A message
// does not hold its file, only an address on WhatsApp's servers and the key that
// opens it, so history.db keeps those two for every file (packMedia). After some
// weeks the servers drop a file; the phone often still has it and can upload it
// again (fetchMedia). The server brings the download and the phone, so nothing
// here touches the network.

import {
  DEF_MEDIA_HOST,
  extractMessageContent,
  getUrlFromDirectPath,
  proto,
  type WAMessage,
} from "@whiskeysockets/baileys";

// Baileys' names for a message with a file in it, what each is called here, and
// the type of its file when the message does not say.
const TYPES = {
  imageMessage: { kind: "image", mime: "image/jpeg" },
  videoMessage: { kind: "video", mime: "video/mp4" },
  ptvMessage: { kind: "video", mime: "video/mp4" }, // a round video note
  audioMessage: { kind: "audio", mime: "audio/ogg; codecs=opus" },
  documentMessage: { kind: "document", mime: "application/octet-stream" },
  stickerMessage: { kind: "sticker", mime: "image/webp" },
};

// Between them these two have every field used here.
type Media = proto.Message.IDocumentMessage & proto.Message.IAudioMessage;

// What goes with a download, and what the file is called by. The rest of a
// message, a thumbnail above all, can be many times as big.
const KEPT: (keyof Media)[] = [
  "url",
  "directPath",
  "mediaKey",
  "fileEncSha256",
  "fileSha256",
  "fileLength",
  "mimetype",
  "fileName",
  "ptt",
];

function mediaIn(msg: WAMessage) {
  const content = extractMessageContent(msg.message);
  const types = Object.keys(TYPES) as (keyof typeof TYPES)[];
  const type = types.find((type) => content?.[type]);
  return type && { type, media: content![type] as Media };
}

/** Is it wrapped as "to be seen once", at any depth? Baileys unwraps five times
 *  at most. What a message quotes is not looked at: that is another message. */
function wrappedOnce(
  content: proto.IMessage | null | undefined,
  depth = 0,
): boolean {
  if (!content || depth > 5) return false;
  return Object.entries(content).some(
    ([type, part]) =>
      !!part &&
      (type.startsWith("viewOnceMessage") ||
        wrappedOnce(part.message, depth + 1)),
  );
}

/** The bytes kept for a media message: its key and only the fields a download
 *  needs - no thumbnail, no caption, no quoted message. Undefined when there is
 *  nothing to download, or it was sent to be seen once. */
export function packMedia(msg: WAMessage): Uint8Array | undefined {
  const found = mediaIn(msg);
  if (!found) return undefined;
  const { type, media } = found;
  if (!media.mediaKey?.length || !(media.directPath || media.url))
    return undefined;
  if (media.viewOnce || wrappedOnce(msg.message)) return undefined;
  const { remoteJid, id, fromMe, participant } = msg.key;
  return proto.WebMessageInfo.encode({
    // In a group's history the sender can be next to the key instead of in it,
    // and the phone needs them to find the message.
    key: { remoteJid, id, fromMe, participant: participant || msg.participant },
    message: {
      // Baileys downloads a ptvMessage but refuses to ask the phone for one.
      [type === "ptvMessage" ? "videoMessage" : type]: Object.fromEntries(
        KEPT.map((field) => [field, media[field]]),
      ),
    },
  }).finish();
}

export function unpackMedia(bytes: Uint8Array): WAMessage {
  return proto.WebMessageInfo.decode(bytes) as WAMessage;
}

// A Map, because the sender's app chooses the type: "constructor" would be found
// on an object.
const EXTENSIONS = new Map(
  Object.entries({
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/png": "png",
    "image/gif": "gif",
    "image/webp": "webp",
    "image/heic": "heic",
    "image/heif": "heif",
    "image/bmp": "bmp",
    "image/tiff": "tiff",
    "image/svg+xml": "svg",
    "video/mp4": "mp4",
    "video/3gpp": "3gp",
    "video/quicktime": "mov",
    "video/webm": "webm",
    "video/x-matroska": "mkv",
    "video/x-msvideo": "avi",
    "audio/ogg": "ogg",
    "audio/opus": "opus",
    "audio/mpeg": "mp3",
    "audio/mp3": "mp3",
    "audio/mp4": "m4a",
    "audio/x-m4a": "m4a",
    "audio/aac": "aac",
    "audio/amr": "amr",
    "audio/wav": "wav",
    "audio/x-wav": "wav",
    "audio/flac": "flac",
    "application/pdf": "pdf",
    "application/msword": "doc",
    "application/vnd.ms-excel": "xls",
    "application/vnd.ms-powerpoint": "ppt",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
      "docx",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation":
      "pptx",
    "application/vnd.oasis.opendocument.text": "odt",
    "application/vnd.oasis.opendocument.spreadsheet": "ods",
    "application/vnd.oasis.opendocument.presentation": "odp",
    "application/rtf": "rtf",
    "application/epub+zip": "epub",
    "text/plain": "txt",
    "text/csv": "csv",
    "text/comma-separated-values": "csv",
    "text/html": "html",
    "text/markdown": "md",
    "text/calendar": "ics",
    "text/vcard": "vcf",
    "text/x-vcard": "vcf",
    "text/xml": "xml",
    "application/xml": "xml",
    "application/json": "json",
    "application/zip": "zip",
    "application/x-zip-compressed": "zip",
    "application/vnd.rar": "rar",
    "application/x-rar-compressed": "rar",
    "application/x-7z-compressed": "7z",
    "application/gzip": "gz",
    "application/x-gzip": "gz",
    "application/x-tar": "tar",
    "application/vnd.android.package-archive": "apk",
  }),
);

/** What to call the downloaded file: kind, mime type, extension with its dot.
 *  The sender's app chose the name and the type. `mime` is passed on as it came;
 *  `ext` ends up in a path, so it is only ever letters and digits. */
export function mediaFile(
  msg: WAMessage,
): { kind: string; mime: string; ext: string; name?: string } | undefined {
  const found = mediaIn(msg);
  if (!found) return undefined;
  const { type, media } = found;
  const mime = media.mimetype || TYPES[type].mime;
  const known = EXTENSIONS.get(mime.split(";")[0]!.trim().toLowerCase());
  const own = /\.([a-z0-9]{1,8})$/i.exec(media.fileName ?? "")?.[1];
  // "Invoice 12.05.2024" ends in a date, not in a type.
  const ext = own && /[a-z]/i.test(own) ? own : (known ?? own ?? "bin");
  const kind = media.ptt ? "voice" : TYPES[type].kind;
  const name = media.fileName ? { name: media.fileName } : {};
  return { kind, mime, ext: `.${ext}`, ...name };
}

function isWhatsApps(address: string | null | undefined): boolean {
  const url = URL.parse(address ?? "");
  return url?.protocol === "https:" && url.hostname.endsWith(".whatsapp.net");
}

/** A message's file and the server to fetch it from: always one of WhatsApp's.
 *  The sender's app writes the address, and any other server would learn the
 *  user's IP address, or be a machine in their own network. `message` has only
 *  the file looked at here: Baileys downloads whatever comes first in one. */
export function fileToFetch(msg: WAMessage): {
  message: WAMessage;
  host: string;
} {
  const found = mediaIn(msg);
  if (!found) throw new Error("this message has no file to download");
  const { type, media } = found;
  const { url, directPath } = media;
  const host = isWhatsApps(url) ? new URL(url!).hostname : DEF_MEDIA_HOST;
  // What Baileys is going to open. A path that does not start with a slash
  // would become part of the server's name.
  if (!isWhatsApps(directPath ? getUrlFromDirectPath(directPath, host) : url))
    throw new Error("this file is not on WhatsApp's servers");
  return { message: { key: msg.key, message: { [type]: media } }, host };
}

export type MediaSource = {
  download(msg: WAMessage): Promise<Buffer>;
  /** Asks the phone to upload the file again; resolves to the message with its new address. */
  askPhone(msg: WAMessage): Promise<WAMessage>;
  /** How long the phone gets, in ms. Baileys itself waits forever. */
  phoneWaitMs: number;
};

// What WhatsApp's servers answer once they have dropped a file.
const DROPPED = [403, 404, 410];

/** Baileys throws a Boom, which has the HTTP code in its output. Its own retry
 *  tests `error.status`, so it never gets to ask the phone. */
const codeOf = (err: any): number => err?.output?.statusCode ?? err?.status;

/** A copy to ask with, because Baileys writes the new address into the message it
 *  is given. Made through WhatsApp's own format, so that it is just what Baileys
 *  would have decoded itself. */
function copyToAsk(msg: WAMessage): WAMessage {
  const copy = unpackMedia(proto.WebMessageInfo.encode(msg).finish());
  const content = extractMessageContent(copy.message);
  if (content?.ptvMessage) {
    content.videoMessage = content.ptvMessage; // for the reason in packMedia
    delete content.ptvMessage;
  }
  return copy;
}

async function askInTime(msg: WAMessage, source: MediaSource) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      source.askPhone(msg),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                "WhatsApp's servers have dropped this file, and the phone did not answer when asked to upload it again. It has to be on and online with WhatsApp installed; try again in a while.",
              ),
            ),
          source.phoneWaitMs,
        );
      }),
    ]);
  } catch (err) {
    if (codeOf(err) !== 404) throw err;
    throw new Error(
      "WhatsApp's servers have dropped this file, and the phone no longer has it either: it was deleted there, or never downloaded. Only someone who still has it can send it again.",
      { cause: err },
    );
  } finally {
    clearTimeout(timer);
  }
}

/** Downloads a file; when WhatsApp's servers have dropped it, asks the phone once
 *  and downloads again. `asked` tells the caller to save `message` (new address). */
export async function fetchMedia(
  msg: WAMessage,
  source: MediaSource,
): Promise<{ data: Buffer; message: WAMessage; asked: boolean }> {
  try {
    return { data: await source.download(msg), message: msg, asked: false };
  } catch (err) {
    if (!DROPPED.includes(codeOf(err))) throw err;
  }
  const message = await askInTime(copyToAsk(msg), source);
  return { data: await source.download(message), message, asked: true };
}
