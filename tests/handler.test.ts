import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// live-compact.ts imports "typebox", which Pi provides at runtime. Under a
// bare `node --test` it resolves only when node_modules/typebox is linked
// in (e.g. to Pi's bundled copy); otherwise these wiring tests skip.
let liveCompact: any = null;
try {
  liveCompact = (await import("../extensions/live-compact.ts")).default;
} catch {
  liveCompact = null;
}

// Handler-level wiring: drive the registered turn_end handler with fake
// projected entries. Local engine via a loopback baseUrl; usage is stubbed
// over the pressure line so selection is reached whenever cooldown lets it.

function makeExtension() {
  const handlers = new Map<string, Function>();
  const pi = {
    on: (name: string, fn: Function) => handlers.set(name, fn),
    registerTool: () => {},
  };
  liveCompact(pi);
  const dir = mkdtempSync(join(tmpdir(), "spine-handler-"));
  const ctx = {
    getContextUsage: () => ({ tokens: 30000 }),
    model: { provider: "test", baseUrl: "http://127.0.0.1:9" },
    modelRegistry: { getAll: () => [] },
    sessionManager: { getSessionFile: () => join(dir, "session.jsonl") },
    ui: { notify: () => {} },
  };
  return {
    turnEnd: handlers.get("turn_end") as Function,
    sessionStart: handlers.get("session_start") as Function,
    ctx,
  };
}

function projected(compactionId: string | null) {
  const entries: any[] = [
    { sourceEntry: { id: "sys" }, messages: [{ role: "system", content: [{ type: "text", text: "system prompt" }] }] },
    { sourceEntry: { id: "u1" }, messages: [{ role: "user", content: [{ type: "text", text: "do the work" }] }] },
  ];
  if (compactionId) {
    entries.push({
      sourceEntry: { id: compactionId, type: "compaction", timestamp: "2026-11-06T00:00:00.000Z" },
      messages: [{ role: "compactionSummary", content: [{ type: "text", text: "official summary of earlier work" }] }],
    });
  }
  const body = Array.from({ length: 150 }, (_, i) => `filler line ${i} about the archive service and its daily snapshots`).join("\n");
  for (let round = 0; round < 4; round += 1) {
    entries.push({
      sourceEntry: { id: `a${round}` },
      messages: [{ role: "assistant", content: [{ type: "toolCall", id: `c${round}`, name: "bash", arguments: { command: "npm test" } }] }],
    });
    entries.push({
      sourceEntry: { id: `t${round}` },
      messages: [{ role: "toolResult", toolCallId: `c${round}`, content: [{ type: "text", text: body }] }],
    });
  }
  entries.push({ sourceEntry: { id: "aF" }, messages: [{ role: "assistant", content: [{ type: "text", text: "done" }] }] });
  return { context: { contextEntries: entries } };
}

test("turn_end cuts on the first pass when no official compaction exists", async (t) => {
  if (!liveCompact) return t.skip("typebox not resolvable outside Pi");
  const { turnEnd, ctx } = makeExtension();
  const result = await turnEnd(projected(null), ctx);
  assert.ok(result?.entries?.length > 0);
});

// Rewritten for upstream 1.1.2 (issue #29): a compaction already in the
// projection at the first pass is restored history — it primes the
// baseline and must NOT make a pass yield (the old test pinned exactly
// that white-skip as expected behaviour). A card appearing later is live
// and yields exactly once.
test("a restored official compaction never yields; a live one yields exactly once (1.1.2)", async (t) => {
  if (!liveCompact) return t.skip("typebox not resolvable outside Pi");
  const { turnEnd, ctx } = makeExtension();
  const restored = await turnEnd(projected("comp-1"), ctx);
  assert.ok(restored?.entries?.length > 0);
  const again = await turnEnd(projected("comp-1"), ctx);
  assert.ok(again?.entries?.length > 0);
  const live = await turnEnd(projected("comp-2"), ctx);
  assert.equal(live, undefined);
  const resumed = await turnEnd(projected("comp-2"), ctx);
  assert.ok(resumed?.entries?.length > 0);
});

