export interface User {
  id: string;
  email: string;
  name?: string;
}
type Snapshot = { status: "loading" | "ready" | "error"; user?: User | null; error?: string };
export function createAccountClient(options: {
  issuer: string;
  clientId: string;
  resource: string;
  fetch?: typeof globalThis.fetch;
}): {
  getSnapshot(): Snapshot;
  subscribe(callback: () => void): () => void;
  restore(): Promise<void>;
  signIn(email: string, password: string): Promise<void>;
  signOut(): Promise<void>;
  getToken(options?: { forceRefresh?: boolean }): Promise<string | null>;
};
