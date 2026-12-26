/** Import recorded Codex turns as T3 events, retaining their native identities for rollback and deduplication. */
import { EventId, MessageId, type ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";

const DRIVER = ProviderDriverKind.make("codex");
// These IDs are already persisted in the event log and must remain stable during reconciliation.
const EVENT_PREFIX = "homecluster-sync";

export interface CodexHistoryItem {
  readonly id: string;
  readonly type: string;
  readonly text?: string;
  readonly summary?: ReadonlyArray<string>;
  readonly content?: ReadonlyArray<{ readonly type?: string; readonly text?: string }>;
  readonly phase?: string | null;
  readonly raw: Record<string, unknown>;
}

export interface CodexHistoryTurn {
  readonly id: string;
  readonly status: string;
  readonly startedAt: number | null;
  readonly completedAt: number | null;
  readonly items: ReadonlyArray<CodexHistoryItem>;
}

export interface CodexHistoryThread {
  readonly id: string;
  readonly cwd: string | null;
  readonly rolloutPath: string | null;
  readonly statusType: string | null;
  readonly turns: ReadonlyArray<CodexHistoryTurn>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asString = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

const asNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

/**
 * Reads Codex's `thread/read` thread loosely: only the fields the sync needs, so new protocol
 * fields or item types never make the whole sync fail.
 */
export function parseCodexHistoryThread(payload: unknown): CodexHistoryThread | null {
  if (!isRecord(payload)) return null;
  const id = asString(payload.id);
  if (id === undefined) return null;
  const status = isRecord(payload.status) ? asString(payload.status.type) : undefined;
  const turns: Array<CodexHistoryTurn> = [];
  for (const rawTurn of Array.isArray(payload.turns) ? payload.turns : []) {
    if (!isRecord(rawTurn)) continue;
    const turnId = asString(rawTurn.id);
    if (turnId === undefined) continue;
    const items: Array<CodexHistoryItem> = [];
    for (const rawItem of Array.isArray(rawTurn.items) ? rawTurn.items : []) {
      if (!isRecord(rawItem)) continue;
      const itemId = asString(rawItem.id);
      const type = asString(rawItem.type);
      if (itemId === undefined || type === undefined) continue;
      items.push({
        id: itemId,
        raw: rawItem,
        type,
        ...(typeof rawItem.text === "string" ? { text: rawItem.text } : {}),
        ...(Array.isArray(rawItem.summary)
          ? { summary: rawItem.summary.filter((part): part is string => typeof part === "string") }
          : {}),
        ...(Array.isArray(rawItem.content)
          ? {
              content: rawItem.content.flatMap((part) =>
                isRecord(part)
                  ? [
                      {
                        ...(typeof part.type === "string" ? { type: part.type } : {}),
                        ...(typeof part.text === "string" ? { text: part.text } : {}),
                      },
                    ]
                  : [],
              ),
            }
          : {}),
        ...(typeof rawItem.phase === "string" ? { phase: rawItem.phase } : {}),
      });
    }
    turns.push({
      id: turnId,
      status: asString(rawTurn.status) ?? "unknown",
      startedAt: asNumber(rawTurn.startedAt),
      completedAt: asNumber(rawTurn.completedAt),
      items,
    });
  }
  return {
    id,
    rolloutPath: asString(payload.path) ?? null,
    cwd: asString(payload.cwd) ?? null,
    statusType: status ?? null,
    turns,
  };
}

export type CodexHistoryPlan =
  | { readonly kind: "up_to_date" }
  | { readonly kind: "provider_active" }
  | { readonly kind: "diverged"; readonly detail: string }
  | { readonly kind: "import"; readonly turns: ReadonlyArray<CodexHistoryTurn> };

const TERMINAL_TURN_STATUSES = new Set(["completed", "interrupted", "failed"]);

/**
 * Picks the Codex turns T3 does not know yet. Only the suffix after the last turn T3 knows is
 * imported; turns T3 knows but Codex no longer has were rolled back natively and stay as they are.
 */
export function planCodexHistoryImport(input: {
  readonly codexThread: CodexHistoryThread;
  readonly knownNativeTurnIds: ReadonlySet<string>;
  readonly threadHasRuns: boolean;
  readonly legacyMessages?: ReadonlyArray<{ readonly role: string; readonly text: string }>;
}): CodexHistoryPlan {
  const { codexThread, knownNativeTurnIds } = input;
  if (codexThread.statusType === "active") return { kind: "provider_active" };
  let lastKnownIndex = -1;
  codexThread.turns.forEach((turn, index) => {
    if (knownNativeTurnIds.has(turn.id)) lastKnownIndex = index;
  });
  if (lastKnownIndex === -1 && input.threadHasRuns && codexThread.turns.length > 0) {
    return {
      kind: "diverged",
      detail: "None of the Codex turns match a turn T3 recorded for this thread.",
    };
  }
  // The upstream transcript importer predates native turn IDs. Anchor only at a
  // complete, matching conversation prefix before appending any external turns.
  const legacy = input.legacyMessages;
  if (lastKnownIndex < 0 && legacy?.length) {
    let matched = 0;
    for (const [index, turn] of codexThread.turns.entries()) {
      for (const item of turn.items) {
        const role =
          item.type === "userMessage" ? "user" : item.type === "agentMessage" ? "assistant" : null;
        if (role === null) continue;
        const text = (role === "user" ? userText(item) : (item.text ?? "")).trim();
        if (!text) continue;
        if (legacy[matched]?.role !== role || legacy[matched]?.text.trim() !== text) {
          return {
            kind: "diverged",
            detail: "Imported messages do not match a complete Codex turn prefix.",
          };
        }
        matched += 1;
      }
      if (matched === legacy.length && TERMINAL_TURN_STATUSES.has(turn.status)) {
        lastKnownIndex = index;
        break;
      }
    }
    if (lastKnownIndex < 0)
      return {
        kind: "diverged",
        detail: "Could not locate the end of the previously imported conversation.",
      };
  }
  const candidates = codexThread.turns.slice(lastKnownIndex + 1);
  const pending: Array<CodexHistoryTurn> = [];
  for (const turn of candidates) {
    if (!TERMINAL_TURN_STATUSES.has(turn.status)) return { kind: "provider_active" };
    pending.push(turn);
  }
  return pending.length === 0 ? { kind: "up_to_date" } : { kind: "import", turns: pending };
}

const toDateTime = (seconds: number | null, fallback: DateTime.Utc): DateTime.Utc =>
  seconds === null ? fallback : DateTime.makeUnsafe(Math.round(seconds * 1000));

const runStatusFor = (status: string): "completed" | "interrupted" | "failed" =>
  status === "interrupted" ? "interrupted" : status === "failed" ? "failed" : "completed";

const userText = (item: CodexHistoryItem): string => {
  const parts = (item.content ?? []).flatMap((part) => {
    if (part.type === "text" && part.text !== undefined) return [part.text];
    if (part.type === "image" || part.type === "localImage") return ["[image]"];
    return [];
  });
  return parts.join("\n").trim();
};

const nativeRef = (nativeId: string) => ({ driver: DRIVER, nativeId, strength: "strong" as const });

/** The domain events that append `turns` to the thread, in commit order. */
export function codexHistoryEvents(input: {
  readonly threadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly modelSelection: ModelSelection;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly turns: ReadonlyArray<CodexHistoryTurn>;
  readonly lastRunOrdinal: number;
  readonly lastProviderTurnOrdinal: number;
  readonly now: DateTime.Utc;
}): ReadonlyArray<OrchestrationV2DomainEvent> {
  const { threadId, providerThread, now } = input;
  const derive = IdAllocator.derive;
  const events: Array<OrchestrationV2DomainEvent> = [];
  const eventId = (kind: string, id: string) => EventId.make(`${EVENT_PREFIX}:${kind}:${id}`);
  const base = { threadId, providerInstanceId: input.providerInstanceId, driver: DRIVER };

  input.turns.forEach((turn, index) => {
    const runOrdinal = input.lastRunOrdinal + index + 1;
    const runId = derive.run({ threadId, ordinal: runOrdinal });
    const rootNodeId = derive.rootNode({ runId });
    const turnKey = JSON.stringify([threadId, turn.id]);
    const providerTurnId = derive.providerTurn({ driver: DRIVER, nativeTurnId: turnKey });
    const startedAt = toDateTime(turn.startedAt, now);
    const completedAt = toDateTime(turn.completedAt, startedAt);
    const status = runStatusFor(turn.status);
    const itemKey = (id: string) => JSON.stringify([threadId, turn.id, id]);
    const firstUser = turn.items.find((item) => item.type === "userMessage");
    const userMessageId =
      firstUser === undefined
        ? MessageId.make(`${EVENT_PREFIX}:message:${turnKey}:user`)
        : derive.messageFromProviderItem({ driver: DRIVER, nativeItemId: itemKey(firstUser.id) });
    const common = {
      threadId,
      runId,
      providerThreadId: providerThread.id,
      providerTurnId,
      parentItemId: null,
      title: null,
    };

    events.push({
      ...base,
      id: eventId("run", runId),
      type: "run.created",
      runId,
      occurredAt: completedAt,
      payload: {
        id: runId,
        threadId,
        ordinal: runOrdinal,
        providerInstanceId: input.providerInstanceId,
        modelSelection: input.modelSelection,
        providerThreadId: providerThread.id,
        userMessageId,
        rootNodeId,
        activeAttemptId: null,
        status,
        requestedAt: startedAt,
        startedAt,
        completedAt,
        checkpointId: null,
        contextHandoffId: null,
      },
    });
    events.push({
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
        status,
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
    events.push({
      ...base,
      id: eventId("provider-turn", providerTurnId),
      type: "provider-turn.updated",
      runId,
      occurredAt: completedAt,
      payload: {
        id: providerTurnId,
        providerThreadId: providerThread.id,
        nodeId: rootNodeId,
        runAttemptId: null,
        nativeTurnRef: nativeRef(turn.id),
        ordinal: input.lastProviderTurnOrdinal + index + 1,
        status:
          status === "completed" ? "completed" : status === "failed" ? "failed" : "interrupted",
        startedAt,
        completedAt,
      },
    });

    if (firstUser === undefined) {
      events.push(...userMessageEvents({ text: "", nativeItemId: null }));
    }
    for (const [index, item] of turn.items.entries()) {
      if (item.type === "userMessage") {
        events.push(
          ...userMessageEvents({ text: userText(item), nativeItemId: item.id, ordinal: index + 1 }),
        );
      } else if (item.type === "agentMessage" && (item.text ?? "").trim() !== "") {
        events.push(...agentItemEvents(item, "assistant_message", index + 1));
      } else if (item.type === "reasoning") {
        const text =
          (item.summary ?? []).join("\n\n").trim() ||
          (Array.isArray(item.raw.content)
            ? item.raw.content.filter((part) => typeof part === "string").join("\n\n")
            : "");
        if (text !== "") events.push(...agentItemEvents({ ...item, text }, "reasoning", index + 1));
      } else if (item.type !== "agentMessage") {
        // Keep external tool activity as history. Only live provider events can request execution.
        const raw = item.raw;
        const changes = Array.isArray(raw.changes) ? raw.changes.filter(isRecord) : [];
        const display =
          item.type === "commandExecution" && typeof raw.command === "string"
            ? {
                type: "command_execution" as const,
                input: raw.command,
                ...(typeof raw.aggregatedOutput === "string"
                  ? { output: raw.aggregatedOutput }
                  : {}),
                ...(Number.isSafeInteger(raw.exitCode) ? { exitCode: Number(raw.exitCode) } : {}),
              }
            : item.type === "fileChange" && changes.length > 0
              ? {
                  type: "file_change" as const,
                  fileName: changes.map((c) => c.path).join(", ") || "Files",
                  diffStr: changes.map((c) => c.diff).join("\n"),
                }
              : {
                  type: "system_notice" as const,
                  level: "info" as const,
                  message: item.type + "\n" + JSON.stringify(raw, null, 2),
                };
        const id = derive.turnItemFromProviderItem({
          driver: DRIVER,
          nativeItemId: itemKey(item.id),
        });
        events.push({
          ...base,
          id: eventId("turn-item", id),
          type: "turn-item.updated",
          runId,
          occurredAt: completedAt,
          payload: {
            ...common,
            ...display,
            id,
            nodeId: rootNodeId,
            nativeItemRef: nativeRef(item.id),
            ordinal: index + 1,
            status: raw.status === "failed" || raw.status === "declined" ? "failed" : "completed",
            startedAt,
            completedAt,
            updatedAt: completedAt,
          },
        });
      }
    }

    function userMessageEvents(user: {
      readonly text: string;
      readonly nativeItemId: string | null;
      readonly ordinal?: number;
    }): ReadonlyArray<OrchestrationV2DomainEvent> {
      const messageId =
        user.nativeItemId === null
          ? userMessageId
          : derive.messageFromProviderItem({
              driver: DRIVER,
              nativeItemId: itemKey(user.nativeItemId),
            });
      const turnItemId =
        user.nativeItemId === null
          ? TurnItemId.make(`${EVENT_PREFIX}:turn-item:${turnKey}:user`)
          : derive.turnItemFromProviderItem({
              driver: DRIVER,
              nativeItemId: itemKey(user.nativeItemId),
            });
      return [
        {
          ...base,
          id: eventId("message", messageId),
          type: "message.updated",
          runId,
          occurredAt: startedAt,
          payload: {
            createdBy: "user",
            creationSource: "provider",
            id: messageId,
            threadId,
            runId,
            nodeId: rootNodeId,
            role: "user",
            text: user.text,
            attachments: [],
            streaming: false,
            createdAt: startedAt,
            updatedAt: startedAt,
          },
        },
        {
          ...base,
          id: eventId("turn-item", turnItemId),
          type: "turn-item.updated",
          runId,
          occurredAt: startedAt,
          payload: {
            ...common,
            id: turnItemId,
            nodeId: rootNodeId,
            nativeItemRef: user.nativeItemId === null ? null : nativeRef(user.nativeItemId),
            ordinal: user.ordinal ?? 0,
            status: "completed",
            startedAt,
            completedAt: startedAt,
            updatedAt: startedAt,
            createdBy: "user",
            creationSource: "provider",
            type: "user_message",
            messageId,
            inputIntent: "turn_start",
            text: user.text,
            attachments: [],
          },
        },
      ];
    }

    function agentItemEvents(
      item: CodexHistoryItem,
      kind: "assistant_message" | "reasoning",
      ordinal: number,
    ): ReadonlyArray<OrchestrationV2DomainEvent> {
      const nodeId = derive.nodeFromProviderItem({
        driver: DRIVER,
        nativeItemId: itemKey(item.id),
      });
      const turnItemId = derive.turnItemFromProviderItem({
        driver: DRIVER,
        nativeItemId: itemKey(item.id),
      });
      const text = item.text ?? "";
      const itemCommon = {
        ...common,
        id: turnItemId,
        nodeId,
        nativeItemRef: nativeRef(item.id),
        ordinal,
        status: "completed" as const,
        startedAt: completedAt,
        completedAt,
        updatedAt: completedAt,
      };
      const nodeEvent: OrchestrationV2DomainEvent = {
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
          kind,
          status: "completed",
          countsForRun: false,
          providerThreadId: providerThread.id,
          providerTurnId,
          nativeItemRef: nativeRef(item.id),
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: completedAt,
          completedAt,
        },
      };
      if (kind === "reasoning") {
        return [
          nodeEvent,
          {
            ...base,
            id: eventId("turn-item", turnItemId),
            type: "turn-item.updated",
            runId,
            nodeId,
            occurredAt: completedAt,
            payload: { ...itemCommon, type: "reasoning", text, streaming: false },
          },
        ];
      }
      const messageId = derive.messageFromProviderItem({
        driver: DRIVER,
        nativeItemId: itemKey(item.id),
      });
      const phase =
        item.phase === "commentary" || item.phase === "final_answer" ? item.phase : undefined;
      return [
        nodeEvent,
        {
          ...base,
          id: eventId("message", messageId),
          type: "message.updated",
          runId,
          nodeId,
          occurredAt: completedAt,
          payload: {
            createdBy: "agent",
            creationSource: "provider",
            id: messageId,
            threadId,
            runId,
            nodeId,
            role: "assistant",
            text,
            attachments: [],
            streaming: false,
            createdAt: completedAt,
            updatedAt: completedAt,
          },
        },
        {
          ...base,
          id: eventId("turn-item", turnItemId),
          type: "turn-item.updated",
          runId,
          nodeId,
          occurredAt: completedAt,
          payload: {
            ...itemCommon,
            type: "assistant_message",
            messageId,
            text,
            streaming: false,
            ...(phase === undefined ? {} : { phase }),
          },
        },
      ];
    }
  });

  const lastTurn = input.turns.at(-1);
  if (lastTurn !== undefined) {
    const updatedAt = toDateTime(lastTurn.completedAt ?? lastTurn.startedAt, now);
    events.push({
      ...base,
      id: eventId(
        "provider-thread",
        `${providerThread.id}:${input.lastRunOrdinal + input.turns.length}`,
      ),
      type: "provider-thread.updated",
      occurredAt: updatedAt,
      payload: {
        ...providerThread,
        lastRunOrdinal: input.lastRunOrdinal + input.turns.length,
        firstRunOrdinal: providerThread.firstRunOrdinal ?? input.lastRunOrdinal + 1,
        updatedAt,
      },
    });
  }
  return events;
}
