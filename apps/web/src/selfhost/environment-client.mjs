// A local disconnect is not proof that the account's relay binding was removed.
export function createEnvironmentClient({ account, resource, fetch: fetcher = globalThis.fetch }) {
  async function request(path, method = "GET", retry = true) {
    const token = await account.getToken();
    if (!token) throw new Error("请重新登录后管理云端主机。");
    const response = await fetcher(resource + path, {
      method,
      headers: { authorization: "Bearer " + token },
      redirect: "error",
      signal: AbortSignal.timeout(30000),
    });
    if (response.status === 401 && retry) {
      await account.getToken({ forceRefresh: true, rejectedToken: token });
      return request(path, method, false);
    }
    if (!response.ok) {
      const error = new Error(
        response.status === 401
          ? "认证未通过，请重新登录后重试。"
          : `云端操作失败（${response.status}），尚未确认注销。`,
      );
      error.status = response.status;
      throw error;
    }
    return response.json();
  }
  async function list() {
    const data = await request("/v1/environments");
    if (!Array.isArray(data.environments)) throw new Error("云端目录响应无效。");
    return data.environments;
  }
  return {
    list,
    async deregister(environmentId) {
      if (typeof environmentId !== "string" || !environmentId) throw new Error("缺少主机标识。");
      const userId = account.getSnapshot?.().user?.id;
      let cleanupPending = false;
      try {
        const result = await request(
          "/v1/client/environment-links/" + encodeURIComponent(environmentId),
          "DELETE",
        );
        cleanupPending = result?.ok !== true;
      } catch (error) {
        if (error.status < 500 || !error.status) throw error;
        cleanupPending = true;
      }
      const remaining = await list();
      if (account.getSnapshot?.().user?.id !== userId)
        throw new Error("账号已变化，请使用原账号重新核对主机绑定。");
      if (remaining.some((item) => item.environmentId === environmentId))
        throw new Error("云端仍保留此主机，请重试；尚未确认注销。");
      return { confirmed: true, cleanupPending, environments: remaining };
    },
  };
}
