import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 15000;
  while (!check() && Date.now() < deadline) await pause(50);
  expect(check()).toBe(true);
}

type Spawned = ReturnType<typeof spawn>;
type CloudServer = Awaited<ReturnType<typeof startCloudServer>>;

/** Spawns the real MCP server in Cloud mode against a temp state dir, with
 *  Graph stubbed in the child and every request recorded to graph-fixture.jsonl.
 *  Resolves once initialize answered and the webhook listener is ready. Pass an
 *  existing `dir` to restart over the same state (messages.jsonl survives). */
async function startCloudServer(
  access: Record<string, unknown>,
  options: { dir?: string; env?: Record<string, string> } = {},
) {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), "wa-cloud-server-"));
  const graphLog = join(dir, "graph-fixture.jsonl");
  // While this file exists, a message send numbered past the count it holds
  // waits: a reply's later parts can be held back mid-send. While failPath
  // exists, such a send fails instead.
  const holdPath = join(dir, "graph-hold");
  const failPath = join(dir, "graph-fail");
  const preload = join(dir, "graph-fixture.ts");
  const accessPath = join(dir, "access.json");
  writeFileSync(accessPath, JSON.stringify(access));
  // Isolate Graph in the child process; no real Meta connection or message send.
  writeFileSync(
    preload,
    `
    import { appendFileSync, existsSync, readFileSync } from "node:fs";
    let nextId = 0;
    const holdPath = ${JSON.stringify(holdPath)};
    const failPath = ${JSON.stringify(failPath)};
    globalThis.fetch = async (url, init) => {
      if (!String(url).startsWith("https://graph.facebook.com/")) throw new Error("Unexpected fixture URL");
      if (init?.body instanceof FormData) {
        const file = init.body.get("file");
        appendFileSync(${JSON.stringify(graphLog)}, JSON.stringify({ uploadMime: file.type, filename: file.name }) + "\\n");
        return Response.json({ id: "55555" });
      }
      const payload = init?.body ? JSON.parse(init.body) : null;
      while (payload && existsSync(holdPath) && nextId >= Number(readFileSync(holdPath, "utf8")))
        await new Promise((resolve) => setTimeout(resolve, 20));
      if (payload && existsSync(failPath) && nextId >= Number(readFileSync(failPath, "utf8")))
        return Response.json({ error: { code: 131000 } }, { status: 500 });
      appendFileSync(${JSON.stringify(graphLog)}, JSON.stringify({ payload }) + "\\n");
      return Response.json(payload ? { messages: [{ id: "sent-" + (++nextId) }] } : { display_phone_number: "+886 900000000", verified_name: "Test Business" });
    };
  `,
  );
  const reserve = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("fixture"),
  });
  const port = reserve.port;
  reserve.stop(true);
  const environment = {
    ...process.env,
    WHATSAPP_STATE_DIR: dir,
    WHATSAPP_PROVIDER: "cloud-api",
    WHATSAPP_CLOUD_PHONE_NUMBER_ID: "12345",
    WHATSAPP_CLOUD_ACCESS_TOKEN: "test-access-token",
    WHATSAPP_CLOUD_APP_SECRET: "test-app-secret",
    WHATSAPP_CLOUD_VERIFY_TOKEN: "test-verify-token",
    WHATSAPP_CLOUD_WEBHOOK_PORT: String(port),
    WHATSAPP_QUIET: "1",
    ...options.env,
  };
  const child = spawn(
    "bun",
    ["--preload", preload, join(import.meta.dir, "..", "server.ts")],
    { env: environment, stdio: ["pipe", "pipe", "pipe"] },
  );
  let stderr = "";
  child.stderr.on("data", (data) => {
    stderr += data;
  });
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
  let nextCall = 10;
  const send = (value: unknown) =>
    child.stdin.write(JSON.stringify(value) + "\n");
  async function tool(name: string, args: unknown = {}): Promise<any> {
    const id = ++nextCall;
    send({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    });
    await until(() => replies.has(id));
    return replies.get(id).result;
  }
  const text = (result: any): string =>
    result.content.map((item: any) => item.text ?? "").join("\n");
  const graphEntries = (): any[] =>
    existsSync(graphLog)
      ? readFileSync(graphLog, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  const graphSends = () =>
    graphEntries()
      .map((entry) => entry.payload)
      .filter(Boolean);
  const loggedLines = (): any[] => {
    const path = join(dir, "messages.jsonl");
    return existsSync(path)
      ? readFileSync(path, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  };
  const notified = (id: string) =>
    notifications.some((entry) => entry.params?.meta?.message_id === id);
  async function post(message: Record<string, unknown>): Promise<Response> {
    const raw = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [
        {
          changes: [
            {
              field: "messages",
              value: {
                messaging_product: "whatsapp",
                metadata: { phone_number_id: "12345" },
                messages: [message],
              },
            },
          ],
        },
      ],
    });
    return fetch(`http://127.0.0.1:${port}/webhook`, {
      method: "POST",
      body: raw,
      headers: {
        "X-Hub-Signature-256":
          "sha256=" +
          createHmac("sha256", "test-app-secret").update(raw).digest("hex"),
      },
    });
  }
  async function deliver(
    from: string,
    id: string,
    body: string,
    reactionId?: string,
    timestampSeconds = Math.floor(Date.now() / 1000),
  ): Promise<Response> {
    return post({
      from,
      id,
      timestamp: String(timestampSeconds),
      type: reactionId ? "reaction" : "text",
      ...(reactionId
        ? { reaction: { message_id: reactionId, emoji: body } }
        : { text: { body } }),
    });
  }
  const stopProcess = async (process: Spawned) => {
    if (process.exitCode !== null) return;
    process.kill("SIGTERM");
    await Promise.race([
      new Promise((resolve) => process.once("exit", resolve)),
      pause(3000),
    ]);
    if (process.exitCode === null) process.kill("SIGKILL");
  };
  async function close(closeOptions: { keepDir?: boolean } = {}) {
    await stopProcess(child);
    if (!closeOptions.keepDir) rmSync(dir, { recursive: true, force: true });
  }
  try {
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "cloud-fixture", version: "1" },
      },
    });
    await until(
      () =>
        replies.has(1) && stderr.includes("Official Cloud API listener ready"),
    );
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
  } catch (err) {
    await close({ keepDir: Boolean(options.dir) });
    throw err;
  }
  return {
    dir,
    accessPath,
    holdPath,
    failPath,
    preload,
    environment,
    replies,
    notifications,
    stderr: () => stderr,
    send,
    tool,
    text,
    graphEntries,
    graphSends,
    loggedLines,
    notified,
    deliver,
    stopProcess,
    close,
  };
}

