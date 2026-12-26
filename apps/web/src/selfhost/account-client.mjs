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
    generation = 0,
    refreshing = null;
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
    const data = await response.json().catch((cause) => {
      if (
        cause?.name === "AbortError" ||
        cause?.name === "TimeoutError" ||
        cause instanceof TypeError
      ) {
        throw new Error("暂时无法连接认证服务，请稍后重试。", { cause });
      }
      if (response.ok && response.status !== 204)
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
  const storeTokens = (next, expectedGeneration) => {
    if (expectedGeneration !== generation) throw new Error("登录操作已取消。");
    if (!next.access_token || !next.refresh_token) throw new Error("认证服务未返回完整凭据。");
    tokens = next;
    expires = Date.now() + next.expires_in * 1000;
    return next.access_token;
  };
  async function authorize(user, expectedGeneration) {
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
      await api("/oauth2/revoke", {
        form: true,
        body: { token: next.refresh_token, token_type_hint: "refresh_token", client_id: clientId },
      }).catch(() => {});
      active();
    }
    storeTokens(next, expectedGeneration);
    emit({ status: "ready", user: { id: user.id, email: user.email, name: user.name } });
  }
  const invalidCredential = (error) => error.status === 401 || error.code === "invalid_grant";
  async function recover(current) {
    if (current !== generation) throw new Error("登录操作已取消。");
    const session = await api("/get-session");
    if (current !== generation) throw new Error("登录操作已取消。");
    if (!session?.user) {
      tokens = null;
      expires = 0;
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
      const current = ++generation;
      tokens = null;
      expires = 0;
      emit({ status: "loading", user: undefined });
      let sessionRead = false;
      try {
        const session = await api("/get-session");
        sessionRead = true;
        if (current !== generation) return;
        if (session?.user) await authorize(session.user, current);
        else emit({ status: "ready", user: null });
      } catch (error) {
        // The shared account service removes saved relay routes on confirmed sign-out.
        // A failed device grant or an unreachable issuer leaves the account unknown.
        if (current === generation) {
          const signedOut = !sessionRead && error.status === 401;
          emit({ status: "ready", user: signedOut ? null : undefined, error: error.message });
        }
      }
    },
    async signIn(email, password) {
      const current = ++generation;
      tokens = null;
      expires = 0;
      emit({ status: "ready", user: undefined });
      const login = await api("/sign-in/email", { body: { email, password } });
      if (current !== generation) throw new Error("登录操作已取消。");
      await authorize(login.user, current);
    },
    async getToken({ forceRefresh = false } = {}) {
      if (!tokens || !snapshot.user) return null;
      if (!forceRefresh && Date.now() < expires - 60000) return tokens.access_token;
      if (refreshing?.generation === generation) return refreshing.promise;
      const current = generation;
      const operation = {
        generation: current,
        request: api("/oauth2/token", {
          form: true,
          body: {
            grant_type: "refresh_token",
            refresh_token: tokens.refresh_token,
            client_id: clientId,
            resource,
          },
        }),
      };
      operation.promise = operation.request
        .then((next) => storeTokens(next, current))
        .catch((error) => {
          if (current === generation && invalidCredential(error)) return recover(current);
          throw error;
        })
        .finally(() => {
          if (refreshing === operation) refreshing = null;
        });
      refreshing = operation;
      return operation.promise;
    },
    async signOut() {
      ++generation;
      let refreshToken = tokens?.refresh_token;
      const inFlight = refreshing;
      tokens = null;
      expires = 0;
      emit({ status: "ready", user: null });
      // Revoke the durable browser session even if OAuth revocation is temporarily unavailable.
      const signedOut = Promise.allSettled([api("/sign-out", { body: {} })]);
      // A concurrent refresh may rotate the token. Revoking its stale predecessor
      // would trigger the provider's wider replay protection for other devices.
      if (inFlight) {
        try {
          refreshToken = (await inFlight.request).refresh_token;
        } catch {
          refreshToken = null;
        }
      }
      const operations = [];
      if (refreshToken)
        operations.push(
          api("/oauth2/revoke", {
            form: true,
            body: { token: refreshToken, token_type_hint: "refresh_token", client_id: clientId },
          }),
        );
      const revocations = Promise.allSettled(operations);
      const results = [...(await signedOut), ...(await revocations)];
      const failed = results.find((result) => result.status === "rejected");
      if (failed) throw new Error("已清除本地登录，但服务端退出未全部确认。请恢复网络后重试。");
    },
  };
}
