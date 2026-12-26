import * as Effect from "effect/Effect";

export const prepareAcpNativeDeletion = Effect.fn("ACP.prepareNativeDeletion")(function* (
  driver: string,
  nativeId: string,
  caps: { readonly delete?: unknown; readonly list?: unknown } | null | undefined,
  api: {
    readonly remove: (id: string) => Effect.Effect<void, Error>;
    readonly list: (cursor?: string) => Effect.Effect<
      {
        readonly sessions: ReadonlyArray<{ readonly sessionId: string }>;
        readonly nextCursor?: string | null;
      },
      Error
    >;
    readonly cliRemove?: (id: string) => Effect.Effect<void, Error | string>;
  },
  options?: { readonly alreadyVerifiedDeleted?: boolean },
) {
  if (!caps?.delete && !(caps?.list && api.cliRemove))
    return yield* Effect.fail(`此 CLI（${driver}）未提供可验证的原生删除接口。`);
  const listed = Effect.gen(function* () {
    let cursor: string | undefined;
    const seen = new Set<string>();
    do {
      const page = yield* api.list(cursor);
      if (page.sessions.some((session) => session.sessionId === nativeId)) return true;
      cursor = page.nextCursor ?? undefined;
      if (cursor && seen.has(cursor)) return yield* Effect.fail("ACP 会话列表分页异常。");
      if (cursor) seen.add(cursor);
    } while (cursor);
    return false;
  });
  return Effect.gen(function* () {
    // The list may be filtered by workspace. An empty page alone cannot confirm deletion.
    if (caps?.delete) {
      yield* api.remove(nativeId).pipe(
        Effect.catchIf(
          (cause) =>
            "_tag" in cause &&
            cause._tag === "AcpRequestError" &&
            "code" in cause &&
            cause.code === -32002,
          (cause) =>
            caps.list
              ? Effect.flatMap(listed, (found) => (found ? Effect.fail(cause) : Effect.void))
              : Effect.fail(cause),
        ),
      );
    } else if (api.cliRemove) {
      if (!/^[a-z0-9][a-z0-9_-]{5,127}$/i.test(nativeId))
        return yield* Effect.fail("CLI 会话 ID 无效。");
      if (!(options?.alreadyVerifiedDeleted && caps?.list && !(yield* listed))) {
        yield* api.cliRemove(nativeId);
      }
    }
    if (caps?.list && (yield* listed)) return yield* Effect.fail("CLI 仍然列出这个会话。");
  });
});