test("SPINE_STAND_DOWN=1 makes every pass yield until cleared (1.1.6)", async (t) => {
  if (!liveCompact) return t.skip("typebox not resolvable outside Pi");
  process.env.SPINE_STAND_DOWN = "1";
  try {
    const { turnEnd, ctx } = makeExtension();
    assert.equal(await turnEnd(projected(null), ctx), undefined);
  } finally {
    delete process.env.SPINE_STAND_DOWN;
  }
  const { turnEnd, ctx } = makeExtension();
  const resumed = await turnEnd(projected(null), ctx);
  assert.ok(resumed?.entries?.length > 0);
});

test("session_start resets compaction tracker so a resumed session never white-skips", async (t) => {
  if (!liveCompact) return t.skip("typebox not resolvable outside Pi");
  const { turnEnd, sessionStart, ctx } = makeExtension();
  // Prime tracker on first session with no compaction.
  assert.ok((await turnEnd(projected(null), ctx))?.entries?.length > 0);
  // Switch to a resumed session that already carries an old official compaction.
  await sessionStart({}, ctx);
  const resumed = await turnEnd(projected("comp-restored"), ctx);
  assert.ok(resumed?.entries?.length > 0, "restored compaction after session_start must only prime baseline");
});

test("toolCall arguments contribute to entry token estimation", async (t) => {
  if (!liveCompact) return t.skip("typebox not resolvable outside Pi");
  const { turnEnd, ctx } = makeExtension();
  // Round 0 has an assistant write toolCall with a large argument body and
  // empty text, plus a small toolResult. Without counting toolCall arguments,
  // round 0 would be < CHUNK_MIN and skipped; with argument tokens counted,
  // round 0 clears CHUNK_MIN and is cut.
  const largePayload = Array.from({ length: 220 }, (_, i) => `export const item_${i} = ${i};`).join("\n");
  const entries: any[] = [
    { sourceEntry: { id: "sys" }, messages: [{ role: "system", content: [{ type: "text", text: "system prompt" }] }] },
    { sourceEntry: { id: "u1" }, messages: [{ role: "user", content: [{ type: "text", text: "write file" }] }] },
    {
      sourceEntry: { id: "a0" },
      messages: [{ role: "assistant", content: [{ type: "toolCall", id: "c0", name: "write", arguments: { path: "big.ts", content: largePayload } }] }],
    },
    {
      sourceEntry: { id: "t0" },
      messages: [{ role: "toolResult", toolCallId: "c0", content: [{ type: "text", text: "wrote big.ts" }] }],
    },
  ];
  for (let round = 1; round <= 3; round += 1) {
    entries.push({
      sourceEntry: { id: `a${round}` },
      messages: [{ role: "assistant", content: [{ type: "toolCall", id: `c${round}`, name: "bash", arguments: { command: "echo ok" } }] }],
    });
    entries.push({
      sourceEntry: { id: `t${round}` },
      messages: [{ role: "toolResult", toolCallId: `c${round}`, content: [{ type: "text", text: "ok" }] }],
    });
  }
  entries.push({ sourceEntry: { id: "aF" }, messages: [{ role: "assistant", content: [{ type: "text", text: "done" }] }] });
  const result = await turnEnd({ context: { contextEntries: entries } }, ctx);
  assert.ok(result?.entries?.length > 0);
  assert.equal(result.entries[0].targetId, "a0");
});

function fillerLines(count: number): string {
  return Array.from({ length: count }, (_, i) => `filler line ${i} about the archive service and its daily snapshots`).join("\n");
}

