// TEST ONLY. Runs the real server.ts as a linked device against a temp state
// dir, with scripts/fake-whatsapp.preload.ts standing in for WhatsApp. The
// Cloud twin of this lives inside scripts/cloud-server.test.ts.
import { spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BufferJSON } from "@whiskeysockets/baileys";

export const pause = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));

export async function until(check: () => boolean, what: string) {
  const deadline = Date.now() + 10000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await pause(25);
  }
}

export const OWN = "886900000000@s.whatsapp.net";
export const OWN_LID = "500000000000000@lid";

type Fixture = {
  groups?: Record<string, { id: string; subject: string }>;
  lids?: Record<string, string>;
};

export async function startLinkedServer(
  access: Record<string, unknown>,
  options: {
    fixture?: Fixture;
    /** contacts.json, as synced from the phone: jid -> saved/self-set name. */
    contacts?: Record<string, { name?: string; notify?: string }>;
    /** lid-map.json, as learned before this start: @lid -> phone. */
    lidMap?: Record<string, string>;
    /** messages.jsonl lines already on disk. */
    log?: Record<string, unknown>[];
    env?: Record<string, string>;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "wa-linked-server-"));
  const file = (name: string) => join(dir, name);
  const jsonl = (name: string): any[] =>
    existsSync(file(name))
      ? readFileSync(file(name), "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  const groups = Object.fromEntries(
    Object.entries(options.fixture?.groups ?? {}).map(([id, g]) => [
      id,
      { participants: [], ...g },
    ]),
  );
  writeFileSync(
    file("wa-fixture.json"),
    JSON.stringify({
      user: {
        id: OWN.replace("@", ":7@"),
        lid: OWN_LID.replace("@", ":7@"),
        name: "Owner Name",
      },
      lids: options.fixture?.lids ?? {},
      groups,
    }),
  );
  writeFileSync(file("access.json"), JSON.stringify(access));
  if (options.contacts)
    writeFileSync(file("contacts.json"), JSON.stringify(options.contacts));
  if (options.lidMap)
    writeFileSync(file("lid-map.json"), JSON.stringify(options.lidMap));
  if (options.log)
    writeFileSync(
      file("messages.jsonl"),
      options.log.map((line) => JSON.stringify(line) + "\n").join(""),
    );

  const child = spawn(
    "bun",
    [
      "--preload",
      join(import.meta.dir, "fake-whatsapp.preload.ts"),
      join(import.meta.dir, "..", "server.ts"),
    ],
    {
      env: {
        ...process.env,
        WHATSAPP_STATE_DIR: dir,
        FAKE_WHATSAPP_DIR: dir,
        WHATSAPP_PROVIDER: "baileys",
        WHATSAPP_QUIET: "1",
        ...options.env,
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let stderr = "";
  child.stderr.on("data", (data) => (stderr += data));
  let partial = "";
  const replies = new Map<number, any>();
  const notifications: any[] = [];
  child.stdout.on("data", (data) => {
    partial += data.toString();
    const lines = partial.split("\n");
    partial = lines.pop()!;
    for (const line of lines) {
      const value = JSON.parse(line);
      if (typeof value.id === "number") replies.set(value.id, value);
      else notifications.push(value);
    }
  });
  const send = (value: unknown) =>
    child.stdin.write(JSON.stringify(value) + "\n");
  let lastId = 0;
  async function request(method: string, params: unknown = {}): Promise<any> {
    const id = ++lastId;
    send({ jsonrpc: "2.0", id, method, params });
    await until(() => replies.has(id), `${method} answer\n${stderr}`);
    return replies.get(id).result;
  }

  async function close() {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await Promise.race([
        new Promise((resolve) => child.once("exit", resolve)),
        pause(3000),
      ]);
      if (child.exitCode === null) child.kill("SIGKILL");
    }
    rmSync(dir, { recursive: true, force: true });
  }

  let instructions = "";
  try {
    const hello = await request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "linked-fixture", version: "1" },
    });
    instructions = hello.instructions ?? "";
    // The welcome text, not the "connected as" line logged a moment before it:
    // a test that reads diag() must find both.
    await until(
      () =>
        /paired and connected as/.test(readFileSync(file("diag.log"), "utf8")),
      `linked connection\n${stderr}`,
    );
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
  } catch (err) {
    await close();
    throw err;
  }

  const emit = (event: string, data: unknown) =>
    appendFileSync(
      file("wa-in.jsonl"),
      JSON.stringify({ event, data }, BufferJSON.replacer) + "\n",
    );
  let nextMessage = 0;
  return {
    dir,
    instructions,
    close,
    emit,
    request,
    /** One live message, the way Baileys hands it over. Returns its id. */
    receive(
      key: { remoteJid: string; participant?: string; fromMe?: boolean },
      content: string | Record<string, unknown>,
      extra: { id?: string; pushName?: string; agoSeconds?: number } = {},
    ): string {
      const id = extra.id ?? `MSG${++nextMessage}`;
      emit("messages.upsert", {
        type: "notify",
        messages: [
          {
            key: { fromMe: false, ...key, id },
            message:
              typeof content === "string" ? { conversation: content } : content,
            messageTimestamp:
              Math.floor(Date.now() / 1000) - (extra.agoSeconds ?? 0),
            ...(extra.pushName ? { pushName: extra.pushName } : {}),
          },
        ],
      });
      return id;
    },
    async tool(name: string, args: unknown = {}) {
      const result = await request("tools/call", { name, arguments: args });
      return {
        text: result.content
          .map((item: any) => item.text ?? "")
          .join("\n") as string,
        isError: result.isError === true,
      };
    },
    log: () => jsonl("messages.jsonl"),
    diag: () => readFileSync(file("diag.log"), "utf8"),
    calls: (name: string) =>
      jsonl("wa-out.jsonl")
        .filter((entry) => entry.call === name)
        .map((entry) => entry.args),
    /** Chat text that was pushed into the Claude session. */
    pushed: () =>
      notifications
        .filter((n) => n.method === "notifications/claude/channel")
        .filter((n) => n.params?.meta?.user_id !== "system")
        .map((n) => n.params.content as string),
    async logged(id: string) {
      const find = () => jsonl("messages.jsonl").find((line) => line.id === id);
      await until(() => !!find(), `line ${id} in the log\n${stderr}`);
      return find();
    },
  };
}
