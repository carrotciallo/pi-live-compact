// Recall store for the Pi port (PORTING #19).
//
// Upstream's host keeps cut originals in a shadow directory and offers a
// search API over them; Pi has neither, and the raw entries still live in
// its session file — but the model has no way to address them. So the port
// archives the original text of the tool results it cuts (sidecar JSONL
// next to the session file) and registers one tool, spine_recall, that
// hands an original back by the entry-id ref printed on the card. That
// closes the loop the pointer cards open: without it a model that still
// needs cut content can only re-read the source file, and the re-read is
// cut again a few steps later.

import { appendFileSync, closeSync, existsSync, fstatSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export interface RecallItem {
  id: string;
  label: string;
  text: string;
}

// Originals up to this many characters come back inline; larger ones are
// written to a file the model can page through with the read tool, so a
// recall does not re-inflate the context it was cut from.
export const RECALL_INLINE_LIMIT = 24000;

// Tagged onto every record this store writes, so a torn/unterminated tail
// written by a crash can be told apart from a complete record whose newline
// was lost (e.g. a later newline-prefixed append after a torn write).
const RECALL_MARK = "spine-recall-v1";

type DiskState = {
  recs: Map<string, { item: RecallItem; count: number }>;
  byId: Map<string, RecallItem[]>;
  size: number;
};

// Splits a line into the JSON records it carries: normally one, but a
// record whose trailing newline was lost is glued to the next
// newline-prefixed record. Returns the complete records plus whether an
// unterminated tail remains; the caller decides if that tail is a
// tolerable torn final line.
function splitRecords(line: string): { recs: unknown[]; tail: boolean } | null {
  if (!line.startsWith("{")) return null;
  const out: unknown[] = [];
  let depth = 0;
  let inString = false;
  let escaped = false;
  let start = -1;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (depth === 0) {
      // Between records: only whitespace or the next opening brace.
      if (ch === "{") {
        start = i;
        depth = 1;
        inString = false;
        escaped = false;
      } else if (!/\s/.test(ch)) {
        return null;
      }
      continue;
    }
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        try {
          out.push(JSON.parse(line.slice(start, i + 1)));
        } catch {
          return null;
        }
      }
    }
  }
  if (depth !== 0) return { recs: out, tail: true };
  return out.length ? { recs: out, tail: false } : null;
}

// A recall record: id and text strings; `v` is our marker, absent on
// legacy records written before it existed. Any other `v` is not ours.
function validRecord(r: any): r is RecallItem & { v?: string } {
  return (
    r !== null &&
    typeof r === "object" &&
    typeof r.id === "string" &&
    typeof r.text === "string" &&
    (r.v === RECALL_MARK || r.v === undefined)
  );
}

// Parses a sidecar archive. A line that cannot be parsed or is not a
// recall record is tolerated only as a torn final line (the file's
// unterminated last bytes); a malformed line anywhere else, a complete
// record with a bad shape, or an I/O failure returns null so the caller
// refuses to write rather than treating the archive as empty.
function parseSidecar(path: string): DiskState | null {
  let fd: number | undefined;
  let raw: Buffer;
  try {
    fd = openSync(path, "r");
    if (!fstatSync(fd).isFile()) return null;
    raw = readFileSync(fd);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
  const content = raw.toString("utf8");
  const lines = content.split("\n");
  const endsWithNewline = content.endsWith("\n");
  const recs: DiskState["recs"] = new Map();
  const byId: DiskState["byId"] = new Map();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const tornTail = i === lines.length - 1 && !endsWithNewline;
    // Split the line into complete JSON records. A line that is a single
    // record parses directly; a lost newline can glue a complete record
    // (ours always end in "}" with the marker) to the next "{"-starting
    // record, which splitRecords recovers.
    let pieces: unknown[] = [];
    let tail = false;
    let splitFailed = false;
    try {
      pieces = [JSON.parse(line)];
    } catch {
      const split = splitRecords(line);
      if (split) {
        pieces = split.recs;
        tail = split.tail;
      } else {
        splitFailed = true;
      }
    }
    if (splitFailed) {
      // A crash-torn tail is tolerated only when it is the file's last,
      // unterminated line and starts like one of our records. Anything
      // else is an unreadable archive.
      if (tornTail && line.startsWith("{")) break;
      return null;
    }
    if (tail) {
      // An unterminated record (crash-torn, or glued before the next
      // line's record) is dropped: only the complete records survive.
      pieces = pieces.filter(validRecord);
    }
    for (let j = 0; j < pieces.length; j++) {
      const rec = pieces[j] as any;
      if (!validRecord(rec)) {
        // Only a complete record with a strange shape at the very end of
        // an unterminated final line is tolerated as torn data; a bad
        // record before it makes the archive unreadable.
        if (tornTail && j === pieces.length - 1 && rec && typeof rec.id === "string" && typeof rec.text === "string") continue;
        return null;
      }
      const item: RecallItem = { id: rec.id, label: typeof rec.label === "string" ? rec.label : "", text: rec.text };
      const prev = recs.get(rec.id);
      recs.set(rec.id, { item, count: (prev?.count ?? 0) + 1 });
      const list = byId.get(rec.id);
      if (list) list.push(item);
      else byId.set(rec.id, [item]);
    }
  }
  return { recs, byId, size: raw.length };
}

