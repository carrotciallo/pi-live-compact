import assert from "node:assert/strict";
import test from "node:test";

import { readable, recoverBody } from "../extensions/structure-view.ts";

// Upstream test/penro-fold-v13.test.mjs: "v13: structure view recovers exact
// JSON, Unicode long lines and marker text", ported as-is (no host setup).
const meter = (text: string) => Math.ceil(Buffer.byteLength(text) / 3);

test("structure view recovers exact JSON, Unicode long lines and marker text", () => {
  for (const raw of [
    ' \n{ "n" : 1e+03, "n":-0, "nested" : [true, {"unicode":"中😀", "s":"a\\nb"}] }\t',
    JSON.stringify({ payload: "𠮷😀中".repeat(6000), list: [1, 2, 3] }),
    "prefix " + "😀\\\"\t".repeat(8000) + " suffix\nlast\n",
    '@@continued 1\n"literal"',
    '@@json-layout [[0,"bad"]]\n{"literal":true}',
    '@@literal-body "literal"',
  ]) {
    const rendered = readable(raw, meter);
    assert.equal(recoverBody(rendered), raw);
    assert.ok(rendered.split("\n").every((line) => meter(line + "\n") <= 2048));
  }
  const tool = readable([{ type: "tool-call", name: "read", arguments: '{"path":"a.json", "limit" : 2}' }], meter);
  assert.match(tool, /^tool: read\n@@json-layout /);
  assert.equal(recoverBody(tool.slice("tool: read\n".length)), '{"path":"a.json", "limit" : 2}');
});

test("readable keeps the exact JSON whitespace in @@json-layout gaps", () => {
  const raw = '{ "a" : 1,  "b":[2,3] }';
  const rendered = readable(raw);
  assert.equal(rendered, '@@json-layout [[1," "],[2," "],[3," "],[5,"  "],[12," "]]\n{\n  "a": 1,\n  "b": [\n    2,\n    3\n  ]\n}');
  assert.equal(recoverBody(rendered), raw);
  // Already-canonical JSON passes through untouched (no layout marker when formatted === text).
  assert.equal(readable('{\n  "a": 1\n}'), '{\n  "a": 1\n}');
  // Non-JSON text is verbatim.
  assert.equal(readable("plain text\nwith lines"), "plain text\nwith lines");
});

test("readable renders text, tool-call, tool_call and other blocks", () => {
  const tool = readable([{ type: "tool_call", name: "grep", arguments: { pattern: "x", limit: 2 } }]);
  assert.equal(tool, 'tool: grep\n{\n  "pattern": "x",\n  "limit": 2\n}');
  const mixed = readable([
    { type: "text", text: "hello" },
    { type: "image", data: "abc" },
  ]);
  assert.equal(mixed, 'hello\n{\n  "type": "image",\n  "data": "abc"\n}');
  assert.equal(readable(undefined), "");
});

test("long lines split into @@continued parts that recover exactly", () => {
  const raw = "x".repeat(5000);
  const rendered = readable(raw);
  assert.match(rendered, /^@@continued /);
  assert.equal(recoverBody(rendered), raw);
  const lines = rendered.split("\n");
  assert.ok(lines.slice(1).every((line) => meter(line + "\n") <= 2048));
});

test("token estimator exceeding the archive line budget throws", () => {
  assert.throws(() => readable("😀", () => 4096), /Token estimator exceeds archive line budget/);
});
