import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  adapter,
  appendOnlyMode,
  appendOnlyReason,
  forgetRoute,
  guardSession,
  noteProtectedMessages,
  protectedMessage,
  reasoningModel,
  reportRoute,
} from "../extensions/route.ts";

// Upstream 1.2.4 (#137): the append-only reasoning guard, adapted to Pi's
// data (route.ts). Only structured assistant items count — quoted tool
// output and ordinary reasoning text never raise the guard.

const session = (overrides: { projection?: () => any[]; generation?: () => number | string | undefined; id?: string; profile?: any } = {}) =>
  guardSession(overrides.id ?? "s", overrides.projection ?? (() => []), overrides.generation ?? (() => 0), overrides.profile);

test("Responses requires both the right adapter and a reasoning model (#137)", () => {
  for (const model of ["gpt-6.2", "gpt-6.3-pro", "gpt-6.10", "org/gpt-7-mini", "o3", "o4-mini"]) {
    for (const api of ["responses", "magpie-responses", "openai-responses"]) {
      assert.equal(appendOnlyReason(session(), "auto", { model, api }), "responses", model + "/" + api);
    }
    assert.equal(appendOnlyReason(session(), "auto", { model, api: "openai-completions" }), null);
  }
  for (const model of ["gpt-6.1", "deepseek", "glm", "step", "hy", "qwen"]) {
    assert.equal(appendOnlyReason(session(), "auto", { model, api: "responses" }), null);
  }
  assert.equal(reasoningModel("gpt-6.2"), true);
  assert.equal(reasoningModel("o3-mini"), true);
  assert.equal(reasoningModel("gpt-6.1"), false);
  assert.equal(adapter({ api: "magpie-responses" }), "magpie-responses");
});

test("only active signed or encrypted assistant items protect the surface (#137)", () => {
  for (const block of [
    { type: "reasoning", encrypted_content: "cipher" },
    { type: "reasoning", encryptedContent: "cipher" },
    { type: "thinking", signature: "sig" },
    { type: "thinking", thinkingSignature: "sig" },
    { type: "redacted_thinking", data: "payload" },
  ]) {
    const message = { role: "assistant", content: [block] };
    let nodes = [message];
    const s = session({ projection: () => nodes.map((m) => ({ messages: [m] })), generation: () => gen });
    let gen = 0;
    assert.equal(appendOnlyReason(s, "auto"), "protected-replay");
    assert.equal(appendOnlyReason(s, "off"), null);
    nodes = [];
    gen++;
    assert.equal(appendOnlyReason(s, "auto"), null);
    assert.equal(appendOnlyReason(s, "on"), "forced");
    assert.equal(protectedMessage(message), true);
    assert.equal(protectedMessage({ ...message, role: "user" }), false);
    assert.equal(protectedMessage({ role: "assistant", content: [{ type: "reasoning", text: "plain" }] }), false);
  }
});

test("a prepared request carrying a protected message replays even when the surface is clear (#137)", () => {
  const message = { role: "assistant", content: [{ type: "reasoning", encrypted_content: "cipher" }] };
  const s = session();
  reportRoute(s, { provider: "proxy", model: "gpt-7", api: "responses" });
  assert.equal(appendOnlyReason(s, "auto", { provider: "proxy", model: "gpt-7", api: "openai-completions" }), null);
  assert.equal(noteProtectedMessages(s, [message]), true);
  assert.equal(appendOnlyReason(s, "auto"), "protected-replay");
  forgetRoute(s);
  assert.equal(appendOnlyReason(s, "auto"), null);
});

test("the guard follows the configured route when the model is live (#137)", () => {
  const s = session({ profile: { api: "magpie-responses" } });
  assert.equal(appendOnlyReason(s, "auto", { provider: "proxy", model: "gpt-6.3" }), "responses");
  assert.equal(appendOnlyReason(s, "auto", { provider: "proxy", model: "deepseek-chat" }), null);
});

test("append-only mode is a validated tri-state, env as the fallback (#137)", () => {
  assert.equal(appendOnlyMode(undefined, {}), "auto");
  assert.equal(appendOnlyMode(undefined, { SPINE_APPEND_ONLY_GUARD: "on" }), "on");
  assert.equal(appendOnlyMode(undefined, { SPINE_APPEND_ONLY_GUARD: " OFF " }), "off");
  assert.equal(appendOnlyMode(undefined, { SPINE_APPEND_ONLY_GUARD: "bogus" }), "auto");
  assert.equal(appendOnlyMode("off", { SPINE_APPEND_ONLY_GUARD: "on" }), "off");
  assert.equal(appendOnlyMode("auto", { SPINE_APPEND_ONLY_GUARD: "on" }), "on");
});