const permissionRequest = (requestId: string) => ({
  jsonrpc: "2.0",
  method: "notifications/claude/channel/permission_request",
  params: {
    request_id: requestId,
    tool_name: "Bash",
    description: "Fixture approval",
    input_preview: '{"command":"echo fixture"}',
  },
});

test("real Cloud MCP server preserves access, permission identity and singleton relay", async () => {
  const personal = "886900000001@s.whatsapp.net";
  const stranger = "886900000002@s.whatsapp.net";
  // ownerExplicit: Cloud only routes permission requests to an owner set with
  // `access set owner` (see the ownerExplicit test below).
  const access = {
    dmPolicy: "allowlist",
    allowFrom: [personal],
    owner: personal,
    ownerExplicit: true,
    groups: {},
    pending: {},
  };
  const server = await startCloudServer(access);
  const {
    dir,
    accessPath,
    preload,
    environment,
    replies,
    notifications,
    send,
    tool,
    text,
    graphEntries,
    graphSends,
    deliver,
    stopProcess,
  } = server;
  let secondary: Spawned | undefined;
  try {
    send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    await until(() => replies.has(2));
    const names = replies.get(2).result.tools.map((entry: any) => entry.name);
    expect(names).toContain("send_template");
    expect(names).toContain("reply");
    expect(names).not.toContain("list_groups");
    expect(names).not.toContain("search_messages");
    expect(names).not.toContain("fetch_older_messages");
    expect(names).not.toContain("edit_message");
    expect(names).not.toContain("send_poll");
    expect(names).not.toContain("mark_read");
    expect(names).not.toContain("set_presence");
    const replyTool = replies
      .get(2)
      .result.tools.find((entry: any) => entry.name === "reply");
    expect(replyTool.inputSchema.properties).not.toHaveProperty("mentions");
    expect(
      replies.get(2).result.tools.find((entry: any) => entry.name === "status")
        .description,
    ).not.toContain("pairing code");
    expect(text(await tool("status"))).toContain(
      "Listener readiness does not verify",
    );
    expect(JSON.parse(readFileSync(accessPath, "utf8"))).toEqual(access);
    expect(existsSync(join(dir, ".baileys_auth"))).toBe(false);

    expect(
      (await deliver("886900000002", "stranger-msg", "untrusted")).status,
    ).toBe(200);
    expect((await deliver("886900000001", "owner-msg", "hello")).status).toBe(
      200,
    );
    await until(() =>
      notifications.some(
        (entry) => entry.params?.meta?.message_id === "owner-msg",
      ),
    );
    expect(
      notifications.some(
        (entry) => entry.params?.meta?.message_id === "stranger-msg",
      ),
    ).toBe(false);
    expect(text(await tool("unreplied"))).toContain("hello");
    expect(text(await tool("unreplied"))).not.toContain("untrusted");
    expect(
      (await tool("reply", { chat_id: stranger, text: "must refuse" })).isError,
    ).toBe(true);
    expect(
      (
        await tool("send_template", {
          chat_id: stranger,
          name: "hello_world",
          language: "en_US",
        })
      ).isError,
    ).toBe(true);
    const markRead = await tool("mark_read", {
      chat_id: personal,
      message_id: "owner-msg",
    });
    expect(markRead.isError).toBe(true);
    expect(text(markRead)).toContain("not supported with the Cloud API");
    expect(graphSends()).toHaveLength(0);
    expect(
      (
        await tool("reply", {
          chat_id: personal,
          text: "reply",
          reply_to: "owner-msg",
        })
      ).isError,
    ).not.toBe(true);
    expect(graphSends()[0].context).toEqual({ message_id: "owner-msg" });
    expect(
      (
        await tool("send_template", {
          chat_id: personal,
          name: "hello_world",
          language: "en_US",
        })
      ).isError,
    ).not.toBe(true);
    expect(graphSends()[1].type).toBe("template");

    send({
      jsonrpc: "2.0",
      method: "notifications/claude/channel/permission_request",
      params: {
        request_id: "request-one",
        tool_name: "Bash",
        description: "Fixture approval",
        input_preview: '{"command":"echo fixture"}',
      },
    });
    await until(() => graphSends().length === 3);
    expect(graphSends()[2].to).toBe("886900000001");
    await deliver("886900000002", "forged-reaction", "👍", "sent-3");
    await pause(100);
    expect(
      notifications.some(
        (entry) => entry.method === "notifications/claude/channel/permission",
      ),
    ).toBe(false);
    await deliver("886900000001", "owner-reaction", "👍", "sent-3");
    await until(() =>
      notifications.some(
        (entry) =>
          entry.method === "notifications/claude/channel/permission" &&
          entry.params.request_id === "request-one",
      ),
    );
    writeFileSync(accessPath, JSON.stringify({ ...access, allowFrom: [] }));
    send({
      jsonrpc: "2.0",
      method: "notifications/claude/channel/permission_request",
      params: {
        request_id: "request-two",
        tool_name: "Bash",
        description: "Revoked approval",
        input_preview: '{"command":"echo revoked"}',
      },
    });
    await until(() =>
      server.stderr().includes("permission_request request-two not sent"),
    );
    expect(graphSends()).toHaveLength(3);

    const business = "886900000000@s.whatsapp.net";
    writeFileSync(
      accessPath,
      JSON.stringify({
        ...access,
        allowFrom: [personal, business],
        owner: business,
      }),
    );
    expect(text(await tool("status"))).toContain("missing or revoked");
    send({
      jsonrpc: "2.0",
      method: "notifications/claude/channel/permission_request",
      params: {
        request_id: "request-self",
        tool_name: "Bash",
        description: "Self-chat must refuse",
        input_preview: "fixture",
      },
    });
    await until(() =>
      server.stderr().includes("permission_request request-self not sent"),
    );
    expect(graphSends()).toHaveLength(3);

    writeFileSync(
      accessPath,
      JSON.stringify({ ...access, docModeThreshold: 6 }),
    );
    expect(
      (await tool("reply", { chat_id: personal, text: "# Markdown reply" }))
        .isError,
    ).not.toBe(true);
    const uploads = () => graphEntries().filter((entry) => entry.uploadMime);
    expect(uploads().at(-1).uploadMime.split(";")[0]).toBe("text/plain");
    expect(graphSends().at(-1).type).toBe("document");
    const video = join(dir, "inbox", "clip.mp4");
    writeFileSync(video, Buffer.from("fixture-video"));
    expect(
      (await tool("reply", { chat_id: personal, text: "", files: [video] }))
        .isError,
    ).not.toBe(true);
    expect(uploads().at(-1).uploadMime).toBe("video/mp4");
    expect(graphSends().at(-1).type).toBe("video");
    const audio = join(dir, "inbox", "voice.mp3");
    writeFileSync(audio, Buffer.from("fixture-audio"));
    expect(
      (await tool("reply", { chat_id: personal, text: "", files: [audio] }))
        .isError,
    ).not.toBe(true);
    expect(uploads().at(-1).uploadMime).toBe("audio/mpeg");
    expect(graphSends().at(-1).type).toBe("audio");

    secondary = spawn(
      "bun",
      ["--preload", preload, join(import.meta.dir, "..", "server.ts")],
      { env: environment, stdio: ["pipe", "pipe", "pipe"] },
    );
    let secondaryError = "";
    secondary.stderr?.on("data", (data) => {
      secondaryError += data;
    });
    await until(() => secondaryError.includes("ipc: connected to primary"));
    expect(secondaryError).not.toContain("Official Cloud API listener ready");
    expect(secondaryError).not.toContain("webhook listener could not start");
    expect(server.stderr()).not.toContain("test-access-token");
    expect(server.stderr()).not.toContain("test-app-secret");
  } finally {
    if (secondary) await stopProcess(secondary);
    await server.close();
  }
}, 60000);

