import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  T3CodeSInspectThreadPurgeResult,
  T3CodeSPurgeThreadResult,
} from "@t3tools/contracts/t3-code-s";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

type PurgeTarget = (ScopedThreadRef & { title: string }) | null;
type CommandResult<A> = AsyncResult.AsyncResult<A, Error>;
type InspectCommand = (payload: {
  environmentId: EnvironmentId;
  input: { threadId: ThreadId };
}) => Promise<CommandResult<T3CodeSInspectThreadPurgeResult>>;
type PurgeCommand = (payload: {
  environmentId: EnvironmentId;
  input: { threadId: ThreadId; confirmedTitle: string };
}) => Promise<CommandResult<T3CodeSPurgeThreadResult>>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

interface EffectSlot {
  deps: ReadonlyArray<unknown> | undefined;
  callback: () => void | (() => void);
  cleanup?: (() => void) | undefined;
  dirty: boolean;
}

interface HookInstance {
  state: Array<unknown>;
  refs: Array<{ current: unknown }>;
  effects: Array<EffectSlot>;
  stateCursor: number;
  refCursor: number;
  effectCursor: number;
}

function depsChanged(
  prev: ReadonlyArray<unknown> | undefined,
  next: ReadonlyArray<unknown> | undefined,
): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((value, index) => !Object.is(value, prev[index]));
}

const mocks = vi.hoisted(() => {
  const instances = new Map<string, HookInstance>();
  let activeInstance: HookInstance | null = null;
  let dirty = false;

  return {
    instances,
    getActive: () => activeInstance,
    setActive: (instance: HookInstance | null) => {
      activeInstance = instance;
    },
    markDirty: () => {
      dirty = true;
    },
    consumeDirty: () => {
      const value = dirty;
      dirty = false;
      return value;
    },
    resetHooks() {
      for (const instance of instances.values()) {
        for (const slot of instance.effects) {
          slot.cleanup?.();
        }
      }
      instances.clear();
      activeInstance = null;
      dirty = false;
    },
    registry: null as AtomRegistry.AtomRegistry | null,
    refreshTargetsAtom: null as Atom.Atom<ReadonlyArray<EnvironmentId>> | null,
    purgeTargetAtom: null as Atom.Writable<PurgeTarget, PurgeTarget> | null,
    inspectToken: Symbol("inspectPurge"),
    purgeToken: Symbol("purge"),
    inspectFn: vi.fn<InspectCommand>(),
    purgeFn: vi.fn<PurgeCommand>(),
    useAtomCommandCalls: [] as Array<{ command: unknown; options: unknown }>,
    toastAdd: vi.fn(),
  };
});

function formatGtTemplate(strings: TemplateStringsArray, ...values: Array<unknown>): string {
  return strings.reduce((acc, part, index) => {
    const value = index < values.length ? values[index] : "";
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      const entries = Object.values(value as Record<string, unknown>);
      return acc + part + (entries.length === 1 ? String(entries[0]) : JSON.stringify(value));
    }
    return acc + part + String(value ?? "");
  }, "");
}

// oxlint-disable t3code/no-mock-soup-in-tests -- Non-browser unit test harness renders PurgeDialog inside SessionTools.tsx in Node (gates.mjs 07e-test-web) without modifying production code or adding DOM emulators.
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const instance = mocks.getActive();
      if (!instance) {
        throw new Error("useState called outside rendered component");
      }
      const index = instance.stateCursor++;
      if (!(index in instance.state)) {
        instance.state[index] = typeof initial === "function" ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const previous = instance.state[index] as T;
        const resolved = typeof next === "function" ? (next as (prev: T) => T)(previous) : next;
        if (!Object.is(previous, resolved)) {
          instance.state[index] = resolved;
          mocks.markDirty();
        }
      };
      return [instance.state[index] as T, setState];
    },
    useRef<T>(initial: T): { current: T } {
      const instance = mocks.getActive();
      if (!instance) {
        throw new Error("useRef called outside rendered component");
      }
      const index = instance.refCursor++;
      if (!(index in instance.refs)) {
        instance.refs[index] = { current: initial };
      }
      return instance.refs[index] as { current: T };
    },
    useEffect(callback: () => void | (() => void), deps?: ReadonlyArray<unknown>): void {
      const instance = mocks.getActive();
      if (!instance) {
        throw new Error("useEffect called outside rendered component");
      }
      const index = instance.effectCursor++;
      const existing = instance.effects[index];
      if (!existing) {
        instance.effects[index] = { deps, callback, dirty: true };
      } else if (depsChanged(existing.deps, deps)) {
        existing.deps = deps;
        existing.callback = callback;
        existing.dirty = true;
      }
    },
  };
});

