// Span selection ported from dsh-live-compact 1.1.16 index.js
// (selectNewestChunk + plan.js selectCutIndexes). The DSH version walks a
// host session surface with a per-node token meter; here the same walk runs
// over plain entry records the extension builds from Pi's projected session
// entries. Pairing checks are re-expressed over tool-call ids because Pi
// has no toolPairingBalanced* helpers: a cut may not separate an assistant
// tool call from its result. The newest finished tool rounds (default 3,
// within a token budget) are reserved — the cut must end before they start.
// 1.0.7/1.0.8: selection splits by engine — local cuts only after the last
// user message; cloud drains turn by turn once the total (plus predicted
// growth) passes the keep budget. 1.0.9: ordinary cloud turns cut nothing
// at all (not even oversized-result pointers); only a drain or the urgent
// line selects, pointers stay inside the current tail segment, and the
// reservation is re-applied on every pass instead of being bypassed.
// 1.1.0: the newest checkpoint is a floor — a cut may not end at or left
// of it, so an already-cached prefix is never rewritten (issue #19).
// 1.1.1: a round holding a long read (>= CHUNK_MIN from a `read` call)
// drops out of the reservation and is tried first, cut confined to its
// own round; an oversized single result inside it is pointerised.
// 1.1.5: the reservation restarts after the newest checkpoint (#36), and
// a pointer cut never replaces a failed tool result (#33) — a span whose
// card cannot retain the complete failure diagnostics is not cut at all
// (the veto itself lives in plan.ts buildCard/toolExcerpt).
// 1.1.6/1.1.7: the legacy card marker only counts at the start of a
// message entry's text (a tool result merely mentioning it is no
// boundary); keptTokens is recounted over the retained rounds to the
// right of the actual cut; and a long-read cut that fails a later gate
// falls back to an ordinary selection with long reads disabled instead
// of returning nothing (issue #54 contests that fallback upstream; it is
// ported as released).
// 1.1.8: when the newest cloud phase is too small, selection retreats
// before the latest user and tries an older span (plan.ts); Pi marks
// every user entry untrusted, so that fallback never includes a user
// entry (PORTING.md #38, mapping A). 1.1.9: a long-read candidate no
// longer wins unconditionally — the ordinary candidate is computed too
// and the larger token span wins; after a non-pointer pick the start
// grows left again (low-water expansion) until the chunk rail, a
// checkpoint, a genuine user entry, an unbalanced tool pair, or a
// trial card rejection stops it. 1.1.11: an ordinary pick whose card
// is rejected retries once with the long-read candidate forced (#60).
// 1.1.12: that fallback is generalised — both candidates are computed
// once and evaluated in place, winner first, and every rejection exit
// of the first candidate (pointer pairing/permission, span bound,
// expansion exhaustion, failed-result pointer veto, card veto, final
// pairing check) falls through to the other candidate (#60).
// 1.1.18: pointer spans close forward over the rest of their tool pair
// (#91), and evaluation gains a size gate — a card that does not shrink
// its span is stashed as a non-shrinking fallback instead of silently
// dropped. 1.1.19 replaces the candidate list: card-guided
// right-trimming recovers the longest clean suffix when the full
// span's card is vetoed; ordinary selection plans up to 8 windows per
// pass (resolveOrdinaryWindow) and returns the oldest, packed forward;
// the long-read chunk preempts only on greater net savings
// (PORTING.md #54). Upstream's forceLongRead context flag and its
// decision-log diagnostics have no Pi counterpart and stay unported.
// 1.1.20 adds mid-turn selection (PORTING.md #56): at a step boundary
// inside a run, the reservation keeps the newest rounds including
// long reads, the newest round must end exactly at the visible tail,
// and window planning stops after the first window — a pre-step commit
// takes one span only. The mid-turn cost gate lives below
// (midTurnSkipReason); the per-run budget lives in the handler.
// 1.1.23: a mid-turn cut protects the newest successful open todo list
// — the span is shrunk inside its original window to keep the whole
// todo batch (call and results) live, a split cut needs one framed
// card of margin over the rewrite estimate on a warm prompt
// (todo-rewrite-margin), and the system floor is the LAST system
// entry, not the first: dynamic system sections appended mid-turn
// and everything before them stay protected (PORTING.md #62).