const owner = "886900000001@s.whatsapp.net";

test("Cloud connect locks dmPolicy pairing to allowlist and never sends a pairing code", async () => {
  const server = await startCloudServer({
    dmPolicy: "pairing",
    allowFrom: [owner],
    groups: {},
    pending: {},
  });
  try {
    const stored = JSON.parse(readFileSync(server.accessPath, "utf8"));
    expect(stored.dmPolicy).toBe("allowlist");
    expect(stored.allowFrom).toEqual([owner]);
    expect(readFileSync(join(server.dir, "diag.log"), "utf8")).toContain(
      "dmPolicy pairing → allowlist",
    );

    expect(
      (await server.deliver("886900000009", "customer-msg", "hi")).status,
    ).toBe(200);
    // Inbound is drained serially, so the owner's notification proves the
    // customer's message was already handled.
    await server.deliver("886900000001", "owner-barrier", "barrier");
    await until(() => server.notified("owner-barrier"));
    await pause(100);
    expect(server.graphSends()).toHaveLength(0);
    expect(server.notified("customer-msg")).toBe(false);
    expect(JSON.parse(readFileSync(server.accessPath, "utf8")).pending).toEqual(
      {},
    );
  } finally {
    await server.close();
  }
}, 60000);

test("Cloud drops a replayed message id, across POSTs and across a restart", async () => {
  const access = {
    dmPolicy: "allowlist",
    allowFrom: [owner],
    groups: {},
    pending: {},
  };
  const timestamp = Math.floor(Date.now() / 1000);
  const inLines = (server: CloudServer) =>
    server
      .loggedLines()
      .filter((line) => line.id === "replayed-msg" && line.direction === "in");
  let server = await startCloudServer(access);
  const dir = server.dir;
  try {
    await server.deliver(
      owner.split("@")[0],
      "replayed-msg",
      "once",
      undefined,
      timestamp,
    );
    await until(() => server.notified("replayed-msg"));
    await server.deliver(
      owner.split("@")[0],
      "replayed-msg",
      "once",
      undefined,
      timestamp,
    );
    await server.deliver(owner.split("@")[0], "barrier-1", "barrier");
    await until(() => server.notified("barrier-1"));
    expect(inLines(server)).toHaveLength(1);

    // CloudApiSocket's in-memory seen-set dies with the process; only the
    // messages.jsonl check stops Meta's redelivery after a restart.
    await server.close({ keepDir: true });
    server = await startCloudServer(access, { dir });
    await server.deliver(
      owner.split("@")[0],
      "replayed-msg",
      "once",
      undefined,
      timestamp,
    );
    await server.deliver(owner.split("@")[0], "barrier-2", "barrier");
    await until(() => server.notified("barrier-2"));
    expect(inLines(server)).toHaveLength(1);
    expect(server.notified("replayed-msg")).toBe(false);
  } finally {
    await server.close();
  }
}, 60000);