export class RecallStore {
  private items = new Map<string, RecallItem>();
  private sidecar: string | null = null;
  private dir: string | null = null;
  // What this store last verified on disk: per-id occurrence counts and
  // the sidecar byte size. diskSize < 0 forces a full re-read on the next
  // put; when the file's size is unchanged since the last verified read
  // or append, no full read happens.
  private diskCounts = new Map<string, number>();
  private diskSize = 0;
  // Every copy persisted for an id in the last verified view. Kept so a
  // conflict is judged against disk copies even when memory holds only
  // the first one.
  private diskCopies = new Map<string, string[]>();

  // Point the store at a session file and load its sidecar archive.
  // Re-binding to the same file is a no-op; switching files reloads and
  // clears the previous session's items. Binding undefined (the session
  // has no file) drops the file binding and clears the items, so a
  // file-backed session's archive never leaks into the in-memory session.
  bind(sessionFile: string | undefined): void {
    if (!sessionFile) {
      this.sidecar = null;
      this.dir = null;
      this.items.clear();
      this.diskCounts.clear();
      this.diskCopies.clear();
      this.diskSize = 0;
      return;
    }
    const sidecar = `${sessionFile}.spine.jsonl`;
    if (sidecar === this.sidecar) return;
    this.sidecar = sidecar;
    this.dir = dirname(sessionFile);
    this.items.clear();
    this.diskCounts.clear();
    this.diskCopies.clear();
    // Unknown (-1) until a verified read or write, so an unreadable or
    // vanished-then-reappearing archive is re-checked before every put.
    this.diskSize = -1;
    let exists = false;
    try {
      exists = existsSync(sidecar);
      if (!exists) {
        // stat errors other than ENOENT (permissions, not a directory)
        // must leave the archive marked unreadable, not empty.
        statSync(sidecar);
      }
    } catch {
      return; // diskSize stays -1: the next put re-checks and refuses
    }
    if (!exists) {
      this.diskSize = 0;
      return;
    }
    const state = parseSidecar(sidecar);
    if (state) this.adopt(state);
  }

  // Adopts the on-disk view: disk copies always come from the disk.
  // Memory keeps what it already published (the first copy wins), except
  // that an id whose disk copies rewritten differently is dropped from
  // memory so the next get reports nothing rather than a copy disk
  // disputes.
  private adopt(state: DiskState): void {
    this.diskSize = state.size;
    this.diskCounts.clear();
    this.diskCopies.clear();
    for (const [id, rec] of state.recs) {
      this.diskCounts.set(id, rec.count);
      const texts = (state.byId.get(id) ?? []).map((entry) => entry.text);
      this.diskCopies.set(id, texts);
      if (!rec.item) continue;
      const disputed = texts.some((text) => text !== texts[0]);
      if (disputed) {
        // Two instances persisted different text under one id: the id is
        // no longer trustworthy, serve nothing for it (and reject its
        // writes) rather than silently picking a winner.
        this.items.delete(id);
      } else {
        const memory = this.items.get(id);
        if (!memory || memory.text === texts[0]) this.items.set(id, rec.item);
        else this.items.delete(id);
      }
    }
  }