import {
  buildCard,
  cutLongReadRound,
  estimateTokens,
  finishedToolRounds,
  isToolFailure,
  keptToolRounds,
  MARK,
  pointerOnlyText,
  pointerSpanAllowed,
  RAIL_TOKENS,
  reservedCutEnd,
  roundHasLongRead,
  selectCutIndexes,
  TRUNK_SCOPE,
  type Card,
  type CardSpan,
  type CutItem,
  type CutItemType,
  type CutPick,
  type Engine,
  type RoundEvent,
} from "./plan.ts";

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(raw || "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

// Upstream 1.0.9 adopted env knobs for chunk and pointer thresholds; Pi
// additionally clamps CHUNK_MIN <= CHUNK_MAX (PORTING.md #18).
export const CHUNK_MAX = parsePositiveInt(process.env.SPINE_CHUNK_MAX, RAIL_TOKENS);
export const CHUNK_MIN = Math.min(parsePositiveInt(process.env.SPINE_CHUNK_MIN, 1000), CHUNK_MAX);
export const POINTER_TOKENS = parsePositiveInt(process.env.SPINE_POINTER_TOKENS, CHUNK_MAX);
export const URGENT_TOKENS = 48000;
export const KEEP_ROUNDS = parsePositiveInt(process.env.SPINE_KEEP_ROUNDS, 3);
export const KEEP_ROUND_TOKENS = parsePositiveInt(process.env.SPINE_KEEP_ROUND_TOKENS, 32000);

export interface CallInfo {
  /** Untruncated input for read reuse classification; not rendered on cards. */
  args?: unknown;
  id: string;
  name: string;
  command: string;
  filePath?: string;
  // Seq of the entry carrying this call (1.1.22: a reused tool-call id
  // must pair a result with its own call, not the first occurrence).
  seq?: number;
  // 1.1.23: the todo list carried by a todo_write call, when the call
  // arguments carry one (object form, or a JSON string the handler
  // already parsed). Only the mid-turn todo protection reads it.
  todos?: unknown;
}

export interface SpanEntry {
  id: string;
  role: string;
  text: string;
  tokens: number;
  toolCalls: string[];
  toolResultFor: string | null;
  isError?: boolean;
  turn?: number | null;
  call?: CallInfo | null;
  // 1.1.23: every tool call carried by this (assistant) entry, in
  // order. Upstream reads the message content directly; Pi projects
  // calls onto the entry so selection can pair todo_write calls with
  // their results on this surface.
  calls?: CallInfo[];
  backgroundStart?: boolean;
  seq: number;
}

export interface Chunk {
  start: number;
  end: number;
  tokens: number;
  after: number;
  keptTokens: number;
  card: Card;
  // Tokens retained before the span; the commit-side guards (upstream's
  // drain minimum-saved rule, the card-usage budget check) key on it.
  prefix: number;
  pointerOnly?: boolean;
  // 1.1.23: this chunk is the shrunken side of a window that covered
  // an open todo list (upstream's TODO_SPLIT mark). The mid-turn cost
  // gate applies the extra warm-prompt margin to such chunks.
  todoSplit?: boolean;
}

// 1.1.6: the legacy marker is only meaningful on a message entry and only
// at the beginning of its text. A tool result or an ordinary sentence
// that merely mentions the marker must not create a permanent cut
// boundary. (Upstream restricts this to user/message events; a Pi card
// keeps the role of the entry it replaced, so any non-toolResult message
// role counts here — PORTING.md #33.)
export function isCardEntry(entry: SpanEntry): boolean {
  if (entry.role === "toolResult") return false;
  const text = entry.text.trimStart();
  return text === MARK || text.startsWith(`${MARK}\n`) || text.startsWith(`${MARK}\r\n`);
}

// Checkpoints stop span expansion and tail walks: our own cards, plus
// Pi's official compaction summaries (upstream isCheckpoint likewise
// covers both the spine kind and the official compact-checkpoint kind).
export function isCheckpointEntry(entry: SpanEntry): boolean {
  return isCardEntry(entry) || entry.role === "compactionSummary";
}

function itemType(entry: SpanEntry): CutItemType {
  if (entry.role === "toolResult") return "tool";
  if (entry.role === "user" || entry.role === "assistant" || entry.role === "system") return entry.role;
  return "other";
}

function toCardSpan(entry: SpanEntry, callSeqOf: Map<string, number>, midTurn = false): CardSpan {
  return {
    role: entry.role,
    text: entry.text,
    isError: entry.isError,
    command: entry.call?.command || "",
    name: entry.call?.name || "",
    toolCallId: entry.toolResultFor || undefined,
    turn: entry.turn ?? null,
    backgroundStart: entry.backgroundStart,
    seq: entry.seq,
    // 1.1.22: the paired call's own seq wins over the id map (which keeps
    // the first occurrence of a reused id).
    callSeq: entry.toolResultFor
      ? (entry.call?.seq ?? callSeqOf.get(entry.toolResultFor))
      : undefined,
    // 1.1.20: the structured file target is only projected for mid-turn
    // cards, and only when the call's own entry is known (upstream gates
    // on callSeqs.has(toolCallId) the same way). 1.1.22: entry.call is the
    // result's own paired call (the handler replaces the index entry on
    // id reuse), so its filePath is never another call's target.
    filePath: midTurn && entry.toolResultFor && (entry.call?.seq !== undefined || callSeqOf.has(entry.toolResultFor))
      ? entry.call?.filePath
      : undefined,
  };
}

export interface SelectOptions {
  engine?: Engine;
  totalTokens?: number;
  drain?: boolean;
  midTurn?: boolean;
  // Session working directory for mid-turn file labels (1.1.22); only
  // forwarded to buildCard on mid-turn passes.
  cwd?: string;
}

// 1.1.20 mid-turn budget constants (upstream index.js). The handler
// owns the per-run budget state; selection and the cost gate are here.
export const MID_TURN_WINDOW = 48;
export const MID_TURN_STEP_GAP = 4;
export const MID_TURN_MIN_GAIN = 8000;
export const MID_TURN_MAX_CUTS = 6;
export const MID_TURN_REWRITE_LIMIT = 96000;
export const MID_TURN_PREFIX_FLOOR = 16000;
export const MID_TURN_REPEAT_GAIN = 20000;

// A single mid-turn cut is charged the full suffix after the retained
// prefix (the same basis as the drain stats). Returns the skip reason,
// or null when the cut may proceed. Hard gain/rewrite limits hold even
// at high pressure; the prefix and repeat guards relax first.
export function midTurnSkipReason(
  chunk: { tokens: number; prefix: number; todoSplit?: boolean },
  total: number,
  framed: number,
  spent: number,
): string | null {
  const saved = chunk.tokens - framed;
  const rewrite = Math.max(0, total - saved - chunk.prefix);
  if (![total, chunk.tokens, chunk.prefix, framed, spent, saved, rewrite].every(Number.isFinite) ||
      framed <= 0 || chunk.prefix < 0 || chunk.prefix + chunk.tokens > total) return "invalid-estimate";
  if (saved < MID_TURN_MIN_GAIN) return "low-gain";
  if (rewrite > saved) return "rewrite-cost";
  if (spent + rewrite > MID_TURN_REWRITE_LIMIT) return "rewrite-budget";
  // Avoid replacing most of a warm prompt to make a marginal cut. As
  // pressure rises, relax the prefix guard first, then the extra gain
  // for repeat cuts.
  if (total < URGENT_TOKENS + MID_TURN_PREFIX_FLOOR &&
      (chunk.prefix < MID_TURN_PREFIX_FLOOR || chunk.prefix * 2 < rewrite * 3)) return "cache-prefix";
  if (spent > 0 && total < URGENT_TOKENS + 2 * MID_TURN_PREFIX_FLOOR &&
      saved < MID_TURN_REPEAT_GAIN) return "repeat-gain";
  // 1.1.23: a plan can divide a profitable window into two marginal
  // pieces. On a warm prompt leave one framed card of headroom over
  // the rewrite estimate. At pressure the ordinary hard budget applies.
  if (chunk.todoSplit && total < URGENT_TOKENS + MID_TURN_PREFIX_FLOOR &&
      saved - rewrite < framed) return "todo-rewrite-margin";
  return null;
}

// 1.1.23 (upstream visibleTodoUpdates): todo_write replaces the entire
// plan and its result only reports counts, so the last successful open
// plan must stay live in its original assistant role. Results are
// matched on this surface in reverse order, never by a session-wide
// (possibly reused) call id: scanning backwards, each result is paired
// with the nearest preceding call of the same id and then discarded.
// A successful update is open when its todos are not an array (shape
// unknown, treated conservatively like upstream) or any item's status
// is not "completed"; a cleared (empty) or fully completed list is
// closed. Tracking stops after the newest update when it is open —
// older updates cannot be exposed by keeping it — otherwise all
// updates are returned, newest first.
export interface TodoUpdate { index: number; open: boolean }
export function visibleTodoUpdates(entries: SpanEntry[]): TodoUpdate[] {
  const updates: TodoUpdate[] = [];
  const results = new Map<string, boolean>();
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry.role === "toolResult" && entry.toolResultFor) {
      results.set(entry.toolResultFor, Boolean(entry.isError));
    }
    if (entry.role !== "assistant") continue;
    let updated = false;
    let open = false;
    for (const call of entry.calls ?? []) {
      if (!call.id) continue;
      const failed = results.get(call.id);
      results.delete(call.id);
      if (call.name !== "todo_write" || failed !== false) continue;
      const todos = call.todos;
      if (!Array.isArray(todos) || todos.some((item) => (item as { status?: unknown } | null)?.status !== "completed")) open = true;
      updated = true;
    }
    if (updated) {
      updates.push({ index: i, open });
      if (updates.length === 1 && open) break;
    }
  }
  return updates;
}

