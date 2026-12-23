import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Penro host glue (1.2.0): vault sidecar, grouping over Pi projected
// entries, ingress offload, and the notice -> fold -> pending-landing
// flow of PenroController. Host shapes are the port's own (PORTING.md
// #64-#66); the economics assertions reuse upstream's thresholds.
import { PenroController, VaultStore, groupsOf, offloadIngress, readArchive, validId } from "../extensions/penro-host.ts";
import { piHybridSettings } from "../extensions/penro.ts";
import type { SpanEntry } from "../extensions/select.ts";

function entry(partial: Partial<SpanEntry> & { id: string; seq: number }): SpanEntry {
  return {
    role: "assistant",
    text: "",
    tokens: 0,
    toolCalls: [],
    toolResultFor: null,
    isError: false,
    turn: null,
    call: null,
    backgroundStart: false,
    ...partial,
  };
}

function stageEntries(): SpanEntry[] {
  return [
    entry({ id: "u1", seq: 0, role: "user", text: "build the thing", tokens: 100, turn: 1 }),
    entry({ id: "a1", seq: 1, role: "assistant", text: "", tokens: 50, toolCalls: ["c1"], calls: [{ id: "c1", name: "read", command: "src/a.ts", filePath: "src/a.ts", seq: 1 }] }),
    entry({ id: "t1", seq: 2, role: "toolResult", text: "file body", tokens: 8000, toolResultFor: "c1", call: { id: "c1", name: "read", command: "src/a.ts", seq: 1 } }),
    entry({ id: "a2", seq: 3, role: "assistant", text: "", tokens: 50, toolCalls: ["c2"], calls: [{ id: "c2", name: "bash", command: "npm test", seq: 3 }] }),
    entry({ id: "t2", seq: 4, role: "toolResult", text: "test output", tokens: 8000, toolResultFor: "c2", call: { id: "c2", name: "bash", command: "npm test", seq: 3 } }),
    entry({ id: "u2", seq: 5, role: "user", text: "now the next stage", tokens: 100, turn: 2 }),
    entry({ id: "a3", seq: 6, role: "assistant", text: "", tokens: 50, toolCalls: ["foldcall"], calls: [{ id: "foldcall", name: "live_compact_context", command: "", seq: 6 }] }),
  ];
}

function makeController() {
  const dir = mkdtempSync(join(tmpdir(), "penro-host-"));
  const vault = new VaultStore();
  vault.bind(join(dir, "session.jsonl"), "sess-1");
  const foldCards = new Map<string, string>();
  const controller = new PenroController({ vault, foldCards });
  controller.configure({ id: "gpt-5.4", contextWindow: 100000, cost: { input: 2.5, cacheRead: 0.25, output: 15, cacheWrite: 2.5 } });
  return { vault, foldCards, controller };
}

test("vault archives round-trip through the sidecar and readArchive pages like upstream", () => {
  const { vault } = makeController();
  const text = Array.from({ length: 300 }, (_, i) => `line ${i} needle=${i === 42}`).join("\n");
  vault.archive("ingress:call1", text, { lengths: [text.length] });
  const loaded = vault.loadArchive("ingress:call1");
  assert.equal(loaded.text, text);
  assert.equal(loaded.record.target, "ingress:call1");
  const page = readArchive(vault, { target: "ingress:call1", query: "needle=true" }, (s) => Math.ceil(s.length / 4));
  assert.equal(page.totalLines, 300);
  assert.deepEqual(page.lines.map((l) => l.line), [43]);
  const ranged = readArchive(vault, { target: "ingress:call1#L10-L12" }, (s) => Math.ceil(s.length / 4));
  assert.deepEqual(ranged.lines.map((l) => l.line), [10, 11, 12]);
  assert.throws(() => readArchive(vault, { target: "ingress:missing" }, (s) => s.length), /Unknown or unavailable/);
  assert.throws(() => vault.archive("fold:not-a-uuid", "x"), /Unknown or unavailable/);
  assert.equal(validId("call_1.2-3"), true);
  assert.equal(validId("a..b"), false);
});

test("groupsOf classifies user/work/summary and pairing completeness", () => {
  const entries = stageEntries();
  const groups = groupsOf(entries, { foldCards: new Map(), compactionIds: new Set() });
  assert.deepEqual(groups.map((g) => [g.id, g.kind, g.complete]), [
    ["r000000", "user", true],
    ["r000001", "work", true],
    ["r000003", "work", true],
    ["r000005", "user", true],
    ["r000006", "work", false], // the fold call itself is unanswered
  ]);
  const withCard = [
    entry({ id: "u1", seq: 0, role: "user", text: "hi", tokens: 10, turn: 1 }),
    entry({ id: "card", seq: 1, role: "assistant", text: "Spine extract.\nold card", tokens: 500 }),
    entry({ id: "off", seq: 2, role: "compactionSummary", text: "official", tokens: 400 }),
  ];
  const kinds = groupsOf(withCard, { foldCards: new Map(), compactionIds: new Set(["off"]) });
  assert.deepEqual(kinds.map((g) => g.kind), ["user", "summary", "summary"]);
});

