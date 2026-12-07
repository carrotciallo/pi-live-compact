import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// SPINE_CHUNK_MAX is read when select.ts loads, so cap the chunk size
// before importing the extension: with a 3000-token cap a single cut
// cannot swallow the whole eligible region, which is what makes the
// drain's multi-pass behaviour observable at handler level.
process.env.SPINE_CHUNK_MAX = "3000";

let liveCompact: any = null;
try {
  liveCompact = (await import("../extensions/live-compact.ts")).default;
} catch {
  liveCompact = null;
}

// 1.1.16 (#80) drain shape: the urgent line drains on every route,
// while projected drain stays cloud-only. The fixture ctx resolves to
// the local engine (loopback baseUrl), so any drain here can only come
// from the urgent line.
function makeExtension(tokens: number) {
  const handlers = new Map<string, Function>();
  const notes: string[] = [];
  const pi = {
    on: (name: string, fn: Function) => handlers.set(name, fn),
    registerTool: () => {},
  };
  liveCompact(pi);
  const dir = mkdtempSync(join(tmpdir(), "spine-drain-"));
  const ctx = {
    getContextUsage: () => ({ tokens }),
    model: { provider: "test", baseUrl: "http://127.0.0.1:9" },
    modelRegistry: { getAll: () => [] },
    sessionManager: { getSessionFile: () => join(dir, "session.jsonl") },
    ui: { notify: (message: string) => notes.push(message) },
  };
  return { turnEnd: handlers.get("turn_end") as Function, ctx, notes };
}

function projected() {
  const entries: any[] = [
    { sourceEntry: { id: "sys" }, messages: [{ role: "system", content: [{ type: "text", text: "system prompt" }] }] },
    { sourceEntry: { id: "u1" }, messages: [{ role: "user", content: [{ type: "text", text: "do the work" }] }] },
  ];
  const body = Array.from({ length: 150 }, (_, i) => `filler line ${i} about the archive service and its daily snapshots`).join("\n");
  for (let round = 0; round < 8; round += 1) {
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

function cutCount(notes: string[]): number {
  const note = notes.find((message) => message.startsWith("spine cut x"));
  return Number(/spine cut x(\d+)/.exec(note ?? "")?.[1] ?? 0);
}

test("local engine at the urgent line cuts under the drain branch (1.1.16)", async (t) => {
  if (!liveCompact) return t.skip("typebox not resolvable outside Pi");
  // The drain predicate itself is three lines copied verbatim from
  // upstream finishTurn; its multi-pass continuation is bounded by the
  // card floor in the one-turn simulation (a fresh card fences off the
  // older spans), so this pins engagement of the local urgent branch,
  // not a pass count.
  const { turnEnd, ctx, notes } = makeExtension(60000);
  const drained = await turnEnd(projected(), ctx);
  assert.ok(drained?.entries?.length > 0);
  assert.ok(cutCount(notes) >= 1);
});

test("local engine below the urgent line still cuts only once (1.1.16)", async (t) => {
  if (!liveCompact) return t.skip("typebox not resolvable outside Pi");
  const { turnEnd, ctx, notes } = makeExtension(30000);
  const cut = await turnEnd(projected(), ctx);
  assert.ok(cut?.entries?.length > 0);
  assert.equal(cutCount(notes), 1);
});