test("Cloud records offline backlog without acting on it", async () => {
  const server = await startCloudServer({
    dmPolicy: "allowlist",
    allowFrom: [owner],
    groups: {},
    pending: {},
    ackReaction: "👀",
  });
  try {
    const requestsBefore = server.graphEntries().length;
    const tenMinutesAgo = Math.floor((Date.now() - 10 * 60_000) / 1000);
    await server.deliver(
      "886900000001",
      "backlog-msg",
      "while offline",
      undefined,
      tenMinutesAgo,
    );
    await until(() =>
      server.loggedLines().some((line) => line.id === "backlog-msg"),
    );
    const backlogLine = server
      .loggedLines()
      .find((line) => line.id === "backlog-msg");
    expect(backlogLine.direction).toBe("in");
    expect(backlogLine.text).toBe("while offline");
    expect(backlogLine.replied).toBe(false);
    // No ack reaction, no presence, no download: not one Graph request.
    await pause(300);
    expect(server.graphEntries()).toHaveLength(requestsBefore);

    // The same message arriving live does get the ack reaction.
    await server.deliver("886900000001", "fresh-msg", "now");
    await until(() => server.notified("fresh-msg"));
    await until(() =>
      server
        .graphSends()
        .some((sent) => sent.reaction?.message_id === "fresh-msg"),
    );
    expect(
      server
        .graphSends()
        .some((sent) => sent.reaction?.message_id === "backlog-msg"),
    ).toBe(false);
    expect(server.notified("backlog-msg")).toBe(false);
    expect(server.text(await server.tool("unreplied"))).toContain(
      "while offline",
    );
  } finally {
    await server.close();
  }
}, 60000);

