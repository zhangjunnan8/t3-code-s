import * as AcpErrors from "effect-acp/errors";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { prepareAcpNativeDeletion } from "./nativeDeletion.ts";

describe("ACP session deletion", () => {
  it.effect(
    "prepares without deleting, checks all result pages and preserves provider failures",
    () =>
      Effect.gen(function* () {
        const id = "bound-id";
        const removed: string[] = [];
        let stillPresent = true;
        const api = {
          remove: (id: string) =>
            Effect.sync(() => {
              removed.push(id);
            }),
          list: (cursor?: string) =>
            Effect.succeed(
              cursor
                ? { sessions: stillPresent ? [{ sessionId: id }] : [] }
                : { sessions: [], nextCursor: "p2" },
            ),
        };
        assert.equal(
          (yield* Effect.result(prepareAcpNativeDeletion("custom", id, { list: {} }, api)))._tag,
          "Failure",
        );
        const remove = yield* prepareAcpNativeDeletion("custom", id, { delete: {}, list: {} }, api);
        assert.deepEqual(removed, []);
        assert.equal((yield* Effect.result(remove))._tag, "Failure");
        stillPresent = false;
        yield* remove;
        assert.deepEqual(removed, [id, id]);
        const unknown = yield* prepareAcpNativeDeletion(
          "custom",
          id,
          { delete: {}, list: {} },
          { ...api, remove: () => Effect.fail(AcpErrors.AcpRequestError.authRequired()) },
        );
        assert.equal((yield* Effect.result(unknown))._tag, "Failure");
        const cli: string[] = [];
        const fallback = yield* prepareAcpNativeDeletion(
          "kiro",
          id,
          { list: {} },
          {
            ...api,
            cliRemove: (exact) =>
              Effect.sync(() => {
                cli.push(exact);
              }),
          },
        );
        yield* fallback;
        assert.deepEqual(cli, [id]);
      }),
  );
});
