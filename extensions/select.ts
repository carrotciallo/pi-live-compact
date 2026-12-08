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

import {
  buildCard,
  cutLongReadRound,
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
  id: string;
  name: string;
  command: string;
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
  pointerOnly?: boolean;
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

function toCardSpan(entry: SpanEntry, callSeqOf: Map<string, number>): CardSpan {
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
    callSeq: entry.toolResultFor ? callSeqOf.get(entry.toolResultFor) : undefined,
  };
}

export interface SelectOptions {
  engine?: Engine;
  totalTokens?: number;
  drain?: boolean;
}

export function selectNewestChunk(entries: SpanEntry[], opts: SelectOptions = {}): Chunk | null {
  if (entries.length === 0) return null;
  const engine: Engine = opts.engine ?? "cloud";
  const first = entries[0].role === "system" ? 1 : 0;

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
  const rounds = keptToolRounds(visible, KEEP_ROUNDS, floorVisible);
  const newestLong = [...finishedToolRounds(visible)].reverse().find((round) => roundHasLongRead(visible, round));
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
  const spanObjs = (a: number, b: number) => entries.slice(a, b + 1).map((e) => toCardSpan(e, callSeqOf));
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

  // 1.1.12 (#60): both candidates are computed once and evaluated in
  // place, winner first (the 1.1.9 competition). Every rejection exit
  // of a candidate falls through to the other candidate instead of
  // abandoning the pass. This subsumes the 1.1.7 retry (a failed
  // long-read cut rescanned with long reads disabled) and the 1.1.11
  // retry (a card-rejected ordinary pick forcing the long-read
  // candidate): the other candidate is the same pick either way, now
  // reached from every exit without rescanning.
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
  const candidates: { pick: CutPick; usedLongCut: boolean }[] = [];
  const addCandidate = (pick: CutPick | null, usedLongCut: boolean) => {
    if (pick && !candidates.some((item) => item.pick === pick)) candidates.push({ pick, usedLongCut });
  };
  if (longPicked && ordinaryPicked) {
    if ((ordinaryPicked.tokens || 0) >= (longPicked.tokens || 0)) {
      addCandidate(ordinaryPicked, false);
      addCandidate(longPicked, true);
    } else {
      addCandidate(longPicked, true);
      addCandidate(ordinaryPicked, false);
    }
  } else {
    addCandidate(ordinaryPicked, false);
    addCandidate(longPicked, true);
  }

  const evaluate = (picked: CutPick, usedLongCut: boolean): Chunk | null => {
    if (picked.pointerOnly) {
      const resultAt = picked.end;
      const callId = entries[resultAt].toolResultFor;
      if (!callId) return null;
      const pairStart = callIndex.get(callId);
      if (pairStart === undefined || pairStart > resultAt) return null;
      if (usedLongCut && longSpan && pairStart < longSpan.start) return null;
      if (!pointerSpanAllowed(items, pairStart, resultAt, engine)) return null;
      if (!balancedBeforeAt[pairStart]) return null;
      if (!isBalancedAfter(pairStart, resultAt)) return null;
      // 1.1.5 (#33): any identified failed tool result inside the pointer
      // span vetoes pointer-only; its diagnostics must go through buildCard.
      for (let i = pairStart; i <= resultAt; i += 1) {
        if (entries[i].role === "toolResult" && isToolFailure(entries[i].text, entries[i].isError)) return null;
      }
      const text = `${MARK}\n${pointerOnlyText(spanObjs(pairStart, resultAt))}`;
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
      return {
        start: pairStart,
        end: resultAt,
        tokens: sumTokens(pairStart, resultAt),
        after: afterOf(resultAt),
        keptTokens: keptTokensAfter(resultAt),
        card,
        pointerOnly: true,
      };
    }

    if (usedLongCut && longSpan && (picked.start < longSpan.start || picked.end > longSpan.end)) return null;

    let start = picked.start;
    const finalEnd = picked.end;
    if (isCheckpointEntry(entries[start])) return null;
    // 1.1.9 low-water expansion (restores the 1.0.6 rule): grow the
    // start left until the chunk rail, a checkpoint, a genuine user
    // entry, the long-read span's own start, or a trial card rejection
    // stops it; then shift right until the tool pairing balances.
    let expandedTokens = sumTokens(start, finalEnd);
    while (start > first) {
      const previous = start - 1;
      if (isCheckpointEntry(entries[previous])) break;
      if (entries[previous].role === "user") break;
      if (usedLongCut && longSpan && previous < longSpan.start) break;
      const nextTokens = expandedTokens + entries[previous].tokens;
      if (nextTokens > CHUNK_MAX) break;
      const trial = buildCard(spanText(previous, finalEnd), liveText(previous, finalEnd), spanObjs(previous, finalEnd));
      if (!trial.ok) break;
      start = previous;
      expandedTokens = nextTokens;
    }
    while (start <= finalEnd && !balancedBeforeAt[start]) {
      expandedTokens -= entries[start].tokens;
      start += 1;
    }
    if (start > finalEnd) return null;
    if (isCheckpointEntry(entries[start])) return null;
    const card = buildCard(spanText(start, finalEnd), liveText(start, finalEnd), spanObjs(start, finalEnd));
    if (!card.ok) return null;
    if (!isBalancedAfter(start, finalEnd)) return null;
    return {
      start,
      end: finalEnd,
      tokens: sumTokens(start, finalEnd),
      after: afterOf(finalEnd),
      keptTokens: keptTokensAfter(finalEnd),
      card,
    };
  };
  for (const { pick, usedLongCut } of candidates) {
    const chunk = evaluate(pick, usedLongCut);
    if (chunk) return chunk;
  }
  return null;
}