test("Cloud sends permission requests only to an ownerExplicit owner", async () => {
  const access = {
    dmPolicy: "allowlist",
    allowFrom: [owner],
    owner,
    groups: {},
    pending: {},
  };
  const server = await startCloudServer(access);
  try {
    server.send(permissionRequest("request-implicit"));
    await until(() =>
      server.stderr().includes("permission_request request-implicit not sent"),
    );
    expect(server.graphSends()).toHaveLength(0);

    writeFileSync(
      server.accessPath,
      JSON.stringify({ ...access, ownerExplicit: true }),
    );
    server.send(permissionRequest("request-explicit"));
    await until(() => server.graphSends().length === 1);
    expect(server.graphSends()[0].to).toBe("886900000001");
    expect(server.stderr()).not.toContain(
      "permission_request request-explicit not sent",
    );
  } finally {
    await server.close();
  }
}, 60000);

test("Cloud delivers a reaction on the agent's own message, and only that", async () => {
  const stranger = "886900000002@s.whatsapp.net";
  const access = {
    dmPolicy: "allowlist",
    allowFrom: [owner],
    owner,
    ownerExplicit: true,
    groups: {},
    pending: {},
    ackReaction: "👀",
  };
  const environment = { env: { WHATSAPP_REACTIONS: "1" } };
  let server = await startCloudServer(
    { ...access, allowFrom: [owner, stranger] },
    environment,
  );
  const reactions = () =>
    server.notifications.filter((entry) => entry.params?.meta?.reaction);
  try {
    // sent-1: a reply to the owner. sent-2: a message to someone else, who is
    // then taken off the allowlist.
    await server.tool("reply", { chat_id: owner, text: "Shall I book it?" });
    await server.tool("reply", { chat_id: stranger, text: "Other chat" });
    writeFileSync(server.accessPath, JSON.stringify(access));
    expect(server.graphSends()).toHaveLength(2);

    // Not delivered: a sender off the allowlist reacting to the message they
    // were sent, the owner naming a message that went to another chat, an id
    // this server never sent, and a reaction being removed.
    await server.deliver("886900000002", "stranger-reaction", "✅", "sent-2");
    await server.deliver("886900000001", "foreign-reaction", "✅", "sent-2");
    await server.deliver("886900000001", "unknown-reaction", "✅", "nope");
    await server.deliver("886900000001", "removed-reaction", "", "sent-1");

    // A reaction on a permission request answers it and is not forwarded.
    server.send(permissionRequest("request-reaction"));
    await until(() => server.graphSends().length === 3);
    await server.deliver("886900000001", "permission-reaction", "👍", "sent-3");
    await until(() =>
      server.notifications.some(
        (entry) =>
          entry.method === "notifications/claude/channel/permission" &&
          entry.params.request_id === "request-reaction",
      ),
    );

    // Made while the server was offline: logged for catch_up, not pushed.
    const tenMinutesAgo = Math.floor((Date.now() - 10 * 60_000) / 1000);
    await server.deliver(
      "886900000001",
      "backlog-reaction",
      "👍",
      "sent-1",
      tenMinutesAgo,
    );
    await until(() =>
      server.loggedLines().some((line) => line.id === "backlog-reaction"),
    );

    // A reply split into several messages is logged once, under its first
    // id; a reaction on a later part (a chunk here, a photo in practice) is
    // still a reaction on that reply, quoting the part it was put on.
    writeFileSync(
      server.accessPath,
      JSON.stringify({ ...access, textChunkLimit: 10 }),
    );
    const before = server.graphSends().length;
    await server.tool("reply", {
      chat_id: owner,
      text: "0123456789 Book it?",
    });
    const parts = server.graphSends().length - before;
    expect(parts).toBeGreaterThan(1);
    writeFileSync(server.accessPath, JSON.stringify(access));
    await server.deliver(
      "886900000001",
      "part-reaction",
      "👍",
      `sent-${before + parts}`,
    );
    await until(() => server.notified("part-reaction"));
    expect(
      server.notifications.find(
        (entry) => entry.params?.meta?.message_id === "part-reaction",
      ).params,
    ).toMatchObject({
      content: '[Reaction] 886900000001 reacted 👍 to your message: "Book it?"',
      meta: { reaction_to: `sent-${before + parts}` },
    });

    // Delivered: the owner reacting to the reply they were sent.
    await server.deliver("886900000001", "owner-reaction", "✅", "sent-1");
    await until(() => server.notified("owner-reaction"));
    // The queue is in order, so everything above has been handled by now.
    expect(reactions()).toHaveLength(2);
    const { content, meta } = reactions()[1].params;
    expect(content).toBe(
      '[Reaction] 886900000001 reacted ✅ to your message: "Shall I book it?"',
    );
    expect(meta).toMatchObject({
      chat_id: owner,
      message_id: "owner-reaction",
      user_id: owner,
      reaction: "✅",
      reaction_to: "sent-1",
    });
    expect(
      server
        .loggedLines()
        .filter((line) => line.text.startsWith("[Reaction]"))
        .map((line) => line.id),
    ).toEqual(["backlog-reaction", "part-reaction", "owner-reaction"]);
    expect(server.text(await server.tool("unreplied"))).toContain(
      "[Reaction] 886900000001 reacted 👍",
    );
    // Nothing went out in answer: no ack reaction on a reaction, no pairing
    // text to the stranger.
    expect(server.graphSends()).toHaveLength(3 + parts);

    // Meta re-delivers a webhook after a restart: the same reaction is not a
    // second message.
    await server.close({ keepDir: true });
    const legacy = ["Good news! Book it?", "Good news!"].map((text, index) => ({
      id: `legacy-${index}`,
      chat_id: owner,
      user: "You",
      user_id: "self",
      text,
      ts: new Date().toISOString(),
      replied: true,
      direction: "out",
    }));
    for (const row of legacy)
      appendFileSync(
        join(server.dir, "messages.jsonl"),
        JSON.stringify(row) + "\n",
      );
    server = await startCloudServer(access, {
      ...environment,
      dir: server.dir,
    });
    await server.deliver("886900000001", "owner-reaction", "✅", "sent-1");
    await server.deliver("886900000001", "after-replay", "still there?");
    await until(() => server.notified("after-replay"));
    expect(reactions()).toHaveLength(0);
    expect(
      server.loggedLines().filter((line) => line.id === "owner-reaction"),
    ).toHaveLength(1);

    for (const row of legacy)
      await server.deliver("886900000001", "on-" + row.id, "✅", row.id);
    await server.deliver("886900000001", "fresh-single", "✅", "sent-1");
    await server.deliver(
      "886900000001",
      "fresh-first",
      "✅",
      `sent-${before + 1}`,
    );
    await until(
      () => server.notified("fresh-single") && server.notified("fresh-first"),
    );
    expect(reactions().map((entry) => entry.params.content)).toEqual([
      expect.stringContaining('"Shall I book it?"'),
      expect.stringContaining('"0123456789"'),
    ]);
    const rows = server.loggedLines();
    expect(rows.filter((row) => row.id.startsWith("legacy-"))).toEqual(legacy);
    expect(rows.some((row) => row.id.startsWith("on-legacy-"))).toBe(false);
    expect(rows.find((row) => row.id === "sent-1").reactionSource).toBe(
      "single",
    );
    expect(
      rows.find((row) => row.id === `sent-${before + 1}`).reactionSource,
    ).toBe("parts");
  } finally {
    await server.close();
  }
}, 60000);