// Handler-level wiring: drive the real extension through its hooks with
// fake projections (like tests/handler.test.ts). Skipped if live-compact
// cannot be imported (typebox missing outside Pi).
let liveCompact: any = null;
try {
  liveCompact = (await import("../extensions/live-compact.ts")).default;
} catch {
  liveCompact = null;
}

interface Ext {
  handlers: Map<string, Function>;
  tools: Map<string, any>;
  dir: string;
  ctx: any;
  setProjection: (entries: any[]) => void;
  turnEnd: Function;
  context: Function;
  toolResult: Function;
  sessionStart: Function;
}

function makeExtension(): Ext {
  const handlers = new Map<string, Function>();
  const tools = new Map<string, any>();
  liveCompact({
    on: (name: string, fn: Function) => handlers.set(name, fn),
    registerTool: (tool: any) => tools.set(tool.name, tool),
  });
  const dir = mkdtempSync(join(tmpdir(), "spine-route-"));
  const sessionFile = join(dir, "session.jsonl");
  let projection: any[] = [];
  const ctx: any = {
    getContextUsage: () => ({ tokens: 30000, contextWindow: 256000 }),
    model: { id: "deepseek-chat", provider: "deepseek", baseUrl: "http://127.0.0.1:9", contextWindow: 256000, maxTokens: 8192 },
    modelRegistry: { getAll: () => [] },
    sessionManager: {
      getSessionFile: () => sessionFile,
      getSessionId: () => "sess-route",
      getBranch: () => [],
      buildSessionProjection: () => ({ entries: projection }),
    },
    ui: { notify: () => {} },
    cwd: dir,
  };
  return {
    handlers, tools, dir, ctx,
    setProjection: (entries: any[]) => { projection = entries; },
    turnEnd: handlers.get("turn_end") as Function,
    context: handlers.get("context") as Function,
    toolResult: handlers.get("tool_result") as Function,
    sessionStart: handlers.get("session_start") as Function,
  };
}

const msg = (id: string, message: any) => ({ sourceEntry: { id }, messages: [message] });
const text = (role: string, t: string) => ({ role, content: [{ type: "text", text: t }] });
const call = (id: string, name: string, args: any) => ({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] });
const result = (callId: string, t: string) => ({ role: "toolResult", toolCallId: callId, content: [{ type: "text", text: t }] });
const round = (id: string, body: string) => [msg("a" + id, call("c" + id, "bash", { command: "npm test" })), msg("t" + id, result("c" + id, body))];

function bodyOf(n: number, line = "filler line"): string {
  return Array.from({ length: n }, (_, i) => `${line} ${i} about the archive service and its daily snapshots`).join("\n");
}

function bigProjection(usage?: any, protectedBlock?: any) {
  const entries: any[] = [
    msg("sys", { role: "system", content: [{ type: "text", text: "system prompt" }] }),
    msg("u1", text("user", "do the work")),
  ];
  for (let i = 0; i < 4; i += 1) {
    const toolCall = { type: "toolCall", id: "c" + i, name: "bash", arguments: { command: "npm test" } };
    const content: any[] = [{ type: "text", text: "x" }, ...(i === 3 && protectedBlock ? [protectedBlock] : []), toolCall];
    entries.push(msg("a" + i, { role: "assistant", content, ...(i === 0 && usage ? { usage } : {}) }));
    entries.push(msg("t" + i, result("c" + i, bodyOf(150))));
  }
  entries.push(msg("aF", { role: "assistant", content: [{ type: "text", text: "done" }] }));
  return entries;
}

test("append-only guard stands down the turn-end cut on a signed route (#137)", async (t) => {
  if (!liveCompact) return t.skip("typebox not resolvable outside Pi");
  const ext = makeExtension();
  await ext.sessionStart({}, ext.ctx);
  // Responses-style reasoning model with a signed/encrypted item on the surface.
  ext.ctx.model = { id: "gpt-6.3", provider: "magpie", baseUrl: "http://127.0.0.1:9", api: "magpie-responses", contextWindow: 256000, maxTokens: 8192 };
  const entries = bigProjection(undefined, { type: "thinking", thinkingSignature: "sig" });
  const out = await ext.turnEnd({ context: { contextEntries: entries }, toolResults: [] }, ext.ctx);
  assert.equal(out, undefined);
});