  // Records an item. An id is immutable: once published — in this store,
  // or persisted in the sidecar by any instance — it only accepts the
  // exact same text. With a session file the sidecar is checked first: an
  // id persisted with different text is a conflict, and an unreadable
  // archive refuses the write. Nothing is published unless the append
  // succeeded, and a rejected item is never remembered in memory.
  put(item: RecallItem): boolean {
    if (!this.sidecar) {
      const memory = this.items.get(item.id);
      if (memory) return memory.text === item.text;
      this.items.set(item.id, item);
      return true;
    }
    const lock = `${this.sidecar}.lock`;
    let fd: number;
    try { fd = openSync(lock, "wx", 0o600); } catch { return false; }
    try {
      return this.putLocked(item);
    } finally {
      try { closeSync(fd); } finally { try { unlinkSync(lock); } catch { /* fail closed on next write */ } }
    }
  }

  private putLocked(item: RecallItem): boolean {
    if (!this.sidecar) return false;
    const verdict = this.checkDisk(item);
    if (verdict === "unreadable" || verdict === "conflict") return false;
    if (this.items.has(item.id)) return true;
    try {
      // Separate a torn final record from the next successful append.
      appendFileSync(this.sidecar, `\n${JSON.stringify({ ...item, v: RECALL_MARK })}\n`, { mode: 0o600, flush: true });
    } catch {
      return false;
    }
    this.items.set(item.id, item);
    this.diskCounts.set(item.id, (this.diskCounts.get(item.id) ?? 0) + 1);
    this.diskCopies.set(item.id, [...(this.diskCopies.get(item.id) ?? []), item.text]);
    try {
      this.diskSize = statSync(this.sidecar).size;
    } catch {
      this.diskSize = -1;
    }
    return true;
  }

  // Returns "ok", "conflict", or "unreadable". Refreshes the disk view
  // only when the sidecar's size differs from the last verified size (or
  // the size is unknown), so steady-state puts cost one stat, not a full
  // read. The check covers every persisted copy of the id: a disk copy
  // with different text rejects the item even when memory holds a copy.
  private checkDisk(item: RecallItem): "ok" | "conflict" | "unreadable" {
    const sidecar = this.sidecar as string;
    let size = -1;
    try {
      size = statSync(sidecar).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return "unreadable";
      size = 0;
    }
    if (this.diskSize < 0 || size !== this.diskSize) {
      if (size === 0) {
        this.diskSize = 0;
        this.diskCounts.clear();
        this.diskCopies.clear();
      } else {
        const state = parseSidecar(sidecar);
        if (!state) return "unreadable";
        this.adopt(state);
      }
    }
    const copies = this.diskCopies.get(item.id);
    if (copies && copies.some((text) => text !== item.text)) return "conflict";
    return "ok";
  }

  get(id: string): RecallItem | undefined {
    return this.items.get(id);
  }

  list(limit = 8): RecallItem[] {
    return [...this.items.values()].slice(-limit).reverse();
  }

  get size(): number {
    return this.items.size;
  }

  dump(item: RecallItem): string {
    const path = join(this.dir ?? tmpdir(), `spine-recall-${item.id}.txt`);
    writeFileSync(path, item.text, { mode: 0o600 });
    return path;
  }
}

// The one line appended to a card naming the recall path for its span.
export function recallHint(items: RecallItem[]): string {
  const refs = items.map((item) => `spine_recall("${item.id}")＝${item.label}`).join("；");
  return `原文存档：需要本卡切掉的工具原文时用 ${refs} 取回，不要重新读取源文件。`;
}

export function recallResult(
  store: RecallStore,
  ref: string,
  toFile = false,
): { text: string; found: boolean } {
  const item = store.get(ref);
  if (!item) {
    const avail = store
      .list(8)
      .map((entry) => `${entry.id}＝${entry.label}`)
      .join("；");
    return {
      found: false,
      text: `没有找到 ref=${ref} 的存档。${avail ? `当前可用存档：${avail}。` : "当前没有任何存档。"}请核对 Spine 卡片上的 ref。`,
    };
  }
  if (!toFile && item.text.length <= RECALL_INLINE_LIMIT) {
    return { found: true, text: `这是 ${item.label} 被切掉的存档原文：\n${item.text}` };
  }
  try {
    const path = store.dump(item);
    return {
      found: true,
      text: `${item.label} 的存档原文共 ${item.text.length} 字，已写入 ${path}，用 read 工具读取（可带 offset/limit 分段）。开头预览：\n${item.text.slice(0, 500)}`,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      found: true,
      text: `${item.label} 的存档原文共 ${item.text.length} 字，写入临时文件失败（${reason}）。开头预览：\n${item.text.slice(0, 500)}`,
    };
  }
}