test("Cloud delivers a reaction on a reply's first part while later parts are still sending", async () => {
  const access = {
    dmPolicy: "allowlist",
    allowFrom: [owner],
    owner,
    ownerExplicit: true,
    groups: {},
    pending: {},
    textChunkLimit: 10,
  };
  const server = await startCloudServer(access, {
    env: { WHATSAPP_REACTIONS: "1" },
  });
  try {
    // Hold every send after the first, so the reply stops mid-way.
    writeFileSync(server.holdPath, "1");
    const sending = server.tool("reply", {
      chat_id: owner,
      text: "Good news! Book it?",
    });
    await until(() => server.graphSends().length === 1);
    await server.deliver("886900000001", "early-reaction", "✅", "sent-1");
    await until(() => server.notified("early-reaction"));
    expect(
      server.notifications.find(
        (entry) => entry.params?.meta?.message_id === "early-reaction",
      ).params.content,
    ).toBe(
      // Only what has gone out: the question has not been seen yet.
      '[Reaction] 886900000001 reacted ✅ to your message: "Good news!"',
    );
    rmSync(server.holdPath);
    await sending;
    expect(server.graphSends().length).toBeGreaterThan(1);
    // The reply's own line still lands, under its first id.
    expect(
      server.loggedLines().filter((line) => line.id === "sent-1"),
    ).toHaveLength(1);
  } finally {
    await server.close();
  }
}, 60000);

