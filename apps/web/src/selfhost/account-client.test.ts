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
});
