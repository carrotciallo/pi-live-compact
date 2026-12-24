import assert from "node:assert/strict";
import test from "node:test";

// fold:index (dsh-live-compact penro-vault.js visibleIndex): active-projection
// order, neutralized titles, `→ fold:<id>:catalog` links, historical stages
// marked and placed after the addressable ones, and no archived text.
import { foldIndex, foldIndexLines } from "../extensions/fold-index.ts";

const A = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const B = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";
const C = "cccccccc-3333-4333-8333-cccccccccccc";
const GONE = "dddddddd-4444-4444-8444-dddddddddddd";

const card = (title: string, id: string, body = "") =>
  `${title}\n[shadow:fold:${id}]\n<penro_directory>\n- stage anchor [12 tok] → fold:${id}#L1-L3\n</penro_directory>${body}`;

test("fold:index lists visible folds in active projection order with catalog links", () => {
  const text = foldIndex(
    [card("first milestone", A), card("second <milestone> → now", B)],
    [`fold:${A}`, `fold:${B}`],
  );
  const lines = text.split("\n");
  assert.equal(lines.length, 2);
  assert.equal(lines[0], "first milestone → fold:" + A + ":catalog");
  assert.equal(lines[1], "second milestone now → fold:" + B + ":catalog");
  assert.ok(lines.every((line) => line.endsWith(":catalog")));
});

test("fold:index keeps the order it is given and ignores non-fold or repeated targets", () => {
  const text = foldIndex(
    [card("later", B), "ingress:call-1", "fold:index", `fold:${A}`, card("later again", B), card("not-a-fold", "nope")],
    [`fold:${A}`, `fold:${B}`],
  );
  assert.deepEqual(text.split("\n"), [
    "later → fold:" + B + ":catalog",
    "→ fold:" + A + ":catalog",
  ]);
});

test("fold:index lists older stages after the current ones, marked historical when not served", () => {
  const text = foldIndex(
    [card("old stage", GONE), card("current stage", A), card("gone again", C)],
    [`fold:${A}`],
  );
  const lines = text.split("\n");
  assert.deepEqual(lines, [
    "current stage → fold:" + A + ":catalog",
    "[historical] old stage → fold:" + GONE + ":catalog",
    "[historical] gone again → fold:" + C + ":catalog",
  ]);
});

test("fold:index never exposes archived stage text: only the card heading", () => {
  const secret = "SECRET-ARCHIVE-BODY-9f8e7d";
  const text = foldIndex(
    [card("visible heading", A, `\n${secret}\nmore archived stage text`)],
    [`fold:${A}`],
  );
  assert.ok(!text.includes(secret));
  assert.ok(!text.includes("archived stage text"));
  // The card's own pointer line and directory never become titles.
  assert.ok(!text.includes("[shadow:fold:"));
  assert.ok(!text.includes("<penro_directory>"));
  assert.ok(!text.includes("stage anchor"));
});

test("fold:index neutralizes and caps long headings without splitting surrogates", () => {
  const heading = "😀".repeat(120);
  const [line] = foldIndex([card(heading, A)], [`fold:${A}`]).split("\n");
  assert.ok(line.endsWith(" → fold:" + A + ":catalog"));
  const title = line.slice(0, line.indexOf(" → "));
  assert.ok(title.length <= 96);
  assert.ok(title.isWellFormed());
  assert.ok(!title.includes("\n"));
});

test("fold:index reports emptiness and pages by line", () => {
  assert.match(foldIndex([], [`fold:${A}`]), /No visible Live Compact fold archives/);
  assert.match(foldIndex(["ingress:x", "fold:index"], []), /No visible Live Compact fold archives/);
  const lines = foldIndexLines([card("one", A), card("two", B)], [`fold:${A}`, `fold:${B}`]);
  assert.equal(lines.length, 2);
  assert.equal(foldIndex([card("one", A), card("two", B)], []).split("\n").length, 2);
  assert.deepEqual(lines.slice(1), ["two → fold:" + B + ":catalog"]);
});