// Review: a reaction made while only the first part had gone out, but whose
// webhook arrives after the rest is sent, quoted the whole reply.
test("Cloud quotes only the reacted part when the reaction arrives after the reply is sent", async () => {
  const server = await startCloudServer(
    {
      dmPolicy: "allowlist",
      allowFrom: [owner],
      owner,
      ownerExplicit: true,
      groups: {},
      pending: {},
      textChunkLimit: 10,
    },
    { env: { WHATSAPP_REACTIONS: "1" } },
  );
  try {
    writeFileSync(server.holdPath, "1");
    const sending = server.tool("reply", {
      chat_id: owner,
      text: "Good news! Book it?",
    });
    await until(() => server.graphSends().length === 1);
    // The reaction is made now, while only "Good news!" has gone out...
    const reactedAt = Math.floor(Date.now() / 1000);
    await new Promise((resolve) => setTimeout(resolve, 2000));
    rmSync(server.holdPath);
    await sending;
    expect(server.graphSends().length).toBeGreaterThan(1);
    // ...and its webhook arrives once the question has gone out too.
    await server.deliver(
      "886900000001",
      "delayed-reaction",
      "✅",
      "sent-1",
      reactedAt,
    );
    await until(() => server.notified("delayed-reaction"));
    expect(
      server.notifications.find(
        (entry) => entry.params?.meta?.message_id === "delayed-reaction",
      ).params.content,
    ).toBe('[Reaction] 886900000001 reacted ✅ to your message: "Good news!"');
  } finally {
    await server.close();
  }
}, 60000);

