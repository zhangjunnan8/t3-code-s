import type { createAccountClient } from "./account-client.mjs";
type Binding = { environmentId: string; name?: string; label?: string };
export function createEnvironmentClient(options: {
  account: ReturnType<typeof createAccountClient>;
  resource: string;
}): {
  list(): Promise<Binding[]>;
  deregister(id: string): Promise<{ environments: Binding[]; cleanupPending: boolean }>;
};
