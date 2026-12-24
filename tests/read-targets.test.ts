import assert from "node:assert/strict";
import test from "node:test";
import { isArchivePath, isArchiveRead, isPureRead, normalizeReadPath } from "../extensions/read-targets.ts";

test("archive sidecar paths are recognized on POSIX and Windows", () => {
  // POSIX
  assert.equal(isArchivePath("/tmp/s.spine.jsonl"), true);
  assert.equal(isArchivePath("./.pi/sessions/x.penro.jsonl"), true);
  assert.equal(isArchivePath("~/sess/abc.spine.jsonl"), true);
  assert.equal(isArchivePath("@/tmp/s.spine.jsonl"), true);
  assert.equal(isArchivePath("/tmp/s.spine.jsonl:12"), true);
  assert.equal(isArchivePath("/tmp/s.spine.jsonl#L3-L9"), true);
  // Windows
  assert.equal(isArchivePath("C:\\Users\\me\\.pi\\s.penro.jsonl"), true);
  assert.equal(isArchivePath("C:\\Users\\me\\s.spine.jsonl:12"), true);
  assert.equal(isArchivePath("d:/sessions/s.PENRO.JSONL"), true);
  assert.equal(isArchivePath("\\\\server\\share\\s.spine.jsonl"), true);
  assert.equal(isArchivePath("C:foo.spine.jsonl"), true);
  // Not archives
  for (const p of [
    "/tmp/s.jsonl", "/tmp/notes.jsonl", "/tmp/.penro.json", "/tmp/s.penro.jsonl.bak",
    "/tmp/xpenro.jsonl", "s/spine.jsonl", "src/app.ts", "penro.jsonl", ".penro",
    "https://example.com/a.spine.jsonl", "", "   ", "-n", "--spine.jsonl",
  ]) assert.equal(isArchivePath(p), false, p);
});

test("normalizeReadPath keeps UNC authority and collapses segments", () => {
  assert.equal(normalizeReadPath("@/tmp//a/../s.spine.jsonl"), "/tmp/s.spine.jsonl");
  assert.equal(normalizeReadPath("C:\\a\\..\\s.spine.jsonl"), "C:/s.spine.jsonl");
  assert.equal(normalizeReadPath("\\\\srv\\share\\..\\x"), "//srv/x");
  assert.equal(normalizeReadPath("a/../../b"), "../b");
});

test("read tools and shells naming an archive are archive reads and pure reads", () => {
  assert.equal(isArchiveRead("read", { path: "/tmp/s.spine.jsonl" }), true);
  assert.equal(isArchiveRead("read", JSON.stringify({ path: "C:\\sessions\\s.penro.jsonl" })), true);
  assert.equal(isArchiveRead("read", { path: "/tmp/s.spine.jsonl", offset: 10, limit: 20 }), true);
  assert.equal(isArchiveRead("grep", { pattern: "s.spine.jsonl", path: "/tmp/src" }), false);
  assert.equal(isArchiveRead("grep", { pattern: "foo", path: "/tmp/s.spine.jsonl" }), true);
  assert.equal(isArchiveRead("bash", { command: "cat /tmp/s.spine.jsonl | head -n 5" }), true);
  assert.equal(isArchiveRead("bash", { command: "head -n 20 C:\\sessions\\s.penro.jsonl" }), true);
  assert.equal(isArchiveRead("bash", { command: "grep foo /tmp/s.spine.jsonl" }), true);
  assert.equal(isArchiveRead("bash", { command: "grep s.spine.jsonl /tmp/other.txt" }), false);
  assert.equal(isArchiveRead("bash", { command: "echo hi > /tmp/s.spine.jsonl" }), false);
  assert.equal(isArchiveRead("bash", { command: "sed -i s/a/b/ /tmp/s.spine.jsonl" }), false);
  assert.equal(isArchiveRead("bash", { command: "cd /tmp/s.penro.jsonl && ls" }), false);
  assert.equal(isArchiveRead("bash", { command: "ls -la" }), false);
  assert.equal(isArchiveRead("write", { path: "/tmp/s.spine.jsonl", content: "x" }), false);
  assert.equal(isArchiveRead("read", { path: "/tmp/app.ts" }), false);
  assert.equal(isArchiveRead("read", null), false);
  assert.equal(isArchiveRead("read", "not json"), false);
});

