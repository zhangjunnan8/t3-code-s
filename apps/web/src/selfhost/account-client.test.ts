import { describe, expect, it } from "vite-plus/test";
import { createAccountClient } from "./account-client.mjs";

const client = (fetch: typeof globalThis.fetch) =>
  createAccountClient({ issuer: "https://auth.invalid", clientId: "test", resource: "lab", fetch });

describe("self-hosted sign-in", () => {
  it("shows the same localized transport message for restore and sign-in; retry clears it", async () => {
    let online = false;
    const account = client(async () => {
      if (!online) throw new TypeError("Failed to fetch");
      return Response.json(null);
    });
    await account.restore();
    expect(account.getSnapshot().error).toBe("暂时无法连接认证服务，请稍后重试。");
    expect(account.getSnapshot().user).toBeUndefined();
    await expect(account.signIn("test@example.invalid", "fixture")).rejects.toThrow(
      "暂时无法连接认证服务，请稍后重试。",
    );
    online = true;
    await account.restore();
    expect(account.getSnapshot()).toEqual({ status: "ready", user: null });
  });

  it("keeps the account unknown when a saved browser session cannot obtain a device grant", async () => {
    const account = client(async (input) =>
      String(input).endsWith("/get-session")
        ? Response.json({ user: { id: "test", email: "test@example.invalid" } })
        : Response.json({}, { status: 503 }),
    );
    const observed = new Set();
    account.subscribe(() => observed.add(account.getSnapshot().user));
    await account.restore();
    expect(account.getSnapshot().error).toContain("503");
    expect(observed).toEqual(new Set([undefined]));
  });

  it("distinguishes bad credentials, expired login and malformed responses", async () => {
    const account = client(async () => Response.json({}, { status: 401 }));
    await account.restore();
    expect(account.getSnapshot().error).toBe("登录已失效，请重新登录。");
    expect(account.getSnapshot().user).toBeNull();
    await expect(account.signIn("test@example.invalid", "wrong")).rejects.toThrow(
      "邮箱或密码不正确",
    );
    const broken = client(async () => new Response("<invalid>"));
    await broken.restore();
    expect(broken.getSnapshot().error).toBe("认证服务返回了无法读取的响应。");
  });

  it("rejects captive-portal 204 responses on /get-session without falsely signing out", async () => {
    const account = client(async () => new Response(null, { status: 204 }));
    await account.restore();
    expect(account.getSnapshot().user).toBeUndefined();
    expect(account.getSnapshot().error).toBe("认证服务返回了无法读取的响应。");
  });

  it("preserves an active signed-in session and tokens when offline during restore or token refresh", async () => {
    let online = true;
    let expiredToken = false;
    const account = client(async (input) => {
      if (!online) throw new TypeError("NetworkError");
      const url = String(input);
      if (url.endsWith("/get-session") || url.endsWith("/sign-in/email")) {
        return Response.json({ user: { id: "u1", email: "u1@example.invalid" } });
      }
      if (url.endsWith("/device/code")) {
        return Response.json({ device_code: "dc-1", user_code: "UC-1" });
      }
      if (url.includes("/device?user_code=") || url.endsWith("/device/approve")) {
        return Response.json({ ok: true });
      }
      if (url.endsWith("/oauth2/token")) {
        return Response.json({
          access_token: expiredToken ? "at-refreshed" : "at-initial",
          refresh_token: expiredToken ? "rt-2" : "rt-1",
          expires_in: expiredToken ? 900 : 10,
        });
      }
      return Response.json({});
    });

    await account.signIn("u1@example.invalid", "secret");
    expect(account.getSnapshot().user?.id).toBe("u1");

    // Offline restore must not clear the signed-in user or drop the refresh token.
    online = false;
    await account.restore();
    expect(account.getSnapshot().user?.id).toBe("u1");
    expect(account.getSnapshot().error).toBe("暂时无法连接认证服务，请稍后重试。");

    // Offline token refresh throws a transport error without signing out.
    await expect(account.getToken()).rejects.toThrow("暂时无法连接认证服务，请稍后重试。");
    expect(account.getSnapshot().user?.id).toBe("u1");

    // Coming back online refreshes using the preserved refresh token.
    online = true;
    expiredToken = true;
    expect(await account.getToken()).toBe("at-refreshed");
    expect(account.getSnapshot().user?.id).toBe("u1");
  });

  it("coalesces concurrent refreshes, skips redundant forceRefresh after rotation, and never replays rejected refresh tokens", async () => {
    const refreshCalls: string[] = [];
    let releaseFirstRefresh: (() => Promise<void>) | null = null;
    let rejectRefreshGrant = false;
    let failRecoveryOffline = false;
    let grantCounter = 0;

    const account = client(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/sign-in/email") || url.endsWith("/get-session")) {
        if (url.endsWith("/get-session") && failRecoveryOffline) {
          throw new TypeError("Offline during recover");
        }
        return Response.json({ user: { id: "u1", email: "u1@example.invalid" } });
      }
      if (url.endsWith("/device/code")) {
        grantCounter += 1;
        return Response.json({
          device_code: `dc-${grantCounter}`,
          user_code: `UC-${grantCounter}`,
        });
      }
      if (url.includes("/device?user_code=") || url.endsWith("/device/approve")) {
        return Response.json({ ok: true });
      }
      if (url.endsWith("/oauth2/token")) {
        const params = new URLSearchParams(String(init?.body ?? ""));
        if (params.get("grant_type") === "refresh_token") {
          const used = params.get("refresh_token") ?? "";
          refreshCalls.push(used);
          if (rejectRefreshGrant) {
            return Response.json({ error: "invalid_grant" }, { status: 400 });
          }
          if (releaseFirstRefresh) {
            const wait = releaseFirstRefresh;
            releaseFirstRefresh = null;
            await wait();
          }
          return Response.json({
            access_token: `at-from-${used}`,
            refresh_token: `rotated-${used}`,
            expires_in: 900,
          });
        }
        return Response.json({
          access_token: `at-device-${grantCounter}`,
          refresh_token: `rt-device-${grantCounter}`,
          expires_in: grantCounter === 1 ? 10 : 900,
        });
      }
      return Response.json({});
    });

    await account.signIn("u1@example.invalid", "secret");
    // Clerk's skipCache option must not bust a fresh OAuth token, while expired/near-expiry refreshes once.
    const gate = Promise.withResolvers<void>();
    releaseFirstRefresh = () => gate.promise;
    const pending = Promise.all([
      account.getToken({ skipCache: true }),
      account.getToken({ forceRefresh: true }),
      account.getToken(),
    ]);
    gate.resolve();
    const [t1, t2, t3] = await pending;
    expect([t1, t2, t3]).toEqual([
      "at-from-rt-device-1",
      "at-from-rt-device-1",
      "at-from-rt-device-1",
    ]);
    expect(refreshCalls).toEqual(["rt-device-1"]);

    // A staggered 401 retry referencing the already-replaced stale access token must not rotate again.
    expect(await account.getToken({ forceRefresh: true, rejectedToken: "at-device-1" })).toBe(
      "at-from-rt-device-1",
    );
    expect(refreshCalls).toEqual(["rt-device-1"]);

    // When a refresh token is rejected with invalid_grant and recovery fails offline, a later retry
    // must go straight to session recovery instead of replaying the dead refresh token.
    rejectRefreshGrant = true;
    failRecoveryOffline = true;
    await expect(
      account.getToken({ forceRefresh: true, rejectedToken: "at-from-rt-device-1" }),
    ).rejects.toThrow("暂时无法连接认证服务");
    expect(account.getSnapshot().user?.id).toBe("u1");
    expect(refreshCalls).toEqual(["rt-device-1", "rotated-rt-device-1"]);

    failRecoveryOffline = false;
    expect(await account.getToken()).toBe("at-device-2");
    // Confirm `rotated-rt-device-1` was NOT replayed a second time!
    expect(refreshCalls).toEqual(["rt-device-1", "rotated-rt-device-1"]);
  });

  it("revokes only the rotated refresh token on concurrent sign-out and revokes old tokens on account switch", async () => {
    const revoked: string[] = [];
    let onRevoke: (() => void) | null = null;
    let unblockRefresh = () => {};
    const refreshBlocked = new Promise<void>((resolve) => {
      unblockRefresh = resolve;
    });
    let userIndex = 0;

    const account = client(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/sign-in/email")) {
        userIndex += 1;
        return Response.json({
          user: { id: `u${userIndex}`, email: `u${userIndex}@example.invalid` },
        });
      }
      if (url.endsWith("/sign-out")) return Response.json({ ok: true });
      if (url.endsWith("/device/code")) {
        return Response.json({ device_code: `dc-${userIndex}`, user_code: `UC-${userIndex}` });
      }
      if (url.includes("/device?user_code=") || url.endsWith("/device/approve")) {
        return Response.json({ ok: true });
      }
      if (url.endsWith("/oauth2/token")) {
        const params = new URLSearchParams(String(init?.body ?? ""));
        if (params.get("grant_type") === "refresh_token") {
          await refreshBlocked;
          return Response.json({
            access_token: "at-rotated",
            refresh_token: "rt-u1-rotated",
            expires_in: 900,
          });
        }
        return Response.json({
          access_token: `at-u${userIndex}`,
          refresh_token: `rt-u${userIndex}`,
          expires_in: userIndex === 1 ? 10 : 900,
        });
      }
      if (url.endsWith("/oauth2/revoke")) {
        const params = new URLSearchParams(String(init?.body ?? ""));
        revoked.push(params.get("token") ?? "");
        onRevoke?.();
        return Response.json({ ok: true });
      }
      return Response.json({});
    });

    await account.signIn("u1@example.invalid", "secret");
    const inFlightRefresh = account.getToken();
    const signOutPromise = account.signOut();
    unblockRefresh();
    await expect(inFlightRefresh).rejects.toThrow("登录操作已取消");
    await signOutPromise;
    // Must revoke `rt-u1-rotated` (not stale predecessor `rt-u1`) and only once.
    expect(revoked).toEqual(["rt-u1-rotated"]);

    revoked.length = 0;
    const switchedRevoke = Promise.withResolvers<void>();
    onRevoke = () => switchedRevoke.resolve();
    await account.signIn("u2@example.invalid", "secret");
    await account.signIn("u3@example.invalid", "secret");
    // Account switch via signIn revokes the previous user's refresh token.
    await switchedRevoke.promise;
    expect(revoked).toEqual(["rt-u2"]);
  });
});