// 1.1.23 (upstream protectedTodoIndex): the index of the todo update a
// span [start, end] must not remove, or -1. The newest update inside
// the span is protected when it is itself open, or when removing it
// (a cleared/completed replacement) would expose an older open list
// that starts before the span.
export function protectedTodoIndex(updates: TodoUpdate[], start: number, end: number): number {
  const latest = updates[0];
  if (!latest || latest.index < start || latest.index > end) return -1;
  if (latest.open || updates.find((update) => update.index < start)?.open) return latest.index;
  return -1;
}

export function selectNewestChunk(entries: SpanEntry[], opts: SelectOptions = {}): Chunk | null {
  if (entries.length === 0) return null;
  const engine: Engine = opts.engine ?? "cloud";
  // 1.1.23: dynamic prompt sections can append system entries in the
  // middle of a turn. Preserve the entire admitted prefix — the floor
  // is just past the LAST system entry, not the first entry.
  let first = 0;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i].role === "system") { first = i + 1; break; }
  }

  // Precompute tool-call / tool-result pairing maps once in O(N).
  const callIndex = new Map<string, number>();
  const resultIndex = new Map<string, number>();
  for (let i = 0; i < entries.length; i += 1) {
    for (const callId of entries[i].toolCalls) {
      if (!callIndex.has(callId)) callIndex.set(callId, i);
    }
    const resultFor = entries[i].toolResultFor;
    if (resultFor) resultIndex.set(resultFor, i);
  }
  const balancedBeforeAt: boolean[] = new Array(entries.length);
  const openCalls = new Set<string>();
  for (let i = 0; i < entries.length; i += 1) {
    const resultFor = entries[i].toolResultFor;
    balancedBeforeAt[i] = openCalls.size === 0 && !resultFor;
    for (const callId of entries[i].toolCalls) {
      const at = resultIndex.get(callId);
      if (at !== undefined && at > i) openCalls.add(callId);
    }
    if (resultFor) openCalls.delete(resultFor);
  }
  const isBalancedAfter = (spanStart: number, endIndex: number): boolean => {
    for (let i = spanStart; i <= endIndex; i += 1) {
      for (const callId of entries[i].toolCalls) {
        const at = resultIndex.get(callId);
        if (at === undefined || at > endIndex) return false;
      }
    }
    return true;
  };

  let end = entries.length - 1;
  // 1.1.0: the newest checkpoint is the floor. No walk below may cross
  // it — a cut ending at or left of it would rewrite the cached prefix.
  let floorCard = -1;
  for (let index = first; index <= end; index += 1) {
    if (isCheckpointEntry(entries[index])) floorCard = index;
  }
  while (end >= first) {
    if (floorCard >= 0 && end <= floorCard) return null;
    const entry = entries[end];
    const shortTail = entry.role === "assistant" || (entry.role === "user" && entry.tokens < 400);
    if (!shortTail) break;
    end -= 1;
  }
  if (floorCard >= 0 && end <= floorCard) return null;
  while (end >= first && !isBalancedAfter(first, end)) end -= 1;

  // Reserve the newest finished tool rounds: the cut ends before them.
  // 1.0.9+: all KEEP_ROUNDS newest non-long-read rounds stay verbatim
  // regardless of their combined token total (KEEP_ROUND_TOKENS is only
  // the drain rail). 1.1.1: a tool result from a `read` call at >= CHUNK_MIN
  // marks its round as a long-read round; keptToolRounds drops those from
  // the reservation and the round is tried as its own cut below.
  const visible: (RoundEvent & { index: number })[] = [];
  for (let index = first; index <= end; index += 1) {
    visible.push({
      index,
      type: entries[index].role === "toolResult" ? "tool" : "other",
      toolCalls: entries[index].toolCalls.length,
      longRead:
        entries[index].role === "toolResult" &&
        entries[index].call?.name === "read" &&
        entries[index].tokens >= CHUNK_MIN,
      checkpoint: isCheckpointEntry(entries[index]),
    });
  }
  const floorVisible = visible.reduce((found, item, index) => (item.checkpoint ? index : found), -1);
  const toolRounds = finishedToolRounds(visible);
  // 1.1.20 mid-turn: a request in the same run has not seen the newest
  // tool results yet, so long reads stay in the protected tail (unlike
  // the turn-end policy), and the newest round must end exactly at the
  // visible tail — a trailing user entry or an unfinished pair waits
  // for the turn-end pass instead.
  const rounds = opts.midTurn === true
    ? toolRounds.filter((round) => round.start > floorVisible).slice(-KEEP_ROUNDS)
    : keptToolRounds(visible, KEEP_ROUNDS, floorVisible);
  if (opts.midTurn === true && (rounds.length === 0 || rounds[rounds.length - 1].end !== visible.length - 1)) {
    return null;
  }
  const newestLong = opts.midTurn === true
    ? null
    : [...toolRounds].reverse().find((round) => roundHasLongRead(visible, round));
  const span = rounds.length ? { start: rounds[0].start, end: rounds[rounds.length - 1].end } : null;
  const cutEnd = span ? reservedCutEnd(visible[span.start].index, first) : null;
  if (span && cutEnd === null) return null;
  if (cutEnd !== null && span) {
    end = cutEnd;
    while (end >= first && entries[end].role === "user" && !(floorCard >= 0 && end - 1 <= floorCard)) end -= 1;
    if (floorCard >= 0 && end <= floorCard) return null;
    if (isCheckpointEntry(entries[end])) return null;
    while (end >= first && !isBalancedAfter(first, end)) {
      if (floorCard >= 0 && end - 1 <= floorCard) return null;
      end -= 1;
    }
    if (floorCard >= 0 && end <= floorCard) return null;
  }
  // Settled upstream on issue #19: when the reservation's cutEnd lands
  // on the floor card, the checks above return null before the long-read
  // span below is tried. That is intentional — never reach across a card
  // for one long read; the kept window slides right next turn and the
  // round becomes a candidate then.
  const longSpan =
    newestLong && visible[newestLong.start].index > floorCard
      ? { start: visible[newestLong.start].index, end: visible[newestLong.end].index }
      : null;
  if (!longSpan && (end < first || isCheckpointEntry(entries[end]))) return null;
  const maxEnd = end;

  const items: CutItem[] = entries.map((entry, index) => ({
    type: itemType(entry),
    tokens: entry.tokens,
    // 1.1.8 classification, Pi mapping (PORTING.md #38): Pi has no
    // validated plugin-notice producer, so every user entry is an
    // untrusted genuine boundary for the cloud fallback. 1.1.13 (#69)
    // does not change this mapping — see PORTING.md #43.
    untrustedNotice: entry.role === "user",
    checkpoint: isCheckpointEntry(entry),
    balancedBefore: balancedBeforeAt[index],
    balancedAfter: isBalancedAfter(first, index),
  }));
  const cutOptions = {
    engine,
    chunkMin: CHUNK_MIN,
    chunkMax: CHUNK_MAX,
    pointerMax: POINTER_TOKENS,
    maxEnd,
    totalTokens: opts.totalTokens,
    drain: opts.drain,
    urgentTokens: URGENT_TOKENS,
  };
  const callSeqOf = new Map<string, number>();
  for (const entry of entries) {
    for (const callId of entry.toolCalls) {
      if (!callSeqOf.has(callId)) callSeqOf.set(callId, entry.seq);
    }
  }
  const spanText = (a: number, b: number) => entries.slice(a, b + 1).map((e) => e.text).join("\n");
  const liveText = (a: number, b: number) =>
    entries.filter((_, i) => i < a || i > b).map((e) => e.text).join("\n");
  const spanObjs = (a: number, b: number) => entries.slice(a, b + 1).map((e) => toCardSpan(e, callSeqOf, opts.midTurn === true));
  const sumTokens = (a: number, b: number) => {
    let total = 0;
    for (let i = a; i <= b; i += 1) total += entries[i].tokens;
    return total;
  };
  const afterOf = (at: number) => {
    let after = 0;
    for (let i = at + 1; i < entries.length; i += 1) after += entries[i].tokens;
    return after;
  };
  // 1.1.7: keptTokens must describe retained rounds to the right of the
  // actual cut. A long-read cut can be newer than the rounds the
  // reservation selected; counting those older rounds made
  // tailBeyondKept negative in the caller and disabled the tail guard.
  const keptTokensAfter = (cutEndIndex: number): number => {
    let total = 0;
    for (const round of rounds) {
      const roundStart = visible[round.start]?.index;
      const roundEnd = visible[round.end]?.index;
      if (roundStart === undefined || roundEnd === undefined || roundStart <= cutEndIndex) continue;
      for (let index = roundStart; index <= roundEnd; index += 1) total += entries[index].tokens;
    }
    return total;
  };

  let longPicked: CutPick | null = null;
  if (longSpan) {
    const candidate = cutLongReadRound(items, longSpan.start, longSpan.end, cutOptions);
    if (candidate && candidate.start >= longSpan.start && candidate.end <= longSpan.end) {
      longPicked = candidate;
    }
  }
  let ordinaryPicked: CutPick | null = null;
  if (maxEnd >= first && !isCheckpointEntry(entries[maxEnd])) {
    ordinaryPicked = selectCutIndexes(items, cutOptions);
  }

  // 1.1.19: candidate evaluation gained a size gate and a recovery
  // path. The framed-card estimate reuses the port's estimator over the
  // card text (upstream measures the whole checkpoint message through
  // its host token meter — PORTING.md #54). A card that does not shrink
  // its span (or, in a drain with a retained prefix, saves under 1%) is
  // rejected as not-smaller, but the evaluated chunk is stashed on the
  // meta object: if nothing else in the pass produces a cut, the
  // stashed chunk is returned and the caller's own card-size gate stops
  // there, mirroring upstream's commit-time refusal.
  const CARD_DRAIN_ALLOWANCE = 2400;
  const prefixOf = (at: number): number => {
    let prefix = 0;
    for (let i = 0; i < at; i += 1) prefix += entries[i].tokens;
    return prefix;
  };
  const estimateFramed = (cardText: string): number => estimateTokens(cardText);
  const cardSavesEnough = (cardText: string, spanTok: number, prefixTok: number, requireSizeCheck = false): boolean => {
    void requireSizeCheck;
    const framed = estimateFramed(cardText);
    if (!Number.isFinite(framed)) return true;
    if (framed >= spanTok) return false;
    if (cutOptions.drain === true && prefixTok > 0) {
      const minSaved = Math.ceil(spanTok * 0.01);
      if (spanTok - framed < minSaved) return false;
    }
    return true;
  };
  const netSavedOf = (spanTok: number, cardText: string): number => {
    const framed = estimateFramed(cardText);
    return Number.isFinite(framed)
      ? Math.max(0, spanTok - framed)
      : Math.max(0, spanTok - CARD_DRAIN_ALLOWANCE);
  };
  const nonUserGainBetween = (spanStart: number, spanEnd: number): number => {
    let gain = 0;
    for (let index = spanStart; index <= spanEnd; index += 1) {
      const item = items[index];
      if (item && item.type !== "user" && item.type !== "system") gain += item.tokens || 0;
    }
    return gain;
  };
  const buildEvaluatedChunk = (spanStart: number, spanEnd: number, card: Card, isPointerOnly: boolean): Chunk => ({
    start: spanStart,
    end: spanEnd,
    tokens: sumTokens(spanStart, spanEnd),
    after: afterOf(spanEnd),
    keptTokens: keptTokensAfter(spanEnd),
    card,
    prefix: prefixOf(spanStart),
    pointerOnly: isPointerOnly ? true : undefined,
  });

  interface EvalMeta {
    nextSearchEnd?: number;
    trimmed?: boolean;
    nonShrinkingChunk?: Chunk | null;
  }
  interface EvalOptions {
    requireSizeCheck?: boolean;
    meta?: EvalMeta | null;
    // 1.1.23: a caller-chosen left floor (the todo shrink passes the
    // side's own start, mirroring upstream evaluateCandidate's
    // minStart); expansion and right-trimming may not cross it.
    minStart?: number;
  }

  const evaluate = (picked: CutPick, usedLongCut: boolean, evalOpts: EvalOptions = {}): Chunk | null => {
    const { requireSizeCheck = false, meta = null, minStart: evalMinStart } = evalOpts;
    if (picked.start < first) return null;
    if (meta) meta.nextSearchEnd = picked.start - 1;
    if (picked.pointerOnly) {
      const resultAt = picked.end;
      const callId = entries[resultAt].toolResultFor;
      if (!callId) return null;
      const pairStart = callIndex.get(callId);
      if (pairStart === undefined || pairStart > resultAt) return null;
      // 1.1.23: a pointer pair may not start behind the system floor.
      if (pairStart < first) return null;
      if (meta) meta.nextSearchEnd = pairStart - 1;
      // 1.1.18 (#91): the pointer span closes forward over the rest of
      // its tool pair (parallel calls share one assistant entry, so the
      // oversized result's pair may end past picked.end), bounded by
      // the long-read span or the reserved end.
      let pairEnd = resultAt;
      const baseMaxEnd = usedLongCut && longSpan ? longSpan.end : maxEnd;
      const maxPairEnd = Math.min(baseMaxEnd, items.length - 1);
      while (pairEnd < maxPairEnd && items[pairEnd].balancedAfter === false) {
        pairEnd += 1;
      }
      if (items[pairEnd].balancedAfter === false) return null;
      if (usedLongCut && longSpan && (pairStart < longSpan.start || pairEnd > longSpan.end)) return null;
      if (!pointerSpanAllowed(items, pairStart, pairEnd, engine)) return null;
      if (!balancedBeforeAt[pairStart]) return null;
      if (meta) meta.nextSearchEnd = pairStart - 1;
      // 1.1.5 (#33): any identified failed tool result inside the pointer
      // span vetoes pointer-only; its diagnostics must go through buildCard.
      for (let i = pairStart; i <= pairEnd; i += 1) {
        if (entries[i].role === "toolResult" && isToolFailure(entries[i].text, entries[i].isError)) return null;
      }
      const text = `${MARK}\n${pointerOnlyText(spanObjs(pairStart, pairEnd))}`;
      const card: Card = {
        ok: true,
        failureDiagnosticsComplete: true,
        scope: TRUNK_SCOPE,
        hardLines: [],
        hardFacts: [],
        missingFacts: [],
        hardCount: 0,
        omittedHard: 0,
        deferred: 0,
        missing: [],
        omittedOrdinaryToolLines: 0,
        uncovered: "",
        keptChars: text.length,
        needsBackup: false,
        text,
      };
      const tokens = sumTokens(pairStart, pairEnd);
      const prefix = prefixOf(pairStart);
      if (!cardSavesEnough(card.text, tokens, prefix, requireSizeCheck)) {
        if (meta && !requireSizeCheck) {
          meta.nonShrinkingChunk = buildEvaluatedChunk(pairStart, pairEnd, card, true);
        }
        return null;
      }
      return buildEvaluatedChunk(pairStart, pairEnd, card, true);
    }

    if (usedLongCut && longSpan && (picked.start < longSpan.start || picked.end > longSpan.end)) return null;
    const candidateEnd = picked.end;
    if (items[candidateEnd].balancedAfter === false) return null;

    // 1.1.9 low-water expansion (restores the 1.0.6 rule), reshaped by
    // 1.1.19: the left bound is now the newest checkpoint in the item
    // list or the long-read span's start, and the card built during
    // expansion is reused when the final start is the furthest one
    // reached (furthestExpanded guard).
    const boundaryFloor = items.reduce((found, item, index) => (item.checkpoint ? index : found), -1);
    const minAllowedStart = Math.max(first, boundaryFloor + 1, usedLongCut && longSpan ? longSpan.start : first, evalMinStart ?? first);
    const buildCardFor = (spanStart: number): Card =>
      buildCard(spanText(spanStart, candidateEnd), liveText(spanStart, candidateEnd), spanObjs(spanStart, candidateEnd), { midTurn: opts.midTurn === true, cwd: opts.midTurn === true ? opts.cwd : undefined });
    let start = picked.start;
    let card = buildCardFor(start);
    if (card.ok === true) {
      let expandedStart = start;
      let expandedCard = card;
      let expandedTokens = sumTokens(expandedStart, candidateEnd);
      while (expandedStart > minAllowedStart) {
        const previous = expandedStart - 1;
        if (isCheckpointEntry(entries[previous])) break;
        if (entries[previous].role === "user") break;
        if (entries[previous].role === "system") break;
        const nextTokens = expandedTokens + entries[previous].tokens;
        if (nextTokens > CHUNK_MAX) break;
        const trialCard = buildCardFor(previous);
        if (trialCard.ok !== true) break;
        expandedStart = previous;
        expandedTokens = nextTokens;
        expandedCard = trialCard;
      }
      const furthestExpanded = expandedStart;
      while (expandedStart <= candidateEnd && !balancedBeforeAt[expandedStart]) {
        expandedTokens -= entries[expandedStart].tokens;
        expandedStart += 1;
      }
      if (expandedStart > candidateEnd) return null;
      if (expandedStart !== start) {
        card = expandedStart === furthestExpanded ? expandedCard : buildCardFor(expandedStart);
        start = expandedStart;
      }
      if (card.ok !== true) return null;
      if (meta) meta.nextSearchEnd = start - 1;
      const tokens = sumTokens(start, candidateEnd);
      const prefix = prefixOf(start);
      if (!cardSavesEnough(card.text, tokens, prefix, requireSizeCheck)) {
        if (meta && !requireSizeCheck) {
          meta.nonShrinkingChunk = buildEvaluatedChunk(start, candidateEnd, card, false);
        }
        return null;
      }
      return buildEvaluatedChunk(start, candidateEnd, card, false);
    }

    // 1.1.19 card-guided right-trimming: the full span's card is vetoed
    // (an older failed diagnostic or unresolved decision inside it),
    // so binary-search the balanced start boundaries for the widest
    // start whose card passes, then walk down for the longest suffix
    // that still clears chunkMin, chunkMax and the size gate — the
    // older blocker stays verbatim instead of vetoing the whole cut.
    const lowerLimit = Math.max(picked.start, minAllowedStart - 1);
    const allStarts: number[] = [];
    for (let idx = candidateEnd; idx > lowerLimit; idx -= 1) {
      if (!balancedBeforeAt[idx]) continue;
      if (!pointerSpanAllowed(items, idx, candidateEnd, engine)) continue;
      allStarts.push(idx);
    }
    if (!allStarts.length) {
      if (meta) meta.nextSearchEnd = picked.start - 1;
      return null;
    }
    const cardCache = new Map<number, Card>();
    const cardAt = (idx: number): Card => {
      let cached = cardCache.get(idx);
      if (!cached) {
        cached = buildCardFor(idx);
        cardCache.set(idx, cached);
      }
      return cached;
    };
    if (cardAt(allStarts[0]).ok !== true) {
      if (meta) meta.nextSearchEnd = allStarts[0] - 1;
      return null;
    }
    let lo = 0;
    let hi = allStarts.length;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (cardAt(allStarts[mid]).ok === true) lo = mid;
      else hi = mid;
    }
    const widestOkStart = allStarts[lo];
    let sawNonShrinkingTrim = false;
    for (let cursor = lo; cursor >= 0; cursor -= 1) {
      const idx = allStarts[cursor];
      if (entries[idx].role === "user") continue;
      const trimmedGain = nonUserGainBetween(idx, candidateEnd);
      if (trimmedGain < CHUNK_MIN) break;
      const trimmedTokens = sumTokens(idx, candidateEnd);
      if (trimmedTokens > CHUNK_MAX) continue;
      const trimmedCard = cardAt(idx);
      if (trimmedCard.ok !== true) continue;
      const trimmedPrefix = prefixOf(idx);
      if (!cardSavesEnough(trimmedCard.text, trimmedTokens, trimmedPrefix, true)) {
        sawNonShrinkingTrim = true;
        continue;
      }
      if (meta) {
        meta.trimmed = true;
        meta.nextSearchEnd = idx - 1;
      }
      return buildEvaluatedChunk(idx, candidateEnd, trimmedCard, false);
    }
    void sawNonShrinkingTrim;
    if (meta) meta.nextSearchEnd = widestOkStart - 1;
    return null;
  };

  // 1.1.19 multi-window ordinary drain: one selection pass now plans
  // up to 8 ordinary windows leftward from the reserved end (48 steps),
  // accumulating each window's net saving, so the pass can tell whether
  // the planned cuts actually reach the keep rail. Only the oldest
  // planned window is returned (packed forward over its neighbours
  // when that saves at least as much); the caller's next pass re-plans
  // from the new state. After the first window lands, later windows in
  // the same pass stay inside the active user phase — the search floor
  // locks to just after the newest user entry before that window.
  interface WindowEntry {
    chunk: Chunk;
    startIndex: number;
    endIndex: number;
    saved: number;
  }
  const draining = cutOptions.drain === true ||
    (typeof cutOptions.totalTokens === "number" && cutOptions.totalTokens >= URGENT_TOKENS);
  const trimOldestWindowToDeficit = (entry: WindowEntry, deficitSaved: number): WindowEntry => {
    if (!entry || entry.chunk.pointerOnly || deficitSaved <= 0) return entry;
    const currentSaved = netSavedOf(entry.chunk.tokens, entry.chunk.card.text);
    if (deficitSaved >= currentSaved) return entry;
    const wStart = entry.startIndex;
    const wEnd = entry.endIndex;
    let runningTokens = 0;
    let runningGain = 0;
    for (let idx = wEnd; idx > wStart; idx -= 1) {
      runningTokens += items[idx].tokens || 0;
      if (items[idx].type !== "user" && items[idx].type !== "system") runningGain += items[idx].tokens || 0;
      if (runningTokens < deficitSaved || runningGain < CHUNK_MIN) continue;
      if (entries[idx].role === "user") continue;
      if (!balancedBeforeAt[idx]) continue;
      if (!pointerSpanAllowed(items, idx, wEnd, engine)) continue;
      const trimmedCard = buildCard(spanText(idx, wEnd), liveText(idx, wEnd), spanObjs(idx, wEnd), { midTurn: opts.midTurn === true, cwd: opts.midTurn === true ? opts.cwd : undefined });
      if (trimmedCard.ok !== true) continue;
      const prefix = prefixOf(idx);
      if (!cardSavesEnough(trimmedCard.text, runningTokens, prefix, true)) continue;
      const trimmedSaved = netSavedOf(runningTokens, trimmedCard.text);
      if (trimmedSaved < deficitSaved) continue;
      return {
        chunk: buildEvaluatedChunk(idx, wEnd, trimmedCard, false),
        startIndex: idx,
        endIndex: wEnd,
        saved: trimmedSaved,
      };
    }
    return entry;
  };
  const packOldestWindowForward = (entry: WindowEntry, maxPackEnd: number): WindowEntry => {
    if (!entry || entry.chunk.pointerOnly) return entry;
    const wStart = entry.startIndex;
    let bestEnd = entry.endIndex;
    let bestCard = entry.chunk.card;
    let bestSaved = entry.saved;
    let runningTokens = entry.chunk.tokens;
    for (let idx = bestEnd + 1; idx <= maxPackEnd; idx += 1) {
      if (isCheckpointEntry(entries[idx])) break;
      if (entries[idx].role === "user") break;
      runningTokens += items[idx].tokens || 0;
      if (runningTokens > CHUNK_MAX) break;
      if (items[idx].balancedAfter === false) continue;
      if (!pointerSpanAllowed(items, wStart, idx, engine)) break;
      const packedCard = buildCard(spanText(wStart, idx), liveText(wStart, idx), spanObjs(wStart, idx), { midTurn: opts.midTurn === true, cwd: opts.midTurn === true ? opts.cwd : undefined });
      if (packedCard.ok !== true) break;
      if (!cardSavesEnough(packedCard.text, runningTokens, entry.chunk.prefix, true)) continue;
      const packedSaved = netSavedOf(runningTokens, packedCard.text);
      if (packedSaved < bestSaved) continue;
      bestEnd = idx;
      bestCard = packedCard;
      bestSaved = packedSaved;
    }
    if (bestEnd === entry.endIndex) return entry;
    const packedChunk = buildEvaluatedChunk(wStart, bestEnd, bestCard, false);
    return {
      chunk: packedChunk,
      startIndex: wStart,
      endIndex: bestEnd,
      saved: netSavedOf(packedChunk.tokens, packedChunk.card.text),
    };
  };
  let untrimmedNonShrinkingFallback: Chunk | null = null;
  const resolveOrdinaryWindow = (): WindowEntry | null => {
    if (maxEnd < first || isCheckpointEntry(entries[maxEnd])) return null;
    const planned: WindowEntry[] = [];
    let accumulatedSaved = 0;
    let searchEnd = maxEnd;
    let minSearchStart = Math.max(first, floorCard + 1);
    const MAX_ORDINARY_WINDOWS = 8;
    const MAX_ORDINARY_STEPS = 48;
    for (let step = 0;
         step < MAX_ORDINARY_STEPS && planned.length < MAX_ORDINARY_WINDOWS && searchEnd >= minSearchStart;
         step += 1) {
      const picked = step === 0 && searchEnd === maxEnd && (!ordinaryPicked || ordinaryPicked.start >= minSearchStart)
        ? ordinaryPicked
        : selectCutIndexes(items, { ...cutOptions, minStart: minSearchStart, maxEnd: searchEnd });
      if (!picked) break;
      const meta: EvalMeta = { nextSearchEnd: picked.start - 1, trimmed: false, nonShrinkingChunk: null };
      const chunk = evaluate(picked, false, { requireSizeCheck: step > 0, meta });
      if (!chunk && step === 0 && !meta.trimmed && meta.nonShrinkingChunk && !untrimmedNonShrinkingFallback) {
        untrimmedNonShrinkingFallback = meta.nonShrinkingChunk;
      }
      if (chunk) {
        const startIndex = chunk.start;
        if (planned.length > 0 && startIndex < minSearchStart) break;
        const endIndex = chunk.end;
        const saved = netSavedOf(chunk.tokens, chunk.card.text);
        const entry: WindowEntry = { chunk, startIndex, endIndex, saved };
        const prevAccumulatedSaved = accumulatedSaved;
        planned.push(entry);
        accumulatedSaved += saved;
        if (planned.length === 1) {
          // Once the active user phase yields a valid cut, multi-window
          // drain stays inside that user phase instead of crossing
          // backward into an earlier user turn's cached prefix.
          let phaseUserFloor = -1;
          for (let idx = startIndex - 1; idx >= 0; idx -= 1) {
            if (entries[idx].role === "user") {
              phaseUserFloor = idx;
              break;
            }
          }
          minSearchStart = Math.max(minSearchStart, phaseUserFloor + 1);
        }
        // 1.1.20: a mid-turn commit takes one span only. Planning a
        // multi-cut drain here would pick an older span and invalidate
        // the newer cached suffix.
        const needsMoreDrain = opts.midTurn !== true && draining &&
          typeof cutOptions.totalTokens === "number" &&
          cutOptions.totalTokens - accumulatedSaved > KEEP_ROUND_TOKENS;
        if (!needsMoreDrain) {
          if (planned.length > 1 && draining && typeof cutOptions.totalTokens === "number") {
            const deficitSaved = cutOptions.totalTokens - KEEP_ROUND_TOKENS - prevAccumulatedSaved;
            planned[planned.length - 1] = trimOldestWindowToDeficit(entry, deficitSaved);
          }
          break;
        }
      }
      const nextEnd = Number.isInteger(meta.nextSearchEnd) ? Math.min(meta.nextSearchEnd as number, picked.end - 1) : picked.start - 1;
      if (nextEnd >= searchEnd || nextEnd < minSearchStart) break;
      searchEnd = nextEnd;
    }
    if (!planned.length) return null;
    const oldest = planned[planned.length - 1];
    return planned.length > 1 ? packOldestWindowForward(oldest, planned[0].endIndex) : oldest;
  };

  // 1.1.19 selection order (replacing the 1.1.9/1.1.12 candidate
  // list): the ordinary window is planned first; a long-read chunk
  // preempts it only when it saves more and either ends no later than
  // the ordinary window or finishes the drain by itself. If neither
  // produces a cut, a stashed non-shrinking chunk is returned as the
  // last resort and the caller's size gate refuses it there.
  const ordinaryEntry = resolveOrdinaryWindow();
  const longMeta: EvalMeta = { nonShrinkingChunk: null };
  const longChunk = longPicked
    ? evaluate(longPicked, true, { meta: longMeta })
    : null;
  let selected: Chunk | null = null;
  if (ordinaryEntry && longChunk) {
    const longSaved = netSavedOf(longChunk.tokens, longChunk.card.text);
    const longFinishesDrain = !(draining &&
      typeof cutOptions.totalTokens === "number" &&
      cutOptions.totalTokens - longSaved > KEEP_ROUND_TOKENS);
    selected = longSaved > ordinaryEntry.saved &&
        (longChunk.end <= ordinaryEntry.endIndex || longFinishesDrain)
      ? longChunk
      : ordinaryEntry.chunk;
  } else if (ordinaryEntry) {
    selected = ordinaryEntry.chunk;
  } else if (longChunk) {
    selected = longChunk;
  } else {
    selected = untrimmedNonShrinkingFallback || longMeta.nonShrinkingChunk;
  }
  if (!selected) return null;
  // 1.1.23 mid-turn todo protection (upstream selectOrdinary's wrapper
  // over pickOrdinary): turn-end selection is unchanged. A mid-turn
  // span covering a protected todo update is shrunk inside its own
  // original window — re-running the picker with an earlier end could
  // move the cut into a previously cached prefix. The whole tool batch
  // carrying the todo call stays together; the more recent (cheaper)
  // suffix side is tried first, then the older side. Each side must
  // clear chunkMin, be pointer-allowed, evaluate with its own start
  // as the left floor and the size check on, and save at least
  // MID_TURN_MIN_GAIN; the surviving side is marked todoSplit so the
  // cost gate applies the warm-prompt margin. No side works, a
  // pointer chunk, or a todo outside any finished round: no cut.
  if (opts.midTurn !== true) return selected;
  const todoUpdates = visibleTodoUpdates(entries);
  if (todoUpdates.length === 0) return selected;
  const todoIndex = protectedTodoIndex(todoUpdates, selected.start, selected.end);
  if (todoIndex < 0) return selected;
  if (selected.pointerOnly) return null;
  const group = toolRounds.find((round) => {
    const groupStart = visible[round.start]?.index;
    const groupEnd = visible[round.end]?.index;
    return groupStart !== undefined && groupEnd !== undefined && groupStart <= todoIndex && todoIndex <= groupEnd;
  });
  if (!group) return null;
  const groupStart = visible[group.start].index;
  const groupEnd = visible[group.end].index;
  const sides: [number, number][] = [
    [groupEnd + 1, selected.end],
    [selected.start, groupStart - 1],
  ];
  for (const [sideStart, sideEnd] of sides) {
    if (sideStart > sideEnd || nonUserGainBetween(sideStart, sideEnd) < CHUNK_MIN ||
        !pointerSpanAllowed(items, sideStart, sideEnd, engine)) continue;
    const part = evaluate(
      { start: sideStart, end: sideEnd, tokens: sumTokens(sideStart, sideEnd), gain: nonUserGainBetween(sideStart, sideEnd) },
      false,
      { requireSizeCheck: true, minStart: sideStart },
    );
    if (!part || part.start < sideStart || part.end > sideEnd) continue;
    if (protectedTodoIndex(todoUpdates, part.start, part.end) >= 0) continue;
    if (netSavedOf(part.tokens, part.card.text) < MID_TURN_MIN_GAIN) continue;
    return { ...part, todoSplit: true };
  }
  return null;
}