vi.mock("gt-react", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react")>();
  return { ...gt, useGT: () => formatGtTemplate };
});

vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: Atom.Atom<unknown>) => {
    if (!mocks.registry) throw new Error("AtomRegistry not initialized");
    return mocks.registry.get(atom);
  },
}));

vi.mock("~/rpc/atomRegistry", () => ({
  get appAtomRegistry() {
    if (!mocks.registry) throw new Error("AtomRegistry not initialized");
    return mocks.registry;
  },
}));

vi.mock("~/state/t3-code-s", () => ({
  get inspectPurge() {
    return mocks.inspectToken;
  },
  get purge() {
    return mocks.purgeToken;
  },
  get purgeTarget() {
    if (!mocks.purgeTargetAtom) throw new Error("purgeTargetAtom not initialized");
    return mocks.purgeTargetAtom;
  },
  get refreshTargets() {
    if (!mocks.refreshTargetsAtom) throw new Error("refreshTargetsAtom not initialized");
    return mocks.refreshTargetsAtom;
  },
  refreshEnvironment: vi.fn(async () =>
    AsyncResult.success({
      projectChanges: 0,
      projectConflicts: 0,
      checked: 0,
      syncedThreads: 0,
      importedTurns: 0,
      skipped: 0,
      failed: 0,
    }),
  ),
}));

vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (command: unknown, options: unknown) => {
    mocks.useAtomCommandCalls.push({ command, options });
    if (command === mocks.inspectToken) return mocks.inspectFn;
    if (command === mocks.purgeToken) return mocks.purgeFn;
    throw new Error(`Unexpected command passed to useAtomCommand: ${String(command)}`);
  },
}));

vi.mock("../ui/toast", () => ({
  toastManager: {
    add: (...args: Array<unknown>) => mocks.toastAdd(...args),
  },
}));

vi.mock("../ui/button", () => ({
  Button: (props: Record<string, unknown>) => ({
    $$typeof: Symbol.for("react.transitional.element"),
    type: "button",
    key: null,
    props,
  }),
}));

vi.mock("../ui/dialog", () => ({
  Dialog: ({
    open,
    onOpenChange,
    children,
  }: {
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    children?: ReactNode;
  }) => ({
    $$typeof: Symbol.for("react.transitional.element"),
    type: "div",
    key: null,
    props: { "data-slot": "dialog-root", "data-open": open, onOpenChange, children },
  }),
  DialogPopup: ({
    showCloseButton,
    children,
  }: {
    showCloseButton?: boolean;
    children?: ReactNode;
  }) => ({
    $$typeof: Symbol.for("react.transitional.element"),
    type: "div",
    key: null,
    props: { "data-slot": "dialog-popup", "data-show-close-button": showCloseButton, children },
  }),
  DialogHeader: ({ children }: { children?: ReactNode }) => ({
    $$typeof: Symbol.for("react.transitional.element"),
    type: "div",
    key: null,
    props: { "data-slot": "dialog-header", children },
  }),
  DialogTitle: ({ children }: { children?: ReactNode }) => ({
    $$typeof: Symbol.for("react.transitional.element"),
    type: "h2",
    key: null,
    props: { "data-slot": "dialog-title", children },
  }),
  DialogDescription: ({ children }: { children?: ReactNode }) => ({
    $$typeof: Symbol.for("react.transitional.element"),
    type: "p",
    key: null,
    props: { "data-slot": "dialog-description", children },
  }),
  DialogPanel: ({ children }: { children?: ReactNode }) => ({
    $$typeof: Symbol.for("react.transitional.element"),
    type: "div",
    key: null,
    props: { "data-slot": "dialog-panel", children },
  }),
  DialogFooter: ({ children }: { children?: ReactNode }) => ({
    $$typeof: Symbol.for("react.transitional.element"),
    type: "div",
    key: null,
    props: { "data-slot": "dialog-footer", children },
  }),
}));

vi.mock("../sidebar/SidebarThreadHeader", () => ({
  SidebarHeaderIconButton: (props: Record<string, unknown>) => ({
    $$typeof: Symbol.for("react.transitional.element"),
    type: "button",
    key: null,
    props,
  }),
}));
// oxlint-enable t3code/no-mock-soup-in-tests

import { SessionToolsHost } from "./SessionTools";

type RenderedNode = ReactElement<Record<string, unknown>> | string | null;

