/**
 * Patches @whiskeysockets/baileys 7.0.0-rc14: connection payload fields, and
 * which history gets through its event buffer.
 * Runs as a postinstall script — safe to re-run.
 *
 * 1. passive: true → false  (causes device_removed disconnect)
 * 2. delete lidDbMigrated    (unrecognized field, rejected by WA)
 * 3. ask for ten years of history (only when a full sync is asked for)
 * 4. let every on-demand history page through (repeats were dropped)
 * Noise initialization and the WA Web version use the upstream fixes (rc12 on).
 */

import { readFileSync, writeFileSync, existsSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const baileys = join(
  __dirname,
  "node_modules",
  "@whiskeysockets",
  "baileys",
  "lib",
);

// Set (non-zero exitCode) only when a patch target has genuinely vanished -
// i.e. neither the pre-patch nor the post-patch text is present, so we can't
// tell whether the fix is already in place. Re-running after a successful
// patch (or against an install that's already patched) always lands in the
// "already patched" branch below and never touches this - a fresh install
// must stay green.
let unapplied = 0;

// WHITESPACE-TOLERANT TARGETS. The patch targets are source text, so an
// upstream reindent - or a line break moving - is a cosmetic change that
// carries no meaning. Matched literally, that read here as "target vanished",
// and once the exit code became load-bearing below it would have failed
// `bun install` for EVERY user over a reformat that broke nothing. Every run
// of whitespace in a target now matches any run of whitespace in the file;
// everything else is matched literally, so the targets stay as specific as
// they were. (Owner's call, 2026-09-09: tolerant matching, and the hard
// failure reserved for a target that is genuinely gone.)
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const flexible = (needle, flags) =>
  new RegExp(needle.trim().split(/\s+/).map(escapeRe).join("\\s+"), flags);

function patch(file, find, replace, label) {
  const path = join(baileys, file);
  if (!existsSync(path)) {
    // COUNTS AS UNAPPLIED, like the pattern-not-found case below. A missing
    // file is the LIKELIER form of a Baileys version bump - upstream renames
    // or moves a module - and it used to print `skip:` and exit 0, leaving
    // `bun install` green while the runtime ran completely unpatched. The
    // loud case was loud and the likely case was silent.
    console.log(
      `  ERROR: ${label} — ${file} not found; patch NOT applied (baileys layout likely changed, needs manual review)`,
    );
    unapplied++;
    return;
  }
  let src = readFileSync(path, "utf8");
  if (!flexible(find).test(src)) {
    if (flexible(replace).test(src)) {
      console.log(`  ok: ${label} (already patched)`);
    } else {
      // GENUINELY ABSENT: present in neither its pre- nor its post-patch
      // form, even allowing for reformatting. This is the case the hard exit
      // is for - we cannot tell whether the fix is in place, so the install
      // must not pass silently.
      console.log(
        `  ERROR: ${label} — target not found in ${file} in either form; patch NOT applied (baileys version likely changed, needs manual review)`,
      );
      unapplied++;
    }
    return;
  }
  // Global regex: some patch targets appear more than once in the file, and a
  // silent "only the first occurrence got patched" is exactly the kind of
  // invisible partial-patch this rework exists to prevent. The replacement is
  // a FUNCTION so that a `$` in the replacement text could never be read as a
  // substitution pattern.
  src = src.replace(flexible(find, "g"), () => replace);
  writeFileSync(path, src);
  console.log(`  patched: ${label}`);
}

console.log("patching baileys rc14...");

// "NOT INSTALLED HERE" IS NOT "TARGET VANISHED", and the whole rework turns on
// that distinction. Without this check a hoisted or absent
// node_modules/@whiskeysockets/baileys makes every patch take the
// missing-file branch, and the install fails with a row of "layout likely
// changed, needs manual review" lines - none of which is the actual
// condition. Exit 0: nothing is unpatched, because there is nothing here to
// patch, and a workspace that hoists its dependencies elsewhere must not fail
// its install over where this script happened to look.
if (!existsSync(baileys)) {
  console.log(`  skip: no baileys at ${baileys} (nothing to patch here)`);
  process.exit(0);
}

// Patch 1: passive: true → passive: false
// Matched together with the following `pull: true,` line (not just
// "passive: true" alone): the same file also has an unrelated
// `passive: false` site (generateRegistrationNode) that would otherwise make
// the "already patched" check below indistinguishable from "target vanished"
// for this specific patch.
patch(
  "Utils/validate-connection.js",
  "passive: true,\n        pull: true,",
  "passive: false,\n        pull: true,",
  "passive flag",
);

// Patch 2: remove lidDbMigrated: false
patch(
  "Utils/validate-connection.js",
  "lidDbMigrated: false",
  "/* lidDbMigrated removed */",
  "lidDbMigrated",
);

// Patch 3: ask for ten years of history
// With no limit in the request the phone uses its own, about one year. The
// most a phone is known to give is around three, and asking for more does no
// harm (mautrix-whatsapp's config notes); these are the values
// verygoodplugins/whatsapp-mcp sends. Without syncFullHistory both stay
// undefined, which protobuf leaves out: that pairing payload is byte for byte
// the one Baileys sends.
patch(
  "Utils/validate-connection.js",
  "historySyncConfig: {\n            storageQuotaMb:",
  "historySyncConfig: {\n            fullSyncDaysLimit: config.syncFullHistory ? 3650 : undefined,\n            fullSyncSizeMbLimit: config.syncFullHistory ? 102400 : undefined,\n            storageQuotaMb:",
  "ten years of history",
);

// Patch 4: every on-demand history page comes through, and whole
// The event buffer hands each chat and message in a history event over once
// per connection. Older messages are asked for page after page, so from the
// second page on the chat was missing, and a page seen before (asked for
// twice, or received while linking with read-all off) came in empty, which
// reads as "the chat begins here". The bulk history sent while linking
// overlaps itself and is still handed over once.
patch(
  "Utils/event-buffer.js",
  "if (!existingChat && !historyCache.has(id)) {",
  "if (!existingChat && (eventData.syncType === 6 /* ON_DEMAND */ || !historyCache.has(id))) {",
  "on-demand history, chats",
);
patch(
  "Utils/event-buffer.js",
  "if (!existingMsg && !historyCache.has(key)) {",
  "if (!existingMsg && (eventData.syncType === 6 /* ON_DEMAND */ || !historyCache.has(key))) {",
  "on-demand history, messages",
);

if (unapplied > 0) {
  console.error(
    [
      "",
      "=== patch-baileys: PATCH(ES) NOT APPLIED ===",
      `${unapplied} patch(es) above could not be applied - their target text was not found,`,
      "and the already-patched text wasn't found either. This most likely means",
      "@whiskeysockets/baileys was upgraded and patch-baileys.mjs needs updating for the",
      "new source. Running unpatched (e.g. without the passive:false device_removed fix)",
      "is a real outage risk - do not ignore this.",
      "==============================================",
      "",
    ].join("\n"),
  );
  process.exitCode = 1;
}

console.log("done.");
