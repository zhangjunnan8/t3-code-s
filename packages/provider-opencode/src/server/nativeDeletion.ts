import * as Effect from "effect/Effect";

/** Both OpenCode APIs cascade deletion. Walk the native tree before permitting that cascade. */
export const prepareOpenCodeDeletion = Effect.fn("OpenCode.prepareDeletion")(function* <E>(
  id: string,
  owned: ReadonlySet<string>,
  api: {
    exists: (id: string) => Effect.Effect<boolean, E>;
    children: (id: string) => Effect.Effect<ReadonlyArray<string>, E>;
    remove: (id: string) => Effect.Effect<void, E>;
  },
) {
  const check = Effect.gen(function* () {
    if (!(yield* api.exists(id))) return false;
    const queue = [id];
    const visited = new Set([id]);
    for (const parent of queue) {
      for (const child of yield* api.children(parent)) {
        if (!owned.has(child))
          return yield* Effect.fail("OpenCode 会连带删除独立的子会话，请先处理这个分支。");
        if (visited.has(child)) continue;
        visited.add(child);
        queue.push(child);
      }
    }
    return true;
  });
  yield* check;
  return Effect.gen(function* () {
    if (!(yield* check)) return;
    yield* api.remove(id);
    if (yield* api.exists(id)) return yield* Effect.fail("OpenCode 仍然能读取这个会话。");
  });
});
