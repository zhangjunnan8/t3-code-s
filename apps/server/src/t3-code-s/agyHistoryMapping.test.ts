import {
  MessageId,
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import {
  agyHistoryEvents,
  cleanAgyUserPromptText,
  type ExistingT3Turn,
  makeAgyOrdinalAnchor,
  makeAgyTurnAnchor,
  parseAgyHistoryThread,
  planAgyHistorySync,
} from "./agyHistoryMapping.ts";

const DRIVER = ProviderDriverKind.make("antigravity");
const INSTANCE_ID = ProviderInstanceId.make("antigravity");
const THREAD_ID = ThreadId.make("thread-agy-1");
const PROVIDER_THREAD_ID = ProviderThreadId.make("pt-agy-1");
const SESSION_ID = "11111111-2222-4333-8444-555555555555";
const MODEL_SELECTION = { instanceId: INSTANCE_ID, model: "gemini-4-carbon" };

const makeProviderThread = (nativeId = SESSION_ID): OrchestrationV2ProviderThread => ({
  id: PROVIDER_THREAD_ID,
  appThreadId: THREAD_ID,
  providerInstanceId: INSTANCE_ID,
  providerSessionId: null,
  ownerNodeId: null,
  driver: DRIVER,
  nativeThreadRef: { driver: DRIVER, nativeId, strength: "strong" },
  nativeConversationHeadRef: null,
  firstRunOrdinal: 1,
  lastRunOrdinal: 2,
  handoffIds: [],
  forkedFrom: null,
  pendingBackgroundTasks: [],
  contextUsage: null,
  nativeMetadata: null,
  goal: null,
  status: "idle",
  createdAt: DateTime.makeUnsafe(1_796_000_000_000),
  updatedAt: DateTime.makeUnsafe(1_796_000_000_000),
});

const makeExistingTurn = (input: {
  readonly ordinal: number;
  readonly userText: string;
  readonly assistantText: string;
  readonly nativeTurnId?: string | undefined;
  readonly startMs: number;
  readonly endMs: number;
}): ExistingT3Turn => {
  const runId = RunId.make(`run-existing-${input.ordinal}`);
  const rootNodeId = NodeId.make(`node-existing-${input.ordinal}`);
  const providerTurnId = ProviderTurnId.make(`pturn-existing-${input.ordinal}`);
  const userMessageId = MessageId.make(`msg-u-${input.ordinal}`);
  const assistantMessageId = MessageId.make(`msg-a-${input.ordinal}`);
  const startedAt = DateTime.makeUnsafe(input.startMs);
  const completedAt = DateTime.makeUnsafe(input.endMs);
  const run: OrchestrationV2Run = {
    id: runId,
    threadId: THREAD_ID,
    ordinal: input.ordinal,
    providerInstanceId: INSTANCE_ID,
    modelSelection: MODEL_SELECTION,
    providerThreadId: PROVIDER_THREAD_ID,
    userMessageId,
    rootNodeId,
    activeAttemptId: null,
    status: "completed",
    requestedAt: startedAt,
    startedAt,
    completedAt,
    checkpointId: null,
    contextHandoffId: null,
  };
  const rootNode: OrchestrationV2ExecutionNode = {
    id: rootNodeId,
    threadId: THREAD_ID,
    runId,
    parentNodeId: null,
    rootNodeId,
    kind: "root_turn",
    status: "completed",
    countsForRun: true,
    providerThreadId: PROVIDER_THREAD_ID,
    providerTurnId,
    nativeItemRef: null,
    runtimeRequestId: null,
    checkpointScopeId: null,
    startedAt,
    completedAt,
  };
  const providerTurn: OrchestrationV2ProviderTurn = {
    id: providerTurnId,
    providerThreadId: PROVIDER_THREAD_ID,
    nodeId: rootNodeId,
    runAttemptId: null,
    nativeTurnRef:
      input.nativeTurnId === undefined
        ? null
        : { driver: DRIVER, nativeId: input.nativeTurnId, strength: "strong" },
    ordinal: input.ordinal,
    status: "completed",
    startedAt,
    completedAt,
  };
  const turnItems: ReadonlyArray<OrchestrationV2TurnItem> = [
    {
      id: TurnItemId.make(`ti-u-${input.ordinal}`),
      threadId: THREAD_ID,
      runId,
      nodeId: rootNodeId,
      providerThreadId: PROVIDER_THREAD_ID,
      providerTurnId,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: input.ordinal * 2 - 1,
      type: "user_message",
      status: "completed",
      title: null,
      startedAt,
      completedAt: startedAt,
      updatedAt: startedAt,
      createdBy: "user",
      creationSource: "web",
      inputIntent: "turn_start",
      messageId: userMessageId,
      text: input.userText,
      attachments: [],
    },
    {
      id: TurnItemId.make(`ti-a-${input.ordinal}`),
      threadId: THREAD_ID,
      runId,
      nodeId: rootNodeId,
      providerThreadId: PROVIDER_THREAD_ID,
      providerTurnId,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: input.ordinal * 2,
      type: "assistant_message",
      status: "completed",
      title: null,
      startedAt: completedAt,
      completedAt,
      updatedAt: completedAt,
      messageId: assistantMessageId,
      text: input.assistantText,
      streaming: false,
    },
  ];
  return {
    run,
    rootNode,
    providerTurn,
    nativeTurnId: input.nativeTurnId,
    userText: input.userText,
    lastAssistantText: input.assistantText,
    startedAtMs: input.startMs,
    completedAtMs: input.endMs,
    turnItems,
  };
};

describe("cleanAgyUserPromptText", () => {
  it("strips T3 prompt envelopes and trailing runtime suffixes while keeping user-quoted tags intact", () => {
    const raw =
      "<t3_code_instructions>\n## T3 Code interaction mode: Default\n</t3_code_instructions>\n\n" +
      '<external_context updated_at="2026-12-26T00:00:00Z">\nctx\n</external_context>\n\n' +
      "<user_request>\nExplain why <runtime_info> appears in logs\n</user_request>" +
      "<runtime_info>In case you're asked: you are running in T3 Code.</runtime_info>\n\n" +
      "<workspace_folders>\n- Your working directory: E:\\work\n</workspace_folders>";
    expect(cleanAgyUserPromptText(raw)).toBe("Explain why <runtime_info> appears in logs");
  });
});

describe("parseAgyHistoryThread & planAgyHistorySync", () => {
  const loadedTimeline = () => [
    {
      kind: "message",
      id: "u0",
      role: "user",
      text: "Head CLI turn 0",
      cleanUserText: "Head CLI turn 0",
      attachmentLabels: [],
    },
    {
      kind: "message",
      id: "a0",
      role: "assistant",
      text: "Head CLI reply 0",
      cleanUserText: "Head CLI reply 0",
      attachmentLabels: [],
    },
    {
      kind: "message",
      id: "u1",
      role: "user",
      text: "<user_request>\nT3 turn 1 with image\n</user_request>\n[Image #1]",
      cleanUserText: "<user_request>\nT3 turn 1 with image\n</user_request>",
      attachmentLabels: ["[Image #1]"],
    },
    {
      kind: "message",
      id: "a1",
      role: "assistant",
      text: "T3 reply 1",
      cleanUserText: "T3 reply 1",
      attachmentLabels: [],
    },
    {
      kind: "message",
      id: "u2",
      role: "user",
      text: "Middle CLI turn 2",
      cleanUserText: "Middle CLI turn 2",
      attachmentLabels: [],
    },
    {
      kind: "message",
      id: "r2",
      role: "thought",
      text: "Inspecting workspace...",
      cleanUserText: "Inspecting workspace...",
      attachmentLabels: [],
    },
    {
      kind: "tool_call",
      toolCallId: "tc-2",
      title: "Read package.json",
      toolKind: "read",
      status: "completed",
      detail: '{"name":"t3"}',
    },
    {
      kind: "message",
      id: "a2",
      role: "assistant",
      text: "Middle CLI reply 2",
      cleanUserText: "Middle CLI reply 2",
      attachmentLabels: [],
    },
    {
      kind: "message",
      id: "u3",
      role: "user",
      text: "T3 turn 3",
      cleanUserText: "T3 turn 3",
      attachmentLabels: [],
    },
    {
      kind: "message",
      id: "a3",
      role: "assistant",
      text: "T3 reply 3",
      cleanUserText: "T3 reply 3",
      attachmentLabels: [],
    },
    {
      kind: "message",
      id: "u4",
      role: "user",
      text: "Tail CLI turn 4",
      cleanUserText: "Tail CLI turn 4",
      attachmentLabels: [],
    },
    {
      kind: "message",
      id: "a4",
      role: "assistant",
      text: "Tail CLI reply 4",
      cleanUserText: "Tail CLI reply 4",
      attachmentLabels: [],
    },
  ];

  it("aligns and fills missing head, middle, and tail turns, handles attachments, shifts ordinals descending, and is idempotent on repeat", () => {
    const agyThread = parseAgyHistoryThread({
      sessionId: SESSION_ID,
      snapshot: {
        messages: [],
        providerPayload: { loadedTimeline: loadedTimeline() },
      },
      userStepIndices: [0, 2, 4, 8, 10],
    });
    expect(agyThread.stepCountMismatch).toBe(false);
    expect(agyThread.turns).toHaveLength(5);
    expect(agyThread.turns[1]?.cleanUserText).toBe("T3 turn 1 with image");
    expect(agyThread.turns[1]?.attachmentLabels).toEqual(["[Image #1]"]);

    const existing1 = makeExistingTurn({
      ordinal: 1,
      userText: "T3 turn 1 with image",
      assistantText: "T3 reply 1",
      startMs: 1_796_000_100_000,
      endMs: 1_796_000_110_000,
    });
    const existing2 = makeExistingTurn({
      ordinal: 2,
      userText: "T3 turn 3",
      assistantText: "T3 reply 3",
      startMs: 1_796_000_200_000,
      endMs: 1_796_000_210_000,
    });

    const plan = planAgyHistorySync({
      agyThread,
      existingTurns: [existing1, existing2],
    });
    expect(plan).toEqual({
      kind: "sync",
      matchedNativeIndices: [1, 3],
      missingNativeIndices: [0, 2, 4],
    });
    if (plan.kind !== "sync") throw new Error("expected sync");

    // Simulate pre-resume trailing active run (`ordinal: 3`, `status: "starting"`)
    const trailingRunId = RunId.make("run-starting-next");
    const trailingRun: OrchestrationV2Run = {
      ...existing2.run,
      id: trailingRunId,
      ordinal: 3,
      status: "starting",
      requestedAt: DateTime.makeUnsafe(1_796_000_300_000),
      startedAt: null,
      completedAt: null,
    };

    const events = agyHistoryEvents({
      threadId: THREAD_ID,
      providerInstanceId: INSTANCE_ID,
      modelSelection: MODEL_SELECTION,
      providerThread: makeProviderThread(),
      agyThread,
      existingTurns: [existing1, existing2],
      matchedNativeIndices: plan.matchedNativeIndices,
      trailingActiveRun: { run: trailingRun, turnItems: [] },
      now: DateTime.makeUnsafe(1_796_000_300_000),
      ceilingMs: 1_796_000_300_000,
    });

    // Verify descending shift order: trailing active run -> ordinal 6, existing2 (2 -> 4), existing1 (1 -> 2), BEFORE new runs!
    const runOrdinalMutations = events
      .filter((event) => event.type === "run.updated" || event.type === "run.created")
      .map((event) => [event.type, event.payload.id, event.payload.ordinal]);
    expect(runOrdinalMutations).toEqual([
      ["run.updated", "run-starting-next", 6],
      ["run.updated", "run-existing-2", 4],
      ["run.updated", "run-existing-1", 2],
      ["run.created", expect.stringContaining("t3s-agy-sync:run:thread-agy-1:"), 1],
      ["run.created", expect.stringContaining("t3s-agy-sync:run:thread-agy-1:"), 3],
      ["run.created", expect.stringContaining("t3s-agy-sync:run:thread-agy-1:"), 5],
    ]);

    // Verify historical tool call is projected strictly as completed history, never pending/running
    const toolNoticeItems = events.flatMap((event) =>
      event.type === "turn-item.updated" &&
      event.payload.type === "system_notice" &&
      event.payload.message.includes("[read] Read package.json")
        ? [event.payload]
        : [],
    );
    expect(toolNoticeItems).toHaveLength(1);
    expect(toolNoticeItems[0]?.status).toBe("completed");

    // Verify interpolated windows preserve chronological ordering (head < turn 1 < middle < turn 3 < tail < ceiling)
    const createdRuns = events
      .filter((event) => event.type === "run.created")
      .map((event) => ({
        ordinal: event.payload.ordinal,
        start: DateTime.toEpochMillis(event.payload.startedAt!),
        end: DateTime.toEpochMillis(event.payload.completedAt!),
      }));
    expect(createdRuns[0]!.end).toBeLessThan(existing1.startedAtMs);
    expect(createdRuns[1]!.start).toBeGreaterThanOrEqual(existing1.completedAtMs);
    expect(createdRuns[1]!.end).toBeLessThanOrEqual(existing2.startedAtMs);
    expect(createdRuns[2]!.start).toBeGreaterThanOrEqual(existing2.completedAtMs);
    expect(createdRuns[2]!.end).toBeLessThan(1_796_000_300_000);

    // After sync, all 5 turns have anchors -> repeated sync returns `up_to_date`!
    const allFiveExisting = agyThread.turns.map((turn, idx) =>
      makeExistingTurn({
        ordinal: idx + 1,
        userText: turn.cleanUserText,
        assistantText: turn.lastAssistantText,
        nativeTurnId: turn.anchorId,
        startMs: 1_796_000_000_000 + idx * 10_000,
        endMs: 1_796_000_005_000 + idx * 10_000,
      }),
    );
    expect(planAgyHistorySync({ agyThread, existingTurns: allFiveExisting })).toEqual({
      kind: "up_to_date",
    });
  });

  it("stops safely with ambiguous diverged status when duplicate identical prompts cannot be uniquely matched", () => {
    const agyThread = parseAgyHistoryThread({
      sessionId: SESSION_ID,
      snapshot: {
        messages: [],
        providerPayload: {
          loadedTimeline: [
            {
              kind: "message",
              id: "u0",
              role: "user",
              text: "retry",
              cleanUserText: "retry",
              attachmentLabels: [],
            },
            {
              kind: "message",
              id: "a0",
              role: "assistant",
              text: "ok",
              cleanUserText: "ok",
              attachmentLabels: [],
            },
            {
              kind: "message",
              id: "u1",
              role: "user",
              text: "retry",
              cleanUserText: "retry",
              attachmentLabels: [],
            },
            {
              kind: "message",
              id: "a1",
              role: "assistant",
              text: "ok",
              cleanUserText: "ok",
              attachmentLabels: [],
            },
          ],
        },
      },
      userStepIndices: [0, 2],
    });
    const unanchored = makeExistingTurn({
      ordinal: 1,
      userText: "retry",
      assistantText: "ok",
      startMs: 1_000,
      endMs: 2_000,
    });
    const plan = planAgyHistorySync({ agyThread, existingTurns: [unanchored] });
    expect(plan.kind).toBe("diverged");
    expect(plan.kind === "diverged" && plan.ambiguous).toBe(true);

    // Once anchored with `agy-turn:`, the exact turn matches without ambiguity!
    const anchored = makeExistingTurn({
      ordinal: 1,
      userText: "retry",
      assistantText: "ok",
      nativeTurnId: makeAgyTurnAnchor(SESSION_ID, 0),
      startMs: 1_000,
      endMs: 2_000,
    });
    const anchoredPlan = planAgyHistorySync({ agyThread, existingTurns: [anchored] });
    expect(anchoredPlan).toEqual({
      kind: "sync",
      matchedNativeIndices: [0],
      missingNativeIndices: [1],
    });
  });

  it("stops safely with diverged status when native history forked or rolled back behind T3", () => {
    const agyThread = parseAgyHistoryThread({
      sessionId: SESSION_ID,
      snapshot: {
        messages: [],
        providerPayload: {
          loadedTimeline: [
            {
              kind: "message",
              id: "u0",
              role: "user",
              text: "different branch",
              cleanUserText: "different branch",
              attachmentLabels: [],
            },
            {
              kind: "message",
              id: "a0",
              role: "assistant",
              text: "reply",
              cleanUserText: "reply",
              attachmentLabels: [],
            },
          ],
        },
      },
    });
    const existing = makeExistingTurn({
      ordinal: 1,
      userText: "original T3 turn",
      assistantText: "original reply",
      nativeTurnId: makeAgyOrdinalAnchor(SESSION_ID, 1),
      startMs: 1_000,
      endMs: 2_000,
    });
    expect(planAgyHistorySync({ agyThread, existingTurns: [existing] }).kind).toBe("diverged");
  });

  it("skips reserved run, provider-turn, and turn-item ordinals occupied by rolled_back or unsent failed runs", () => {
    const agyThread = parseAgyHistoryThread({
      sessionId: SESSION_ID,
      snapshot: {
        messages: [],
        providerPayload: {
          loadedTimeline: [
            {
              kind: "message",
              id: "u0",
              role: "user",
              text: "Head CLI turn",
              cleanUserText: "Head CLI turn",
              attachmentLabels: [],
            },
            {
              kind: "message",
              id: "a0",
              role: "assistant",
              text: "Head CLI reply",
              cleanUserText: "Head CLI reply",
              attachmentLabels: [],
            },
            {
              kind: "message",
              id: "u1",
              role: "user",
              text: "Existing T3 turn",
              cleanUserText: "Existing T3 turn",
              attachmentLabels: [],
            },
            {
              kind: "message",
              id: "a1",
              role: "assistant",
              text: "Existing T3 reply",
              cleanUserText: "Existing T3 reply",
              attachmentLabels: [],
            },
            {
              kind: "message",
              id: "u2",
              role: "user",
              text: "Tail CLI turn",
              cleanUserText: "Tail CLI turn",
              attachmentLabels: [],
            },
            {
              kind: "message",
              id: "a2",
              role: "assistant",
              text: "Tail CLI reply",
              cleanUserText: "Tail CLI reply",
              attachmentLabels: [],
            },
          ],
        },
      },
      userStepIndices: [0, 2, 4],
    });

    // Suppose ordinal 1 is occupied by a rolled_back run, existing turn is at ordinal 2, and ordinal 3 is an unsent failed run!
    const existing = makeExistingTurn({
      ordinal: 2,
      userText: "Existing T3 turn",
      assistantText: "Existing T3 reply",
      startMs: 10_000,
      endMs: 20_000,
    });
    const plan = planAgyHistorySync({ agyThread, existingTurns: [existing] });
    expect(plan).toEqual({
      kind: "sync",
      matchedNativeIndices: [1],
      missingNativeIndices: [0, 2],
    });
    if (plan.kind !== "sync") throw new Error("expected sync");

    const events = agyHistoryEvents({
      threadId: THREAD_ID,
      providerInstanceId: INSTANCE_ID,
      modelSelection: MODEL_SELECTION,
      providerThread: makeProviderThread(),
      agyThread,
      existingTurns: [existing],
      matchedNativeIndices: plan.matchedNativeIndices,
      reservedRunOrdinals: new Set([1, 3]),
      reservedProviderTurnOrdinals: new Set([1]),
      reservedTurnItemOrdinals: new Set([1, 2, 5]),
      now: DateTime.makeUnsafe(30_000),
    });

    const runOrds = events
      .filter((event) => event.type === "run.updated" || event.type === "run.created")
      .map((event) => [event.type, event.payload.ordinal]);
    // Reserved {1, 3} skipped: head gets 2, existing shifts 2 -> 4 (skipping 3!), tail gets 5!
    expect(runOrds).toEqual([
      ["run.updated", 4],
      ["run.created", 2],
      ["run.created", 5],
    ]);

    const itemOrds = events
      .filter((event) => event.type === "turn-item.updated")
      .map((event) => event.payload.ordinal);
    for (const reserved of [1, 2, 5]) {
      expect(itemOrds).not.toContain(reserved);
    }
    expect(new Set(itemOrds).size).toBe(itemOrds.length);
  });
});