// Mid-turn fixture (1.1.20): round A (~21k tokens) stays as the retained
// prefix, round B (~29k) is the cuttable span, rounds C-E are the
// reserved tail. The projection ends at a tool result, as a step
// boundary inside a run does.
function projectedMidTurn() {
  const entries: any[] = [
    { sourceEntry: { id: "sys" }, messages: [{ role: "system", content: [{ type: "text", text: "system prompt" }] }] },
    { sourceEntry: { id: "u1" }, messages: [{ role: "user", content: [{ type: "text", text: "do the long work" }] }] },
  ];
  const sizes: [string, number][] = [["A", 1300], ["B", 1800], ["C", 20], ["D", 20], ["E", 20]];
  for (const [name, lines] of sizes) {
    entries.push({
      sourceEntry: { id: `a${name}` },
      messages: [{ role: "assistant", content: [{ type: "toolCall", id: `c${name}`, name: "bash", arguments: { command: "npm test" } }] }],
    });
    entries.push({
      sourceEntry: { id: `t${name}` },
      messages: [{ role: "toolResult", toolCallId: `c${name}`, content: [{ type: "text", text: fillerLines(lines) }] }],
    });
  }
  return { context: { contextEntries: entries } };
}

test("mid-run turn_end cuts once with a mid-turn card; the next step is inside the gap (1.1.20)", async (t) => {
  if (!liveCompact) return t.skip("typebox not resolvable outside Pi");
  const { turnEnd, ctx } = makeExtension();
  (ctx as any).getContextUsage = () => ({ tokens: 60000 });
  const result = await turnEnd({ ...projectedMidTurn(), turnIndex: 0, toolResults: [{}] }, ctx);
  assert.ok(result?.entries?.length > 0);
  const cardEntry = result.entries.find((e: any) => e.replacement);
  assert.ok(cardEntry);
  assert.equal(cardEntry.targetId, "aB");
  assert.ok(cardEntry.replacement.content[0].text.includes("工具证据按原顺序记录"));
  // The attempt consumed the step gap: step 2 may not try again.
  const next = await turnEnd({ ...projectedMidTurn(), turnIndex: 1, toolResults: [{}] }, ctx);
  assert.equal(next, undefined);
});

test("SPINE_MID_TURN=0 leaves mid-run turn_ends untouched (1.1.20)", async (t) => {
  if (!liveCompact) return t.skip("typebox not resolvable outside Pi");
  process.env.SPINE_MID_TURN = "0";
  try {
    const { turnEnd, ctx } = makeExtension();
    (ctx as any).getContextUsage = () => ({ tokens: 60000 });
    assert.equal(await turnEnd({ ...projectedMidTurn(), turnIndex: 0, toolResults: [{}] }, ctx), undefined);
  } finally {
    delete process.env.SPINE_MID_TURN;
  }
});

test("mid-turn cost gate refuses a cut under the gain floor (1.1.20)", async (t) => {
  if (!liveCompact) return t.skip("typebox not resolvable outside Pi");
  const { turnEnd, ctx } = makeExtension();
  (ctx as any).getContextUsage = () => ({ tokens: 60000 });
  // The small projected() rounds save far less than MID_TURN_MIN_GAIN.
  const result = await turnEnd({ ...projected(null), turnIndex: 0, toolResults: [{}] }, ctx);
  assert.equal(result, undefined);
});

test("SPINE_CARD_USAGE=1 adds the post-cut snapshot line to the card (1.1.18 #89)", async (t) => {
  if (!liveCompact) return t.skip("typebox not resolvable outside Pi");
  process.env.SPINE_CARD_USAGE = "1";
  try {
    const { turnEnd, ctx } = makeExtension();
    (ctx as any).getContextUsage = () => ({ tokens: 30000, contextWindow: 200000 });
    const result = await turnEnd(projected(null), ctx);
    assert.ok(result?.entries?.length > 0);
    const cardEntry = result.entries.find((e: any) => e.replacement);
    assert.ok(cardEntry);
    assert.match(
      cardEntry.replacement.content[0].text,
      /上下文快照（本刀切后估算，非实时）：约 [\d,]+ \/ 200,000 tokens（[\d.]+%）。/,
    );
  } finally {
    delete process.env.SPINE_CARD_USAGE;
  }
  const { turnEnd, ctx } = makeExtension();
  (ctx as any).getContextUsage = () => ({ tokens: 30000, contextWindow: 200000 });
  const plain = await turnEnd(projected(null), ctx);
  const plainCard = plain.entries.find((e: any) => e.replacement);
  assert.ok(plainCard);
  assert.ok(!plainCard.replacement.content[0].text.includes("上下文快照"));
});
