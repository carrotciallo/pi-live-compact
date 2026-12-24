// Derived from Penro Loop v1.2.0 by Xiangjin Xie (muzhi-xie/penro-loop).
// Apache-2.0, see NOTICE and LICENSE-PENRO. Adapted for Pi Live Compact from
// dsh-live-compact/penro-vault.js (visibleIndex / fold:index).
//
// `fold:index` is the entry point for looking back at folded stages.
// Upstream builds it from the live surface, in active projection order, and
// never discovers archive ids by scanning the vault or by following strings
// in user/tool content. In Pi the caller owns the session: `targets` are the
// fold cards of the active projection in that order, each either the card
// text (which carries its `[shadow:fold:<id>]` pointer — the only identity
// upstream trusts) or a direct `fold:<id>` target; `visible` names the
// `fold:<id>` archives this session's vault actually serves. Nothing here
// reads archive bodies or catalog text, so an index line can never expose
// original stage text: a card's title is its own folded heading, neutralized
// and capped, and every line ends with `→ fold:<id>:catalog`, the target the
// existing read action pages from the fold record.
//
// An older stage whose archive is no longer served is still on the surface:
// it is listed after the addressable stages and marked `[historical]` so the
// reader is not handed a catalog link that this session cannot answer.
// A direct `fold:<id>` target carries no card text, so its line has no title.

const FOLD_ID = /^[a-f0-9-]{36}$/;
const FOLD_POINTER_LINE = /^\[shadow:fold:([^\]\r\n]+)\]$/;
const FOLD_POINTER = /\[shadow:fold:([^\]\r\n]+)\]/g;
const NO_INDEX = "No visible Live Compact fold archives.";
const MAX_TITLE = 96;
const INDEX_ID = "index";

const neutral = (text: string): string => {
  const cut = text.replace(/[<>→]/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_TITLE);
  // Never split a surrogate pair when the cap lands mid-character.
  return cut.replace(/[\uD800-\uDBFF]$/, "");
};

/** The id of a direct `fold:<id>` (or `fold:<id>:catalog`) target. */
const directId = (target: string): string | undefined => {
  const match = /^fold:([^:\s]+)(?::catalog)?$/.exec(target);
  return match && match[1] !== INDEX_ID && FOLD_ID.test(match[1]) ? match[1] : undefined;
};

/** The first `[shadow:fold:<id>]` pointer of a card text and its line. */
function pointerOf(text: string): { id: string; line: number } | undefined {
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const match = FOLD_POINTER_LINE.exec(lines[i].trim());
    if (match) return { id: match[1], line: i };
  }
  // A pointer embedded in narration is not the card's own boundary, but a
  // card that only mentions it still names its fold.
  for (let i = 0; i < lines.length; i++) {
    FOLD_POINTER.lastIndex = 0;
    const match = FOLD_POINTER.exec(lines[i]);
    if (match) return { id: match[1], line: i };
  }
  return undefined;
}

/**
 * The card's own heading: its first non-empty line before the pointer,
 * neutralized. A card body that opens with a json-layout marker keeps the
 * first readable line after it.
 */
function titleOf(text: string, pointerLine: number): string {
  const lines = text.split("\n").slice(0, pointerLine);
  for (const line of lines) {
    if (!line.trim() || line.includes("<penro_directory>") || line.startsWith("- ")) continue;
    const title = neutral(line);
    if (title) return title;
  }
  return "";
}

/** The ids in `visible` this session serves. */
function visibleIds(visible: readonly string[]): Set<string> {
  const ids = new Set<string>();
  for (const entry of Array.isArray(visible) ? visible : []) {
    if (typeof entry !== "string") continue;
    const id = directId(entry) ?? (entry !== INDEX_ID && FOLD_ID.test(entry) ? entry : undefined);
    if (id) ids.add(id);
  }
  return ids;
}

/**
 * `fold:index` text for line paging (`foldIndexLines`): one line per fold
 * archive in active-projection order, repeated ids collapsed to the first
 * card, each ending with `→ fold:<id>:catalog`. Addressable archives come
 * first; older stages this session can no longer serve follow, marked
 * `[historical]`.
 */
export function foldIndex(targets: string[], visible: string[]): string {
  const known = visibleIds(visible);
  const current: string[] = [];
  const historical: string[] = [];
  const seen = new Set<string>();
  for (const target of Array.isArray(targets) ? targets : []) {
    if (typeof target !== "string" || !target) continue;
    const direct = directId(target);
    const pointed = direct === undefined ? pointerOf(target) : undefined;
    const id = direct ?? pointed?.id;
    if (!id || !FOLD_ID.test(id) || seen.has(id)) continue;
    seen.add(id);
    const title = pointed ? titleOf(target, pointed.line) : "";
    const line = `${title ? title + " " : ""}→ fold:${id}:catalog`;
    if (known.has(id)) current.push(line);
    else historical.push(`[historical] ${line}`);
  }
  const lines = [...current, ...historical];
  return lines.length ? lines.join("\n") : NO_INDEX;
}

/** `foldIndex` split into lines; `offset` is 1-based, like readArchive. */
export function foldIndexLines(targets: string[], visible: string[]): string[] {
  return foldIndex(targets, visible).split("\n");
}