function expandTree(
  node: ReactNode,
  path: string,
  seen: Set<string>,
): RenderedNode | RenderedNode[] {
  if (node == null || typeof node === "boolean") return null;
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) {
    return node.flatMap((child, index) => {
      const expanded = expandTree(child, `${path}[${index}]`, seen);
      return Array.isArray(expanded) ? expanded : [expanded];
    });
  }
  if (!isValidElement<Record<string, unknown>>(node)) return null;

  if (typeof node.type === "function") {
    const fn = node.type as (props: Record<string, unknown>) => ReactNode;
    const key = node.key != null ? String(node.key) : fn.name || "anonymous";
    const instanceKey = `${path}/${key}`;
    seen.add(instanceKey);
    let instance = mocks.instances.get(instanceKey);
    if (!instance) {
      instance = {
        state: [],
        refs: [],
        effects: [],
        stateCursor: 0,
        refCursor: 0,
        effectCursor: 0,
      };
      mocks.instances.set(instanceKey, instance);
    }
    instance.stateCursor = 0;
    instance.refCursor = 0;
    instance.effectCursor = 0;
    const prevActive = mocks.getActive();
    mocks.setActive(instance);
    let output: ReactNode;
    try {
      output = fn(node.props);
    } finally {
      mocks.setActive(prevActive);
    }
    return expandTree(output, instanceKey, seen);
  }

  const expandedChildren =
    node.props.children !== undefined
      ? expandTree(node.props.children as ReactNode, `${path}/${String(node.type)}`, seen)
      : undefined;

  return {
    ...node,
    props:
      expandedChildren !== undefined ? { ...node.props, children: expandedChildren } : node.props,
  } as ReactElement<Record<string, unknown>>;
}

function renderHost(): RenderedNode {
  let tree: RenderedNode = null;
  for (let pass = 0; pass < 10; pass++) {
    mocks.consumeDirty();
    const seen = new Set<string>();
    const result = expandTree(<SessionToolsHost />, "root", seen);
    tree = Array.isArray(result) ? null : result;

    for (const [key, instance] of mocks.instances.entries()) {
      if (!seen.has(key)) {
        for (const slot of instance.effects) {
          slot.cleanup?.();
        }
        mocks.instances.delete(key);
      }
    }

    for (const instance of mocks.instances.values()) {
      for (const slot of instance.effects) {
        if (slot.dirty) {
          slot.dirty = false;
          slot.cleanup?.();
          const cleanup = slot.callback();
          slot.cleanup = typeof cleanup === "function" ? cleanup : undefined;
        }
      }
    }

    if (!mocks.consumeDirty()) break;
  }
  return tree;
}

async function flushMicrotasks(turns = 5): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

async function renderAndFlush(): Promise<RenderedNode> {
  let tree = renderHost();
  await flushMicrotasks();
  if (mocks.consumeDirty()) {
    tree = renderHost();
  }
  return tree;
}

function extractText(node: unknown): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join("");
  if (isValidElement<{ children?: unknown }>(node)) return extractText(node.props.children);
  return "";
}

function findElements(
  node: unknown,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): Array<ReactElement<Record<string, unknown>>> {
  const results: Array<ReactElement<Record<string, unknown>>> = [];
  const visit = (current: unknown) => {
    if (current == null || typeof current !== "object") return;
    if (Array.isArray(current)) {
      for (const item of current) visit(item);
      return;
    }
    if (!isValidElement<Record<string, unknown>>(current)) return;
    if (predicate(current)) results.push(current);
    if (current.props.children !== undefined) visit(current.props.children);
  };
  visit(node);
  return results;
}

function findButton(tree: RenderedNode, label: string): ReactElement<Record<string, unknown>> {
  const match = findElements(
    tree,
    (el) => el.type === "button" && extractText(el).trim() === label,
  )[0];
  if (!match) {
    const labels = findElements(tree, (el) => el.type === "button").map((el) =>
      extractText(el).trim(),
    );
    throw new Error(`Button "${label}" not found. Available buttons: ${JSON.stringify(labels)}`);
  }
  return match;
}

const ENV_ID = EnvironmentId.make("env-remote-1");
const THREAD_ID = ThreadId.make("thread-purge-1");
const TARGET: NonNullable<PurgeTarget> = {
  environmentId: ENV_ID,
  threadId: THREAD_ID,
  title: "Refactor session cleanup",
};

