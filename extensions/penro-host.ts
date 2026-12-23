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
import { appendFileSync, existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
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
const denied = (): never => {
  throw Error("Unknown or unavailable session archive");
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
    if (!sessionFile) return;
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

  archive(target: string, text: string, extra: { lengths?: number[]; catalog?: string } = {}): void {
    const [kind, id] = target.split(":");
    if ((kind !== "ingress" && kind !== "fold") || !validId(id)) denied();
    if (kind === "fold" && !/^[a-f0-9-]{36}$/.test(id)) denied();
    const record: VaultEntry = {
      ...extra,
      target,
      sha256: digest(text),
      bytes: Buffer.byteLength(text),
      text,
    };
    if (Buffer.byteLength(JSON.stringify(record)) > ARCHIVE_MAX_BYTES || !(text as string & { isWellFormed?: () => boolean }).isWellFormed?.()) denied();
    this.entries.set(target, record);
    if (this.sidecar) {
      try {
        appendFileSync(this.sidecar, `${JSON.stringify(record)}\n`, { mode: 0o600 });
      } catch {
        // Persistence is best-effort; the in-memory copy still serves.
      }
    }
  }

  loadArchive(target: string): { record: VaultRecord; text: string } {
    const entry = this.entries.get(target);
    if (!entry) denied();
    if (entry.bytes !== Buffer.byteLength(entry.text) || entry.sha256 !== digest(entry.text)) denied();
    const { text, ...record } = entry;
    return { record, text };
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

function touchesVault(args: unknown, vaultDir: string | null): boolean {
  const input = JSON.stringify(args ?? {}).replaceAll("\\\\", "/").toLowerCase();
  if (
    (vaultDir && input.includes(vaultDir.replaceAll("\\", "/").toLowerCase())) ||
    /compaction-spine[\\/]shadow|spine-shadow|\.penro\.jsonl|\.spine\.jsonl/.test(input)
  )
    return true;
  const record = args as Record<string, unknown> | null;
  for (const path of [record?.path, record?.file_path, record?.file, record?.directory]) {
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
  const read = ingressReads.has(name);
  if (
    !settings.ingressOffload ||
    !validId(callId) ||
    ingressExcluded.has(name) ||
    touchesVault(input.args, vault.sessionDir) ||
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
  vault.archive(target, text, { lengths: blocks.map((b) => (b.text ?? "").length) });
  controller.pending.set(target, policy.settings.preset === "experimental" ? policy.registerOffload() : controller.steps);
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
  for (const m of messages) {
    if (m.group.kind === "summary") {
      const foldId = foldCards.get(m.group.entryIds[0]);
      if (foldId) {
        const old = vault.loadArchive("fold:" + foldId);
        inherited.add("- Earlier stage → fold:" + foldId);
        for (const entry of (old.record.catalog ?? "").split("\n")) if (entry) inherited.add(entry);
      }
    }
    const body = m.text;
    for (const match of body.matchAll(/\[shadow:(ingress|cut):([A-Za-z0-9_@.-]+)\]/g))
      inherited.add("- " + match[0]);
    const label = m.role + (m.toolCallId ? " " + m.toolCallId : "");
    for (const line of [label, ...body.split("\n")]) {
      // Split pathological single-line JSON at code-point boundaries.
      let rest = line;
      do {
        let length = Math.min(6000, rest.length);
        while (length > 512 && estimate(rest.slice(0, length)) > 1950) length = Math.floor(length / 2);
        if (length < rest.length && /[\uD800-\uDBFF]/.test(rest[length - 1])) length--;
        const part = rest.slice(0, length);
        const cost = Math.max(1, Math.ceil(Buffer.byteLength(part) / 3));
        if (size + cost > 2000) flush();
        if (!size) anchor = cue(part.length > 20 ? part : body.slice(0, 160));
        lines.push(part);
        size += cost;
        rest = rest.slice(length);
      } while (rest.length);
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
  cardText: string;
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
  lastOutputTokens: number | undefined;
  model: string | undefined;
  tier: { lambda: number; activeWorkHysteresis: number; fidelityContract: boolean } | undefined;
  rates: [number, number, number] = [10, 1, 50];
  cacheWriteMultiplier = 1;
  contextWindow = 200000;
  stats = { ingressOffloadCount: 0, ingressSavedTokens: 0, stageFoldCount: 0, recallCount: 0 };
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

  configure(model: PenroModelInfo | undefined): this {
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
    this.tier = tier;
    const config = {
      ...tier,
      preset: "latest",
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

  onSurfaceChanged(): void {
    this.invalidateGrant();
    this.latest = 0;
    this.latestFromUsage = false;
    this.policy?.resetStepBaseline();
  }

  onNativeCompacted(): void {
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
      for (const path of stepFiles(lastAssistant, this.vault.sessionDir)) {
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
    const fingerprint = fingerprintOf(entries);
    if (this.grant && this.grant.fingerprint === fingerprint) return this.grant.notice;
    const groups = groupsOf(entries, { foldCards: this.foldCards, compactionIds });
    this.grant = null;
    if (!groups.some((g) => g.complete && (g.kind === "work" || g.kind === "summary"))) return undefined;
    const user = [...groups].reverse().find((g) => g.kind === "user")?.start;
    const measured = entries.reduce((sum, e) => sum + e.tokens, 0);
    const decision = this.policy.decide(groups, this.latest || measured);
    if (!decision.shouldNotify) return undefined;
    const allowed = new Set(decision.authorizedIds);
    const eligible = groups.filter((g) => g.complete && g.kind !== "user" && allowed.has(g.id));
    if (!eligible.length) return undefined;
    const ranges: { first: PenroGroup; last: PenroGroup; tokens: number }[] = [];
    let previous: PenroGroup | undefined;
    for (const g of groups) {
      if (!g.complete || g.kind === "user" || !allowed.has(g.id)) {
        previous = undefined;
        continue;
      }
      const prev = ranges[ranges.length - 1];
      if (prev && previous === prev.last && g.kind === prev.last.kind) {
        prev.last = g;
        prev.tokens += g.tokens;
      } else ranges.push({ first: g, last: g, tokens: g.tokens });
      previous = g;
    }
    const headroom = Math.max(0, Math.round((this.policy.cfg.usableWindow - (this.latest || measured)) / 1000));
    const target = Math.max(1, Math.round(decision.removableTokens / 1000));
    const guidance = [
      decision.urgent && "Low headroom (~" + headroom + "K before limit). Fold now.",
      decision.foldOnlyAuthorized && "Merge redundant summaries (x*) into one current-state summary.",
      !decision.urgent && !decision.foldOnlyAuthorized &&
        "Aim to save ~" + target + "K net; skip if finishing soon or too little is obsolete.",
      "Protected tail: " + (decision.protectedTailStartId ?? "latest request and recent tools") + ".",
      "Call live_compact_context alone with action='fold', changes=[{start_id,end_id?,text}]. Use find to inspect groups.",
      this.tier?.fidelityContract ? fidelityContract : "Preserve constraints, decisions, evidence, failures and next actions.",
    ].filter(Boolean).join("\n");
    const render = (map: string) => "<live_compact_notice>Completed ranges: " + map + ".\n" + guidance + "</live_compact_notice>";
    const rendered: string[] = [];
    for (const { first, last, tokens } of ranges) {
      const ids = first === last ? first.id : first.id + ".." + last.id;
      const title = rangeTitle(first);
      const entry = ids + " (" + tokens + " tokens, " + first.kind + (title ? ": " + title : "") + ")";
      if (rendered.length && this.estimate(render([...rendered, entry].join(", "))) > 800) break;
      rendered.push(entry);
    }
    const notice = render(rendered.join(", "));
    this.grant = {
      decision,
      allowed,
      spans: new Map(eligible.map((g) => [g.id, g.entryIds.join(",")])),
      userStart: user ?? -1,
      fingerprint,
      entryIds: entries.map((e) => e.id),
      notice,
    };
    return notice;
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
      changes?: { start_id: string; end_id?: string; text: string }[];
    },
    entries: SpanEntry[],
    exec: { toolCallId: string },
    compactionIds: Set<string>,
  ): Promise<unknown> {
    if (args.action === "read") {
      const page = readArchive(this.vault, args, this.estimate, this.cutLookup);
      const base = (args.target as string).split("#")[0];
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
      return { matches };
    }
    if (!["fold", "replace"].includes(args.action ?? "") || !this.settings.stageFold)
      throw Error("Unsupported action");
    if (this.busy || this.pendingFold) throw Error("Session busy");
    // Fold must be called alone: the calling assistant entry is the
    // projection tail and carries this call as its only tool call
    // (upstream's soloCall, minus the PTC nesting branch — PORTING #66).
    const tail = entries[entries.length - 1];
    if (
      !tail || tail.role !== "assistant" || tail.toolCalls.length !== 1 || tail.toolCalls[0] !== exec.toolCallId
    )
      throw Error("Fold must be called alone");
    // The grant was issued for the surface without the calling
    // assistant entry; that entry (and only it) may have been appended
    // since. The spans map in commitFold re-verifies every folded
    // group against the grant, as upstream's verify() does.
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
      return this.commitFold(groups, entries, args.changes);
    } finally {
      this.busy = false;
    }
  }

  private commitFold(
    groups: PenroGroup[],
    entries: SpanEntry[],
    changes: { start_id: string; end_id?: string; text: string }[] | undefined,
  ): { folded: string[] } {
    const grant = this.grant as PenroGrant;
    if (!Array.isArray(changes) || !changes.length || changes.length > 8) throw Error("Expected 1–8 changes");
    const used = new Set<string>();
    const plans: FoldPlan[] = changes.map(({ start_id, end_id, text }) => {
      const targetEndId = end_id ?? start_id;
      const i = groups.findIndex((g) => g.id === start_id);
      const j = groups.findIndex((g) => g.id === targetEndId);
      if (i < 0 || j < i || typeof text !== "string" || !text.trim() || text.length > 32000)
        throw Error("Invalid fold range or summary");
      const span = groups.slice(i, j + 1);
      for (const g of span) {
        if (used.has(g.id) || !g.complete || grant.spans.get(g.id) !== g.entryIds.join(","))
          throw Error("Protected or stale range");
        used.add(g.id);
      }
      const firstEntry = span[0].start;
      const lastEntry = span[span.length - 1].end;
      // The fold call's own group is the tail; every folded group must
      // end before it, and no protected todo update may be covered
      // (upstream's commit-side verify()).
      const tailGroup = groups[groups.length - 1];
      if (!tailGroup || lastEntry >= tailGroup.start)
        throw Error("Unbalanced or non-contiguous range");
      if (protectedTodoIndex(visibleTodoUpdates(entries), firstEntry, lastEntry) >= 0)
        throw Error("Unbalanced or non-contiguous range");
      const foldId = cryptoRandomUUID();
      const target = "fold:" + foldId;
      const dir = directory(span, target, this.estimate, this.vault, this.foldCards);
      const cardText = text.trim() + "\n[shadow:" + target + "]\n" + dir.text;
      const summaryTokens = this.estimate(cardText);
      const removedTokens = span.reduce((n, g) => n + g.tokens, 0);
      const removedSummaryTokens = span
        .filter((g) => g.kind === "summary")
        .reduce((n, g) => n + g.tokens, 0);
      if (
        !Number.isSafeInteger(summaryTokens) ||
        !Number.isSafeInteger(removedTokens) ||
        summaryTokens <= 0 ||
        removedTokens - summaryTokens < Math.max(256, Math.ceil(removedTokens * 0.01))
      )
        throw Error("Insufficient net saving");
      const observation: FoldPlan["observation"] = {
        kind: removedSummaryTokens ? "fold" : "append",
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
        summaryTextTokens: this.estimate(text.trim()),
        dir,
      } as FoldPlan & { dir: ReturnType<typeof directory> };
    });
    if (!validateDeletionBoundary(grant.decision, [...used]))
      throw Error("Protected or non-contiguous fold boundary");
    for (const plan of plans as (FoldPlan & { dir: ReturnType<typeof directory> })[]) {
      this.vault.archive(plan.target, plan.dir.transcript, { catalog: plan.dir.catalog });
    }
    // Pi cannot replace surface entries from inside a tool call; the
    // plans land as context_edit drafts at the enclosing turn_end
    // boundary (live-compact.ts), which also records the fold in the
    // session. Until then the grant stays consumed.
    this.pendingFold = plans.map(({ dir: _dir, ...plan }) => plan);
    this.invalidateGrant();
    return { folded: plans.map((p) => p.target) };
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
