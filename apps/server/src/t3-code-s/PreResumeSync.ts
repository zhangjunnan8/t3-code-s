import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

export interface PreResumeSyncInput {
  readonly threadId: ThreadId;
  readonly allowActiveRunId: RunId;
  readonly ceiling: DateTime.Utc;
}

export interface PreResumeSyncOutcome {
  readonly blocked: boolean;
  readonly importedTurns?: number | undefined;
  readonly detail?: string | undefined;
}

export type PreResumeSyncHandler = (
  input: PreResumeSyncInput,
) => Effect.Effect<PreResumeSyncOutcome>;

export class T3CodeSPreResumeSyncRegistry extends Context.Service<
  T3CodeSPreResumeSyncRegistry,
  {
    readonly register: (handler: PreResumeSyncHandler) => Effect.Effect<void>;
    readonly run: (input: PreResumeSyncInput) => Effect.Effect<PreResumeSyncOutcome>;
  }
>()("t3/t3-code-s/PreResumeSync/T3CodeSPreResumeSyncRegistry") {}

export const layer = Layer.effect(
  T3CodeSPreResumeSyncRegistry,
  Effect.gen(function* () {
    const current = yield* Ref.make<PreResumeSyncHandler | null>(null);
    return T3CodeSPreResumeSyncRegistry.of({
      register: Effect.fn("T3CodeSPreResumeSyncRegistry.register")((handler) =>
        Ref.set(current, handler),
      ),
      run: Effect.fn("T3CodeSPreResumeSyncRegistry.run")(function* (input) {
        const handler = yield* Ref.get(current);
        return handler === null ? { blocked: false } : yield* handler(input);
      }),
    });
  }),
);