test("ingress offload archives a large bash result and leaves a preview with the shadow pointer", () => {
  const { controller, vault } = makeController();
  const big = Array.from({ length: 4000 }, (_, i) => `output line ${i} with some text`).join("\n");
  const preview = offloadIngress({
    name: "bash",
    callId: "call-big",
    args: { command: "npm test" },
    isError: false,
    blocks: [{ type: "text", text: big }],
    controller,
    settings: piHybridSettings({}),
    vault,
  });
  assert.ok(preview);
  assert.ok(preview.includes("[shadow:ingress:call-big]"));
  assert.ok(preview.length < big.length);
  assert.equal(vault.loadArchive("ingress:call-big").text, big);
  // Small results and excluded tools never offload.
  assert.equal(offloadIngress({
    name: "bash", callId: "call-small", args: {}, isError: false,
    blocks: [{ type: "text", text: "tiny" }],
    controller, settings: piHybridSettings({}), vault,
  }), undefined);
  assert.equal(offloadIngress({
    name: "edit", callId: "call-edit", args: {}, isError: false,
    blocks: [{ type: "text", text: big }],
    controller, settings: piHybridSettings({}), vault,
  }), undefined);
  // The read hard cap is the read threshold: 13K tokens offload, 11K do not.
  const read13k = "x".repeat(52000);
  assert.ok(offloadIngress({
    name: "read", callId: "call-read", args: { path: "src/big.ts" }, isError: false,
    blocks: [{ type: "text", text: read13k }],
    controller, settings: piHybridSettings({}), vault,
  }));
  assert.equal(offloadIngress({
    name: "read", callId: "call-read2", args: { path: "src/big.ts" }, isError: false,
    blocks: [{ type: "text", text: "x".repeat(44000) }],
    controller, settings: piHybridSettings({}), vault,
  }), undefined);
  // SPINE_INGRESS_OFFLOAD=0 stands the whole layer down.
  assert.equal(offloadIngress({
    name: "bash", callId: "call-off", args: {}, isError: false,
    blocks: [{ type: "text", text: big }],
    controller, settings: piHybridSettings({ SPINE_INGRESS_OFFLOAD: "0" }), vault,
  }), undefined);
});

test("notice -> fold -> pending landing, with the fold archive readable afterwards", async () => {
  const { controller, vault } = makeController();
  const full = stageEntries();
  const entries = full.slice(0, 6); // the notice precedes the fold call
  // Squeeze the usable window so the two completed stages are urgent.
  (controller.policy as unknown as { cfg: { usableWindow: number } }).cfg.usableWindow = 30000;
  controller.observe(entries, 29000);
  const notice = controller.notice(entries, new Set());
  assert.ok(notice?.includes("<live_compact_notice>"));
  assert.ok(notice.includes("r000001..r000003"));
  const result = (await controller.execute(
    { action: "fold", changes: [{ start_id: "r000001", end_id: "r000003", text: "Stage one built the thing and tests passed." }] },
    full,
    { toolCallId: "foldcall" },
    new Set(),
  )) as { folded: string[] };
  assert.equal(result.folded.length, 1);
  assert.ok(result.folded[0].startsWith("fold:"));
  assert.ok(controller.pendingFold?.length === 1);
  const plan = controller.pendingFold?.[0];
  assert.deepEqual(plan?.entryIds, ["a1", "t1", "a2", "t2"]);
  assert.ok(plan?.cardText.includes("Stage one built the thing"));
  assert.ok(plan?.cardText.includes(`[shadow:${result.folded[0]}]`));
  assert.ok(plan?.cardText.includes("<penro_directory>"));
  // The archived transcript is readable through the fold target, and
  // its catalog through the :catalog suffix.
  const page = readArchive(vault, { target: result.folded[0] }, (s) => Math.ceil(s.length / 4));
  assert.ok(page.totalLines > 0);
  const catalog = readArchive(vault, { target: `${result.folded[0]}:catalog` }, (s) => Math.ceil(s.length / 4));
  assert.ok(catalog.lines.length > 0);
  // Committing clears the grant: a second fold without a fresh notice fails.
  await assert.rejects(
    controller.execute(
      { action: "fold", changes: [{ start_id: "r000001", text: "again" }] },
      full, { toolCallId: "foldcall" }, new Set(),
    ),
    /Session busy|No current fold notice/,
  );
});

test("fold without a notice, or not called alone, is refused", async () => {
  const { controller } = makeController();
  const entries = stageEntries();
  controller.observe(entries, 29000);
  await assert.rejects(
    controller.execute(
      { action: "fold", changes: [{ start_id: "r000001", text: "summary" }] },
      entries, { toolCallId: "foldcall" }, new Set(),
    ),
    /No current fold notice/,
  );
  const batched = stageEntries();
  batched[6] = entry({
    id: "a3", seq: 6, role: "assistant", text: "", tokens: 50,
    toolCalls: ["foldcall", "other"],
    calls: [
      { id: "foldcall", name: "live_compact_context", command: "", seq: 6 },
      { id: "other", name: "bash", command: "ls", seq: 6 },
    ],
  });
  (controller.policy as unknown as { cfg: { usableWindow: number } }).cfg.usableWindow = 30000;
  controller.notice(batched.slice(0, 6), new Set());
  await assert.rejects(
    controller.execute(
      { action: "fold", changes: [{ start_id: "r000001", text: "summary" }] },
      batched, { toolCallId: "foldcall" }, new Set(),
    ),
    /Fold must be called alone/,
  );
});

test("find searches completed groups and read tracks the archive as a re-read", async () => {
  const { controller, vault } = makeController();
  const entries = stageEntries();
  vault.archive("ingress:c1", "the original file body", { lengths: [22] });
  controller.pending.set("ingress:c1", controller.steps);
  const found = (await controller.execute(
    { action: "find", queries: ["test output"] }, entries, { toolCallId: "x" }, new Set(),
  )) as { matches: { id: string }[] };
  assert.deepEqual(found.matches.map((m) => m.id), ["r000003"]);
  const page = (await controller.execute(
    { action: "read", target: "ingress:c1" }, entries, { toolCallId: "x" }, new Set(),
  )) as { totalLines: number };
  assert.equal(page.totalLines, 1);
  assert.equal(controller.pending.has("ingress:c1"), false);
});
