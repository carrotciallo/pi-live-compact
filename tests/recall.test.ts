import assert from "node:assert/strict";
import fs, { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { RecallStore, recallHint, recallResult } from "../extensions/recall.ts";

const item = (id: string, text: string, label = `read "${id}.txt"`) => ({ id, label, text });

test("store put/get roundtrip and dedupe by id", () => {
  const store = new RecallStore();
  store.put(item("aaaa0001", "hello"));
  store.put(item("aaaa0001", "changed"));
  assert.equal(store.get("aaaa0001")?.text, "hello");
  assert.equal(store.get("missing"), undefined);
  assert.equal(store.size, 1);
});

test("bind persists to the sidecar and a fresh store reloads it", () => {
  const dir = mkdtempSync(join(tmpdir(), "spine-recall-"));
  const sessionFile = join(dir, "session.jsonl");
  const first = new RecallStore();
  first.bind(sessionFile);
  first.put(item("bbbb0002", "persisted body"));
  const second = new RecallStore();
  second.bind(sessionFile);
  assert.equal(second.get("bbbb0002")?.text, "persisted body");
  assert.equal(second.get("bbbb0002")?.label, 'read "bbbb0002.txt"');
});

test("bind tolerates a torn last sidecar line", () => {
  const dir = mkdtempSync(join(tmpdir(), "spine-recall-"));
  const sessionFile = join(dir, "session.jsonl");
  const first = new RecallStore();
  first.bind(sessionFile);
  first.put(item("cccc0003", "good line"));
  // Simulate a crash mid-append.
  appendFileSync(`${sessionFile}.spine.jsonl`, '{"id":"torn"');
  const second = new RecallStore();
  second.bind(sessionFile);
  assert.equal(second.get("cccc0003")?.text, "good line");
  assert.equal(second.put(item("next", "after crash")), true);
  const third = new RecallStore();
  third.bind(sessionFile);
  assert.equal(third.get("next")?.text, "after crash");
});

test("unwritable sidecar must not publish a memory-only ref", () => {
  const store = new RecallStore();
  store.bind(join(mkdtempSync(join(tmpdir(), "spine-recall-")), "missing", "session"));
  assert.equal(store.put(item("x", "body")), false);
  assert.equal(store.get("x"), undefined);
});

test("recallHint names the tool call and the ref for each item", () => {
  const hint = recallHint([item("dddd0004", "x"), item("eeee0005", "y")]);
  assert.match(hint, /spine_recall\("dddd0004"\)/);
  assert.match(hint, /spine_recall\("eeee0005"\)/);
  assert.match(hint, /不要重新读取源文件/);
});

test("recallResult returns small originals inline", () => {
  const store = new RecallStore();
  store.put(item("ffff0006", "small body"));
  const result = recallResult(store, "ffff0006");
  assert.equal(result.found, true);
  assert.match(result.text, /small body/);
});

test("recallResult writes large originals to a file with a preview", () => {
  const dir = mkdtempSync(join(tmpdir(), "spine-recall-"));
  const store = new RecallStore();
  store.bind(join(dir, "session.jsonl"));
  const big = `HEAD${"z".repeat(30000)}`;
  store.put(item("aaaa0007", big));
  const result = recallResult(store, "aaaa0007");
  assert.equal(result.found, true);
  const match = result.text.match(/已写入 (\S+)，/);
  assert.ok(match, "result names the dump path");
  assert.equal(readFileSync(match[1], "utf8"), big);
});

test("recallResult for an unknown ref lists what is available", () => {
  const store = new RecallStore();
  store.put(item("bbbb0008", "body"));
  const result = recallResult(store, "nope");
  assert.equal(result.found, false);
  assert.match(result.text, /bbbb0008/);
});

test("recallResult writes to tmpdir when unbound and degrades gracefully on write error", () => {
  const unbound = new RecallStore();
  unbound.put(item("cccc0009", "x".repeat(30000)));
  const ok = recallResult(unbound, "cccc0009");
  assert.equal(ok.found, true);
  assert.ok(ok.text.includes(tmpdir()), "unbound dump must go to tmpdir, not cwd");

  const broken = new RecallStore();
  broken.dump = () => { throw new Error("disk full"); };
  broken.put(item("dddd0010", "y".repeat(30000)));
  const err = recallResult(broken, "dddd0010");
  assert.equal(err.found, true);
  assert.match(err.text, /写入临时文件失败/);
});

test("bind(undefined) clears a file session's items and switches to memory only", () => {
  const dir = mkdtempSync(join(tmpdir(), "spine-recall-"));
  const sessionFile = join(dir, "session.jsonl");
  const store = new RecallStore();
  store.bind(sessionFile);
  assert.equal(store.put(item("aaaa1001", "file body")), true);
  store.bind(undefined);
  assert.equal(store.size, 0);
  assert.equal(store.get("aaaa1001"), undefined);
  // Now memory only: puts succeed without touching the sidecar.
  assert.equal(store.put(item("aaaa1002", "memory body")), true);
  assert.equal(store.size, 1);
  const fresh = new RecallStore();
  fresh.bind(sessionFile);
  assert.equal(fresh.get("aaaa1002"), undefined);
  assert.equal(fresh.get("aaaa1001")?.text, "file body");
});

test("two instances on one sidecar reject the same id with different text", () => {
  const dir = mkdtempSync(join(tmpdir(), "spine-recall-"));
  const sessionFile = join(dir, "session.jsonl");
  const a = new RecallStore();
  const b = new RecallStore();
  a.bind(sessionFile);
  b.bind(sessionFile);
  assert.equal(a.put(item("bbbb1001", "from a")), true);
  // b has the id in neither memory nor its last disk view: the persist-time
  // disk check catches the conflict, refuses the write, and publishes
  // nothing of b's copy — the archive's copy is what b serves.
  assert.equal(b.put(item("bbbb1001", "from b")), false);
  assert.equal(b.get("bbbb1001")?.text, "from a");
  // Same text is accepted as an idempotent duplicate.
  assert.equal(b.put(item("bbbb1001", "from a")), true);
  const reloaded = new RecallStore();
  reloaded.bind(sessionFile);
  assert.equal(reloaded.get("bbbb1001")?.text, "from a");
  // Exactly one entry for the id is in the archive.
  const lines = readFileSync(`${sessionFile}.spine.jsonl`, "utf8").split("\n").filter((line) => line.includes("bbbb1001"));
  assert.equal(lines.length, 1);
});

test("conflicting copies under one id reject future writes of any text but the agreed one", () => {
  const dir = mkdtempSync(join(tmpdir(), "spine-recall-"));
  const sessionFile = join(dir, "session.jsonl");
  const a = new RecallStore();
  a.bind(sessionFile);
  assert.equal(a.put(item("bbbb1002", "first copy")), true);
  // Another writer appends a second copy with different text (the first
  // copy in the archive wins on reload; the disputed id is not served).
  appendFileSync(
    `${sessionFile}.spine.jsonl`,
    `\n${JSON.stringify({ ...item("bbbb1002", "second copy"), v: "spine-recall-v1" })}\n`,
  );
  const b = new RecallStore();
  b.bind(sessionFile);
  assert.equal(b.get("bbbb1002"), undefined);
  assert.equal(b.put(item("bbbb1002", "third copy")), false);
  assert.equal(b.put(item("bbbb1002", "second copy")), false);
  // b's disk view predates a's checks; a rejected put publishes nothing
  // while the archive still holds only the two original copies.
  const raw = readFileSync(`${sessionFile}.spine.jsonl`, "utf8");
  assert.equal(raw.includes("third copy"), false);
});

test("an unreadable sidecar refuses puts until it is restored", () => {
  const dir = mkdtempSync(join(tmpdir(), "spine-recall-"));
  const sessionFile = join(dir, "session.jsonl");
  const sidecar = `${sessionFile}.spine.jsonl`;
  // A directory where the sidecar should be: unreadable, not empty.
  mkdirSync(`${sidecar}.tmp`, { recursive: true });
  // Simulate an unreadable archive by pointing the store at a path whose
  // readable presence cannot be parsed (a directory at the sidecar path).
  mkdirSync(sidecar, { recursive: true });
  const blocked = new RecallStore();
  blocked.bind(sessionFile);
  assert.equal(blocked.put(item("cccc1001", "body")), false);
  assert.equal(blocked.get("cccc1001"), undefined);
  rmSync(sidecar, { recursive: true, force: true });
  // Once the path is readable again (absent here), puts work.
  assert.equal(blocked.put(item("cccc1001", "body")), true);
  const reloaded = new RecallStore();
  reloaded.bind(sessionFile);
  assert.equal(reloaded.get("cccc1001")?.text, "body");
});

test("garbage in the sidecar refuses puts instead of being overwritten", () => {
  const dir = mkdtempSync(join(tmpdir(), "spine-recall-"));
  const sessionFile = join(dir, "session.jsonl");
  const sidecar = `${sessionFile}.spine.jsonl`;
  writeFileSync(sidecar, "not json at all\n");
  const store = new RecallStore();
  store.bind(sessionFile);
  assert.equal(store.size, 0);
  assert.equal(store.put(item("dddd1001", "body")), false);
  assert.equal(store.get("dddd1001"), undefined);
  assert.equal(readFileSync(sidecar, "utf8"), "not json at all\n");
});

test("steady-state puts do not re-read the sidecar while it is unchanged", () => {
  const dir = mkdtempSync(join(tmpdir(), "spine-recall-"));
  const sessionFile = join(dir, "session.jsonl");
  const sidecar = `${sessionFile}.spine.jsonl`;
  const store = new RecallStore();
  store.bind(sessionFile);
  assert.equal(store.put(item("eeee1001", "one")), true);
  // Sidecar full reads go through openSync + readFileSync(fd); count the
  // opens the store makes for the sidecar.
  let inode: number;
  try {
    inode = statSync(sidecar).ino;
  } catch {
    inode = -1;
  }
  const realOpen = fs.openSync;
  let sidecarReads = 0;
  fs.openSync = ((path: any, ...rest: any[]) => {
    const fd = (realOpen as any)(path, ...rest);
    try {
      if (String(path).endsWith(".spine.jsonl") && statSync(path).ino === inode) sidecarReads++;
    } catch {}
    return fd;
  }) as typeof fs.openSync;
  try {
    // Duplicate puts with unchanged text leave the archive untouched: the
    // size shortcut must skip re-reading it.
    for (let i = 0; i < 5; i++) assert.equal(store.put(item("eeee1001", "one")), true);
    assert.equal(sidecarReads, 0, "unchanged sidecar must not be re-read");
    // A new put extends the sidecar; the next put sees the new size and
    // re-reads once to verify, then the shortcut applies again.
    assert.equal(store.put(item("eeee1002", "two")), true);
    const afterAppend = sidecarReads;
    assert.equal(store.put(item("eeee1002", "two")), true);
    assert.equal(sidecarReads, afterAppend, "unchanged-after-own-write sidecar must not be re-read");
    assert.equal(store.put(item("eeee1003", "three")), true);
    // The previous put changed the size, so exactly one verification read.
    assert.equal(sidecarReads, afterAppend + 1);
    assert.equal(store.put(item("eeee1003", "three")), true);
    assert.equal(sidecarReads, afterAppend + 1);
  } finally {
    fs.openSync = realOpen;
  }
  const all = new RecallStore();
  all.bind(sessionFile);
  assert.equal(all.size, 3);
});

test("a stable sidecar still re-reads after another instance appends", () => {
  const dir = mkdtempSync(join(tmpdir(), "spine-recall-"));
  const sessionFile = join(dir, "session.jsonl");
  const a = new RecallStore();
  const b = new RecallStore();
  a.bind(sessionFile);
  b.bind(sessionFile);
  assert.equal(a.put(item("ffff1001", "warm")), true);
  assert.equal(b.put(item("ffff1002", "b's item")), true);
  // a's stat-size view is stale: the next put must notice the new bytes.
  assert.equal(a.put(item("ffff1003", "a again")), true);
  const reloaded = new RecallStore();
  reloaded.bind(sessionFile);
  assert.equal(reloaded.size, 3);
});
