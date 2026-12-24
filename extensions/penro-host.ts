// Penro host glue for Pi, ported from dsh-live-compact 1.2.0/1.2.1
// (penro-vault.js / penro-ingress.js / penro-fold.js / penro-host.js).
//
// Host mapping (PORTING.md #64–#66): upstream stores Penro archives in
// the DSH shadow directory under its ACL/identity machinery and reads
// them back through the session surface; Pi has neither, so the vault
// lives in a sidecar JSONL next to the session file (the spine_recall
// pattern, PORTING.md #19) and groups are built from Pi's projected
// entries. The fold itself cannot append surface replacements from a
// tool call in Pi: the tool validates and archives, and the enclosing
// turn_end boundary lands the replacement as context_edit drafts —
// the same boundary the local cuts already use (PORTING.md #56).

import { createHash } from "node:crypto";
import {
  closeSync, existsSync, fsyncSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { readable } from "./structure-view.ts";
import { foldIndex } from "./fold-index.ts";
import { isArchiveRead, isPureRead, reusePaths } from "./read-targets.ts";
import { estimateTokens, isCheckpointKind } from "./plan.ts";
import {
  POLICY_PRIORS,
  PolicyController,
  computeBashIngressThreshold,
  fidelityContract,
  hybridSettings,
  inventoryContext,
  piHybridSettings,
  resolveModelConservatism,
  runtimePreset,
  resolvePriceRates,
  resolvePricingCliff,
  shouldOffloadMeasuredIngress,
  validateDeletionBoundary,
  type Decision,
  type HybridSettings,
  type PenroNode,
} from "./penro.ts";
import { isCardEntry, protectedTodoIndex, visibleTodoUpdates, type SpanEntry } from "./select.ts";

// ---------------------------------------------------------------------------
// penro-vault.js (sidecar mapping)
// ---------------------------------------------------------------------------

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export const validId = (id: unknown): id is string =>
  typeof id === "string" && /^[A-Za-z0-9_@.-]{1,240}$/.test(id) && !id.includes("..");

// Upstream 1.2.2/1.2.3 net-saving floor and change count, shared by
// notice filtering and commit validation.
const MAX_FOLD_CHANGES = 8;
const minimumSaving = (tokens: number): number => Math.max(256, Math.ceil(tokens * 0.01));
const pausedFoldError =
  "Stage fold paused after repeated rejections; do not retry fold—continue the task normally (automatic compaction remains active)";
const denied = (): never => {
  throw Error("Unknown or unavailable session archive");
};
const archiveExists = (): Error =>
  Object.assign(Error("Unknown or unavailable session archive"), { code: "EEXIST", penroVault: true });
// A duplicate destination is the one refusal that is not a failure: the
// caller keeps its text inline (EEXIST). Every other archive refusal is
// a persistence or validation failure and propagates.
const duplicate = (): never => {
  throw archiveExists();
};

// Upstream caps an archive pair at the shadow byte budget (256MB).
const ARCHIVE_MAX_BYTES = 256 * 1024 * 1024;

export interface VaultRecord {
  target: string;
  sha256: string;
  bytes: number;
  lengths?: number[];
  catalog?: string;
}

interface VaultEntry extends VaultRecord {
  text: string;
}

export class VaultStore {
  private entries = new Map<string, VaultEntry>();
  private sidecar: string | null = null;
  sessionDir: string | null = null;
  sessionId: string | null = null;

  bind(sessionFile: string | undefined, sessionId?: string): void {
    if (!sessionFile) {
      // Switching from a session file to the no-file memory mode drops
      // the binding and the loaded entries with it.
      if (this.sidecar !== null) {
        this.sidecar = null;
        this.sessionDir = null;
        this.sessionId = null;
        this.entries.clear();
      }
      return;
    }
    const sidecar = `${sessionFile}.penro.jsonl`;
    if (sidecar === this.sidecar) {
      if (sessionId) this.sessionId = sessionId;
      return;
    }
    this.sidecar = sidecar;
    this.sessionDir = dirname(sessionFile);
    this.sessionId = sessionId ?? null;
    this.entries.clear();
    try {
      if (!existsSync(sidecar)) return;
      for (const line of readFileSync(sidecar, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line);
          if (rec && typeof rec.target === "string" && typeof rec.text === "string") {
            this.entries.set(rec.target, rec as VaultEntry);
          }
        } catch {
          // A torn final line must not lose the rest of the archive.
        }
      }
    } catch {
      // An unreadable archive degrades to empty, never a crash.
    }
  }

  // Upstream 1.2.3 archiveBatch, mapped to the sidecar append: every
  // item is validated (target, record cap, duplicate destinations)
  // before the first byte is written, and a batch is one atomic write
  // of its combined lines (tmp + fsync + rename, so one line is never
  // torn). With a bound session file a failed write rejects the whole
  // batch and leaves the in-memory map untouched; the no-file memory
  // mode never persists and never fails. An ID already present in the
  // sidecar (live or earlier session) is immutable: EEXIST.
  archive(target: string, text: string, extra: { lengths?: number[]; catalog?: string } = {}): void {
    this.archiveBatch([{ target, text, extra }]);
  }

  archiveBatch(
    items: { target: string; text: string; extra?: { lengths?: number[]; catalog?: string } }[],
  ): void {
    const base = this.prepare(items);
    // Memory mode: no sidecar, so only the in-memory map can collide.
    if (!this.sidecar) {
      for (const record of base) {
        if (this.entries.has(record.target)) duplicate();
      }
      for (const record of base) this.entries.set(record.target, record);
      return;
    }
    if (!base.length) return;
    // The temp file doubles as the writer lock: it is created with
    // O_EXCL before the sidecar is read, so a concurrent writer fails
    // with EEXIST instead of racing the duplicate check. Only the writer
    // that created the temp ever removes it; a failed partial write is
    // cleaned up, an EEXIST never is.
    const sidecar = this.sidecar;
    const tmp = `${sidecar}.tmp`;
    let fd: number;
    try {
      fd = openSync(tmp, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") duplicate();
      throw error;
    }
    let open = true;
    try {
      // Under the lock: the persisted targets are re-checked against the
      // sidecar (the in-memory map may lag behind another writer), then
      // the old bytes and the new batch are written, fsynced and landed
      // by one rename.
      const existing = this.readExisting(sidecar);
      for (const record of base) {
        for (const line of existing.toString("utf8").split("\n")) {
          if (!line.trim()) continue;
          let rec: { target?: unknown } | undefined;
          try {
            rec = JSON.parse(line);
          } catch {
            // A torn earlier line does not make the archive unwritable.
            continue;
          }
          if (rec && typeof rec.target === "string" && rec.target === record.target) duplicate();
        }
      }
      // A sidecar whose last line lacks a newline would glue the new
      // record onto it; separate it so both lines stay parseable.
      const needsNewline = existing.length > 0 && existing[existing.length - 1] !== 0x0a;
      const payload = base.map((record) => `${JSON.stringify(record)}\n`).join("");
      writeFileSync(fd, existing);
      if (needsNewline) writeFileSync(fd, "\n");
      writeFileSync(fd, payload);
      fsyncSync(fd);
      closeSync(fd);
      open = false;
      renameSync(tmp, sidecar);
      this.fsyncDir(dirname(sidecar));
    } catch (error) {
      if (open) {
        try {
          closeSync(fd);
        } catch {}
      }
      // This writer created the temp, so it is always its own to remove:
      // including after a partial write or a duplicate found under lock.
      try {
        unlinkSync(tmp);
      } catch {}
      throw error;
    }
    for (const record of base) this.entries.set(record.target, record);
  }

  // Preflight without the lock: target form, non-well-formed text, the
  // byte cap and duplicate destinations within the batch reject the
  // whole batch before any file is touched. Immutability (EEXIST) is
  // checked under the temp lock, against the sidecar as it is now.
  private prepare(
    items: { target: string; text: string; extra?: { lengths?: number[]; catalog?: string } }[],
  ): VaultEntry[] {
    if (!Array.isArray(items)) denied();
    const seen = new Set<string>();
    const batch: VaultEntry[] = [];
    let total = 0;
    for (const { target, text, extra = {} } of items) {
      if (typeof target !== "string") denied();
      const [kind, id] = target.split(":");
      if ((kind !== "ingress" && kind !== "fold") || !validId(id)) denied();
      if (kind === "fold" && !/^[a-f0-9-]{36}$/.test(id)) denied();
      if (seen.has(target)) duplicate();
      if (typeof text !== "string" || !(text as string & { isWellFormed?: () => boolean }).isWellFormed?.()) denied();
      const record: VaultEntry = {
        ...extra,
        target,
        sha256: digest(text),
        bytes: Buffer.byteLength(text),
        text,
      };
      const line = JSON.stringify(record) as string;
      if (typeof line !== "string" || !(line as string & { isWellFormed?: () => boolean }).isWellFormed?.()) denied();
      const bytes = Buffer.byteLength(line) + 1;
      total += bytes;
      if (bytes > ARCHIVE_MAX_BYTES || total > ARCHIVE_MAX_BYTES) denied();
      seen.add(target);
      batch.push(record);
    }
    return batch;
  }

  private readExisting(path: string): Buffer {
    if (!existsSync(path)) return Buffer.alloc(0);
    if (!statSync(path).isFile())
      throw Object.assign(Error("Unknown or unavailable session archive"), { code: "EISDIR" });
    return readFileSync(path);
  }

  private fsyncDir(dir: string): void {
    try {
      const fd = openSync(dir, "r");
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } catch {}
  }

  loadArchive(target: string): { record: VaultRecord; text: string } {
    const entry = this.entries.get(target);
    if (!entry) denied();
    if (entry.bytes !== Buffer.byteLength(entry.text) || entry.sha256 !== digest(entry.text)) denied();
    const { text, ...record } = entry;
    return { record, text };
  }

  foldTargets(): string[] {
    return [...this.entries.keys()].filter(key => /^fold:[a-f0-9-]{36}$/.test(key));
  }

  has(target: string): boolean {
    return this.entries.has(target);
  }
}

// Target resolution shared by readArchive: ingress/fold go to the
// vault; "cut:<id>" and bare tool-call ids resolve through the host's
// cut archive (the RecallStore, injected by live-compact.ts).
export type CutLookup = (id: string) => string | undefined;

export function readArchive(
  vault: VaultStore,
  args: { target?: unknown; query?: unknown; offset?: unknown; limit?: unknown; column?: unknown },
  estimate: (text: string) => number,
  cutLookup?: CutLookup,
  visibleFolds: string[] = [],
): { target: string; totalLines: number; offset: number; nextOffset: number | null; nextColumn?: number; lines: { line: number; text: string }[] } {
  const { target, query, limit = 160, column = 0 } = args as {
    target?: string;
    query?: string;
    limit?: number;
    column?: number;
  };
  if (
    typeof target !== "string" ||
    target.length > 300 ||
    (query !== undefined && (typeof query !== "string" || query.length > 512))
  )
    denied();
  const [, key, first, last] = /^([^#]+)(?:#L(\d+)(?:-L(\d+))?)?$/.exec(target as string) || [];
  const offset = (args.offset as number | undefined) ?? Number(first ?? 1);
  if (!key || ![offset, limit, column].every(Number.isSafeInteger) || offset < 1 || (limit as number) < 1 || (column as number) < 0)
    denied();
  const lookup = (t: string): string => {
    if (t === "fold:index") return foldIndex([...visibleFolds, ...vault.foldTargets()], visibleFolds);
    const match = /^(?:(ingress|cut|fold):)?([A-Za-z0-9_@.-]+)(:catalog)?$/.exec(t);
    if (!match || !validId(match[2])) denied();
    const [, kind, id, catalog] = match as unknown as [string, string | undefined, string, string | undefined];
    if (catalog && kind !== "fold") denied();
    if (kind === "ingress" || kind === "fold") {
      const data = vault.loadArchive(kind + ":" + id);
      return catalog ? (data.record.catalog as string) : data.text;
    }
    if (kind === "cut") {
      const text = cutLookup?.(id);
      if (text === undefined) denied();
      return text as string;
    }
    // Bare tool-call id: an ingress archive wins over the cut archive,
    // mirroring upstream (the original event authorizes the lookup, a
    // corrupt ingress record fails closed — here: present wins).
    const ingress = "ingress:" + id;
    if (vault.has(ingress)) return vault.loadArchive(ingress).text;
    const text = cutLookup?.(id);
    if (text === undefined) denied();
    return text as string;
  };
  const lines = lookup(key).split("\n");
  const end = Math.min(lines.length, Number(last ?? first ?? lines.length));
  if (offset > end || (first && offset < Number(first))) denied();
  const result: ReturnType<typeof readArchive> = { target: target as string, totalLines: lines.length, offset, nextOffset: null, lines: [] };
  const fits = () => estimate(JSON.stringify(result)) <= 3900;
  for (let i = offset - 1; i < end; i++) {
    if (query && !lines[i].includes(query)) continue;
    if (result.lines.length >= Math.min(500, limit as number)) {
      result.nextOffset = i + 1;
      break;
    }
    const start = i === offset - 1 ? (column as number) : 0;
    const row = { line: i + 1, text: lines[i].slice(start, start + 16000) };
    result.lines.push(row);
    if (start + row.text.length < lines[i].length || !fits()) {
      result.nextOffset = i + 1;
      if (result.lines.length > 1) {
        result.lines.pop();
        break;
      }
      while (!fits() && row.text.length) row.text = row.text.slice(0, Math.floor(row.text.length / 2));
      if (!(row.text as string & { isWellFormed?: () => boolean }).isWellFormed?.()) row.text = row.text.slice(0, -1);
      if (!row.text) denied();
      result.nextColumn = start + row.text.length;
      break;
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Grouping (penro-fold.js groupsOf, over Pi projected entries)
// ---------------------------------------------------------------------------

export interface PenroGroup extends PenroNode {
  start: number;
  end: number;
  seqs: number[];
  entryIds: string[];
  tool: boolean;
  texts: { role: string; text: string; toolCallId?: string | null }[];
}

const groupId = (kind: string, seq: number) => (kind === "summary" ? "x" : "r") + String(seq).padStart(6, "0");

export function groupsOf(
  entries: SpanEntry[],
  opts: { foldCards: Map<string, string>; compactionIds: Set<string> },
): PenroGroup[] {
  const result: PenroGroup[] = [];
  // Pairing balance, computed the way select.ts computes it: a group is
  // complete only when no call is open before it and every call inside
  // it is answered inside it (upstream's before/after pairing checks).
  const resultIndex = new Map<string, number>();
  entries.forEach((entry, i) => {
    if (entry.toolResultFor) resultIndex.set(entry.toolResultFor, i);
  });
  const balancedBefore: boolean[] = new Array(entries.length);
  const openCalls = new Set<string>();
  for (let i = 0; i < entries.length; i++) {
    const resultFor = entries[i].toolResultFor;
    balancedBefore[i] = openCalls.size === 0 && !resultFor;
    for (const callId of entries[i].toolCalls) {
      const at = resultIndex.get(callId);
      if (at !== undefined && at > i) openCalls.add(callId);
    }
    if (resultFor) openCalls.delete(resultFor);
  }
  const balancedWithin = (start: number, end: number): boolean => {
    for (let i = start; i <= end; i++) {
      for (const callId of entries[i].toolCalls) {
        const at = resultIndex.get(callId);
        if (at === undefined || at > end) return false;
      }
    }
    return true;
  };
  const updates = visibleTodoUpdates(entries);
  const lastTodoIndex = updates[0]?.open ? updates[0].index : -1;
  const systemBoundary = entries.reduce((found, entry, i) => (entry.role === "system" ? i : found), -1);

  for (let i = 0; i < entries.length; ) {
    const start = i;
    const entry = entries[i];
    const isSummary =
      opts.compactionIds.has(entry.id) || opts.foldCards.has(entry.id) || isCardEntry(entry);
    const kind: PenroGroup["kind"] = isSummary ? "summary" : entry.role === "user" ? "user" : "work";
    const seqs = [i];
    if (kind === "work" && entry.role === "assistant" && entry.toolCalls.length > 0) {
      // Consume the contiguous tool results answering this message's calls.
      while (i + 1 < entries.length) {
        const next = entries[i + 1];
        if (next.role !== "toolResult" || !next.toolResultFor || !entry.toolCalls.includes(next.toolResultFor)) break;
        seqs.push(++i);
      }
    }
    i++;
    let complete = balancedBefore[start] && balancedWithin(start, seqs[seqs.length - 1]);
    if (seqs[seqs.length - 1] <= systemBoundary || seqs.includes(lastTodoIndex)) complete = false;
    const groupEntries = seqs.map((s) => entries[s]);
    result.push({
      start,
      end: seqs[seqs.length - 1],
      id: groupId(kind, start),
      kind,
      complete,
      tokens: groupEntries.reduce((sum, e) => sum + e.tokens, 0),
      seqs,
      entryIds: groupEntries.map((e) => e.id),
      tool: groupEntries[0].toolCalls.length > 0,
      texts: groupEntries.map((e) => ({ role: e.role, text: e.text, toolCallId: e.toolResultFor })),
    });
  }
  return result;
}

// ---------------------------------------------------------------------------
// penro-ingress.js
// ---------------------------------------------------------------------------

const ingressExcluded = new Set([
  "live_compact_context", "spine_recall", "edit", "write", "todo_write",
]);
const ingressReads = new Set(["read"]);
const diagnostic = /error\b|exception\b|\b(?:fail(?:ed)?|fatal|panic:|traceback|TS\d+|HTTP [45]\d\d)/i;

function touchesVault(name: string, args: unknown, vaultDir: string | null): boolean {
  if (isArchiveRead(name, args)) return true;
  const record = args as Record<string, unknown> | null;
  for (const path of [record?.path, record?.filePath, record?.file_path, record?.file, record?.directory]) {
    if (typeof path !== "string" || !vaultDir) continue;
    let full = resolve(path);
    try {
      full = realpathSync(full);
    } catch {}
    const root = resolve(vaultDir);
    if (full === root || full.startsWith(root + sep)) return true;
  }
  return false;
}

function structured(text: string, lines: string[]): string | undefined {
  if (!/^\s*[[{]/.test(text)) return undefined;
  const sample = (v: unknown) => JSON.stringify(v).slice(0, 500);
  const keys = (v: object) => Object.keys(v).slice(0, 32).join(", ").slice(0, 500);
  try {
    const obj = JSON.parse(text);
    if (Array.isArray(obj))
      return `JSON array (${obj.length})\nFirst: ${sample(obj[0])}\nLast: ${sample(obj.at(-1))}`;
    return `JSON object keys: ${keys(obj)}\nSample: ${text.trimStart().slice(0, 1000)}`;
  } catch {}
  const records = lines.filter((s) => s.trim());
  if (records.length < 2) return undefined;
  try {
    const first = JSON.parse(records[0]);
    if (
      ![...records.slice(0, 16), ...records.slice(-16)].every(
        (s) => s.trimStart().startsWith("{") && JSON.parse(s),
      )
    )
      return undefined;
    return `NDJSON (${records.length} records) keys: ${keys(first)}\nFirst: ${records[0].slice(0, 700)}\nLast: ${records.at(-1).slice(0, 700)}`;
  } catch {}
  return undefined;
}

function excerpt(lines: string[]): string {
  const head = lines.slice(0, 30).join("\n").slice(0, 1500);
  const tail = lines.slice(-35).join("\n").slice(-1750);
  const error = lines.findIndex((line) => diagnostic.test(line));
  const parts = [head];
  if (error >= 0) {
    const at = lines[error].search(diagnostic);
    parts.push(`[first error @ line ${error + 1}] ${lines[error].slice(Math.max(0, at - 150), at + 450)}`);
  }
  parts.push(
    lines.length > 65 ? `[omitted lines 31–${lines.length - 35}, edges may be clipped]` : "[middle omitted]",
    tail,
  );
  return parts.join("\n");
}

export interface OffloadInput {
  name: string;
  callId: string;
  args: unknown;
  isError: boolean;
  blocks: { type: string; text?: string }[];
  controller: PenroController;
  settings: HybridSettings;
  vault: VaultStore;
  aborted?: boolean;
}

export function offloadIngress(input: OffloadInput): string | undefined {
  const { name, callId, controller, settings, vault } = input;
  const read = ingressReads.has(name) || (name === "run_code" && isPureRead(name, input.args));
  if (
    !settings.ingressOffload ||
    !validId(callId) ||
    ingressExcluded.has(name) ||
    touchesVault(name, input.args, vault.sessionDir) ||
    input.aborted
  )
    return undefined;
  const blocks = input.blocks.filter((b) => b.type === "text");
  if (!blocks.length) return undefined;
  const text = blocks.map((b) => b.text ?? "").join("\n");
  const policy = controller.policy;
  if (!policy) return undefined;
  const cw = controller.cacheWriteMultiplier ?? 1;
  const readCap = POLICY_PRIORS.DEFAULT_READ_HARD_CAP;
  const base = read
    ? readCap
    : computeBashIngressThreshold(
        controller.rates, cw, controller.latest, policy.getCarrySteps(),
        POLICY_PRIORS.DEFAULT_PREVIEW_TOKENS, policy.getOffloadPrior(), readCap,
      );
  const dynamicThreshold = input.isError ? Math.max(POLICY_PRIORS.ERROR_INGRESS_FLOOR_TOKENS, base) : base;
  const threshold = settings.ingressMinTokens > 0 ? Math.max(dynamicThreshold, settings.ingressMinTokens) : dynamicThreshold;
  const large = text.length > 200000;
  if (!large && Buffer.byteLength(text) * 2 < threshold) return undefined;
  const total = controller.estimate(text);
  if (!large && total <= threshold) return undefined;
  const lines = text.split("\n");
  const body = (!input.isError && structured(text, lines)) || excerpt(lines);
  const target = "ingress:" + callId;
  const frame = (saved: number) =>
    `${body}\n[shadow:${target}]\n[Live Compact ingress preview: ${lines.length} lines / ~${total} tokens (${saved} saved). Verbatim output archived as ${target} — call live_compact_context {"action":"read","target":"${target}","offset":1,"limit":120} or {"action":"read","target":"${target}","query":"..."} for omitted lines.]`;
  const preview = frame(total - controller.estimate(frame(total)));
  const cost = controller.estimate(preview);
  const bodyTokens = controller.estimate(body);
  if (cost >= total) return undefined;
  if (
    !large && !read &&
    !shouldOffloadMeasuredIngress(
      controller.rates,
      cw,
      controller.latest,
      policy.getCarrySteps(),
      total,
      cost,
      policy.getOffloadPrior(),
      readCap,
      bodyTokens,
    )
  )
    return undefined;
  // One immutable archive per ID (1.2.3): a repeated call keeps its result
  // inline (EEXIST). With a session file any other failure of the write
  // propagates so the host never swaps in a preview whose archive was not
  // saved; the no-file memory mode never persists and never throws.
  try {
    vault.archive(target, text, { lengths: blocks.map((b) => (b.text ?? "").length) });
  } catch (error) {
    const failure = error as { code?: string; penroVault?: boolean };
    if (failure.code === "EEXIST" && failure.penroVault === true) return undefined;
    throw error;
  }
  controller.pending.set(target, policy.settings.preset === "experimental" ? policy.registerOffload() : controller.steps);
  if (policy.settings.preset === "experimental") {
    while (controller.pending.size > 256) controller.pending.delete(controller.pending.keys().next().value!);
  }
  controller.log("ingress-offload", { ingressSavedTokens: total - cost });
  return preview;
}

// ---------------------------------------------------------------------------
// penro-fold.js — session controller (notice / find / fold), Pi mapping
// ---------------------------------------------------------------------------

const cue = (s: string) => s.replace(/\s+/g, " ").replace(/[<>]/g, "").trim().slice(0, 95);

// The suffix boundary keeps js/json/jsonl and c/cpp distinct.
const FILE_REF_RE = /(?<![A-Za-z0-9_./~-])(?:[A-Za-z]:)?[A-Za-z0-9_./~-]+\.(?:js|jsx|ts|tsx|mjs|cjs|py|c|cc|cpp|h|hpp|rs|go|java|json|jsonl|yml|yaml|toml|md|csv|txt|sh|html|css)\b/g;

function stepFiles(entry: SpanEntry, vaultDir: string | null): Set<string> {
  const paths = new Set<string>();
  const root = (vaultDir ?? "").replace(/\\+/g, "/").toLowerCase();
  const isVault = (path: string) =>
    (root !== "" && path.toLowerCase().includes(root)) || /compaction-spine|spine-shadow/i.test(path);
  for (const call of entry.calls ?? []) {
    if (call.name === "live_compact_context") continue;
    // Upstream scans the raw call arguments; Pi's projection keeps the
    // structured file target and the rendered command line (select.ts),
    // which between them carry the same paths.
    const raw = `${call.filePath ?? ""}\n${call.command ?? ""}`.replace(/\\+/g, "/");
    for (const path of raw.match(FILE_REF_RE) ?? []) {
      if (path.length <= 4096 && !isVault(path)) paths.add(path);
    }
    const direct = call.filePath;
    if (typeof direct === "string" && direct && direct.length <= 4096 && !/\.[^./\\]+$/.test(direct)) {
      const path = direct.replace(/\\+/g, "/");
      if (!isVault(path)) paths.add(path);
    }
  }
  return paths;
}

function rangeTitle(group: PenroGroup): string {
  const first = group.texts[0];
  const call = group.tool ? first : undefined;
  if (!call || group.entryIds.length === 0) {
    // Checkpoint groups lead with the summary text (upstream reads the
    // block after its fixed warning block; Pi cards are plain text).
    return cue((first?.text ?? "").slice(0, 150)).slice(0, 48);
  }
  return cue(first.text.slice(0, 200)).slice(0, 48);
}

// Upstream 1.3.0 directory(): a reconciling survivor names the deleted
// folds it absorbed. Its own row is the survivor's title (later-group
// order is grouping order on Pi), with "→" blanked and well-formed text
// so the catalog never carries a lone surrogate into the vault.
function earlierStageEntry(group: PenroGroup, foldCards: Map<string, string>): string {
  const title = rangeTitle(group).replaceAll("→", " ").replace(/[\uD800-\uDBFF]$/, "");
  return `- Earlier stage: ${title} → fold:${foldCards.get(group.entryIds[0])}:catalog`;
}

function directory(
  span: PenroGroup[],
  target: string,
  estimate: (text: string) => number,
  vault: VaultStore,
  foldCards: Map<string, string>,
): { transcript: string; catalog: string; text: string } {
  const spans: string[] = [];
  const inherited = new Set<string>();
  const lines: string[] = [];
  let first = 1;
  let size = 0;
  let anchor = "";
  function flush() {
    if (!size) return;
    function emit(lo: number, hi: number) {
      const count = estimate(lines.slice(lo - 1, hi).join("\n"));
      if (count > 2000 && hi > lo) {
        const mid = Math.floor((lo + hi) / 2);
        emit(lo, mid);
        emit(mid + 1, hi);
        return;
      }
      if (count > 2000) throw Error("Directory span too large");
      spans.push(`- ${lo === first ? anchor : cue(lines[lo - 1])} [${count} tok] → ${target}#L${lo}-L${hi}`);
    }
    emit(first, lines.length);
    first = lines.length + 1;
    size = 0;
  }
  const messages = span.flatMap((g) => g.texts.map((t) => ({ ...t, group: g })));
  const titled = new Set<string>();
  for (const m of messages) {
    if (m.group.kind === "summary") {
      const foldId = foldCards.get(m.group.entryIds[0]);
      if (foldId) {
        const old = vault.loadArchive("fold:" + foldId);
        if (!titled.has(m.group.entryIds[0])) {
          titled.add(m.group.entryIds[0]);
          inherited.add(earlierStageEntry(m.group, foldCards));
        }
        const leaf = old.record.catalog?.split("\n").find(line => line.includes(`→ fold:${foldId}#L`));
        if (leaf) inherited.add(leaf);
      }
    }
    const body = m.text;
    const direct = m.group.kind === "summary" ? body.split("<penro_directory>", 1)[0] : body;
    for (const match of direct.matchAll(/\[shadow:(ingress|cut):([A-Za-z0-9_@.-]+)\]/g))
      inherited.add("- " + match[0]);
    const label = m.role + (m.toolCallId ? " " + m.toolCallId : "");
    for (const line of [label, ...readable(body, estimate).split("\n")]) {
      const cost = Math.max(1, Math.ceil(Buffer.byteLength(line) / 3));
      if (size + cost > 2000) flush();
      if (!size) anchor = cue(line.length > 20 ? line : body.slice(0, 160));
      lines.push(line);
      size += cost;
    }
  }
  flush();
  const entries = [...inherited, ...spans];
  const catalog = entries.join("\n");
  let inline = catalog;
  if (estimate(catalog) > 800) {
    const pointer = `- ${entries.length} archived spans → ${target}:catalog`;
    const prefix: string[] = [];
    for (const entry of entries) {
      if (estimate([...prefix, entry, pointer].join("\n")) > 800) break;
      prefix.push(entry);
    }
    inline = [...prefix, pointer].join("\n");
  }
  return {
    transcript: lines.join("\n"),
    catalog,
    text: "<penro_directory>\n" + inline + "\n</penro_directory>",
  };
}

export interface FoldPlan {
  target: string;
  foldId: string;
  entryIds: string[];
  // Empty for a deletion (`text: null`): the landing omits the span, the
  // archive keeps the verbatim transcript (upstream 1.3.0 foldCheckpoint
  // null branch / isDeleted tombstone).
  cardText: string;
  deleted?: boolean;
  // Experimental only: explicitly permits a non-shrinking rewrite of a
  // single summary.
  override?: boolean;
  // Tokens the card prices at: the card text, or the minimal tombstone
  // (one token) for a deletion.
  summaryTokens?: number;
  observation: {
    kind: string;
    pool?: string;
    removedTokens: number;
    summaryTokens: number;
    removedSummaryTokens?: number;
    removedSummaryCount: number;
    compactionOutputTokens?: number;
  };
  summaryTextTokens: number;
}

export interface PenroGrant {
  decision: Decision;
  // Present only on a notice the model has not answered yet: it may earn
  // one immediate follow-up (a find or a validation rejection), never
  // wider than this grant and never renewed twice. `retryStep` is the
  // entry index where the step that armed it begins (null until armed).
  retry?: { retryStep: number | null };
  allowed: Set<string>;
  spans: Map<string, string>;
  userStart: number;
  fingerprint: string;
  entryIds: string[];
  notice: string;
}

export interface PenroModelInfo {
  id?: string;
  cost?: { input?: number; cacheRead?: number; output?: number; cacheWrite?: number };
  contextWindow?: number;
  maxTokens?: number;
}

const fingerprintOf = (entries: SpanEntry[]): string => entries.map((e) => e.id).join(",");

// Upstream 1.2.3 (penro-fold.js revivesTodo): separate changes may each
// leave a completed list visible while their union would expose an
// earlier, still-open list. `updates` are the surface's visible todo
// updates newest-first (select.ts), `entries` the current projection and
// `used` the work group ids the whole batch removes; `groups` maps those
// ids back to the entries they cover.
function revivesTodo(
  updates: { index: number; open: boolean }[],
  entries: SpanEntry[],
  used: Set<string>,
  groups: PenroGroup[],
): boolean {
  const removed = (update: { index: number }): boolean => {
    const entry = entries[update.index];
    if (!entry) return false;
    const group = groups.find((g) => g.start <= update.index && update.index <= g.end);
    return !!group && used.has(group.id);
  };
  if (!updates.length || !removed(updates[0])) return false;
  return updates[0].open || updates.find((update) => !removed(update))?.open === true;
}

// Upstream 1.3.0 commit() change shape: `text: null` deletes an obsolete
// entry; `override` (experimental only) allows a non-shrinking in-place
// rewrite of a single summary; `correction` (experimental only) appends a
// factual correction at the tail of one summary, keeping the original.
export type FoldChange = {
  start_id: string;
  end_id?: string;
  text: string | null;
  override?: boolean;
  correction?: boolean;
};

export class PenroController {
  pending = new Map<string, number | undefined>();
  steps = 0;
  lastRead = new Map<string, number>();
  latest = 0;
  latestFromUsage = false;
  policy: PolicyController | null = null;
  grant: PenroGrant | null = null;
  busy = false;
  pendingFold: FoldPlan[] | null = null;
  // Upstream 1.3.0 pendingCorrection: a correction authorized by the
  // experimental preset, waiting for the host to append `correctionText`
  // to the tool output tail. No surface entry is ever replaced.
  pendingCorrection: {
    target: string;
    sourceId: string;
    sourceEntryIds: string[];
    text: string;
    grantedEntryIds: string[];
  } | null = null;
  lastOutputTokens: number | undefined;
  model: string | undefined;
  tier: { lambda: number; activeWorkHysteresis: number; fidelityContract: boolean } | undefined;
  rates: [number, number, number] = [10, 1, 50];
  cacheWriteMultiplier = 1;
  contextWindow = 200000;
  stats = { ingressOffloadCount: 0, ingressSavedTokens: 0, stageFoldCount: 0, recallCount: 0, foldCorrectionCount: 0 };
  // Upstream 1.2.4: same-turn rejection circuit breaker. Read by the
  // host diagnostics; reset at a new user turn, native compaction or a
  // successful fold.
  turnFoldRejections = 0;
  consecutiveFoldRejections = 0;
  foldPausedForTurn = false;
  foldCooldownUntilStep = 0;
  private lastAssistantId: string | null = null;
  private lastUserCount = -1;
  private vault: VaultStore;
  private cutLookup?: CutLookup;
  private foldCards: Map<string, string>;

  constructor(deps: { vault: VaultStore; foldCards: Map<string, string>; cutLookup?: CutLookup }) {
    this.vault = deps.vault;
    this.foldCards = deps.foldCards;
    this.cutLookup = deps.cutLookup;
  }

  estimate = (text: string): number => estimateTokens(text);

  get settings(): HybridSettings {
    return piHybridSettings();
  }

  log(kind: string, details: { ingressSavedTokens?: number } = {}): void {
    if (kind === "ingress-offload") this.stats.ingressOffloadCount++;
    if (kind === "stage-fold") this.stats.stageFoldCount++;
    if (kind === "recall") this.stats.recallCount++;
    this.stats.ingressSavedTokens += details.ingressSavedTokens ?? 0;
  }

  configure(model: PenroModelInfo | undefined, preset = runtimePreset()): this {
    const modelId = model?.id;
    const tier = resolveModelConservatism(modelId, this.settings.foldConservatism);
    const window = model?.contextWindow ?? this.contextWindow ?? 200000;
    this.contextWindow = window;
    const reserve =
      Number.isFinite(model?.maxTokens) && (model?.maxTokens as number) > 0 && (model?.maxTokens as number) < window / 2
        ? (model?.maxTokens as number)
        : Math.min(16384, Math.floor(window * 0.15));
    this.rates = resolvePriceRates(modelId, undefined, model?.cost);
    const cw = model?.cost?.cacheWrite && model?.cost?.input && model.cost.input > 0
      ? model.cost.cacheWrite / model.cost.input
      : 1;
    this.cacheWriteMultiplier = Number.isFinite(cw) && cw > 0 ? cw : 1;
    if (this.model !== modelId) this.invalidateGrant();
    this.model = modelId;
    if (this.policy && this.policy.settings.preset !== preset) {
      this.pendingCorrection = null;
      this.invalidateGrant();
      this.pending.clear();
      this.lastRead.clear();
      this.lastOutputTokens = undefined;
      this.resetFoldRejections();
      this.policy = null;
    }
    this.tier = { ...tier, fidelityContract: preset !== "paper-v1" && tier.fidelityContract };
    const config = {
      ...this.tier,
      preset,
      usableWindow: Math.max(Math.floor(window * 0.5), window - reserve),
      rates: this.rates,
      cliff: resolvePricingCliff(modelId),
      cacheWriteMultiplier: this.cacheWriteMultiplier,
    };
    if (this.policy) this.policy.updateConfig(config);
    else this.policy = new PolicyController(config);
    return this;
  }

  recordReread(target: string): void {
    const registeredAt = this.pending.get(target);
    if (!this.pending.delete(target)) return;
    if (this.policy?.settings.preset === "experimental") this.policy.registerReread(registeredAt);
    else this.policy?.onOffloadOutcome(true);
  }

  recordArchiveMiss(): void {
    if (this.policy) this.policy.onReuseObserved(this.policy.getReuseTau(), true);
  }

  invalidateGrant(): void {
    this.grant = null;
  }

  // Host hand-off point: the handler appends the returned text to the
  // live_compact_context tool output tail. The pending correction is
  // consumed once — upstream flushCorrection() runs on the tool result of
  // the call step, before any later event can cancel it — so the hand-off
  // is unconditional here; the handler's tool-output tail cannot be reached
  // by any other event.
  takeCorrection(): string | undefined {
    const pending = this.pendingCorrection;
    if (!pending) return undefined;
    this.pendingCorrection = null;
    if (this.policy?.settings.preset !== "experimental") return undefined;
    this.stats.foldCorrectionCount++;
    return `\n${pending.text}`;
  }

  resetFoldRejections(): void {
    this.turnFoldRejections = 0;
    this.consecutiveFoldRejections = 0;
    this.foldPausedForTurn = false;
    this.foldCooldownUntilStep = 0;
  }

  foldPaused(): boolean {
    return this.foldPausedForTurn || this.steps < this.foldCooldownUntilStep;
  }

  recordFoldRejection(reason: unknown, alreadyPaused = false): void {
    this.turnFoldRejections++;
    this.consecutiveFoldRejections++;
    if (!alreadyPaused) {
      const text = String(reason ?? "");
      if (/shadow backup is full|unavailable session archive/i.test(text)) {
        // An archive problem is not the model's fault but it still drops
        // the grant; a longer step cooldown keeps it from hammering.
        this.foldPausedForTurn = true;
        this.foldCooldownUntilStep = this.steps + 12;
      } else if (this.turnFoldRejections >= 2 || this.consecutiveFoldRejections >= 3) {
        // Two rejections in one turn (or three in a row across turns)
        // pause folding for the rest of the turn; a run of three also
        // cools down for the following steps, doubling up to 32 so a
        // looping model cannot retry every turn.
        this.foldPausedForTurn = true;
        if (this.consecutiveFoldRejections >= 3)
          this.foldCooldownUntilStep = this.steps + Math.min(32, 8 * (this.consecutiveFoldRejections - 1));
      }
      if (this.foldPausedForTurn) this.invalidateGrant();
    }
  }

  onSurfaceChanged(): void {
    this.invalidateGrant();
    this.latest = 0;
    this.latestFromUsage = false;
    this.policy?.resetStepBaseline();
  }

  onNativeCompacted(): void {
    this.pendingCorrection = null;
    this.resetFoldRejections();
    this.onSurfaceChanged();
    this.lastOutputTokens = undefined;
    this.policy?.onCompacted({ kind: "native", removedTokens: 0, summaryTokens: 0, removedSummaryCount: 0 });
  }

  rebaseSurface(delta: number): void {
    this.invalidateGrant();
    if (!this.latestFromUsage || this.latest <= 0) return;
    this.latest = Math.max(1, this.latest + delta);
    this.policy?.onSurfaceDelta(delta);
  }

  onLocalPrune(
    info: { removedTokens: number; summaryTokens: number; chunkStart: number; chunkEnd: number },
    entries: SpanEntry[],
    compactionIds: Set<string>,
  ): void {
    // A local cut made progress: the step cooldown no longer applies,
    // the cross-turn rejection count still does.
    this.foldCooldownUntilStep = 0;
    const delta = info.summaryTokens - info.removedTokens;
    this.rebaseSurface(delta);
    const groups = groupsOf(entries, { foldCards: this.foldCards, compactionIds });
    const activeUserSeq = [...groups].reverse().find((g) => g.kind === "user")?.start;
    const done = activeUserSeq !== undefined && info.chunkEnd < activeUserSeq;
    const inv = inventoryContext(groups);
    this.policy?.onLocalWorkPruned(
      done ? "done" : "active", done ? inv.completedTokens : inv.activeTotalTokens, info.removedTokens,
    );
  }

  expireOffloads(force = false): void {
    if (!this.policy || this.policy.settings.preset === "experimental") return;
    const horizon = Math.round(this.policy.getReuseTau());
    for (const [key, step] of this.pending) {
      if (!force && this.steps - (step ?? 0) < horizon) continue;
      this.pending.delete(key);
      this.policy.onOffloadOutcome(false);
    }
  }

  // Per-request observation (upstream's assistant/message session
  // event): provider usage refreshes `latest`, each new assistant entry
  // is one step for reuse estimation, a new user entry opens a turn.
  observe(entries: SpanEntry[], latestTokens: number, lastOutputTokens?: number): void {
    const userCount = entries.filter((e) => e.role === "user").length;
    if (this.lastUserCount >= 0 && userCount > this.lastUserCount) {
      this.pendingCorrection = null;
      this.turnFoldRejections = 0;
      this.foldPausedForTurn = false;
      this.invalidateGrant();
      this.lastRead.clear();
      this.lastOutputTokens = undefined;
      this.expireOffloads(true);
      this.policy?.onUserTurn();
    }
    this.lastUserCount = userCount;
    if (Number.isFinite(lastOutputTokens) && (lastOutputTokens as number) > 0)
      this.lastOutputTokens = Math.round(lastOutputTokens as number);
    if (Number.isFinite(latestTokens) && latestTokens > 0) {
      if (!this.latestFromUsage) this.policy?.resetStepBaseline();
      this.latest = latestTokens;
      this.latestFromUsage = true;
    }
    const lastAssistant = [...entries].reverse().find((e) => e.role === "assistant");
    if (lastAssistant && lastAssistant.id !== this.lastAssistantId) {
      this.lastAssistantId = lastAssistant.id;
      this.steps++;
      const calls = lastAssistant.calls ?? [];
      const legacy = this.policy?.settings.preset === "paper-v1" || calls.some(call => !call.id);
      const paths = legacy ? stepFiles(lastAssistant, this.vault.sessionDir) : new Set<string>();
      if (!legacy) {
        // Only correlate results after this assistant; hosts can reuse call IDs.
        const results = entries.slice(entries.lastIndexOf(lastAssistant) + 1);
        const ok = new Set(results.filter(e => e.role === "toolResult" && !e.isError).map(e => e.toolResultFor));
        for (const call of calls) {
          if (!ok.has(call.id)) continue;
          for (const path of reusePaths(call.name, call.args ?? { path: call.filePath, command: call.command })) paths.add(path);
        }
      }
      for (const path of paths) {
        const previous = this.lastRead.get(path);
        if (previous !== undefined) this.policy?.onReuseObserved(this.steps - previous, false);
        this.lastRead.delete(path);
        if (this.lastRead.size >= 1024) this.lastRead.delete(this.lastRead.keys().next().value as string);
        this.lastRead.set(path, this.steps);
      }
      this.expireOffloads();
    }
  }

  notice(entries: SpanEntry[], compactionIds: Set<string>): string | undefined {
    if (!this.policy) return undefined;
    if (this.foldPaused()) {
      this.invalidateGrant();
      return undefined;
    }
    const fingerprint = fingerprintOf(entries);
    const groups = groupsOf(entries, { foldCards: this.foldCards, compactionIds });
    const prior = this.grant;
    // The same request the notice was issued for is presented again
    // (e.g. the handler re-runs context before the model's step lands):
    // answer it with the same notice and leave the grant untouched, so an
    // armed replay survives. Nothing else may renew a previous grant.
    if (prior && prior.fingerprint === fingerprint) return prior.notice;
    this.grant = null;
    if (!groups.some((g) => g.complete && (g.kind === "work" || g.kind === "summary"))) return undefined;
    const user = [...groups].reverse().find((g) => g.kind === "user")?.start;
    const measured = entries.reduce((sum, e) => sum + e.tokens, 0);
    const decision = this.policy.decide(groups, this.latest || measured);
    const ids = entries.map((e) => e.id);

    // Upstream 1.2.2 bounded replay: a find or a validation rejection from
    // the grant's own step arms exactly one follow-up notice. It is only
    // honoured when the next request is exactly the granted surface plus
    // the single step that follows it (assistant call, and its tool result
    // once appended), with no new user turn, and only over the same spans
    // with the same signatures - never the old grant object or a wider
    // scope. A notice the model has not answered yet may also arm.
    // An armed replay is consumed by the very next request (its step is
    // appended to the granted surface as one assistant entry, followed
    // by its tool result). Any other request - a new user turn, extra
    // entries, changed order - loses the replay; if the policy still
    // wants a notice, that is a fresh normal grant over the new surface.
    // A live notice the model has not answered yet reissues unchanged
    // and keeps its arming.
    const armedStep = prior?.retry ? prior.retry.retryStep : null;
    const grantedLen = prior ? prior.entryIds.length : -1;
    const sameGrantSurface =
      !!prior && prior.userStart === (user ?? -1) && ids.length === grantedLen && prior.entryIds.every((id, i) => ids[i] === id);
    const prefixOk =
      !!prior &&
      prior.userStart === (user ?? -1) &&
      ids.length >= grantedLen &&
      ids.length <= grantedLen + 2 &&
      prior.entryIds.every((id, i) => ids[i] === id);
    const stepAppended =
      prefixOk &&
      armedStep != null &&
      armedStep === grantedLen &&
      ids.length === grantedLen + 1;
    const resultAppended =
      prefixOk &&
      armedStep != null &&
      armedStep === grantedLen &&
      ids.length === grantedLen + 2 &&
      entries[grantedLen + 1].role === "toolResult" &&
      entries[grantedLen].toolCalls?.some(id => id === entries[grantedLen + 1].toolResultFor);
    const isReplay = stepAppended || resultAppended;
    if (isReplay) {
      // Every granted span must still exist with exactly the same entry
      // signature, and the policy must still authorize all of them (a
      // narrower policy never replays). The replayed scope is identical:
      // no range may be added or dropped.
      const oldSpans = prior!.spans;
      const byId = new Map(groups.map((x) => [x.id, x]));
      for (const [id, signature] of oldSpans) {
        const current = byId.get(id);
        if (!current || current.kind === "user" || current.entryIds.join(",") !== signature) return undefined;
      }
      const live = new Set(decision.authorizedIds);
      if (![...oldSpans.keys()].every((id) => live.has(id))) return undefined;
    } else if (!decision.shouldNotify && !(sameGrantSurface && prior?.retry)) {
      return undefined;
    }
    const allowed = isReplay ? new Set(prior!.spans.keys()) : new Set(decision.authorizedIds);
    const eligible = groups.filter((x) => x.complete && x.kind !== "user" && allowed.has(x.id));
    if (!eligible.length) return undefined;

    interface FoldRange {
      first: PenroGroup;
      last: PenroGroup;
      tokens: number;
      groups: PenroGroup[];
    }
    const ranges: FoldRange[] = [];
    let previous: PenroGroup | undefined;
    for (const g of groups) {
      if (!g.complete || g.kind === "user" || !allowed.has(g.id)) {
        previous = undefined;
        continue;
      }
      const prev = ranges[ranges.length - 1];
      if (prev && previous === prev.last && g.kind === prev.last.kind) {
        prev.groups.push(g);
        prev.last = g;
        prev.tokens += g.tokens;
      } else ranges.push({ first: g, last: g, tokens: g.tokens, groups: [g] });
      previous = g;
    }
    // Price the same envelope commit builds: a range that cannot reach
    // the minimum net saving is neither advertised nor deletable, and
    // does not count as a skipped entry between listed ones.
    const minCard = this.minFoldCardTokens();
    const foldable = ranges.filter(({ tokens }) => tokens - minCard >= minimumSaving(tokens));
    if (!foldable.length) return undefined;

    const pressure = this.latest || measured;
    const headroom = Math.max(0, Math.round((this.policy.cfg.usableWindow - pressure) / 1000));
    const removable = isReplay
      ? Math.min(prior!.decision.removableTokens, decision.removableTokens)
      : decision.removableTokens;
    const render = (shown: FoldRange[]): string => {
      const shownTokens = shown.reduce((sum, range) => sum + range.tokens, 0);
      const target = Math.max(1, Math.round(Math.min(removable, shownTokens) / 1000));
      const guidance = [
        decision.urgent && "Low headroom (~" + headroom + "K before limit). Fold now.",
        decision.foldOnlyAuthorized &&
          (shown.some(({ first, last }) => first.kind === "summary" && first !== last)
            ? "Merge adjacent summaries within a listed xA..xB range into one current-state summary."
            : "Condense verbose listed summary entries (x*) individually; do not merge separate entries across user turns."),
        !decision.urgent && !decision.foldOnlyAuthorized &&
          "Aim to save ~" + target + "K net; skip if finishing soon or too little is obsolete.",
        "Protected tail: " + (decision.protectedTailStartId ?? "latest request and recent tools") + ".",
        `Submit 1–${MAX_FOLD_CHANGES} changes in one call.`,
        "Call live_compact_context alone with action='fold', changes=[{start_id,end_id?,text}]. Use find to inspect groups.",
        "r=work; x=summary. Each listed entry (id or a..b) is a separate surface block. Never span start_id..end_id across entries or user/protected turns. Select multiple entries in listed order without skipping an intervening listed entry of the same kind. Use text:null to delete an obsolete entry. To reconcile non-adjacent summaries, delete the earlier entry and put the reconciled text in the later entry in the same call.",
        this.policy.settings.preset === "experimental" &&
          "For one summary only: correction:true appends a factual correction at the tail and preserves the original; override:true explicitly permits a non-shrinking in-place rewrite. Use only one mode per change.",
        this.tier?.fidelityContract ? fidelityContract : "Preserve constraints, decisions, evidence, failures and next actions.",
      ].filter(Boolean).join("\n");
      const entriesText = shown.map(({ first, last, tokens }) => {
        const theIds = first === last ? first.id : first.id + ".." + last.id;
        const title = rangeTitle(first);
        return theIds + " (" + tokens + " tokens, " + first.kind + (title ? ": " + title : "") + ")";
      });
      return "<live_compact_notice>Completed ranges: " + entriesText.join(", ") + ".\n" + guidance + "</live_compact_notice>";
    };
    const shown = foldable.slice(0, MAX_FOLD_CHANGES);
    let notice = render(shown);
    while (shown.length > 1 && this.estimate(notice) > 800) {
      shown.pop();
      notice = render(shown);
    }

    // Only displayed entries are authorized: a range dropped by the
    // change limit or the notice budget is neither deletable nor counts
    // as a skipped entry, and the boundary check sees only this scope.
    const spans = new Map<string, string>();
    for (const range of shown)
      for (const g of range.groups) spans.set(g.id, g.entryIds.join(","));
    const inRange = (id: string) => spans.has(id);
    const scoped: Decision = {
      ...decision,
      authorizedIds: decision.authorizedIds.filter(inRange),
      authorizedWorkIds: decision.authorizedWorkIds.filter(inRange),
      authorizedSummaryIds: decision.authorizedSummaryIds.filter(inRange),
      removableTokens: removable,
    };
    const grant: PenroGrant = {
      decision: scoped,
      allowed: new Set(spans.keys()),
      spans,
      userStart: user ?? -1,
      fingerprint,
      entryIds: ids,
      notice,
    };
    // A fresh notice the model has not answered yet may earn one replay
    // (armed by a find or a validation rejection on its own step). The
    // replay grant itself carries no retry, so it can never chain into
    // another replay. A non-replay grant reached after an older grant
    // was superseded keeps no retry either.
    if (isReplay) {
      // The replay grant carries no retry: it can never chain into a
      // second replay, only be committed.
    } else if (!prior || (sameGrantSurface && prior.retry)) {
      // A fresh notice, or the same live notice reissued unchanged,
      // may still earn one replay from its own step.
      grant.retry = { retryStep: null };
    }
    this.grant = grant;
    return notice;
  }

  // The smallest card commit can produce for a fold target, i.e. the
  // notice-time envelope upstream prices in 1.2.3: trim text plus the
  // shadow pointer plus a minimal directory.
  private minFoldCardTokens(): number {
    // Upstream prices the envelope with a "fold:" target, which Pi's
    // folder targets always carry; the placeholder id is fixed so the
    // estimate is deterministic across calls.
    const id = "00000000-0000-0000-0000-000000000000";
    const card = "a\n[shadow:fold:" + id + "]\n<penro_directory>\n- a [1 tok] → fold:" + id + "#L1-L1\n</penro_directory>";
    return this.estimate(card);
  }

  async execute(
    args: {
      action?: string;
      target?: string;
      offset?: number;
      limit?: number;
      query?: string;
      column?: number;
      queries?: string[];
      changes?: FoldChange[];
    },
    entries: SpanEntry[],
    exec: { toolCallId: string },
    compactionIds: Set<string>,
  ): Promise<unknown> {
    if (args.action === "read") {
      const base = typeof args.target === "string" ? args.target.split("#")[0] : "";
      if (base === "fold:index") {
        const visible = entries.flatMap(entry => {
          const id = this.foldCards.get(entry.id);
          return id && entry.text.includes(`[shadow:fold:${id}]`) ? [`fold:${id}`] : [];
        });
        return readArchive(this.vault, args, this.estimate, this.cutLookup, visible);
      }
      const page = readArchive(this.vault, args, this.estimate, this.cutLookup);
      const ingressKey = base.startsWith("ingress:") ? base : "ingress:" + base;
      if (base.startsWith("ingress:") || this.pending.has(ingressKey)) this.recordReread(ingressKey);
      else this.recordArchiveMiss();
      this.log("recall", {});
      return page;
    }
    const groups = groupsOf(entries, { foldCards: this.foldCards, compactionIds });
    if (args.action === "find") {
      if (
        !Array.isArray(args.queries) ||
        !args.queries.length ||
        args.queries.length > 8 ||
        args.queries.some((q) => typeof q !== "string" || !q.trim() || q.length > 512)
      )
        throw Error("Expected 1–8 literal queries");
      const latest = groups.map((g) => g.kind).lastIndexOf("user");
      const matches: { id: string; tokens: number; cue: string }[] = [];
      for (const [i, g] of groups.entries()) {
        if (!g.complete || g.kind === "user" || (i >= latest && !this.grant?.allowed.has(g.id))) continue;
        const text = g.texts.map((t) => t.text).join("\n");
        const index = args.queries.map((q) => text.indexOf(q)).find((n) => n >= 0);
        if (index != null)
          matches.push({ id: g.id, tokens: g.tokens, cue: cue(text.slice(Math.max(0, index - 35), index + 90)) });
        if (matches.length === 20) break;
      }
      // Upstream 1.2.2: a find made from the grant's own step earns the
      // follow-up notice on the next request, never a wider scope.
      this.markRetryStep(entries, exec);
      return { matches };
    }
    if (!["fold", "replace"].includes(args.action ?? "") || !this.settings.stageFold)
      throw Error("Unsupported action");
    if (this.foldPaused()) {
      this.recordFoldRejection("fold-paused", true);
      throw Error(pausedFoldError);
    }
    // The grant was issued for the surface without the calling
    // assistant entry; that entry (and only it) may have been appended
    // since. The spans map in commitFold re-verifies every folded
    // group against the grant, as upstream's verify() does.
    const tail = entries[entries.length - 1];
    try {
      if (this.busy || this.pendingFold || this.pendingCorrection) throw Error("Session busy");
      // Fold must be called alone: the calling assistant entry is the
      // projection tail and carries this call as its only tool call
      // (upstream's soloCall, minus the PTC nesting branch — PORTING #66).
      if (
        !tail || tail.role !== "assistant" || tail.toolCalls.length !== 1 || tail.toolCalls[0] !== exec.toolCallId
      )
        throw Error("Fold must be called alone");
      const currentIds = entries.map((e) => e.id);
      const comparableIds =
        tail.role === "assistant" && tail.toolCalls.includes(exec.toolCallId)
          ? currentIds.slice(0, -1)
          : currentIds;
      if (
        !this.grant ||
        comparableIds.join(",") !== this.grant.entryIds.join(",") ||
        this.grant.userStart !== ([...groups].reverse().find((g) => g.kind === "user")?.start ?? -1)
      )
        throw Error("No current fold notice");
      this.busy = true;
      try {
        const result = Array.isArray(args.changes) && args.changes.some((change) => change && typeof change === "object" && change.correction !== undefined && change.correction !== false)
          ? this.commitCorrection(groups, entries, args.changes)
          : this.commitFold(groups, entries, args.changes);
        this.resetFoldRejections();
        return result;
      } finally {
        this.busy = false;
      }
    } catch (error) {
      // A bundled call owns its own grant and never earns a retry; a
      // find followed by a rejected commit has consumed the grant's one
      // replay opportunity, so a second rejection pauses the turn.
      if ((error as Error)?.message === "Fold must be called alone" && tail && this.grant) {
        // A bundled call owns its own grant without earning a retry.
        const bundled =
          tail.role === "assistant" && tail.toolCalls.length > 1 && tail.toolCalls.includes(exec.toolCallId);
        if (bundled) this.invalidateGrant();
      }
      this.recordFoldRejection((error as Error)?.message);
      throw error;
    }
  }

  // Upstream find marks the active step so the next request reissues the
  // same grant once. Pi's find runs in the projection tail; the grant's
  // retry is armed with that step, and notice() only honours it when the
  // request that follows is exactly the same surface plus that one step
  // (see isReplay below).
  private markRetryStep(entries: SpanEntry[], exec: { toolCallId: string }): void {
    const grant = this.grant;
    if (!grant?.retry || this.foldPaused()) return;
    // A rejected step may already have armed it; never re-arm or move it.
    if (grant.retry.retryStep != null) return;
    const tail = entries[entries.length - 1];
    const granted = grant.entryIds;
    if (!tail || entries.length !== granted.length + 1) return;
    if (!granted.every((id, i) => entries[i].id === id)) return;
    if (grant.userStart !== ([...entries].reverse().find((e) => e.role === "user")?.seq ?? -1)) return;
    // The armed step is the single assistant entry appended after the
    // granted surface whose only call is this find (find must be solo,
    // like a fold).
    const sole =
      tail.role === "assistant" &&
      tail.toolCalls.length === 1 &&
      tail.toolCalls[0] === exec.toolCallId;
    if (sole) grant.retry.retryStep = granted.length;
  }

  private commitFold(
    groups: PenroGroup[],
    entries: SpanEntry[],
    changes: FoldChange[] | undefined,
  ): { folded: string[] } {
    const grant = this.grant as PenroGrant;
    // Validation rejections arm the bounded replay: the next request
    // gets one follow-up notice over the same spans (never a wider or
    // different scope), and nothing after commit failure or a consumed
    // replay can earn another. The arm points at the entry right after
    // the rejected surface: the host appends the rejected step's tool
    // result there, and the next request's group begins at that index.
    const armRetry = (): void => {
      if (grant.retry && grant.retry.retryStep == null) grant.retry.retryStep = entries.length;
    };
    if (!Array.isArray(changes) || !changes.length || changes.length > MAX_FOLD_CHANGES) {
      armRetry();
      throw Error(`Expected 1–${MAX_FOLD_CHANGES} changes`);
    }
    const used = new Set<string>();
    // Upstream 1.3.0: fields outside the preset's change shape are refused.
    // An experimental change may carry `override` or `correction` beside
    // the base fields.
    const experimental = this.policy?.settings.preset === "experimental";
    const fields = ["start_id", "end_id", "text", ...(experimental ? ["override", "correction"] : [])];
    const plans = changes.map((change, index) => {
      if (!change || typeof change !== "object" || Array.isArray(change)) {
        armRetry();
        throw Error("Invalid fold change");
      }
      if (Object.keys(change).some((key) => !fields.includes(key))) {
        armRetry();
        throw Error("Invalid fold change");
      }
      const { start_id, end_id, text, override } = change;
      if (override !== undefined && typeof override !== "boolean") {
        armRetry();
        throw Error("Expected boolean override");
      }
      const targetEndId = end_id ?? start_id;
      const i = groups.findIndex((g) => g.id === start_id);
      const j = groups.findIndex((g) => g.id === targetEndId);
      if (
        i < 0 || j < i ||
        (text !== null && (typeof text !== "string" || !text.trim() || text.length > 32000 || /<\/?penro_directory\b/.test(text)))
      ) {
        armRetry();
        throw Error("Invalid fold range or summary");
      }
      const span = groups.slice(i, j + 1);
      if (override && (span.length !== 1 || span[0].kind !== "summary" || text === null)) {
        armRetry();
        throw Error("Choose one correction mode for a single summary");
      }
      if (span.some((g) => !grant.spans.has(g.id)) && grant.spans.has(start_id) && grant.spans.has(targetEndId)) {
        const missing = span.find((g) => !grant.spans.has(g.id))!;
        armRetry();
        throw Error(
          `Protected or stale range: ${start_id}..${targetEndId} crosses unlisted ${missing.kind} group ${missing.id}; submit separate changes for separate listed entries`,
        );
      }
      for (const g of span) {
        if (used.has(g.id) || !g.complete || grant.spans.get(g.id) !== g.entryIds.join(",")) {
          armRetry();
          throw Error("Protected or stale range");
        }
        used.add(g.id);
      }
      const firstEntry = span[0].start;
      const lastEntry = span[span.length - 1].end;
      // The fold call's own group is the tail; every folded group must
      // end before it, and no protected todo update may be covered
      // (upstream's commit-side verify()).
      const tailGroup = groups[groups.length - 1];
      if (!tailGroup || lastEntry >= tailGroup.start) {
        armRetry();
        throw Error("Unbalanced or non-contiguous range");
      }
      const updates = visibleTodoUpdates(entries);
      // 1.2.3: several changes are validated against their union. Each
      // alone may leave a completed list visible while the union would
      // expose an earlier still-open list (or remove the newest open one).
      if (changes!.length > 1 && index === changes!.length - 1 && revivesTodo(updates, entries, used, groups)) {
        armRetry();
        throw Error("Combined fold would remove or revive an open todo list");
      }
      if (protectedTodoIndex(updates, firstEntry, lastEntry) >= 0) {
        armRetry();
        throw Error("Unbalanced or non-contiguous range");
      }
      const foldId = cryptoRandomUUID();
      const target = "fold:" + foldId;
      const dir = directory(span, target, this.estimate, this.vault, this.foldCards);
      // Upstream 1.3.0 foldCheckpoint(null): a deletion keeps no card —
      // the span is omitted by the landing while the verbatim transcript
      // and directory stay archived under the fold target.
      const cardText = text === null ? "" : text.trim() + "\n[shadow:" + target + "]\n" + dir.text;
      const summaryTokens = text === null ? 1 : this.estimate(cardText);
      const removedTokens = span.reduce((n, g) => n + g.tokens, 0);
      const removedSummaryTokens = span
        .filter((g) => g.kind === "summary")
        .reduce((n, g) => n + g.tokens, 0);
      const observation: FoldPlan["observation"] = {
        kind: text === null ? "delete" : removedSummaryTokens ? "fold" : "append",
        removedTokens,
        summaryTokens,
        removedSummaryTokens,
        removedSummaryCount: span.filter((g) => g.kind === "summary").length,
        pool:
          removedTokens === removedSummaryTokens
            ? "fold"
            : groups.indexOf(span[0]) > groups.map((g) => g.kind).lastIndexOf("user")
              ? "active"
              : "done",
      };
      return {
        target,
        foldId,
        entryIds: span.flatMap((g) => g.entryIds),
        cardText,
        observation,
        summaryTextTokens: text === null ? 1 : this.estimate(text.trim()),
        text,
        override,
        onlySummaries: span.every((g) => g.kind === "summary"),
        summaryTokens,
        dir,
      };
    });
    // Upstream 1.3.0: a reconciling survivor (a card alongside deletions)
    // records every deleted span as a Reconciled link ahead of its own
    // directory entries, so the omitted evidence stays reachable through
    // the survivor's archive. The card and its price follow.
    const primary = plans.find((plan) => plan.text !== null);
    const deleted = plans.filter((plan) => plan.text === null);
    if (primary && deleted.length) {
      const links = deleted.map((plan) => `- Reconciled deleted span → ${plan.target}:catalog`);
      const entries = [...links, ...primary.dir.catalog.split("\n").filter(Boolean)];
      primary.dir.catalog = entries.join("\n");
      let inline = primary.dir.catalog;
      if (this.estimate(inline) > 800) {
        const pointer = `- ${entries.length} archived spans → ${primary.target}:catalog`;
        const prefix: string[] = [];
        for (const entry of entries) {
          if (this.estimate([...prefix, entry, pointer].join("\n")) > 800) break;
          prefix.push(entry);
        }
        inline = [...prefix, pointer].join("\n");
      }
      primary.dir.text = "<penro_directory>\n" + inline + "\n</penro_directory>";
      primary.cardText = primary.text.trim() + "\n[shadow:" + primary.target + "]\n" + primary.dir.text;
      primary.summaryTokens = this.estimate(primary.cardText);
      primary.observation.summaryTokens = primary.summaryTokens;
    }
    // Upstream 1.3.0 transferred joint saving: under latest/experimental
    // a batch whose changes are all pure-summary (a reconciling survivor
    // plus deletions) is priced as one net saving over the whole batch,
    // not per change — so a deletion that saves little alone still passes
    // when its survivor carries the cost. paper-v1 keeps validating each
    // change separately (its independent net-saving contract).
    const transferred =
      this.policy?.settings.preset !== "paper-v1" && !!primary?.onlySummaries &&
      deleted.length > 0 && deleted.every((plan) => plan.onlySummaries)
        ? [primary, ...deleted]
        : [];
    const rejectsSaving = (selected: typeof plans): boolean => {
      const removed = selected.reduce((sum, plan) => sum + plan.observation.removedTokens, 0);
      const retained = selected.reduce((sum, plan) => sum + plan.observation.summaryTokens, 0);
      return removed - retained < minimumSaving(removed);
    };
    for (const plan of plans) {
      const { removedTokens, summaryTokens } = plan.observation;
      if (
        !Number.isSafeInteger(removedTokens) || !Number.isSafeInteger(summaryTokens) || summaryTokens <= 0 ||
        (!plan.override && !transferred.includes(plan) && rejectsSaving([plan]))
      ) {
        armRetry();
        throw Error("Insufficient net saving");
      }
    }
    if (transferred.length && !primary!.override && rejectsSaving(transferred)) {
      armRetry();
      throw Error("Insufficient net saving");
    }
    if (!validateDeletionBoundary(grant.decision, [...used])) {
      armRetry();
      throw Error("Protected or non-contiguous fold boundary");
    }
    // One batch for the whole fold: preflight rejects before any write,
    // and a persistence failure rolls the sidecar back and throws, so the
    // surface is never replaced over an archive that was not saved.
    this.vault.archiveBatch(
      (plans as (FoldPlan & { dir: ReturnType<typeof directory> })[]).map((plan) => ({
        target: plan.target,
        text: plan.dir.transcript,
        extra: { catalog: plan.dir.catalog },
      })),
    );
    // Pi cannot replace surface entries from inside a tool call; the
    // plans land as context_edit drafts at the enclosing turn_end
    // boundary (live-compact.ts), which also records the fold in the
    // session. Until then the grant stays consumed.
    this.pendingFold = plans.map(({ dir: _dir, text, override, onlySummaries, ...plan }) => ({
      ...plan,
      ...(override ? { override: true } : {}),
      ...(text === null ? { deleted: true } : {}),
    }));
    this.invalidateGrant();
    return { folded: plans.map((p) => p.target) };
  }

  // Upstream 1.3.0 stageCorrection(): an experimental append-only factual
  // correction to a single summary. The original summary stays untouched;
  // the correction text is archived like a fold (verbatim transcript plus
  // directory under a fresh fold target) and handed back to the host as
  // `correctionText` to append to the tool output tail. Nothing is placed
  // in pendingFold: the surface is never replaced.
  private commitCorrection(
    groups: PenroGroup[],
    entries: SpanEntry[],
    changes: FoldChange[],
  ): { corrected: string; correctionText: string } {
    const grant = this.grant as PenroGrant;
    if (this.policy?.settings.preset !== "experimental")
      throw Error("Correction requires the experimental preset");
    if (changes.length !== 1) throw Error("Append one correction at a time");
    const change = changes[0];
    if (!change || typeof change !== "object" || Array.isArray(change))
      throw Error("Invalid fold change");
    if (Object.keys(change).some((key) => !["start_id", "end_id", "text", "correction", "override"].includes(key)))
      throw Error("Invalid fold change");
    if (
      (change.correction !== undefined && change.correction !== true) ||
      (change.override !== undefined && typeof change.override !== "boolean") ||
      change.override === true ||
      (change.end_id !== undefined && change.end_id !== change.start_id) ||
      typeof change.text !== "string" || !change.text.trim() || change.text.length > 32000 ||
      /<\/?penro_directory\b/.test(change.text)
    )
      throw Error("Choose one correction mode for a single summary");
    const source = groups.find((g) => g.id === change.start_id);
    const tailGroup = groups[groups.length - 1];
    if (!source?.complete || source.kind !== "summary" || !tailGroup || source.end >= tailGroup.start)
      throw Error("Choose one correction mode for a single summary");
    // Authorization and freshness: the summary must still be the listed
    // block with exactly the same entry signature and the same texts.
    if (grant.spans.get(source.id) !== source.entryIds.join(","))
      throw Error("Protected or stale range");
    if (
      source.entryIds.some((id, k) => {
        const e = entries.find((x) => x.id === id);
        return !e || e.text !== source.texts[k]?.text;
      })
    )
      throw Error("Protected or stale range");
    const updates = visibleTodoUpdates(entries);
    if (protectedTodoIndex(updates, source.start, source.end) >= 0)
      throw Error("Unbalanced or non-contiguous range");
    const foldId = cryptoRandomUUID();
    const target = "fold:" + foldId;
    const dir = directory([source], target, this.estimate, this.vault, this.foldCards);
    this.vault.archiveBatch([{ target, text: dir.transcript, extra: { catalog: dir.catalog } }]);
    const text = change.text.trim();
    this.pendingCorrection = {
      target,
      sourceId: source.id,
      sourceEntryIds: [...source.entryIds],
      text,
      grantedEntryIds: [...grant.entryIds],
    };
    this.invalidateGrant();
    return { corrected: source.id, correctionText: `Correction to ${source.id}: ${text}` };
  }

  // Called by the turn_end boundary once the fold's context_edit
  // drafts are returned: the replacement is now the surface truth.
  onFoldCommitted(plans: FoldPlan[], deltaTokens: number): void {
    const callOutputTokens = this.lastOutputTokens;
    this.lastOutputTokens = undefined;
    if (callOutputTokens && callOutputTokens > 0) {
      const totalTextTokens = plans.reduce((n, p) => n + p.summaryTextTokens, 0);
      for (const plan of plans)
        plan.observation.compactionOutputTokens = Math.max(
          1, Math.round(callOutputTokens * plan.summaryTextTokens / Math.max(1, totalTextTokens)),
        );
    }
    for (const plan of plans) this.policy?.onCompacted(plan.observation);
    this.rebaseSurface(deltaTokens);
    for (const plan of plans) this.log("stage-fold", {});
  }
}

function cryptoRandomUUID(): string {
  return globalThis.crypto.randomUUID();
}

// Re-exported for live-compact.ts wiring convenience.
export { isCheckpointKind, hybridSettings };
