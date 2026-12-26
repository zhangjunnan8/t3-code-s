import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { prepareOpenCodeDeletion } from "./nativeDeletion.ts";

describe("OpenCode cascading deletion", () => {
  it.effect("protects an independent grandchild, rechecks at execution, and retries safely", () =>
    Effect.gen(function* () {
      const tree = new Map<string, string[]>([
        ["a", ["b"]],
        ["b", []],
      ]);
      let removed = 0;
      const api = {
        exists: (id: string) => Effect.sync(() => tree.has(id)),
        children: (id: string) => Effect.succeed(tree.get(id) ?? []),
        remove: () =>
          Effect.sync(() => {
            removed++;
            tree.clear();
          }),
      };
      const owned = new Set(["a", "b"]);
      const remove = yield* prepareOpenCodeDeletion("a", owned, api);
      tree.set("b", ["independent"]);
      assert.equal((yield* Effect.result(remove))._tag, "Failure");
      assert.equal(
        (yield* Effect.result(prepareOpenCodeDeletion("a", owned, api)))._tag,
        "Failure",
      );
      assert.equal(removed, 0);
      tree.set("b", []);
      yield* remove;
      yield* remove;
      assert.equal(removed, 1);
    }),
  );
});