test("pure reads exclude writes and classify ordinary reads", () => {
  assert.equal(isPureRead("read", { path: "/tmp/app.ts" }), true);
  assert.equal(isPureRead("read", { path: "" }), false);
  assert.equal(isPureRead("read", {}), false);
  assert.equal(isPureRead("write", { path: "/tmp/app.ts", content: "x" }), false);
  assert.equal(isPureRead("edit", { path: "/tmp/app.ts", oldText: "a", newText: "b" }), false);
  assert.equal(isPureRead("bash", { command: "cat src/app.ts" }), true);
  assert.equal(isPureRead("bash", { command: "cat a.ts && rm b.ts" }), false);
  assert.equal(isPureRead("bash", { command: "cat a.ts > b.ts" }), false);
  assert.equal(isPureRead("bash", { command: "rm -f src/app.ts" }), false);
  assert.equal(isPureRead("bash", { command: "ls -la" }), false);
  assert.equal(isPureRead("read", null), false);
});

test("PTC run_code: non-empty pure-read programs only, conservatively", () => {
  const archiveProbe = { code: 'await tools.read({path: "/tmp/s.spine.jsonl", offset: 0, limit: 100})' };
  assert.equal(isArchiveRead("run_code", archiveProbe), true);
  assert.equal(isPureRead("run_code", archiveProbe), true);
  assert.equal(isArchiveRead("run_code", { code: 'return await tools.read("/tmp/s.spine.jsonl")' }), true);
  assert.equal(isPureRead("run_code", { code: 'return await tools.read("/tmp/s.spine.jsonl")' }), true);
  assert.equal(isArchiveRead("run_code", { code: 'await tools.read("C:\\sessions\\s.penro.jsonl")' }), true);
  assert.equal(isArchiveRead("run_code", { code: 'await tools.read("/tmp/app.ts")' }), false);
  assert.equal(isPureRead("run_code", { code: 'await tools.read("/tmp/app.ts")' }), true);
  assert.equal(isPureRead("run_code", { code: 'await tools.read("/tmp/a.ts"); await tools.grep("x", "/tmp/b.ts")' }), true);

  // Empty or probe-less programs are not pure reads.
  assert.equal(isPureRead("run_code", { code: "" }), false);
  assert.equal(isPureRead("run_code", { code: "   \n" }), false);
  assert.equal(isPureRead("run_code", { code: "1 + 1" }), false);
  assert.equal(isArchiveRead("run_code", {}), false);

  // Writes, dynamic paths, bindings, loops, imports and shell access are rejected.
  for (const code of [
    'await tools.read("/tmp/s.spine.jsonl"); await tools.write({path: "/tmp/x", content: "y"})',
    'await tools.bash({command: "cat /tmp/s.spine.jsonl"})',
    'const p = "/tmp/s.spine.jsonl"; await tools.read({path: p})',
    'const p = "/tmp/s.spine.jsonl"; await tools.read(p)',
    'const r = await tools.read("/tmp/s.spine.jsonl")',
    'for (const f of files) await tools.read(f)',
    'Promise.all([tools.read("/tmp/a.ts"), tools.read("/tmp/b.ts")])',
    'import fs from "node:fs"; await tools.read("/tmp/a.ts")',
    'await tools.read("/tmp/a.ts").then(write)',
    'await tools.read',
    'eval(await tools.read("/tmp/a.ts"))',
    '`${await tools.read("/tmp/a.ts")}`',
    'async () => await tools.read("/tmp/a.ts")',
  ]) assert.equal(isPureRead("run_code", { code }), false, code);

  // Mixed archive + write is an archive read but never a pure read.
  const mixed = { code: 'await tools.read("/tmp/s.spine.jsonl"); await tools.edit({path: "/tmp/a"})' };
  assert.equal(isArchiveRead("run_code", mixed), false);
  assert.equal(isPureRead("run_code", mixed), false);
});