test("switching to a non-responses route restores the cut (#137)", async (t) => {
  if (!liveCompact) return t.skip("typebox not resolvable outside Pi");
  const ext = makeExtension();
  await ext.sessionStart({}, ext.ctx);
  ext.ctx.model = { id: "gpt-6.3", provider: "magpie", baseUrl: "http://127.0.0.1:9", api: "magpie-responses", contextWindow: 256000, maxTokens: 8192 };
  const signed = bigProjection(undefined, { type: "thinking", thinkingSignature: "sig" });
  assert.equal(await ext.turnEnd({ context: { contextEntries: signed }, toolResults: [] }, ext.ctx), undefined);
  // Same reasoning model but a completions adapter: not a guarded route.
  ext.ctx.model = { id: "gpt-6.3", provider: "magpie", baseUrl: "http://127.0.0.1:9", api: "openai-completions", contextWindow: 256000, maxTokens: 8192 };
  const plainEntries = bigProjection();
  const cut = await ext.turnEnd({ context: { contextEntries: plainEntries }, toolResults: [] }, ext.ctx);
  assert.ok(cut?.entries?.length > 0);
});

test("proxy cache counters turn a local route into cloud economics (#139)", async (t) => {
  if (!liveCompact) return t.skip("typebox not resolvable outside Pi");
  const ext = makeExtension();
  await ext.sessionStart({}, ext.ctx);
  // Local address (loopback), but an assistant message reports cache
  // counters: it is a proxy in front of a cloud model, so the projected
  // drain applies exactly as on cloud.
  ext.ctx.getContextUsage = () => ({ tokens: 30000, contextWindow: 256000 });
  const entries = bigProjection({ cacheRead: 11 });
  const out = await ext.turnEnd({ context: { contextEntries: entries }, toolResults: [] }, ext.ctx);
  assert.ok(out?.entries?.length > 0, "a proxy local route drains like cloud");
});

test("turn-end gain floor defers a small, rewrite-costly batch, but pressure defeats it (#133)", async (t) => {
  if (!liveCompact) return t.skip("typebox not resolvable outside Pi");
  const ext = makeExtension();
  await ext.sessionStart({}, ext.ctx);
  const entries = bigProjection();
  const prior = process.env.SPINE_TURN_END_MIN_GAIN;
  t.after(() => {
    if (prior == null) delete process.env.SPINE_TURN_END_MIN_GAIN;
    else process.env.SPINE_TURN_END_MIN_GAIN = prior;
  });
  process.env.SPINE_TURN_END_MIN_GAIN = "20000";
  assert.equal(await ext.turnEnd({ context: { contextEntries: entries }, toolResults: [] }, ext.ctx), undefined);
  // Near pressure the floor must not delay a cut that is needed.
  ext.ctx.getContextUsage = () => ({ tokens: 240000, contextWindow: 256000 });
  ext.ctx.model = { ...ext.ctx.model, maxTokens: 8192 };
  const pressured = await ext.turnEnd({ context: { contextEntries: entries }, toolResults: [] }, ext.ctx);
  assert.ok(pressured?.entries?.length > 0, "pressure defeats the floor");
});

test("under the guard ingress still offloads and fold is refused (#137)", async (t) => {
  if (!liveCompact) return t.skip("typebox not resolvable outside Pi");
  const ext = makeExtension();
  await ext.sessionStart({}, ext.ctx);
  ext.ctx.model = { id: "gpt-6.3", provider: "magpie", baseUrl: "http://127.0.0.1:9", api: "magpie-responses", contextWindow: 40000, maxTokens: 8192 };
  const stage: any[] = [
    msg("u1", text("user", "build the thing")),
    ...round("1", bodyOf(900, "stage output line")),
    msg("u2", text("user", "next stage please")),
    msg("a3", { role: "assistant", content: [{ type: "text", text: "ok" }, { type: "thinking", thinkingSignature: "sig" }] }),
  ];
  ext.setProjection(stage);
  // Ingress offload still happens under the guard.
  const out = await ext.toolResult(
    { toolName: "bash", toolCallId: "guardcall", input: { command: "pwd" }, content: [{ type: "text", text: "exact first line\n" + "hello world\n".repeat(15000) }], isError: false },
    ext.ctx,
  );
  assert.match(out?.content?.[0]?.text ?? "", /shadow:ingress:guardcall/);
  // Fold is refused while the signed/encrypted prefix is on the surface.
  const tool = ext.tools.get("live_compact_context");
  assert.ok(tool);
  await assert.rejects(
    tool.execute("fc", { action: "fold", changes: [{ start_id: "r000001", text: "new" }] }, undefined, undefined, ext.ctx),
    /Append-only/,
  );
});
