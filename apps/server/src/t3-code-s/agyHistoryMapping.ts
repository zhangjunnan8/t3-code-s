/**
 * T3 Code S: bidirectional Antigravity (`agy`) history alignment and event projection.
 * Inserts missing head/middle/tail turns, strips T3 envelopes, and stops on forks or ambiguity.
 */
import {
  EventId,
  MessageId,
  NodeId,
  type ProviderTurnId,
  RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  stripT3PromptInstructions,
  t3RuntimeSuffixStart,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import * as DateTime from "effect/DateTime";

const DRIVER = ProviderDriverKind.make("antigravity");
const EVENT_PREFIX = "t3s-agy-sync";

const EXTERNAL_CONTEXT_BLOCK =
  /^<external_[a-zA-Z0-9_-]+(?:\s+updated_at="[^"]*")?>[\s\S]*<\/external_[a-zA-Z0-9_-]+>$/;

export interface AgyHistoryToolItem {
  readonly id: string;
  readonly title: string;
  readonly toolKind: string | undefined;
  readonly status: "completed" | "failed";
  readonly detail: string | undefined;
}

export type AgyHistoryAgentStep =
  | { readonly kind: "reasoning"; readonly id: string; readonly text: string }
  | { readonly kind: "tool_call"; readonly tool: AgyHistoryToolItem }
  | { readonly kind: "assistant"; readonly id: string; readonly text: string };

export interface AgyNativeTurn {
  readonly index: number;
  readonly anchorId: string;
  readonly ordinalAnchorId: string;
  readonly cleanUserText: string;
  readonly displayUserText: string;
  readonly attachmentLabels: ReadonlyArray<string>;
  readonly steps: ReadonlyArray<AgyHistoryAgentStep>;
  readonly lastAssistantText: string;
}

export interface AgyHistoryThread {
  readonly sessionId: string;
  readonly turns: ReadonlyArray<AgyNativeTurn>;
  readonly stepCountMismatch: boolean;
}

export interface ExistingT3Turn {
  readonly run: OrchestrationV2Run;
  readonly rootNode: OrchestrationV2ExecutionNode | undefined;
  readonly providerTurn: OrchestrationV2ProviderTurn | undefined;
  readonly nativeTurnId: string | undefined;
  readonly userText: string;
  readonly lastAssistantText: string;
  readonly startedAtMs: number;
  readonly completedAtMs: number;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const LEADING_T3_BLOCK =
  /^(?:<t3_code(?:_orchestration)?_instructions>[\s\S]*?<\/t3_code(?:_orchestration)?_instructions>|<external_[a-zA-Z0-9_-]+(?:\s+updated_at="[^"]*")?>[\s\S]*?<\/external_[a-zA-Z0-9_-]+>)\s*/;
const OUTER_USER_REQUEST = /^<user_request>(?:\r?\n([\s\S]*?)\r?\n|([\s\S]*?))<\/user_request>\s*$/;

/**
 * Unwraps `<t3_code_instructions>` / `<t3_code_orchestration_instructions>` envelopes, strips
 * trailing `<runtime_info>` blocks via exact boundary check, and drops standalone `<external_*>`
 * app-context blocks while leaving user-quoted `<runtime_info>` snippets intact.
 */
export function cleanAgyUserPromptText(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "";
  if (EXTERNAL_CONTEXT_BLOCK.test(trimmed)) return "";
  if (t3RuntimeSuffixStart(trimmed) === 0) return "";

  let unwrapped = raw;
  const suffixStart = t3RuntimeSuffixStart(unwrapped);
  if (suffixStart !== -1) {
    unwrapped = unwrapped.slice(0, suffixStart);
  }
  unwrapped = stripT3PromptInstructions(unwrapped);

  let strippedLeading = unwrapped.trimStart();
  while (LEADING_T3_BLOCK.test(strippedLeading)) {
    strippedLeading = strippedLeading.replace(LEADING_T3_BLOCK, "");
  }
  const outerRequest = OUTER_USER_REQUEST.exec(strippedLeading);
  if (outerRequest !== null) {
    unwrapped = outerRequest[1] ?? outerRequest[2] ?? "";
  } else if (strippedLeading !== unwrapped.trimStart()) {
    unwrapped = strippedLeading;
  }

  const afterUnwrapSuffix = t3RuntimeSuffixStart(unwrapped);
  if (afterUnwrapSuffix !== -1) {
    unwrapped = unwrapped.slice(0, afterUnwrapSuffix);
  }

  const finalTrimmed = unwrapped.trim();
  if (EXTERNAL_CONTEXT_BLOCK.test(finalTrimmed)) return "";
  if (t3RuntimeSuffixStart(finalTrimmed) === 0) return "";
  return unwrapped.replace(/^\r?\n|\r?\n$/g, "");
}

function normalizeCompareText(value: string): string {
  return cleanAgyUserPromptText(value).replace(/\r\n/g, "\n").trim();
}

export function makeAgyTurnAnchor(sessionId: string, stepIdx: number): string {
  return `agy-turn:${sessionId}:step:${stepIdx}`;
}

export function makeAgyOrdinalAnchor(sessionId: string, turnOrdinal: number): string {
  return `agy-turn:${sessionId}:ord:${turnOrdinal}`;
}

/**
 * Reconstructs ordered native turns from an ACP `readThreadSnapshot` result and optional SQLite
 * `userStepIndices` (`SELECT idx FROM steps WHERE step_type = 14 ORDER BY idx ASC`).
 */
export function parseAgyHistoryThread(input: {
  readonly sessionId: string;
  readonly snapshot: {
    readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
    readonly reasoningMessageIds?: ReadonlyArray<OrchestrationV2ConversationMessage["id"]>;
    readonly providerPayload?: unknown;
  };
  readonly userStepIndices?: ReadonlyArray<number> | undefined;
}): AgyHistoryThread {
  const { sessionId, snapshot } = input;
  const payload = isRecord(snapshot.providerPayload) ? snapshot.providerPayload : undefined;
  const rawTimeline = Array.isArray(payload?.loadedTimeline) ? payload.loadedTimeline : undefined;

  type RawEntry =
    | {
        readonly kind: "user";
        readonly id: string;
        readonly cleanText: string;
        readonly attachmentLabels: ReadonlyArray<string>;
      }
    | AgyHistoryAgentStep;

  const entries: Array<RawEntry> = [];

  if (rawTimeline !== undefined) {
    for (const item of rawTimeline) {
      if (!isRecord(item)) continue;
      if (item.kind === "tool_call" && typeof item.toolCallId === "string") {
        entries.push({
          kind: "tool_call",
          tool: {
            id: item.toolCallId,
            title: typeof item.title === "string" ? item.title : item.toolCallId,
            toolKind: typeof item.toolKind === "string" ? item.toolKind : undefined,
            status: item.status === "failed" ? "failed" : "completed",
            detail: typeof item.detail === "string" ? item.detail : undefined,
          },
        });
        continue;
      }
      if (item.kind === "message" && typeof item.role === "string") {
        const id = typeof item.id === "string" ? item.id : `item-${entries.length}`;
        if (item.role === "user") {
          const rawClean =
            typeof item.cleanUserText === "string"
              ? item.cleanUserText
              : typeof item.text === "string"
                ? item.text
                : "";
          const cleanText = cleanAgyUserPromptText(rawClean);
          const attachmentLabels = Array.isArray(item.attachmentLabels)
            ? item.attachmentLabels.filter((label): label is string => typeof label === "string")
            : [];
          if (cleanText.trim().length === 0 && attachmentLabels.length === 0) continue;
          entries.push({ kind: "user", id, cleanText, attachmentLabels });
        } else if (item.role === "thought") {
          const text = typeof item.text === "string" ? item.text.trim() : "";
          if (text.length > 0) entries.push({ kind: "reasoning", id, text });
        } else if (item.role === "assistant") {
          const text = typeof item.text === "string" ? item.text.trim() : "";
          if (text.length > 0) entries.push({ kind: "assistant", id, text });
        }
      }
    }
  } else {
    const reasoningSet = new Set((snapshot.reasoningMessageIds ?? []).map(String));
    for (const msg of snapshot.messages) {
      const id = String(msg.id);
      if (msg.role === "user") {
        const cleanText = cleanAgyUserPromptText(msg.text);
        if (cleanText.trim().length === 0 && msg.attachments.length === 0) continue;
        entries.push({ kind: "user", id, cleanText, attachmentLabels: [] });
      } else if (reasoningSet.has(id)) {
        if (msg.text.trim().length > 0) {
          entries.push({ kind: "reasoning", id, text: msg.text.trim() });
        }
      } else if (msg.text.trim().length > 0) {
        entries.push({ kind: "assistant", id, text: msg.text.trim() });
      }
    }
  }

  const rawTurns: Array<{
    cleanUserText: string;
    attachmentLabels: ReadonlyArray<string>;
    steps: Array<AgyHistoryAgentStep>;
  }> = [];

  for (const entry of entries) {
    if (entry.kind === "user") {
      rawTurns.push({
        cleanUserText: entry.cleanText,
        attachmentLabels: entry.attachmentLabels,
        steps: [],
      });
      continue;
    }
    const active = rawTurns.at(-1);
    if (active !== undefined) {
      active.steps.push(entry);
    }
  }

  const stepIndices = input.userStepIndices;
  const hasExactStepMapping = stepIndices !== undefined && stepIndices.length === rawTurns.length;
  const stepCountMismatch =
    stepIndices !== undefined && stepIndices.length > 0 && stepIndices.length !== rawTurns.length;

  const turns: Array<AgyNativeTurn> = rawTurns.map((raw, index) => {
    const ordinalAnchorId = makeAgyOrdinalAnchor(sessionId, index);
    const anchorId = hasExactStepMapping
      ? makeAgyTurnAnchor(sessionId, stepIndices[index]!)
      : ordinalAnchorId;
    const displayUserText =
      raw.attachmentLabels.length === 0
        ? raw.cleanUserText
        : [raw.cleanUserText, ...raw.attachmentLabels]
            .filter((part) => part.trim().length > 0)
            .join("\n");
    let lastAssistantText = "";
    for (let idx = raw.steps.length - 1; idx >= 0; idx -= 1) {
      const step = raw.steps[idx]!;
      if (step.kind === "assistant") {
        lastAssistantText = step.text;
        break;
      }
    }
    return {
      index,
      anchorId,
      ordinalAnchorId,
      cleanUserText: raw.cleanUserText,
      displayUserText,
      attachmentLabels: raw.attachmentLabels,
      steps: raw.steps,
      lastAssistantText,
    };
  });

  return {
    sessionId,
    turns,
    stepCountMismatch,
  };
}

export type AgyHistorySyncPlan =
  | { readonly kind: "up_to_date" }
  | { readonly kind: "diverged"; readonly detail: string; readonly ambiguous?: boolean }
  | {
      readonly kind: "sync";
      /** Maps each `existingTurns[j]` (`0..k-1`) to its matched index in `agyThread.turns`. */
      readonly matchedNativeIndices: ReadonlyArray<number>;
      /** Indices in `agyThread.turns` (`0..m-1`) not yet present in T3 (head, middle, or tail). */
      readonly missingNativeIndices: ReadonlyArray<number>;
    };

function existingMatchesNative(existing: ExistingT3Turn, nativeTurn: AgyNativeTurn): boolean {
  const existingUser = normalizeCompareText(existing.userText);
  const nativeUser = normalizeCompareText(nativeTurn.cleanUserText);
  const nativeDisplay = normalizeCompareText(nativeTurn.displayUserText);
  if (existingUser !== nativeUser && existingUser !== nativeDisplay) {
    return false;
  }
  const existingAssistant = normalizeCompareText(existing.lastAssistantText);
  const nativeAssistant = normalizeCompareText(nativeTurn.lastAssistantText);
  if (existingAssistant.length > 0 && nativeAssistant.length > 0) {
    return existingAssistant === nativeAssistant;
  }
  return true;
}

/**
 * Counts monotone subsequence matches for `existing[0..eLen-1]` inside `native[0..nLen-1]`,
 * capped at `2` (`0` = no match / diverged, `1` = unique match, `2` = ambiguous duplicate text).
 */
function matchUnanchoredSegment(
  existingSegment: ReadonlyArray<ExistingT3Turn>,
  nativeSegment: ReadonlyArray<AgyNativeTurn>,
):
  | { readonly status: "none" }
  | { readonly status: "ambiguous" }
  | { readonly status: "unique"; readonly relativeIndices: ReadonlyArray<number> } {
  const k = existingSegment.length;
  const m = nativeSegment.length;
  if (k === 0) return { status: "unique", relativeIndices: [] };
  if (k > m) return { status: "none" };

  // dp[i][j] = capped path count (0, 1, 2) matching existingSegment[i..k-1] inside nativeSegment[j..m-1].
  const dp: Array<Uint8Array> = Array.from({ length: k + 1 }, () => new Uint8Array(m + 1));
  for (let j = 0; j <= m; j += 1) dp[k]![j] = 1;

  for (let i = k - 1; i >= 0; i -= 1) {
    const row = dp[i]!;
    const nextRow = dp[i + 1]!;
    const existingTurn = existingSegment[i]!;
    for (let j = m - 1; j >= 0; j -= 1) {
      let ways = row[j + 1]!;
      if (existingMatchesNative(existingTurn, nativeSegment[j]!)) {
        ways = Math.min(2, ways + nextRow[j + 1]!);
      }
      row[j] = ways;
    }
  }

  const totalWays = dp[0]![0]!;
  if (totalWays === 0) return { status: "none" };
  if (totalWays >= 2) return { status: "ambiguous" };

  const relativeIndices: Array<number> = [];
  let j = 0;
  for (let i = 0; i < k; i += 1) {
    const existingTurn = existingSegment[i]!;
    const nextRow = dp[i + 1]!;
    let found = -1;
    while (j < m) {
      if (existingMatchesNative(existingTurn, nativeSegment[j]!) && (nextRow[j + 1] ?? 0) === 1) {
        found = j;
        j += 1;
        break;
      }
      j += 1;
    }
    if (found === -1) return { status: "none" };
    relativeIndices.push(found);
  }
  return { status: "unique", relativeIndices };
}

/**
 * Aligns existing T3 turns (and optional legacy flat messages) against native `agy` turns,
 * supporting head, middle, and tail missing turns while refusing forks or ambiguous matches.
 */
export function planAgyHistorySync(input: {
  readonly agyThread: AgyHistoryThread;
  readonly existingTurns: ReadonlyArray<ExistingT3Turn>;
  readonly legacyMessages?: ReadonlyArray<{ readonly role: string; readonly text: string }>;
}): AgyHistorySyncPlan {
  const { agyThread, existingTurns } = input;
  const nativeTurns = agyThread.turns;

  if (existingTurns.length === 0 && (!input.legacyMessages || input.legacyMessages.length === 0)) {
    if (nativeTurns.length === 0) return { kind: "up_to_date" };
    return {
      kind: "sync",
      matchedNativeIndices: [],
      missingNativeIndices: nativeTurns.map((_, index) => index),
    };
  }

  if (existingTurns.length === 0 && input.legacyMessages && input.legacyMessages.length > 0) {
    // Legacy `v1_import` flat messages without runs: verify exact prefix match, then import suffix.
    let msgIdx = 0;
    let lastMatchedTurn = -1;
    for (const [turnIdx, turn] of nativeTurns.entries()) {
      const expectedUser = input.legacyMessages[msgIdx];
      if (!expectedUser || expectedUser.role !== "user") {
        return {
          kind: "diverged",
          detail: "此前导入的消息与 Antigravity 原生轮次前缀不一致，已停止自动同步。",
        };
      }
      if (
        normalizeCompareText(expectedUser.text) !== normalizeCompareText(turn.cleanUserText) &&
        normalizeCompareText(expectedUser.text) !== normalizeCompareText(turn.displayUserText)
      ) {
        return {
          kind: "diverged",
          detail: "此前导入的用户消息与 Antigravity 原生历史不一致，已停止自动同步。",
        };
      }
      msgIdx += 1;
      for (const step of turn.steps) {
        if (step.kind !== "assistant") continue;
        if (
          msgIdx < input.legacyMessages.length &&
          input.legacyMessages[msgIdx]?.role === "assistant"
        ) {
          if (
            normalizeCompareText(input.legacyMessages[msgIdx]!.text) !==
            normalizeCompareText(step.text)
          ) {
            return {
              kind: "diverged",
              detail: "此前导入的助手回复与 Antigravity 原生历史不一致，已停止自动同步。",
            };
          }
          msgIdx += 1;
        }
      }
      if (msgIdx === input.legacyMessages.length) {
        lastMatchedTurn = turnIdx;
        break;
      }
    }
    if (lastMatchedTurn < 0 || msgIdx !== input.legacyMessages.length) {
      return {
        kind: "diverged",
        detail: "无法在 Antigravity 原生会话中定位已导入消息的边界，已停止自动同步。",
      };
    }
    const missing = nativeTurns.slice(lastMatchedTurn + 1).map((turn) => turn.index);
    return missing.length === 0
      ? { kind: "up_to_date" }
      : { kind: "sync", matchedNativeIndices: [], missingNativeIndices: missing };
  }

  if (nativeTurns.length < existingTurns.length) {
    return {
      kind: "diverged",
      detail: "Antigravity 原生会话轮次数少于 T3 已记录轮次数（可能已回滚或截断），已停止同步。",
    };
  }

  const nativeByAnchor = new Map<string, number>();
  for (const turn of nativeTurns) {
    nativeByAnchor.set(turn.anchorId, turn.index);
    nativeByAnchor.set(turn.ordinalAnchorId, turn.index);
  }

  // Locate explicit strong anchors first.
  const anchoredPositions = new Array<number | null>(existingTurns.length).fill(null);
  let lastAnchorPos = -1;
  for (let j = 0; j < existingTurns.length; j += 1) {
    const ref = existingTurns[j]!.nativeTurnId;
    if (!ref || !ref.startsWith("agy-turn:")) continue;
    if (agyThread.stepCountMismatch && ref.includes(":step:")) continue;
    const pos = nativeByAnchor.get(ref);
    if (pos === undefined || pos <= lastAnchorPos) {
      return {
        kind: "diverged",
        detail: "Antigravity 原生会话锚点已失效或顺序改变（可能发生过回滚或压缩），已停止同步。",
      };
    }
    if (!existingMatchesNative(existingTurns[j]!, nativeTurns[pos]!)) {
      return {
        kind: "diverged",
        detail: "Antigravity 原生会话锚点处的消息内容与 T3 记录不一致，已停止同步。",
      };
    }
    anchoredPositions[j] = pos;
    lastAnchorPos = pos;
  }

  // Resolve unanchored intervals via strict unique-subsequence DP.
  const matchedNativeIndices = new Array<number>(existingTurns.length).fill(-1);
  let segStart = 0;
  while (segStart < existingTurns.length) {
    if (anchoredPositions[segStart] !== null) {
      matchedNativeIndices[segStart] = anchoredPositions[segStart]!;
      segStart += 1;
      continue;
    }
    let segEnd = segStart;
    while (segEnd < existingTurns.length && anchoredPositions[segEnd] === null) {
      segEnd += 1;
    }
    const leftNativeBound = segStart === 0 ? -1 : matchedNativeIndices[segStart - 1]!;
    const rightNativeBound =
      segEnd === existingTurns.length ? nativeTurns.length : anchoredPositions[segEnd]!;
    const existingSlice = existingTurns.slice(segStart, segEnd);
    const nativeSlice = nativeTurns.slice(leftNativeBound + 1, rightNativeBound);
    const solved = matchUnanchoredSegment(existingSlice, nativeSlice);
    if (solved.status === "none") {
      return {
        kind: "diverged",
        detail: "Antigravity 原生会话历史与 T3 现有轮次分叉，无法匹配已有对话，已停止自动同步。",
      };
    }
    if (solved.status === "ambiguous") {
      return {
        kind: "diverged",
        ambiguous: true,
        detail:
          "检测到重复文本轮次无法唯一确定插入位置（ambiguous_match），已停止自动补齐以防消息错位。",
      };
    }
    for (let offset = 0; offset < solved.relativeIndices.length; offset += 1) {
      matchedNativeIndices[segStart + offset] =
        leftNativeBound + 1 + solved.relativeIndices[offset]!;
    }
    segStart = segEnd;
  }

  const matchedSet = new Set(matchedNativeIndices);
  const missingNativeIndices: Array<number> = [];
  for (let idx = 0; idx < nativeTurns.length; idx += 1) {
    if (!matchedSet.has(idx)) missingNativeIndices.push(idx);
  }

  const needsAnchorBackfill = existingTurns.some((turn, idx) => {
    const targetAnchor = nativeTurns[matchedNativeIndices[idx]!]!.anchorId;
    return turn.providerTurn !== undefined && turn.nativeTurnId !== targetAnchor;
  });

  if (missingNativeIndices.length === 0 && !needsAnchorBackfill) {
    return { kind: "up_to_date" };
  }

  return {
    kind: "sync",
    matchedNativeIndices,
    missingNativeIndices,
  };
}

interface TurnWindow {
  readonly startedAtMs: number;
  readonly completedAtMs: number;
}

/**
 * Computes monotonic `[startedAtMs, completedAtMs]` windows for all `m` turns so head, middle,
 * and tail insertions sort into their exact geometric positions (and before `ceilingMs` when set).
 */
function computeTurnWindows(input: {
  readonly totalNativeTurns: number;
  readonly existingByNativeIndex: ReadonlyMap<number, ExistingT3Turn>;
  readonly nowMs: number;
  readonly ceilingMs?: number | undefined;
}): ReadonlyArray<TurnWindow> {
  const { totalNativeTurns, existingByNativeIndex, nowMs } = input;
  const windows = new Array<TurnWindow>(totalNativeTurns);
  for (const [nativeIdx, existing] of existingByNativeIndex) {
    windows[nativeIdx] = {
      startedAtMs: existing.startedAtMs,
      completedAtMs: Math.max(existing.startedAtMs, existing.completedAtMs),
    };
  }

  const matchedIndices = [...existingByNativeIndex.keys()].sort((a, b) => a - b);
  if (matchedIndices.length === 0) {
    const endUpper = input.ceilingMs !== undefined ? input.ceilingMs - 1 : nowMs;
    const stepMs = 1_000;
    const baseMs = endUpper - totalNativeTurns * stepMs;
    for (let i = 0; i < totalNativeTurns; i += 1) {
      const start = baseMs + i * stepMs;
      windows[i] = { startedAtMs: start, completedAtMs: start + 500 };
    }
    return windows;
  }

  // 1. Missing head turns before `matchedIndices[0]`
  const firstMatched = matchedIndices[0]!;
  if (firstMatched > 0) {
    const anchorStart = windows[firstMatched]!.startedAtMs;
    const stepMs = 1_000;
    for (let i = 0; i < firstMatched; i += 1) {
      const start = anchorStart - (firstMatched - i) * stepMs;
      windows[i] = { startedAtMs: start, completedAtMs: start + 500 };
    }
  }

  // 2. Missing middle turns between `matchedIndices[g]` and `matchedIndices[g + 1]`
  for (let g = 0; g + 1 < matchedIndices.length; g += 1) {
    const leftIdx = matchedIndices[g]!;
    const rightIdx = matchedIndices[g + 1]!;
    const gapCount = rightIdx - leftIdx - 1;
    if (gapCount <= 0) continue;
    const leftEnd = windows[leftIdx]!.completedAtMs;
    const rightStart = Math.max(leftEnd, windows[rightIdx]!.startedAtMs);
    const span = rightStart - leftEnd;
    for (let offset = 1; offset <= gapCount; offset += 1) {
      const start = Math.round(leftEnd + (span * (2 * offset - 1)) / (2 * gapCount + 1));
      const end = Math.round(leftEnd + (span * (2 * offset)) / (2 * gapCount + 1));
      windows[leftIdx + offset] = {
        startedAtMs: Math.min(rightStart, Math.max(leftEnd, start)),
        completedAtMs: Math.min(rightStart, Math.max(start, end)),
      };
    }
  }

  // 3. Missing tail turns after `matchedIndices.at(-1)`
  const lastMatched = matchedIndices.at(-1)!;
  const tailCount = totalNativeTurns - 1 - lastMatched;
  if (tailCount > 0) {
    const leftEnd = windows[lastMatched]!.completedAtMs;
    const rightCeiling =
      input.ceilingMs !== undefined
        ? Math.max(leftEnd, input.ceilingMs - 1)
        : Math.max(nowMs, leftEnd + tailCount * 1_000);
    const span = rightCeiling - leftEnd;
    for (let offset = 1; offset <= tailCount; offset += 1) {
      const start =
        span >= tailCount * 10
          ? Math.round(leftEnd + (span * (2 * offset - 1)) / (2 * tailCount + 1))
          : leftEnd + offset;
      const end =
        span >= tailCount * 10
          ? Math.round(leftEnd + (span * (2 * offset)) / (2 * tailCount + 1))
          : start;
      windows[lastMatched + offset] = {
        startedAtMs: Math.min(rightCeiling, Math.max(leftEnd, start)),
        completedAtMs: Math.min(rightCeiling, Math.max(start, end)),
      };
    }
  }

  return windows;
}

const nativeRef = (nativeId: string) => ({
  driver: DRIVER,
  nativeId,
  strength: "strong" as const,
});

/**
 * Builds the atomic `OrchestrationV2DomainEvent` batch that inserts missing head/middle/tail AGY
 * turns, shifts subsequent `run` / `providerTurn` ordinals in descending order (so SQLite unique
 * `(thread_id, ordinal)` indexes never collide), re-sequences `turnItem.ordinal` chronologically,
 * and backfills `nativeTurnRef` anchors on matched existing turns.
 */
export function agyHistoryEvents(input: {
  readonly threadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly modelSelection: ModelSelection;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly agyThread: AgyHistoryThread;
  readonly existingTurns: ReadonlyArray<ExistingT3Turn>;
  readonly matchedNativeIndices: ReadonlyArray<number>;
  /** Optional currently-starting T3 run (during pre-resume sync) kept at the final ordinal. */
  readonly trailingActiveRun?:
    | {
        readonly run: OrchestrationV2Run;
        readonly providerTurn?: OrchestrationV2ProviderTurn | undefined;
        readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
      }
    | undefined;
  readonly baseRunOrdinalOffset?: number | undefined;
  readonly baseTurnItemOrdinalOffset?: number | undefined;
  readonly reservedRunOrdinals?: ReadonlySet<number> | undefined;
  readonly reservedProviderTurnOrdinals?: ReadonlySet<number> | undefined;
  readonly reservedTurnItemOrdinals?: ReadonlySet<number> | undefined;
  readonly now: DateTime.Utc;
  readonly ceilingMs?: number | undefined;
}): ReadonlyArray<OrchestrationV2DomainEvent> {
  const { threadId, providerThread, agyThread, existingTurns, matchedNativeIndices, now } = input;
  const derive = IdAllocator.derive;
  const base = { threadId, providerInstanceId: input.providerInstanceId, driver: DRIVER };
  const nowMs = DateTime.toEpochMillis(now);

  const existingByNativeIndex = new Map<number, ExistingT3Turn>();
  existingTurns.forEach((turn, idx) => {
    existingByNativeIndex.set(matchedNativeIndices[idx]!, turn);
  });

  const windows = computeTurnWindows({
    totalNativeTurns: agyThread.turns.length,
    existingByNativeIndex,
    nowMs,
    ceilingMs: input.ceilingMs,
  });

  const reservedRuns = input.reservedRunOrdinals ?? new Set<number>();
  const reservedProviderTurns = input.reservedProviderTurnOrdinals ?? new Set<number>();
  const reservedTurnItems = input.reservedTurnItemOrdinals ?? new Set<number>();

  const allocateNextOrdinal = (
    cursor: { value: number },
    reserved: ReadonlySet<number>,
    floor?: number | undefined,
  ): number => {
    if (floor !== undefined && cursor.value < floor) {
      cursor.value = floor;
    }
    while (reserved.has(cursor.value)) {
      cursor.value += 1;
    }
    const allocated = cursor.value;
    cursor.value += 1;
    return allocated;
  };

  const runOrdCursor = { value: (input.baseRunOrdinalOffset ?? 0) + 1 };
  const pturnOrdCursor = { value: (input.baseRunOrdinalOffset ?? 0) + 1 };
  const itemOrdCursor = { value: (input.baseTurnItemOrdinalOffset ?? 0) + 1 };

  interface PlannedExistingShift {
    readonly existing: ExistingT3Turn;
    readonly targetRunOrdinal: number;
    readonly targetProviderTurnOrdinal: number | undefined;
    readonly targetAnchorId: string;
    readonly itemOrdinals: ReadonlyArray<{
      readonly item: OrchestrationV2TurnItem;
      readonly targetOrdinal: number;
    }>;
  }

  interface PlannedImportedTurn {
    readonly nativeTurn: AgyNativeTurn;
    readonly targetRunOrdinal: number;
    readonly targetProviderTurnOrdinal: number;
    readonly window: TurnWindow;
    readonly importedItemOrdinals: ReadonlyArray<number>;
  }

  const existingShifts: Array<PlannedExistingShift> = [];
  const importedPlans: Array<PlannedImportedTurn> = [];
  let minAllocatedRunOrdinal = Number.POSITIVE_INFINITY;
  let maxAllocatedRunOrdinal = 0;
  const trackRunOrd = (ord: number) => {
    if (ord < minAllocatedRunOrdinal) minAllocatedRunOrdinal = ord;
    if (ord > maxAllocatedRunOrdinal) maxAllocatedRunOrdinal = ord;
  };

  for (const nativeTurn of agyThread.turns) {
    const matched = existingByNativeIndex.get(nativeTurn.index);
    if (matched !== undefined) {
      const targetRunOrdinal = allocateNextOrdinal(runOrdCursor, reservedRuns, matched.run.ordinal);
      trackRunOrd(targetRunOrdinal);
      const targetProviderTurnOrdinal =
        matched.providerTurn === undefined
          ? undefined
          : allocateNextOrdinal(
              pturnOrdCursor,
              reservedProviderTurns,
              matched.providerTurn.ordinal,
            );
      const sortedItems = [...matched.turnItems].sort((a, b) => a.ordinal - b.ordinal);
      const itemOrdinals = sortedItems.map((item) => ({
        item,
        targetOrdinal: allocateNextOrdinal(itemOrdCursor, reservedTurnItems, item.ordinal),
      }));
      existingShifts.push({
        existing: matched,
        targetRunOrdinal,
        targetProviderTurnOrdinal,
        targetAnchorId: nativeTurn.anchorId,
        itemOrdinals,
      });
    } else {
      const targetRunOrdinal = allocateNextOrdinal(runOrdCursor, reservedRuns);
      trackRunOrd(targetRunOrdinal);
      const targetProviderTurnOrdinal = allocateNextOrdinal(pturnOrdCursor, reservedProviderTurns);
      // 1 user_message + each step (reasoning, tool_call, assistant)
      const itemCount = 1 + nativeTurn.steps.length;
      const importedItemOrdinals: Array<number> = [];
      for (let i = 0; i < itemCount; i += 1) {
        importedItemOrdinals.push(allocateNextOrdinal(itemOrdCursor, reservedTurnItems));
      }
      importedPlans.push({
        nativeTurn,
        targetRunOrdinal,
        targetProviderTurnOrdinal,
        window: windows[nativeTurn.index]!,
        importedItemOrdinals,
      });
    }
  }

  const shiftEvents: Array<OrchestrationV2DomainEvent> = [];

  // 1. Shift trailing active run (if pre-resume sync is running before `resumeThread`) FIRST to highest ordinal.
  if (input.trailingActiveRun !== undefined) {
    const trailing = input.trailingActiveRun;
    const trailingRunOrd = allocateNextOrdinal(runOrdCursor, reservedRuns, trailing.run.ordinal);
    trackRunOrd(trailingRunOrd);
    if (trailing.run.ordinal !== trailingRunOrd) {
      shiftEvents.push({
        ...base,
        id: EventId.make(
          `${EVENT_PREFIX}:shift-active-run:${trailing.run.id}:ord:${trailingRunOrd}`,
        ),
        type: "run.updated",
        runId: trailing.run.id,
        occurredAt: now,
        payload: {
          ...trailing.run,
          ordinal: trailingRunOrd,
        },
      });
    }
    if (trailing.providerTurn !== undefined) {
      const trailingPturnOrd = allocateNextOrdinal(
        pturnOrdCursor,
        reservedProviderTurns,
        trailing.providerTurn.ordinal,
      );
      if (trailing.providerTurn.ordinal !== trailingPturnOrd) {
        shiftEvents.push({
          ...base,
          id: EventId.make(
            `${EVENT_PREFIX}:shift-active-pturn:${trailing.providerTurn.id}:ord:${trailingPturnOrd}`,
          ),
          type: "provider-turn.updated",
          runId: trailing.run.id,
          occurredAt: now,
          payload: {
            ...trailing.providerTurn,
            ordinal: trailingPturnOrd,
          },
        });
      }
    }
    const sortedTrailingItems = [...trailing.turnItems].sort((a, b) => a.ordinal - b.ordinal);
    const trailingItemPlans = sortedTrailingItems
      .map((item) => ({
        item,
        targetOrd: allocateNextOrdinal(itemOrdCursor, reservedTurnItems, item.ordinal),
      }))
      .sort((left, right) => right.item.ordinal - left.item.ordinal);
    for (const { item, targetOrd } of trailingItemPlans) {
      if (item.ordinal !== targetOrd) {
        shiftEvents.push({
          ...base,
          id: EventId.make(`${EVENT_PREFIX}:shift-active-item:${item.id}:ord:${targetOrd}`),
          type: "turn-item.updated",
          runId: trailing.run.id,
          occurredAt: now,
          payload: {
            ...item,
            ordinal: targetOrd,
          },
        });
      }
    }
  }

  // 2. Shift existing matched runs, providerTurns & turnItems in DESCENDING ordinal order so UNIQUE(thread_id, ordinal)
  // and UNIQUE(provider_thread_id, ordinal) never collide during head/middle insertions!
  const descendingExisting = [...existingShifts].sort(
    (left, right) => right.existing.run.ordinal - left.existing.run.ordinal,
  );
  for (const plan of descendingExisting) {
    const { existing, targetRunOrdinal, targetProviderTurnOrdinal, targetAnchorId, itemOrdinals } =
      plan;
    if (existing.run.ordinal !== targetRunOrdinal) {
      shiftEvents.push({
        ...base,
        id: EventId.make(`${EVENT_PREFIX}:shift-run:${existing.run.id}:ord:${targetRunOrdinal}`),
        type: "run.updated",
        runId: existing.run.id,
        occurredAt: now,
        payload: {
          ...existing.run,
          ordinal: targetRunOrdinal,
        },
      });
    }
    if (existing.providerTurn !== undefined && targetProviderTurnOrdinal !== undefined) {
      const needsOrdUpdate = existing.providerTurn.ordinal !== targetProviderTurnOrdinal;
      const needsAnchorUpdate = existing.providerTurn.nativeTurnRef?.nativeId !== targetAnchorId;
      if (needsOrdUpdate || needsAnchorUpdate) {
        shiftEvents.push({
          ...base,
          id: EventId.make(
            `${EVENT_PREFIX}:shift-pturn:${existing.providerTurn.id}:ord:${targetProviderTurnOrdinal}:${targetAnchorId}`,
          ),
          type: "provider-turn.updated",
          runId: existing.run.id,
          occurredAt: now,
          payload: {
            ...existing.providerTurn,
            ordinal: targetProviderTurnOrdinal,
            nativeTurnRef: nativeRef(targetAnchorId),
          },
        });
      }
    }
    const descendingItems = [...itemOrdinals].sort(
      (left, right) => right.item.ordinal - left.item.ordinal,
    );
    for (const { item, targetOrdinal } of descendingItems) {
      if (item.ordinal !== targetOrdinal) {
        shiftEvents.push({
          ...base,
          id: EventId.make(`${EVENT_PREFIX}:shift-item:${item.id}:ord:${targetOrdinal}`),
          type: "turn-item.updated",
          runId: existing.run.id,
          occurredAt: now,
          payload: {
            ...item,
            ordinal: targetOrdinal,
          },
        });
      }
    }
  }

  // 3. Emit deterministic events for every newly imported head/middle/tail turn.
  const importEvents: Array<OrchestrationV2DomainEvent> = [];
  const eventId = (kind: string, key: string) => EventId.make(`${EVENT_PREFIX}:${kind}:${key}`);

  for (const plan of importedPlans) {
    const {
      nativeTurn,
      targetRunOrdinal,
      targetProviderTurnOrdinal,
      window,
      importedItemOrdinals,
    } = plan;
    const turnKey = JSON.stringify([threadId, nativeTurn.anchorId]);
    // Derive runId from immutable nativeTurn.anchorId (never from mutable ordinal) so head/middle
    // insertions can never collide with `IdAllocator.derive.run({ threadId, ordinal })`!
    const runId = RunId.make(
      `${EVENT_PREFIX}:run:${threadId}:${encodeURIComponent(nativeTurn.anchorId)}`,
    );
    const rootNodeId = NodeId.make(
      `${EVENT_PREFIX}:root-node:${threadId}:${encodeURIComponent(nativeTurn.anchorId)}`,
    );
    const providerTurnId: ProviderTurnId = derive.providerTurn({
      driver: DRIVER,
      nativeTurnId: turnKey,
    });
    const startedAt = DateTime.makeUnsafe(window.startedAtMs);
    const completedAt = DateTime.makeUnsafe(window.completedAtMs);
    const itemKey = (id: string) => JSON.stringify([threadId, nativeTurn.anchorId, id]);
    const userMessageId = derive.messageFromProviderItem({
      driver: DRIVER,
      nativeItemId: itemKey("user"),
    });
    const userTurnItemId = derive.turnItemFromProviderItem({
      driver: DRIVER,
      nativeItemId: itemKey("user"),
    });
    const common = {
      threadId,
      runId,
      providerThreadId: providerThread.id,
      providerTurnId,
      parentItemId: null,
      title: null,
    };

    importEvents.push({
      ...base,
      id: eventId("run", `${runId}:ord:${targetRunOrdinal}`),
      type: "run.created",
      runId,
      occurredAt: completedAt,
      payload: {
        id: runId,
        threadId,
        ordinal: targetRunOrdinal,
        providerInstanceId: input.providerInstanceId,
        modelSelection: input.modelSelection,
        providerThreadId: providerThread.id,
        userMessageId,
        rootNodeId,
        activeAttemptId: null,
        status: "completed",
        requestedAt: startedAt,
        startedAt,
        completedAt,
        checkpointId: null,
        contextHandoffId: null,
      },
    });
    importEvents.push({
      ...base,
      id: eventId("node", rootNodeId),
      type: "node.updated",
      runId,
      nodeId: rootNodeId,
      occurredAt: completedAt,
      payload: {
        id: rootNodeId,
        threadId,
        runId,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "completed",
        countsForRun: true,
        providerThreadId: providerThread.id,
        providerTurnId,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt,
        completedAt,
      },
    });
    importEvents.push({
      ...base,
      id: eventId("provider-turn", `${providerTurnId}:ord:${targetProviderTurnOrdinal}`),
      type: "provider-turn.updated",
      runId,
      occurredAt: completedAt,
      payload: {
        id: providerTurnId,
        providerThreadId: providerThread.id,
        nodeId: rootNodeId,
        runAttemptId: null,
        nativeTurnRef: nativeRef(nativeTurn.anchorId),
        ordinal: targetProviderTurnOrdinal,
        status: "completed",
        startedAt,
        completedAt,
      },
    });

    let importedOrdCursor = 0;
    const nextImportedItemOrd = () => importedItemOrdinals[importedOrdCursor++]!;
    const userItemOrd = nextImportedItemOrd();
    importEvents.push(
      {
        ...base,
        id: eventId("message", userMessageId),
        type: "message.updated",
        runId,
        occurredAt: startedAt,
        payload: {
          createdBy: "user",
          creationSource: "provider",
          id: userMessageId,
          threadId,
          runId,
          nodeId: rootNodeId,
          role: "user",
          text: nativeTurn.displayUserText,
          attachments: [],
          streaming: false,
          createdAt: startedAt,
          updatedAt: startedAt,
        },
      },
      {
        ...base,
        id: eventId("turn-item", `${userTurnItemId}:ord:${userItemOrd}`),
        type: "turn-item.updated",
        runId,
        occurredAt: startedAt,
        payload: {
          ...common,
          id: userTurnItemId,
          nodeId: rootNodeId,
          nativeItemRef: nativeRef(`${nativeTurn.anchorId}:user`),
          ordinal: userItemOrd,
          status: "completed",
          startedAt,
          completedAt: startedAt,
          updatedAt: startedAt,
          createdBy: "user",
          creationSource: "provider",
          type: "user_message",
          messageId: userMessageId,
          inputIntent: "turn_start",
          text: nativeTurn.displayUserText,
          attachments: [],
        },
      },
    );

    for (const [stepIdx, step] of nativeTurn.steps.entries()) {
      const stepItemOrd = nextImportedItemOrd();
      const stepNativeKey = `${nativeTurn.anchorId}:step:${stepIdx}`;
      const stepTurnItemId = derive.turnItemFromProviderItem({
        driver: DRIVER,
        nativeItemId: itemKey(`step:${stepIdx}`),
      });

      if (step.kind === "tool_call") {
        // Historical tool calls are recorded strictly as completed/failed timeline history and NEVER executed.
        const summaryLines = [
          `[${step.tool.toolKind ?? "tool"}] ${step.tool.title}`,
          ...(step.tool.detail ? [step.tool.detail] : []),
        ];
        importEvents.push({
          ...base,
          id: eventId("turn-item", `${stepTurnItemId}:ord:${stepItemOrd}`),
          type: "turn-item.updated",
          runId,
          occurredAt: completedAt,
          payload: {
            ...common,
            id: stepTurnItemId,
            nodeId: rootNodeId,
            nativeItemRef: nativeRef(stepNativeKey),
            ordinal: stepItemOrd,
            status: step.tool.status,
            startedAt: completedAt,
            completedAt,
            updatedAt: completedAt,
            type: "system_notice",
            level: "info",
            message: summaryLines.join("\n"),
          },
        });
        continue;
      }

      const nodeId = derive.nodeFromProviderItem({
        driver: DRIVER,
        nativeItemId: itemKey(`step:${stepIdx}`),
      });
      const nodeKind = step.kind === "reasoning" ? "reasoning" : "assistant_message";
      importEvents.push({
        ...base,
        id: eventId("node", nodeId),
        type: "node.updated",
        runId,
        nodeId,
        occurredAt: completedAt,
        payload: {
          id: nodeId,
          threadId,
          runId,
          parentNodeId: rootNodeId,
          rootNodeId,
          kind: nodeKind,
          status: "completed",
          countsForRun: false,
          providerThreadId: providerThread.id,
          providerTurnId,
          nativeItemRef: nativeRef(stepNativeKey),
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: completedAt,
          completedAt,
        },
      });

      if (step.kind === "reasoning") {
        importEvents.push({
          ...base,
          id: eventId("turn-item", `${stepTurnItemId}:ord:${stepItemOrd}`),
          type: "turn-item.updated",
          runId,
          nodeId,
          occurredAt: completedAt,
          payload: {
            ...common,
            id: stepTurnItemId,
            nodeId,
            nativeItemRef: nativeRef(stepNativeKey),
            ordinal: stepItemOrd,
            status: "completed",
            startedAt: completedAt,
            completedAt,
            updatedAt: completedAt,
            type: "reasoning",
            text: step.text,
            streaming: false,
          },
        });
        continue;
      }

      const assistantMessageId: MessageId = derive.messageFromProviderItem({
        driver: DRIVER,
        nativeItemId: itemKey(`step:${stepIdx}`),
      });
      importEvents.push(
        {
          ...base,
          id: eventId("message", assistantMessageId),
          type: "message.updated",
          runId,
          nodeId,
          occurredAt: completedAt,
          payload: {
            createdBy: "agent",
            creationSource: "provider",
            id: assistantMessageId,
            threadId,
            runId,
            nodeId,
            role: "assistant",
            text: step.text,
            attachments: [],
            streaming: false,
            createdAt: completedAt,
            updatedAt: completedAt,
          },
        },
        {
          ...base,
          id: eventId("turn-item", `${stepTurnItemId}:ord:${stepItemOrd}`),
          type: "turn-item.updated",
          runId,
          nodeId,
          occurredAt: completedAt,
          payload: {
            ...common,
            id: stepTurnItemId,
            nodeId,
            nativeItemRef: nativeRef(stepNativeKey),
            ordinal: stepItemOrd,
            status: "completed",
            startedAt: completedAt,
            completedAt,
            updatedAt: completedAt,
            type: "assistant_message",
            messageId: assistantMessageId,
            text: step.text,
            streaming: false,
          },
        },
      );
    }
  }

  const totalRunOrdinal = maxAllocatedRunOrdinal;
  const firstRunOrdinal = Number.isFinite(minAllocatedRunOrdinal) ? minAllocatedRunOrdinal : 1;
  if (importedPlans.length > 0) {
    importEvents.push({
      ...base,
      id: eventId("provider-thread", `${providerThread.id}:ord:${totalRunOrdinal}`),
      type: "provider-thread.updated",
      occurredAt: now,
      payload: {
        ...providerThread,
        lastRunOrdinal: Math.max(providerThread.lastRunOrdinal ?? 0, totalRunOrdinal),
        firstRunOrdinal: Math.min(
          providerThread.firstRunOrdinal ?? firstRunOrdinal,
          firstRunOrdinal,
        ),
        updatedAt: now,
      },
    });
  }

  return [...shiftEvents, ...importEvents];
}
