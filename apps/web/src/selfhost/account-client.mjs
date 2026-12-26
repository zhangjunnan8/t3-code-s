export function createAccountClient({
  issuer,
  clientId,
  resource,
  fetch: fetcher = globalThis.fetch,
}) {
  const listeners = new Set();
  let snapshot = { status: "loading", user: undefined },
    tokens = null,
    expires = 0,
    lastRefreshedAt = 0,
    generation = 0,
    refreshing = null,
    authorizing = null,
    restoring = null;
  const emit = (next) => {
    snapshot = next;
    for (const listener of listeners) listener();
  };
  async function api(path, { body, form = false } = {}) {
    let response;
    try {
      response = await fetcher(issuer + path, {
        method: body ? "POST" : "GET",
        credentials: "include",
        redirect: "error",
        headers: body
          ? { "content-type": form ? "application/x-www-form-urlencoded" : "application/json" }
          : {},
        body: body
          ? form
            ? new URLSearchParams(body).toString()
            : JSON.stringify(body)
          : undefined,
        signal: AbortSignal.timeout(30000),
      });
    } catch (cause) {
      throw new Error("暂时无法连接认证服务，请稍后重试。", { cause });
    }
    if (path === "/get-session" && response.status === 204) {
      throw new Error("认证服务返回了无法读取的响应。");
    }
    const data = await response.json().catch((cause) => {
      if (
        cause?.name === "AbortError" ||
        cause?.name === "TimeoutError" ||
        cause instanceof TypeError
      ) {
        throw new Error("暂时无法连接认证服务，请稍后重试。", { cause });
      }
      if (response.ok && (response.status !== 204 || path === "/get-session"))
        throw new Error("认证服务返回了无法读取的响应。", { cause });
      return null;
    });
    if (!response.ok) {
      const error = new Error(
        path === "/sign-in/email" && response.status === 401
          ? "邮箱或密码不正确，请重新输入。"
          : response.status === 401 || data?.error === "invalid_grant"
            ? "登录已失效，请重新登录。"
            : `认证请求失败（${response.status}）。`,
      );
      error.status = response.status;
      error.code = data?.error;
      throw error;
    }
    return data;
  }
  const revokeRefreshToken = (refreshToken) =>
    api("/oauth2/revoke", {
      form: true,
      body: { token: refreshToken, token_type_hint: "refresh_token", client_id: clientId },
    });
  async function resolveLatestRefreshToken(prevTokens, inFlightRefresh) {
    if (!inFlightRefresh) return prevTokens?.refresh_token ?? null;
    inFlightRefresh.claimed = true;
    if (!inFlightRefresh.request) return null;
    // A concurrent refresh may rotate the token. Revoking its stale predecessor
    // would trigger the provider's wider replay protection for other devices.
    try {
      return (await inFlightRefresh.request)?.refresh_token ?? null;
    } catch {
      return null;
    }
  }
  const storeTokens = (next, expectedGeneration) => {
    if (expectedGeneration !== generation) throw new Error("登录操作已取消。");
    if (!next?.access_token || !next?.refresh_token) throw new Error("认证服务未返回完整凭据。");
    tokens = next;
    expires = Date.now() + next.expires_in * 1000;
    lastRefreshedAt = Date.now();
    return next.access_token;
  };
  async function authorize(user, expectedGeneration) {
    const run = (async () => {
      const active = () => {
        if (expectedGeneration !== generation) throw new Error("登录操作已取消。");
      };
      active();
      const device = await api("/device/code", {
        form: true,
        body: { client_id: clientId, scope: "openid profile email offline_access", resource },
      });
      active();
      await api("/device?user_code=" + encodeURIComponent(device.user_code));
      active();
      await api("/device/approve", { body: { userCode: device.user_code } });
      active();
      const next = await api("/oauth2/token", {
        form: true,
        body: {
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          device_code: device.device_code,
          client_id: clientId,
        },
      });
      if (expectedGeneration !== generation) {
        if (next?.refresh_token) await revokeRefreshToken(next.refresh_token).catch(() => {});
        active();
      }
      storeTokens(next, expectedGeneration);
      emit({ status: "ready", user: { id: user.id, email: user.email, name: user.name } });
    })();
    authorizing = run;
    try {
      return await run;
    } finally {
      if (authorizing === run) authorizing = null;
    }
  }
  const invalidCredential = (error) => error.status === 401 || error.code === "invalid_grant";
  async function recover(current) {
    if (current !== generation) throw new Error("登录操作已取消。");
    let session;
    try {
      session = await api("/get-session");
    } catch (error) {
      if (current === generation && error.status === 401) {
        tokens = null;
        expires = 0;
        lastRefreshedAt = 0;
        const expired = new Error("登录已失效，请重新登录后重试。", { cause: error });
        emit({ status: "ready", user: null, error: expired.message });
        throw expired;
      }
      throw error;
    }
    if (current !== generation) throw new Error("登录操作已取消。");
    if (!session?.user) {
      tokens = null;
      expires = 0;
      lastRefreshedAt = 0;
      const expired = new Error("登录已失效，请重新登录后重试。");
      emit({ status: "ready", user: null, error: expired.message });
      throw expired;
    }
    await authorize(session.user, current);
    if (current !== generation) throw new Error("登录操作已取消。");
    return tokens.access_token;
  }
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => snapshot,
    async restore() {
      if (restoring?.generation === generation) return restoring.promise;
      const previousUser = snapshot.user;
      const startGeneration = previousUser ? generation : ++generation;
      if (!previousUser) {
        tokens = null;
        expires = 0;
        lastRefreshedAt = 0;
        refreshing = null;
        emit({ status: "loading", user: undefined });
      }
      const operation = {
        generation: startGeneration,
        promise: (async () => {
          let sessionRead = false;
          let activeGeneration = startGeneration;
          try {
            const session = await api("/get-session");
            sessionRead = true;
            if (startGeneration !== generation) return;
            if (!session?.user) {
              const prevTokens = tokens;
              const inFlightRefresh = refreshing;
              if (previousUser) activeGeneration = ++generation;
              tokens = null;
              expires = 0;
              lastRefreshedAt = 0;
              refreshing = null;
              if (prevTokens || inFlightRefresh) {
                void resolveLatestRefreshToken(prevTokens, inFlightRefresh)
                  .then((rt) => (rt ? revokeRefreshToken(rt) : null))
                  .catch(() => {});
              }
              emit({ status: "ready", user: null });
              return;
            }
            if (
              previousUser &&
              session.user.id === previousUser.id &&
              tokens &&
              Date.now() < expires - 60000
            ) {
              emit({
                status: "ready",
                user: { id: session.user.id, email: session.user.email, name: session.user.name },
              });
              return;
            }
            const prevTokens = tokens;
            const inFlightRefresh = refreshing;
            if (previousUser) activeGeneration = ++generation;
            tokens = null;
            expires = 0;
            lastRefreshedAt = 0;
            refreshing = null;
            if (previousUser && (prevTokens || inFlightRefresh)) {
              void resolveLatestRefreshToken(prevTokens, inFlightRefresh)
                .then((rt) => (rt ? revokeRefreshToken(rt) : null))
                .catch(() => {});
            }
            await authorize(session.user, activeGeneration);
          } catch (error) {
            // The shared account service removes saved relay routes on confirmed sign-out.
            // A failed device grant or an unreachable issuer preserves an active user or leaves an unconfirmed boot unknown.
            if (activeGeneration === generation) {
              const signedOut = !sessionRead && error.status === 401;
              if (signedOut) {
                if (previousUser) ++generation;
                tokens = null;
                expires = 0;
                lastRefreshedAt = 0;
                refreshing = null;
                emit({ status: "ready", user: null, error: error.message });
              } else {
                emit({
                  status: "ready",
                  user: previousUser ?? undefined,
                  error: error.message,
                });
              }
            }
          }
        })().finally(() => {
          if (restoring === operation) restoring = null;
        }),
      };
      restoring = operation;
      return operation.promise;
    },
    async signIn(email, password) {
      const prevTokens = tokens;
      const inFlightRefresh = refreshing;
      const current = ++generation;
      restoring = null;
      tokens = null;
      expires = 0;
      lastRefreshedAt = 0;
      refreshing = null;
      authorizing = null;
      if (prevTokens || inFlightRefresh) {
        void resolveLatestRefreshToken(prevTokens, inFlightRefresh)
          .then((rt) => (rt ? revokeRefreshToken(rt) : null))
          .catch(() => {});
      }
      emit({ status: "ready", user: undefined });
      const login = await api("/sign-in/email", { body: { email, password } });
      if (current !== generation) throw new Error("登录操作已取消。");
      await authorize(login.user, current);
    },
    // Callers may pass Clerk's skipCache/template options; OAuth tokens only rotate near expiry or on explicit forceRefresh.
    async getToken({ forceRefresh = false, skipCache: _skipCache = false, rejectedToken } = {}) {
      if (!snapshot.user) return null;
      if (refreshing?.generation === generation) return refreshing.promise;
      if (tokens) {
        const stillFresh = Date.now() < expires - 60000;
        if (!forceRefresh && stillFresh) return tokens.access_token;
        if (
          forceRefresh &&
          stillFresh &&
          (rejectedToken
            ? tokens.access_token !== rejectedToken
            : Date.now() - lastRefreshedAt < 2000)
        ) {
          return tokens.access_token;
        }
      }
      const current = generation;
      const currentRefreshToken = tokens?.refresh_token ?? null;
      const operation = {
        generation: current,
        claimed: false,
        request: currentRefreshToken
          ? api("/oauth2/token", {
              form: true,
              body: {
                grant_type: "refresh_token",
                refresh_token: currentRefreshToken,
                client_id: clientId,
                resource,
              },
            })
          : null,
        promise: null,
      };
      operation.promise = (
        operation.request
          ? operation.request
              .then(async (next) => {
                if (current !== generation) {
                  if (!operation.claimed && next?.refresh_token) {
                    await revokeRefreshToken(next.refresh_token).catch(() => {});
                  }
                  throw new Error("登录操作已取消。");
                }
                return storeTokens(next, current);
              })
              .catch((error) => {
                if (current === generation && invalidCredential(error)) {
                  // Drop the rejected refresh token before recovery so transient offline retries never replay it.
                  tokens = null;
                  expires = 0;
                  lastRefreshedAt = 0;
                  return recover(current);
                }
                throw error;
              })
          : recover(current)
      ).finally(() => {
        if (refreshing === operation) refreshing = null;
      });
      refreshing = operation;
      return operation.promise;
    },
    async signOut() {
      ++generation;
      const prevTokens = tokens;
      const inFlightRefresh = refreshing;
      const inFlightAuth = authorizing;
      restoring = null;
      tokens = null;
      expires = 0;
      lastRefreshedAt = 0;
      refreshing = null;
      authorizing = null;
      emit({ status: "ready", user: null });
      // Revoke the durable browser session even if OAuth revocation is temporarily unavailable.
      const signedOut = Promise.allSettled([api("/sign-out", { body: {} })]);
      const [refreshToken] = await Promise.all([
        resolveLatestRefreshToken(prevTokens, inFlightRefresh),
        inFlightAuth ? inFlightAuth.catch(() => {}) : Promise.resolve(),
      ]);
      const operations = [];
      if (refreshToken) operations.push(revokeRefreshToken(refreshToken));
      const revocations = Promise.allSettled(operations);
      const results = [...(await signedOut), ...(await revocations)];
      const failed = results.find((result) => result.status === "rejected");
      if (failed) throw new Error("已清除本地登录，但服务端退出未全部确认。请恢复网络后重试。");
    },
  };
}
