# WhatsApp in Claude Code: setup guide

With this plugin you can ask Claude about your WhatsApp. Claude can read and search all your chats, old ones too, open photos and files, and send a message when you tell it to.

> **Before you start.** This is a community project. It is not made or endorsed by WhatsApp, Meta or Anthropic. It links to your account like WhatsApp Web does, but in an unofficial way. That may be against WhatsApp's terms and can put your number at risk.

## What you need

- **Your phone** with WhatsApp.
- **[Claude Code](https://code.claude.com/docs/en/setup)** on your computer, with the `claude` command. The plugin works in the terminal, in VS Code and in the Code tab of the Claude desktop app. It does not work on claude.ai or in cloud chats.
- **[Bun](https://bun.sh/docs/installation)**, the program that runs the plugin.

To check the last two, open a terminal and type `claude --version` and `bun --version`. Each should answer with a number.

## The easy way

Open Claude Code and paste this:

> Set up https://github.com/techyrohit2003/whatsapp-claude-plugin for me with read-all on, and link my WhatsApp.

Claude asks for your number and does steps 1 and 2 below for you. You then do steps 3 and 4: restart Claude, and type a code on your phone.

## Step by step

### Step 1: Install the plugin

Run these two commands in a terminal:

```sh
claude plugin marketplace add techyrohit2003/whatsapp-claude-plugin
claude plugin install whatsapp-channel@whatsapp-claude-plugin
```

You may see "8 userConfig options not yet set". That is fine, you do not need them.

### Step 2: Save your number and turn read-all on

Start a new chat in Claude Code. Type these two commands, one after the other, with your own number:

```text
/whatsapp-channel:configure 886912345678
/whatsapp-channel:access read-all on
```

- **Your number** starts with the country code and has only digits. `+886 912-345-678` becomes `886912345678`: no `+`, no spaces, and no extra `0` in front.
- **Read-all** lets Claude see every chat, not only the people you allow one by one. Turn it on now, before you link: your phone sends its old chats only while it is being linked.

<details>
<summary>The same from a terminal (this is what Claude does in the easy way)</summary>

Go to the plugin's folder. `claude plugin list --json` shows it as `installPath`. Then run:

```sh
bun scripts/provider.ts phone 886912345678
bun scripts/access.ts read-all on
```

</details>

### Step 3: Restart Claude

Quit Claude completely, with all its windows, and open it again. On a Mac press Cmd+Q. On Windows right-click the Claude icon near the clock and choose Quit. In a terminal type `/exit`.

### Step 4: Link your phone

1. Start a new chat and ask: _"Link my WhatsApp."_ Claude shows a code.
2. On your phone, open WhatsApp and go to **Linked devices**. On an iPhone it is in the **You** tab (**Settings** in older versions), on Android in the **⋮** menu.
3. Tap **Link a device**, then **Link with phone number instead**.
4. Type the code.

Your old chats now come in by themselves. This can take a while. Keep Claude open and your phone online.

### Step 5: Try it

Ask Claude, for example:

- _"How much of my WhatsApp history is saved?"_
- _"What's new on WhatsApp?"_
- _"Find where Asha sent her new address."_
- _"What did we plan in the Trip group in March 2024?"_
- _"Show me the photos Ravi sent last month."_
- _"Tell Ravi I will be 10 minutes late."_

Claude first shows you the message and who gets it. When Claude Code then asks if it may use `reply`, say yes for this one time only, not "always" or "don't ask again". That question is what stops a wrong message.

## Already linked? Get your old chats

Do this if you linked with a version before 0.36.0, or while read-all was off. Your phone sends its old chats only while it is being linked, so link it once more.

1. Update the plugin in a terminal, then quit Claude completely and open it again:

   ```sh
   claude plugin marketplace update whatsapp-claude-plugin
   claude plugin update whatsapp-channel@whatsapp-claude-plugin
   ```

2. In a new chat, type `/whatsapp-channel:access read-all on`.
3. On your phone, go to **Linked devices**, tap the one this plugin uses and log it out. It is shown as Chrome on Mac OS, whatever computer you have.
4. In Claude, type `/whatsapp-channel:configure reset-auth`. This deletes only the old link. Your settings and saved messages stay.
5. Do steps 3 and 4 above once more.

You would rather not link again? With read-all on, every new message is saved from now on. For older ones, ask for one chat at a time: _"Fetch older messages from the Trip group."_

## Good to know

- **How far back it goes.** Your phone decides how many old chats it sends, and it may not send all of them. Deleted messages do not come back.
- **Old photos and files.** Claude gets one when you ask for it. WhatsApp does not keep them forever. If one is gone there, your phone has to be online and still have it.
- **Where your messages are.** On your computer, in `~/.whatsapp-channel/history.db`, with no day limit (`~` is your home folder). The file is not encrypted. What Claude reads for you goes to the AI model. [How to keep less](./USAGE.md#message-history)
- **New messages** come in while a Claude Code chat is open. What people sent while none was open comes in the next time you open one.
- **People who write to you** cannot start anything in Claude, unless you [allow them](./ACCESS.md).
- **Never start Claude with `--dangerously-skip-permissions`** while you use this plugin. Claude then no longer asks you first, and a message from somebody else could get it to run commands on your computer.

## If something does not work

| Problem                              | What to do                                                                                                                        |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| Claude shows no code                 | Wait a few seconds and ask again. Still no code? Do steps 2 and 3 again.                                                          |
| The phone does not accept the code   | The number in step 2 has to be the number of this phone, with the country code. Correct it, do step 3 again and use the new code. |
| Claude knows nothing about WhatsApp  | Type `bun --version` in a new terminal. If that gives an error, install Bun. Then quit Claude completely and open it again.       |
| Old chats are missing                | Read-all was off while you linked, or your phone did not send them. See [Already linked?](#already-linked-get-your-old-chats)     |
| An old photo or file does not open   | Unlock your phone, put it online and ask again.                                                                                   |
| Claude says this device was unlinked | Type `/whatsapp-channel:configure reset-auth`, then do steps 3 and 4 again.                                                       |

For anything else, type `/whatsapp-channel:doctor`. It checks your setup and tells you what to fix. There is more under [Troubleshooting](./USAGE.md#troubleshooting).

## Turn it off or remove it

**Turn read-all off:** `/whatsapp-channel:access read-all off`. Claude no longer sees the chats you did not allow. The saved history is deleted 7 days later.

**Remove everything:**

1. On your phone, go to **Linked devices** and log the plugin's device out.
2. Run `claude plugin uninstall whatsapp-channel@whatsapp-claude-plugin` in a terminal.
3. Quit Claude and delete the folder `~/.whatsapp-channel`. All saved messages are in it. On a Mac the folder is hidden: press Cmd+Shift+. in Finder to see it.

## More

- [USAGE.md](./USAGE.md): all tools and settings, voice notes as text, two WhatsApp accounts, and other apps such as Codex, Gemini and Cursor.
- [ACCESS.md](./ACCESS.md): read-all in detail, and how to let other people and groups talk to Claude.
- [Cloud API](./docs/cloud-api.md): for a business number, with Meta's official API.
- [SECURITY.md](./SECURITY.md) to report a security problem, [CONTRIBUTING.md](./CONTRIBUTING.md) to help.

This is a fork of [Rich627/whatsapp-claude-plugin](https://github.com/Rich627/whatsapp-claude-plugin). License: [Apache 2.0](./LICENSE).