describe("SessionTools PurgeDialog", () => {
  beforeEach(() => {
    mocks.resetHooks();
    mocks.registry = AtomRegistry.make();
    mocks.refreshTargetsAtom = Atom.make<ReadonlyArray<EnvironmentId>>([]).pipe(Atom.keepAlive);
    mocks.purgeTargetAtom = Atom.make<PurgeTarget>(TARGET).pipe(Atom.keepAlive);
    mocks.useAtomCommandCalls = [];
    mocks.toastAdd.mockReset();
    mocks.inspectFn.mockReset().mockResolvedValue(
      AsyncResult.success({
        threadId: THREAD_ID,
        bindings: [],
      }),
    );
    mocks.purgeFn.mockReset().mockResolvedValue(
      AsyncResult.success({
        threadId: THREAD_ID,
        status: "purged",
        t3Deleted: true,
        native: [],
      }),
    );
  });

  afterEach(() => {
    mocks.resetHooks();
    mocks.registry?.dispose();
    mocks.registry = null;
    mocks.refreshTargetsAtom = null;
    mocks.purgeTargetAtom = null;
  });

  it("distinguishes regular delete from permanent delete scope and renders nothing when no target is selected", async () => {
    mocks.registry!.set(mocks.purgeTargetAtom!, null);
    expect(await renderAndFlush()).toBeNull();
    expect(mocks.inspectFn).not.toHaveBeenCalled();

    mocks.registry!.set(mocks.purgeTargetAtom!, TARGET);
    const tree = await renderAndFlush();
    const title = extractText(findElements(tree, (el) => el.props["data-slot"] === "dialog-title"));
    const description = extractText(
      findElements(tree, (el) => el.props["data-slot"] === "dialog-description"),
    );
    const fullText = extractText(tree);

    expect(title).toBe("Permanently delete this thread?");
    expect(description).toContain(
      "Regular delete only removes this thread from T3 Code S and keeps CLI sessions.",
    );
    expect(description).toContain(
      "Permanent delete removes this thread, its side chats, and their original sessions in each connected CLI.",
    );
    expect(description).toContain("Project files and independent forks are kept.");
    expect(fullText).toContain(TARGET.title);
    expect(mocks.useAtomCommandCalls).toEqual(
      expect.arrayContaining([
        { command: mocks.purgeToken, options: { reportFailure: false } },
        { command: mocks.inspectToken, options: { reportFailure: false } },
      ]),
    );
  });

  it("lists multiple bound native CLI sessions from an s.2 host without showing the shared AGY warning", async () => {
    mocks.inspectFn.mockResolvedValue(
      AsyncResult.success({
        threadId: THREAD_ID,
        bindings: [
          {
            providerInstanceId: ProviderInstanceId.make("codex-default"),
            driver: ProviderDriverKind.make("codex"),
            nativeThreadId: "codex-session-001",
          },
          {
            providerInstanceId: ProviderInstanceId.make("agy-isolated"),
            driver: ProviderDriverKind.make("antigravity"),
            nativeThreadId: "agy-session-002",
          },
        ],
      }),
    );

    const tree = await renderAndFlush();
    expect(mocks.inspectFn).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: { threadId: THREAD_ID },
    });

    const notes = findElements(tree, (el) => el.props.role === "note");
    expect(notes).toHaveLength(0);

    const listItems = findElements(tree, (el) => el.type === "li").map((el) =>
      extractText(el).trim(),
    );
    expect(extractText(tree)).toContain("Bound native CLI sessions (2)");
    expect(listItems).toEqual([
      "codex-default · codex-session-001",
      "agy-isolated · agy-session-002",
    ]);
    expect(extractText(tree)).not.toContain("Shared official Antigravity CLI session");
  });

  it("shows the shared official AGY CLI deletion warning when a remote 0.1.18-s.1 host reports shared storageMode", async () => {
    mocks.inspectFn.mockResolvedValue(
      AsyncResult.success({
        threadId: THREAD_ID,
        bindings: [
          {
            providerInstanceId: ProviderInstanceId.make("antigravity-shared"),
            driver: ProviderDriverKind.make("antigravity"),
            nativeThreadId: "agy-shared-99",
            storageMode: "shared",
            storePath: "/Users/dev/.gemini/antigravity-cli",
          },
          {
            providerInstanceId: ProviderInstanceId.make("codex-default"),
            driver: ProviderDriverKind.make("codex"),
            nativeThreadId: "codex-session-42",
          },
        ],
      }),
    );

    const tree = await renderAndFlush();
    const notes = findElements(tree, (el) => el.props.role === "note");
    expect(notes).toHaveLength(1);

    const warningText = extractText(notes[0]);
    expect(warningText).toContain("Shared official Antigravity CLI session will also be deleted");
    expect(warningText).toContain("/Users/dev/.gemini/antigravity-cli");
    expect(warningText).toContain("removes the conversation from official agy CLI as well");

    const listItems = findElements(tree, (el) => el.type === "li").map((el) =>
      extractText(el).trim(),
    );
    expect(listItems).toEqual([
      "antigravity-shared · agy-shared-99 (shared)",
      "codex-default · codex-session-42",
    ]);
  });

  it("falls back to the older deletion protocol warning when inspectThreadPurge fails and still allows cancel or confirm", async () => {
    mocks.inspectFn.mockResolvedValue(
      AsyncResult.fail(new Error("Unknown method: homecluster.inspectThreadPurge")),
    );

    const tree = await renderAndFlush();
    const notes = findElements(tree, (el) => el.props.role === "note");
    expect(notes).toHaveLength(1);

    const noteText = extractText(notes[0]);
    expect(noteText).toContain("Connected host uses an older deletion protocol");
    expect(noteText).toContain(
      "Bound CLI sessions cannot be listed in advance on this host, and multi-CLI failure recovery is unavailable until the host is updated.",
    );

    const cancelBtn = findButton(tree, "Cancel");
    const confirmBtn = findButton(tree, "Permanently delete");
    expect(cancelBtn.props.disabled).toBeFalsy();
    expect(confirmBtn.props.disabled).toBeFalsy();

    // Confirm remains usable on older hosts.
    (confirmBtn.props.onClick as () => void)();
    await flushMicrotasks();
    expect(mocks.purgeFn).toHaveBeenCalledTimes(1);
    expect(mocks.purgeFn).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: { threadId: THREAD_ID, confirmedTitle: TARGET.title },
    });
    expect(mocks.registry!.get(mocks.purgeTargetAtom!)).toBeNull();
    expect(mocks.toastAdd).toHaveBeenCalledWith({
      type: "success",
      title: "Thread permanently deleted",
    });
  });

  it("defaults autoFocus to Cancel, does not purge on Cancel, and prevents duplicate submission while busy", async () => {
    let tree = await renderAndFlush();
    const cancelBtn = findButton(tree, "Cancel");
    const confirmBtn = findButton(tree, "Permanently delete");

    expect(cancelBtn.props.autoFocus).toBe(true);
    expect(cancelBtn.props.variant).toBe("outline");
    expect(confirmBtn.props.autoFocus).toBeFalsy();
    expect(confirmBtn.props.variant).toBe("destructive");
    expect(findElements(tree, (el) => el.props["data-slot"] === "dialog-action")).toHaveLength(0);

    // Clicking Cancel closes the dialog without invoking purge.
    (cancelBtn.props.onClick as () => void)();
    expect(mocks.purgeFn).not.toHaveBeenCalled();
    expect(mocks.registry!.get(mocks.purgeTargetAtom!)).toBeNull();
    expect(renderHost()).toBeNull();

    // Reopen and verify rapid double-click triggers purge only once and locks controls while busy.
    mocks.registry!.set(mocks.purgeTargetAtom!, TARGET);
    const pendingPurge = deferred<CommandResult<T3CodeSPurgeThreadResult>>();
    mocks.purgeFn.mockReturnValue(pendingPurge.promise);

    tree = await renderAndFlush();
    const reopenConfirm = findButton(tree, "Permanently delete");
    const submitHandler = reopenConfirm.props.onClick as () => void;

    submitHandler();
    submitHandler();
    expect(mocks.purgeFn).toHaveBeenCalledTimes(1);

    tree = renderHost();
    const busyCancel = findButton(tree, "Cancel");
    const busyConfirm = findButton(tree, "Deleting…");
    const popup = findElements(tree, (el) => el.props["data-slot"] === "dialog-popup")[0]!;
    const dialogRoot = findElements(tree, (el) => el.props["data-slot"] === "dialog-root")[0]!;

    expect(busyCancel.props.disabled).toBe(true);
    expect(busyConfirm.props.disabled).toBe(true);
    expect(popup.props["data-show-close-button"]).toBe(false);

    // Dismiss attempt while busy must be ignored.
    (dialogRoot.props.onOpenChange as (open: boolean) => void)(false);
    expect(mocks.registry!.get(mocks.purgeTargetAtom!)).toEqual(TARGET);

    pendingPurge.resolve(
      AsyncResult.success({
        threadId: THREAD_ID,
        status: "cleanup_pending",
        t3Deleted: true,
        native: [],
      }),
    );
    await flushMicrotasks();
    expect(mocks.toastAdd).toHaveBeenCalledWith({
      type: "warning",
      title: "Thread removed. T3 history cleanup is pending.",
    });
    expect(mocks.registry!.get(mocks.purgeTargetAtom!)).toBeNull();
  });
});
