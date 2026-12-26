import { I18nProvider } from "~/i18n/I18nProvider";
import product from "../../../../t3-code-s.config.json" with { type: "json" };
import {
  Children,
  isValidElement,
  useEffect,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { createAccountClient } from "./account-client.mjs";
import { createEnvironmentClient } from "./environment-client.mjs";
import { passkeys as disabledPasskeys } from "./passkeys";
import { setClerkLoadRetryHandler } from "../components/clerk/clerkLoadFailure";
import { useGT } from "gt-react";
import { ServerIcon, UserRoundIcon } from "lucide-react";
import { SidebarMenuButton } from "../components/ui/sidebar";
import { Spinner } from "../components/ui/spinner";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import {
  Dialog,
  DialogPopup,
  DialogPanel,
  DialogFooter,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog";

const account = createAccountClient({
  issuer: product.issuer,
  clientId: product.clientId,
  resource: product.relay,
});
const environments = createEnvironmentClient({ account, resource: product.relay });

function CloudBindings() {
  const gt = useGT();
  const [items, setItems] = useState<Awaited<ReturnType<typeof environments.list>>>([]);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(true);
  async function refresh() {
    setBusy(true);
    setMessage("");
    try {
      setItems(await environments.list());
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    }
    setBusy(false);
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- read the signed-in account's remote bindings when its dialog opens.
  useEffect(() => {
    let mounted = true;
    void environments
      .list()
      .then(
        (items) => {
          if (mounted) setItems(items);
        },
        (error: unknown) => {
          if (mounted) setMessage(error instanceof Error ? error.message : String(error));
        },
      )
      .finally(() => {
        if (mounted) setBusy(false);
      });
    return () => {
      mounted = false;
    };
  }, []);
  async function remove(id: string) {
    setBusy(true);
    setMessage("");
    try {
      const result = await environments.deregister(id);
      setItems(result.environments);
      setMessage(
        result.cleanupPending ? gt`Host unlinked. Tunnel cleanup is pending.` : gt`Host unlinked.`,
      );
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    }
    setBusy(false);
  }
  return (
    <section className="space-y-2" aria-busy={busy}>
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-medium">{gt`Linked hosts`}</h3>
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => void refresh()}>
          {gt`Refresh`}
        </Button>
      </div>
      {items.map((item) => (
        <div key={item.environmentId} className="flex items-center gap-2 border-t py-2">
          <ServerIcon className="size-4 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate text-sm">
            {item.name ?? item.label ?? item.environmentId}
          </span>
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => void remove(item.environmentId)}
          >
            {gt`Unlink`}
          </Button>
        </div>
      ))}
      {busy && items.length === 0 ? <Spinner size="sm" /> : null}
      {!busy && items.length === 0 && !message ? (
        <p className="text-muted-foreground text-sm">{gt`No linked hosts.`}</p>
      ) : null}
      {message ? (
        <p role="status" className="text-muted-foreground text-sm">
          {message}
        </p>
      ) : null}
    </section>
  );
}
type CustomPage = {
  url: string;
  label: string;
  mount: (element: HTMLDivElement) => void;
  unmount: () => void;
};
let modal: {
  kind: "login" | "profile" | null;
  pages?: CustomPage[];
  startUrl?: string;
  mountContent?: (element: HTMLDivElement | null) => void;
} = { kind: null };
const modalListeners = new Set<() => void>();
const changeModal = (next: typeof modal) => {
  modal = next;
  modalListeners.forEach((fn) => fn());
};
const subscribeModal = (fn: () => void) => {
  modalListeners.add(fn);
  return () => {
    modalListeners.delete(fn);
  };
};
const getModal = () => modal;
const selfhostClerkEnvironment = {
  userSettings: {
    authenticatableSocialStrategies: [] as string[],
    attributes: {
      email_address: { enabled: true, used_for_first_factor: true },
      passkey: { enabled: false, used_for_first_factor: false },
    },
  },
};
const clerk = {
  __internal_environment: selfhostClerkEnvironment,
  get status() {
    const state = account.getSnapshot();
    // An unreachable or unconfirmed restore leaves `user === undefined`; surface `"error"` so
    // callers never treat an offline launch as a confirmed sign-out.
    if (state.status === "ready" && state.user === undefined) return "error";
    return state.status;
  },
  get user() {
    return account.getSnapshot().user;
  },
  get session() {
    return account.getSnapshot().user ? { getToken: account.getToken } : null;
  },
  addListener(
    listener: (value: { client: { id: string }; user: { id: string } | null | undefined }) => void,
  ) {
    const update = () =>
      listener({ client: { id: "t3codes-better-auth" }, user: account.getSnapshot().user });
    update();
    return account.subscribe(update);
  },
  openSignIn(_options?: unknown) {
    changeModal({ kind: "login" });
  },
  openUserProfile(options?: { customPages?: CustomPage[]; __experimental_startPath?: string }) {
    const startUrl = options?.__experimental_startPath?.replace(/^\/+/, "");
    changeModal({
      kind: "profile",
      ...(options?.customPages ? { pages: options.customPages } : {}),
      ...(startUrl ? { startUrl } : {}),
    });
  },
  signOut: (_options?: unknown) => account.signOut(),
};
export function useClerk() {
  useSyncExternalStore(account.subscribe, account.getSnapshot, account.getSnapshot);
  return clerk;
}
export function useAuth(_options?: unknown) {
  const state = useSyncExternalStore(account.subscribe, account.getSnapshot, account.getSnapshot);
  return {
    isLoaded: state.status === "ready" && state.user !== undefined,
    isSignedIn: Boolean(state.user),
    userId: state.user?.id ?? null,
    getToken: account.getToken,
  };
}
export function useUser() {
  const state = useSyncExternalStore(account.subscribe, account.getSnapshot, account.getSnapshot);
  return {
    isLoaded: state.status === "ready" && state.user !== undefined,
    isSignedIn: Boolean(state.user),
    user: state.user
      ? { ...state.user, primaryEmailAddress: { emailAddress: state.user.email } }
      : null,
  };
}
export type ClerkProviderProps = {
  children: ReactNode;
  appearance?: Record<string, unknown>;
  publishableKey?: string;
  passkeys?: unknown;
};
function ProfilePage({ page }: { page: CustomPage }) {
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mount the upstream account portal into this dialog's DOM node while it is present.
  useEffect(() => {
    if (!element) return;
    page.mount(element);
    return () => page.unmount();
  }, [element, page]);
  return <div ref={setElement} />;
}
function AccountDialog() {
  const gt = useGT();
  const state = useSyncExternalStore(account.subscribe, account.getSnapshot, account.getSnapshot);
  const { kind, pages, startUrl, mountContent } = useSyncExternalStore(
    subscribeModal,
    getModal,
    getModal,
  );
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget,
      fields = new FormData(form);
    setBusy(true);
    setError("");
    const result = await account
      .signIn(String(fields.get("email")), String(fields.get("password")))
      .then(
        () => null,
        (failure: Error) => failure.message,
      );
    form.reset();
    setBusy(false);
    if (result) setError(result);
    else changeModal({ kind: null });
  };
  const signOut = async () => {
    setBusy(true);
    setError("");
    const result = await account.signOut().then(
      () => null,
      (failure: Error) => failure.message,
    );
    setBusy(false);
    if (result) setError(result);
    else changeModal({ kind: null });
  };
  const retry = async () => {
    setBusy(true);
    setError("");
    await account.restore();
    setBusy(false);
    if (account.getSnapshot().user) changeModal({ kind: null });
  };
  const page =
    (startUrl && startUrl !== "t3-chat"
      ? pages?.find((item) => item.url === startUrl)
      : undefined) ?? pages?.find((item) => item.url === "t3-connect");
  return (
    <Dialog
      open={kind !== null}
      onOpenChange={(open) => {
        if (!open) changeModal({ kind: null });
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            {kind === "login" ? gt`Sign in to your server` : gt`Self-hosted account`}
          </DialogTitle>
          <DialogDescription>{new URL(product.issuer).hostname}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {kind === "login" ? (
            <form onSubmit={submit} className="flex flex-col gap-4">
              <div className="flex flex-col gap-2">
                <Label htmlFor="selfhost-email">{gt`Email`}</Label>
                <Input
                  id="selfhost-email"
                  name="email"
                  type="email"
                  autoComplete="username"
                  required
                />
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor="selfhost-password">{gt`Password`}</Label>
                <Input
                  id="selfhost-password"
                  name="password"
                  type="password"
                  autoComplete="current-password"
                  required
                />
              </div>
              <Button type="submit" disabled={busy}>
                {busy ? gt`Signing in…` : gt`Sign in`}
              </Button>
            </form>
          ) : (
            <div className="flex flex-col gap-4">
              <p className="text-sm font-medium">{state.user?.email}</p>
              <CloudBindings />
              {page ? <ProfilePage page={page} /> : <div ref={mountContent} />}
            </div>
          )}
          {error || state.error ? (
            <p role="alert" className="text-sm text-destructive">
              {error || state.error}
            </p>
          ) : null}
          {kind === "login" && state.error ? (
            <Button variant="outline" disabled={busy} onClick={() => void retry()}>
              {busy ? gt`Connecting…` : gt`Retry connection`}
            </Button>
          ) : null}
        </DialogPanel>
        {kind === "profile" ? (
          <DialogFooter>
            <Button variant="ghost" disabled={busy} onClick={() => changeModal({ kind: "login" })}>
              {gt`Sign in again`}
            </Button>
            <Button variant="outline" disabled={busy} onClick={() => void signOut()}>
              {gt`Sign out`}
            </Button>
          </DialogFooter>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}
const RESTORE_RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000];
let initialRestore: Promise<void> | undefined;
export function ClerkProvider({ children }: ClerkProviderProps) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restore the external Better Auth session on the first provider mount.
  useEffect(() => {
    let mounted = true;
    let retryTimer: number | undefined;
    let retryIndex = 0;
    let lastAttemptAt = Date.now();
    const scheduleNextRetry = () => {
      if (!mounted) return;
      const snapshot = account.getSnapshot();
      if (snapshot.user !== undefined || !snapshot.error) return;
      const delay =
        RESTORE_RETRY_DELAYS_MS[Math.min(retryIndex, RESTORE_RETRY_DELAYS_MS.length - 1)]!;
      retryIndex += 1;
      window.clearTimeout(retryTimer);
      retryTimer = window.setTimeout(() => {
        void retryIfUnknown();
      }, delay);
    };
    const retryIfUnknown = async () => {
      const snapshot = account.getSnapshot();
      if (
        !mounted ||
        snapshot.status === "loading" ||
        snapshot.user !== undefined ||
        !snapshot.error
      ) {
        return;
      }
      lastAttemptAt = Date.now();
      await account.restore();
      scheduleNextRetry();
    };
    const retryOnFocus = () => {
      if (Date.now() - lastAttemptAt >= 5_000) {
        void retryIfUnknown();
      }
    };
    setClerkLoadRetryHandler(() => {
      retryIndex = 0;
      lastAttemptAt = Date.now();
      void account.restore().then(scheduleNextRetry);
    });
    // Windows and VPN/Tailscale routes can come up after the desktop window mounts.
    initialRestore ??= account.restore();
    void initialRestore.then(scheduleNextRetry);
    window.addEventListener("online", retryIfUnknown);
    window.addEventListener("focus", retryOnFocus);
    return () => {
      mounted = false;
      setClerkLoadRetryHandler(null);
      window.clearTimeout(retryTimer);
      window.removeEventListener("online", retryIfUnknown);
      window.removeEventListener("focus", retryOnFocus);
    };
  }, []);
  return (
    <>
      {children}
      <I18nProvider>
        <AccountDialog />
      </I18nProvider>
    </>
  );
}
function AccountButton({ children }: { children?: ReactNode; appearance?: unknown }) {
  const gt = useGT();
  const { isSignedIn } = useAuth();
  const [target, setTarget] = useState<HTMLDivElement | null>(null);
  const page = Children.toArray(children).find(
    (item) => isValidElement<{ url?: string }>(item) && item.props.url === "t3-connect",
  );
  const content = isValidElement<{ children?: ReactNode }>(page) ? page.props.children : null;
  // Keep upstream's atom registry and environment contexts at the original render location.
  return isSignedIn ? (
    <>
      <SidebarMenuButton onClick={() => changeModal({ kind: "profile", mountContent: setTarget })}>
        <UserRoundIcon />
        <span>{gt`Self-hosted account`}</span>
      </SidebarMenuButton>
      {target ? createPortal(content, target) : null}
    </>
  ) : null;
}
export const UserButton = Object.assign(AccountButton, {
  UserProfilePage: (_props: {
    children?: ReactNode;
    label?: string;
    labelIcon?: ReactNode;
    url?: string;
  }) => null,
});
export const passkeys = disabledPasskeys;
export const clerkJSScriptUrl = (_options?: unknown) => "";
export const clerkUIScriptUrl = (_options?: unknown) => "";