test("Cloud still finds a reply's sent parts when a later part fails", async () => {
  const server = await startCloudServer(
    {
      dmPolicy: "allowlist",
      allowFrom: [owner],
      owner,
      ownerExplicit: true,
      groups: {},
      pending: {},
      textChunkLimit: 10,
    },
    { env: { WHATSAPP_REACTIONS: "1" } },
  );
  try {
    // The first part goes out; the second fails.
    writeFileSync(server.failPath, "1");
    const result = await server.tool("reply", {
      chat_id: owner,
      text: "Good news! Book it?",
    });
    expect(result.isError).toBe(true);
    expect(server.graphSends()).toHaveLength(1);
    // The part that went out is logged, with only its own text.
    expect(
      server.loggedLines().filter((line) => line.id === "sent-1"),
    ).toMatchObject([{ text: "Good news!", direction: "out" }]);
    await server.deliver("886900000001", "late-reaction", "✅", "sent-1");
    await until(() => server.notified("late-reaction"));
    expect(
      server.notifications.find(
        (entry) => entry.params?.meta?.message_id === "late-reaction",
      ).params.content,
    ).toBe('[Reaction] 886900000001 reacted ✅ to your message: "Good news!"');
  } finally {
    await server.close();
  }
}, 60000);

test("Cloud forwards no reaction unless WHATSAPP_REACTIONS=1", async () => {
  const server = await startCloudServer({
    dmPolicy: "allowlist",
    allowFrom: [owner],
    groups: {},
    pending: {},
  });
  try {
    await server.tool("reply", { chat_id: owner, text: "Shall I book it?" });
    await server.deliver("886900000001", "owner-reaction", "✅", "sent-1");
    await server.deliver("886900000001", "after-reaction", "yes please");
    await until(() => server.notified("after-reaction"));
    expect(server.notified("owner-reaction")).toBe(false);
    expect(
      server.loggedLines().some((line) => line.id === "owner-reaction"),
    ).toBe(false);
  } finally {
    await server.close();
  }
}, 60000);

test("Cloud mode leaves the linked account's saved history alone", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wa-cloud-server-"));
  const history = join(dir, "history.db");
  writeFileSync(history, "every old message");
  const then = Date.now() / 1000 - 8 * 24 * 60 * 60;
  utimesSync(history, then, then);
  // The setting is still on, it only does nothing here.
  const access = { dmPolicy: "allowlist", allowFrom: [], readAll: true };
  const server = await startCloudServer(
    { ...access, groups: {}, pending: {} },
    { dir },
  );
  try {
    expect(existsSync(history)).toBe(true);
  } finally {
    await server.close();
  }
}, 60000);
