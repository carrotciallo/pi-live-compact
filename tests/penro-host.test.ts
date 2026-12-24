import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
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

test("only successful reads train modern reuse estimates, paper keeps legacy paths", () => {
  for (const preset of ["latest", "experimental", "paper-v1"] as const) {
    const { controller } = makeController();
    controller.configure(undefined, preset);
    const calls = ["read", "read", "edit"].map((name, i) => ({ id: `c${i}`, name, filePath: `file${i}.ts`, seq: 0, command: "" }));
    controller.observe([
      entry({ id: "a", role: "assistant", calls, toolCalls: calls.map(c => c.id) }),
      ...calls.map((c, i) => entry({ id: `r${i}`, role: "toolResult", toolResultFor: c.id, isError: i === 1 })),
    ], 100);
    assert.deepEqual([...controller.lastRead.keys()], preset === "paper-v1" ? calls.map(c => c.filePath) : ["file0.ts"]);
  }
});

test("experimental evicts oldest unread ingress reference at 256", () => {
  const { controller, vault } = makeController();
  controller.configure({ id: "gpt-5.4" }, "experimental");
  for (let i = 0; i < 256; i++) controller.pending.set(`old${i}`, 1);
  assert.ok(offloadIngress({ name: "bash", callId: "fresh", args: { command: "npm test" }, isError: false,
    blocks: [{ type: "text", text: "output line with some text\n".repeat(5000) }], controller, settings: piHybridSettings({}), vault }));
  assert.equal(controller.pending.size, 256);
  assert.equal(controller.pending.has("old0"), false);
  assert.ok(controller.pending.has("ingress:fresh"));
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
  const probe = (callId: string, code: string, text: string) => offloadIngress({
    name: "run_code", callId, args: { code }, isError: false,
    blocks: [{ type: "text", text }], controller, settings: piHybridSettings({}), vault,
  });
  assert.equal(probe("pure-small", 'await tools.read("src/a.ts")', "x".repeat(44000)), undefined);
  assert.ok(probe("pure-large", 'await tools.read("src/a.ts")', read13k));
  assert.equal(probe("sidecar", 'await tools.read("/tmp/s.penro.jsonl")', read13k), undefined);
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

// --- 1.2.3 batch-archive safety (VaultStore + commitFold / ingress) ---

async function stageFold(controller: PenroController, entries: SpanEntry[]) {
  const full = stageEntries();
  void entries;
  (controller.policy as unknown as { cfg: { usableWindow: number } }).cfg.usableWindow = 30000;
  controller.observe(full.slice(0, 6), 29000);
  const notice = controller.notice(full.slice(0, 6), new Set());
  assert.ok(notice);
  return full;
}

test("vault batch preflight rejects the whole batch with no partial landing", () => {
  const { vault, controller } = makeController();
  const sidecar = `${vault.sessionDir}/session.jsonl.penro.jsonl`;
  // Valid first item + invalid second item: nothing lands.
  assert.throws(() =>
    vault.archiveBatch([
      { target: "ingress:ok1", text: "fine" },
      { target: "fold:not-a-uuid", text: "bad" },
    ]),
  /Unknown or unavailable/);
  assert.equal(vault.has("ingress:ok1"), false);
  assert.equal(existsSync(sidecar), false);
  // Duplicate destinations within a batch, and non-well-formed text.
  assert.throws(() =>
    vault.archiveBatch([
      { target: "ingress:dup", text: "a" },
      { target: "ingress:dup", text: "b" },
    ]),
  (error: NodeJS.ErrnoException) => error.code === "EEXIST");
  assert.throws(() =>
    vault.archiveBatch([
      { target: "ingress:ok2", text: "fine" },
      { target: "ingress:lone", text: "\ud800" },
    ]),
  /Unknown or unavailable/);
  assert.equal(vault.has("ingress:ok2"), false);
  void controller;
});

test("an archived ID is immutable: a repeated archive is EEXIST and offload keeps the text inline", () => {
  const { vault, controller } = makeController();
  const big = Array.from({ length: 4000 }, (_, i) => `output line ${i} with some text`).join("\n");
  const first = offloadIngress({
    name: "bash", callId: "call-dup", args: { command: "npm test" }, isError: false,
    blocks: [{ type: "text", text: big }], controller, settings: piHybridSettings({}), vault,
  });
  assert.ok(first);
  // Same call id again (repeated call): the original archive stays, the
  // new result is kept inline and no offload is registered.
  const again = offloadIngress({
    name: "bash", callId: "call-dup", args: { command: "npm test" }, isError: false,
    blocks: [{ type: "text", text: big + "\nmore output" }], controller, settings: piHybridSettings({}), vault,
  });
  assert.equal(again, undefined);
  assert.equal(vault.loadArchive("ingress:call-dup").text, big);
  assert.equal(controller.stats.ingressOffloadCount, 1);
  assert.throws(() => vault.archive("ingress:call-dup", "other"), (e: NodeJS.ErrnoException) => e.code === "EEXIST");
  // The sidecar holds exactly one line for the ID.
  const lines = readFileSync(`${vault.sessionDir}/session.jsonl.penro.jsonl`, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  // Immutability survives a rebind into a fresh vault over the same file.
  const other = new VaultStore();
  other.bind(`${vault.sessionDir}/session.jsonl`, "sess-2");
  assert.throws(() => other.archive("ingress:call-dup", "other"), (e: NodeJS.ErrnoException) => e.code === "EEXIST");
  assert.equal(other.loadArchive("ingress:call-dup").text, big);
});

test("a persisted session file that cannot be written refuses ingress offload and keeps the original", () => {
  const { vault, controller } = makeController();
  // A foreign lock holder keeps the temp: the write is refused (EEXIST)
  // and the caller's original text stays in context.
  const sidecar = `${vault.sessionDir}/session.jsonl.penro.jsonl`;
  writeFileSync(`${sidecar}.tmp`, "held");
  const big = Array.from({ length: 4000 }, (_, i) => `output line ${i} with some text`).join("\n");
  // A temp held by another writer blocks this write: nothing is archived
  // or registered, and the host keeps the original text in context (no
  // preview fragment is handed back).
  const preview = offloadIngress({
    name: "bash", callId: "call-ro", args: { command: "npm test" }, isError: false,
    blocks: [{ type: "text", text: big }], controller, settings: piHybridSettings({}), vault,
  });
  assert.equal(preview, undefined);
  assert.equal(vault.has("ingress:call-ro"), false);
  assert.equal(controller.stats.ingressOffloadCount, 0);
  assert.equal(controller.pending.has("ingress:call-ro"), false);
  // The foreign temp is untouched and no sidecar was created.
  assert.equal(readFileSync(`${sidecar}.tmp`, "utf8"), "held");
  assert.equal(existsSync(sidecar), false);
});

test("a fold whose archive cannot be persisted is refused before any replacement", async () => {
  const { vault, controller } = makeController();
  const full = await stageFold(controller, []);
  const sidecar = `${vault.sessionDir}/session.jsonl.penro.jsonl`;
  writeFileSync(`${sidecar}.tmp`, "held");
  await assert.rejects(
    controller.execute(
      { action: "fold", changes: [{ start_id: "r000001", end_id: "r000003", text: "Stage one built the thing." }] },
      full, { toolCallId: "foldcall" }, new Set(),
    ),
    (e: NodeJS.ErrnoException) => e.code === "EEXIST",
  );
  assert.equal(controller.pendingFold, null);
  // The foreign temp is untouched and the sidecar was never created.
  assert.equal(readFileSync(`${sidecar}.tmp`, "utf8"), "held");
  assert.equal(existsSync(sidecar), false);
  // The archive-problem cooldown pauses folding and drops the consumed
  // grant (upstream 1.2.3): a fresh grant is needed before retrying.
  unlinkSync(`${sidecar}.tmp`);
  controller.resetFoldRejections();
  controller.observe(full.slice(0, 6), 29000);
  assert.ok(controller.notice(full.slice(0, 6), new Set()));
  const result = (await controller.execute(
    { action: "fold", changes: [{ start_id: "r000001", end_id: "r000003", text: "Stage one built the thing." }] },
    full, { toolCallId: "foldcall" }, new Set(),
  )) as { folded: string[] };
  assert.equal(result.folded.length, 1);
  assert.equal(controller.pendingFold?.length, 1);
  assert.deepEqual(readdirSync(vault.sessionDir as string), ["session.jsonl.penro.jsonl"]);
});

test("a multi-change fold archives in one batch, with no partial landing on a conflicting write", async () => {
  const { vault, controller } = makeController();
  const full = await stageFold(controller, []);
  // Two changes in one call.
  const changes = [
    { start_id: "r000001", text: "Stage one card with enough words to save tokens." },
    { start_id: "r000003", text: "Stage two card with enough words to save tokens." },
  ];
  // While another writer holds the temp lock (EEXIST) nothing lands.
  const sidecar = `${vault.sessionDir}/session.jsonl.penro.jsonl`;
  writeFileSync(`${sidecar}.tmp`, "{\"target\":\"ingress:stranger\"}\n");
  await assert.rejects(
    controller.execute({ action: "fold", changes }, full, { toolCallId: "foldcall" }, new Set()),
    (error: NodeJS.ErrnoException) => error.code === "EEXIST",
  );
  assert.equal(controller.pendingFold, null);
  assert.equal(existsSync(sidecar), false);
  // The holder's temp is never deleted by the failed writer.
  assert.equal(readFileSync(`${sidecar}.tmp`, "utf8"), "{\"target\":\"ingress:stranger\"}\n");
  unlinkSync(`${sidecar}.tmp`);
  controller.resetFoldRejections();
  controller.observe(full.slice(0, 6), 29000);
  assert.ok(controller.notice(full.slice(0, 6), new Set()));
  const result = (await controller.execute({ action: "fold", changes }, full, { toolCallId: "foldcall" }, new Set())) as {
    folded: string[];
  };
  assert.equal(result.folded.length, 2);
  const lines = readFileSync(sidecar, "utf8").trim().split("\n");
  assert.equal(lines.length, 2);
  for (const target of result.folded) assert.ok(vault.loadArchive(target).text.length > 0);
  // A fresh vault over the same sidecar reads both.
  const reread = new VaultStore();
  reread.bind(`${vault.sessionDir}/session.jsonl`, "sess-2");
  for (const target of result.folded) assert.equal(reread.loadArchive(target).text, vault.loadArchive(target).text);
});

test("no-file memory mode archives without any sidecar", () => {
  const vault = new VaultStore();
  vault.archive("ingress:mem1", "in memory");
  assert.equal(vault.loadArchive("ingress:mem1").text, "in memory");
  assert.equal(vault.sessionDir, null);
  assert.equal(vault.has("ingress:mem2"), false);
  // Pre-1.2.3 sidecar lines (target/sha256/bytes/text only) still load,
  // are immutable to new writes, and new lines append after them.
  const { vault: bound } = makeController();
  const sidecar = `${bound.sessionDir}/session.jsonl.penro.jsonl`;
  const legacyText = "old body";
  const legacy = JSON.stringify({
    target: "ingress:old",
    sha256: createHash("sha256").update(legacyText).digest("hex"),
    bytes: Buffer.byteLength(legacyText),
    text: legacyText,
  });
  writeFileSync(sidecar, legacy + "\n");
  const legacyVault = new VaultStore();
  legacyVault.bind(`${bound.sessionDir}/session.jsonl`);
  assert.equal(legacyVault.loadArchive("ingress:old").text, legacyText);
  bound.bind(`${bound.sessionDir}/session.jsonl`);
  assert.throws(() => bound.archive("ingress:old", "new"), (e: NodeJS.ErrnoException) => e.code === "EEXIST");
  bound.archive("ingress:fresh", "fresh body");
  // A torn final line after valid records is tolerated on bind.
  writeFileSync(sidecar, readFileSync(sidecar, "utf8") + "{\"target\":\"ingress:torn\",\"text\":\"x");
  const reloaded = new VaultStore();
  reloaded.bind(`${bound.sessionDir}/session.jsonl`);
  assert.equal(reloaded.loadArchive("ingress:fresh").text, "fresh body");
  assert.equal(reloaded.has("ingress:torn"), false);
});

test("a half-written sidecar line is separated before appending the next record", () => {
  const { vault } = makeController();
  const sidecar = `${vault.sessionDir}/session.jsonl.penro.jsonl`;
  // Legacy content with a torn final line lacking its newline.
  writeFileSync(sidecar, "{\"target\":\"ingress:old\",\"sha256\":\"x\",\"bytes\":1,\"text\":\"a\"}\n{\"target\":\"ingress:torn\"");
  const second = new VaultStore();
  second.bind(`${vault.sessionDir}/session.jsonl`);
  second.archive("ingress:next", "new body");
  const raw = readFileSync(sidecar, "utf8");
  const lines = raw.split("\n").filter(Boolean);
  assert.equal(lines.length, 3);
  assert.equal(JSON.parse(lines[0]).target, "ingress:old");
  assert.equal(lines[1], "{\"target\":\"ingress:torn\"");
  assert.equal(JSON.parse(lines[2]).target, "ingress:next");
  // The reload still tolerates the torn middle line and sees the new record.
  const reloaded = new VaultStore();
  reloaded.bind(`${vault.sessionDir}/session.jsonl`);
  assert.equal(reloaded.loadArchive("ingress:next").text, "new body");
  // The legacy record's hash was deliberately bogus in this fixture, so
  // check it loaded with its text rather than via loadArchive's digest.
  assert.equal((reloaded as unknown as { entries: Map<string, { text: string }> }).entries.get("ingress:old")?.text, "a");
});

test("the temp file is the lock: an existing temp (EEXIST) is never deleted", () => {
  const { vault } = makeController();
  const sidecar = `${vault.sessionDir}/session.jsonl.penro.jsonl`;
  const foreign = "{\"target\":\"ingress:other\",\"text\":\"partial";
  writeFileSync(`${sidecar}.tmp`, foreign);
  assert.throws(() => vault.archive("ingress:mine", "x"), (e: NodeJS.ErrnoException) => e.code === "EEXIST");
  assert.equal(readFileSync(`${sidecar}.tmp`, "utf8"), foreign);
  assert.equal(existsSync(sidecar), false);
  assert.equal(vault.has("ingress:mine"), false);
});

test("a duplicate found under the lock releases only its own temp", () => {
  const { vault } = makeController();
  const sidecar = `${vault.sessionDir}/session.jsonl.penro.jsonl`;
  // Another writer persisted the target after this vault bound.
  const other = new VaultStore();
  other.bind(`${vault.sessionDir}/session.jsonl`, "sess-2");
  other.archive("ingress:racer", "first");
  // The stale in-memory map does not know it; the sidecar does.
  assert.equal(vault.has("ingress:racer"), false);
  assert.throws(() => vault.archive("ingress:racer", "second"), (e: NodeJS.ErrnoException) => e.code === "EEXIST");
  assert.equal(vault.has("ingress:racer"), false);
  assert.equal(existsSync(`${sidecar}.tmp`), false);
  assert.equal(readFileSync(sidecar, "utf8").trim().split("\n").length, 1);
  assert.equal(new VaultStore() && (() => { const v = new VaultStore(); v.bind(`${vault.sessionDir}/session.jsonl`); return v.loadArchive("ingress:racer").text; })(), "first");
});

test("a partial write failure removes the writer's own temp and leaves the sidecar intact", () => {
  const { vault } = makeController();
  const sidecar = `${vault.sessionDir}/session.jsonl.penro.jsonl`;
  vault.archive("ingress:before", "kept");
  const before = readFileSync(sidecar, "utf8");
  // A directory in place of the sidecar makes the read under the lock
  // fail after this writer created the temp: the temp is its own and is
  // removed, nothing else is touched.
  unlinkSync(sidecar);
  mkdirSync(sidecar);
  assert.throws(() => vault.archive("ingress:after", "lost"), (e: NodeJS.ErrnoException) => e.code === "EISDIR");
  assert.equal(existsSync(`${sidecar}.tmp`), false);
  assert.equal(vault.has("ingress:after"), false);
  rmdirSync(sidecar);
  writeFileSync(sidecar, before);
  assert.equal(readFileSync(sidecar, "utf8"), before);
});

test("bind(undefined) switches from a session file to memory mode and drops the loaded entries", () => {
  const { vault } = makeController();
  const sidecar = `${vault.sessionDir}/session.jsonl.penro.jsonl`;
  vault.archive("ingress:file", "on disk");
  assert.equal(vault.has("ingress:file"), true);
  vault.bind(undefined);
  assert.equal(vault.sidecar, null);
  assert.equal(vault.sessionDir, null);
  assert.equal(vault.sessionId, null);
  assert.equal(vault.has("ingress:file"), false);
  // Memory mode afterwards: archives stay in memory, the old sidecar is untouched.
  vault.archive("ingress:mem", "in memory");
  assert.equal(vault.loadArchive("ingress:mem").text, "in memory");
  assert.equal(existsSync(sidecar), true);
  assert.equal(readFileSync(sidecar, "utf8").trim().split("\n").length, 1);
  assert.equal(JSON.parse(readFileSync(sidecar, "utf8").trim()).target, "ingress:file");
});

test("a duplicate under the lock is refused without touching the holder's sidecar", () => {
  const { vault } = makeController();
  const sidecar = `${vault.sessionDir}/session.jsonl.penro.jsonl`;
  // The sidecar already contains the target but this vault's memory does
  // not (bound before another writer persisted it).
  const other = new VaultStore();
  other.bind(`${vault.sessionDir}/session.jsonl`, "sess-2");
  other.archive("ingress:dup2", "original");
  assert.throws(() => vault.archive("ingress:dup2", "second"), (e: NodeJS.ErrnoException) => e.code === "EEXIST");
  assert.equal(vault.has("ingress:dup2"), false);
  assert.equal(readFileSync(sidecar, "utf8").trim().split("\n").length, 1);
  assert.equal(existsSync(`${sidecar}.tmp`), false);
});
