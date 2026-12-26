import { ProviderThreadId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "@effect/vitest";

import {
  codexHistoryEvents,
  parseCodexHistoryThread,
  planCodexHistoryImport,
} from "./codexHistoryMapping.ts";

const turn = (id: string, status = "completed", extra: ReadonlyArray<unknown> = []) => ({
  id,
  status,
  startedAt: 1_796_108_000,
  completedAt: 1_796_108_010,
  items: [
    { type: "userMessage", id: `${id}-u`, content: [{ type: "text", text: `hello ${id}` }] },
    { type: "reasoning", id: `${id}-r`, summary: ["thinking"], content: [] },
    { type: "agentMessage", id: `${id}-a`, text: `reply ${id}`, phase: "final_answer" },
    ...extra,
  ],
});

const payload = (turns: ReadonlyArray<unknown>, status = "notLoaded") => ({
  id: "native-1",
  cwd: "E:\\work",
  status: { type: status },
  turns,
  futureField: { ignored: true },
});

describe("parseCodexHistoryThread", () => {
  it("keeps only what the sync needs and tolerates unknown shapes", () => {
    const parsed = parseCodexHistoryThread(
      payload([turn("t1"), { nope: true }, { id: "t2", items: [{ type: 3 }] }]),
    );
    expect(parsed?.id).toBe("native-1");
    expect(parsed?.turns.map((entry) => entry.id)).toEqual(["t1", "t2"]);
    expect(parsed?.turns[1]?.items).toEqual([]);
    expect(parseCodexHistoryThread(null)).toBeNull();
  });
});

describe("planCodexHistoryImport", () => {
  const parse = (turns: ReadonlyArray<unknown>, status?: string) =>
    parseCodexHistoryThread(payload(turns, status))!;

  it("imports only the suffix after the last known turn", () => {
    const plan = planCodexHistoryImport({
      codexThread: parse([turn("t1"), turn("t2"), turn("t3")]),
      knownNativeTurnIds: new Set(["t1"]),
      threadHasRuns: true,
    });
    expect(plan.kind === "import" && plan.turns.map((entry) => entry.id)).toEqual(["t2", "t3"]);
  });

  it("is up to date when Codex has nothing new, including after a T3 rollback", () => {
    expect(
      planCodexHistoryImport({
        codexThread: parse([turn("t1")]),
        knownNativeTurnIds: new Set(["t1", "t2-rolled-back"]),
        threadHasRuns: true,
      }).kind,
    ).toBe("up_to_date");
  });

  it("preserves upstream message-only imports and refuses a partial or truncated prefix", () => {
    const plan = (messages: Array<{ role: string; text: string }>) =>
      planCodexHistoryImport({
        codexThread: parse([turn("old"), turn("new")]),
        knownNativeTurnIds: new Set(),
        threadHasRuns: false,
        legacyMessages: messages,
      });
    const first = { role: "user", text: "hello old" };
    const complete = plan([first, { role: "assistant", text: "reply old" }]);
    expect(complete.kind === "import" && complete.turns.map((entry) => entry.id)).toEqual(["new"]);
    expect(plan([first]).kind).toBe("diverged");
    expect(plan([{ role: "user", text: "unknown" }]).kind).toBe("diverged");
  });

  it("waits while Codex is still running a turn", () => {
    expect(
      planCodexHistoryImport({
        codexThread: parse([turn("t1"), turn("t2", "inProgress")]),
        knownNativeTurnIds: new Set(["t1"]),
        threadHasRuns: true,
      }).kind,
    ).toBe("provider_active");
    expect(
      planCodexHistoryImport({
        codexThread: parse([turn("t1")], "active"),
        knownNativeTurnIds: new Set(["t1"]),
        threadHasRuns: true,
      }).kind,
    ).toBe("provider_active");
  });

  it("refuses to guess when no Codex turn matches a thread that has runs", () => {
    expect(
      planCodexHistoryImport({
        codexThread: parse([turn("x1")]),
        knownNativeTurnIds: new Set(["t1"]),
        threadHasRuns: true,
      }).kind,
    ).toBe("diverged");
  });
});

describe("codexHistoryEvents", () => {
  it("writes completed runs after the last run with provider turns that carry native ids", () => {
    const codexThread = parseCodexHistoryThread(
      payload([turn("t2", "completed", [{ type: "commandExecution", id: "c1" }]), turn("t3")]),
    )!;
    const threadId = ThreadId.make("thread-1");
    const providerThreadId = ProviderThreadId.make("provider-thread-1");
    const events = codexHistoryEvents({
      threadId,
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-luna" },
      providerThread: {
        id: providerThreadId,
        driver: "codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        nativeThreadRef: { driver: "codex", nativeId: "native-1", strength: "strong" },
      } as never,
      turns: codexThread.turns,
      lastRunOrdinal: 1,
      lastProviderTurnOrdinal: 1,
      now: DateTime.makeUnsafe("2026-12-01T00:00:00.000Z"),
    });
    const runs = events.filter((event) => event.type === "run.created");
    expect(runs.map((event) => event.type === "run.created" && event.payload.ordinal)).toEqual([
      2, 3,
    ]);
    const providerTurns = events.flatMap((event) =>
      event.type === "provider-turn.updated" ? [event.payload] : [],
    );
    expect(providerTurns.map((entry) => [entry.ordinal, entry.nativeTurnRef?.nativeId])).toEqual([
      [2, "t2"],
      [3, "t3"],
    ]);
    const items = events.flatMap((event) =>
      event.type === "turn-item.updated" ? [event.payload.type] : [],
    );
    expect(items).toEqual([
      "user_message",
      "reasoning",
      "assistant_message",
      "system_notice",
      "user_message",
      "reasoning",
      "assistant_message",
    ]);
    const last = events.at(-1);
    expect(last?.type === "provider-thread.updated" && last.payload.lastRunOrdinal).toBe(3);
    // Deterministic ids make a repeated sync collide instead of duplicating.
    expect(new Set(events.map((event) => event.id)).size).toBe(events.length);
  });
});
