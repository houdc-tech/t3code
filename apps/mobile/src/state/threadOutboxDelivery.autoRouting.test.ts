import {
  AuthOrchestrationOperateScope,
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, type Atom } from "effect/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { QueuedThreadMessage } from "./thread-outbox-model";

const projectId = ProjectId.make("project-auto");
const disabledInstanceId = ProviderInstanceId.make("claudeAgent");
const codexInstanceId = ProviderInstanceId.make("codex");
const secondaryEnvironmentId = EnvironmentId.make("secondary");

const state = vi.hoisted(() => ({
  draftText: "Keep this draft separate",
  cleanups: [] as Array<() => void>,
  delivery: null as {
    readonly drain: () => void;
    readonly dispose: () => void;
  } | null,
  start: vi.fn(),
  metadata: vi.fn(),
  runtime: vi.fn(),
  interaction: vi.fn(),
  prepare: vi.fn(),
  checkout: vi.fn(),
  mergeDraft: vi.fn(),
  updateDraftSettings: vi.fn(),
  command: (EffectModule: typeof import("effect/Effect"), settle: (input: unknown) => unknown) => ({
    label: "command",
    run: (_registry: unknown, input: unknown) =>
      EffectModule.promise(
        async () =>
          (await settle(input)) as
            | import("effect/reactivity").AsyncResult.Success<unknown>
            | import("effect/reactivity").AsyncResult.Failure<unknown, Error>,
      ).pipe(
        EffectModule.flatMap((result) =>
          result._tag === "Failure"
            ? EffectModule.failCause(result.cause)
            : EffectModule.succeed(result.value),
        ),
      ),
  }),
  threadShells: null as unknown as Atom.Writable<ReadonlyArray<unknown>>,
  projectsAtom: null as unknown as Atom.Writable<ReadonlyArray<unknown>>,
  configAtom: null as unknown as Atom.Writable<unknown>,
  configsMapAtom: null as unknown as Atom.Writable<ReadonlyMap<string, unknown>>,
  manager: null as unknown as ReturnType<
    typeof import("./thread-outbox-manager").createThreadOutboxManager
  >,
}));

vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));

vi.mock("./session", async () => {
  const { Atom: AtomModule } = await import("effect/reactivity");
  const { appAtomRegistry: registry } = await import("./atom-registry");
  const sessionStateAtom = AtomModule.family((_id: string) =>
    AtomModule.make(false).pipe(AtomModule.keepAlive),
  );
  const sessionHasScope = (granted: boolean, scope: string) =>
    granted && scope === AuthOrchestrationOperateScope;
  return {
    environmentSession: { sessionStateAtom },
    sessionHasScope,
    readEnvironmentScope: (environmentId: string, scope: string) =>
      sessionHasScope(registry.get(sessionStateAtom(environmentId)), scope),
  };
});

vi.mock("./projects", async () => {
  const { Atom: AtomModule } = await import("effect/reactivity");
  state.projectsAtom = AtomModule.make<ReadonlyArray<unknown>>([]).pipe(AtomModule.keepAlive);
  return { environmentProjects: { projectsAtom: state.projectsAtom } };
});

vi.mock("./workspace", async () => {
  const { Atom: AtomModule } = await import("effect/reactivity");
  return {
    workspaceConnections: {
      environmentsAtom: AtomModule.make([
        { environmentId: "secondary", connectionState: "connected" },
      ]),
    },
  };
});

vi.mock("./server", async () => {
  const { Atom: AtomModule } = await import("effect/reactivity");
  state.configAtom = AtomModule.make<unknown>(null).pipe(AtomModule.keepAlive);
  state.configsMapAtom = AtomModule.make<ReadonlyMap<string, unknown>>(new Map()).pipe(
    AtomModule.keepAlive,
  );
  return {
    serverEnvironment: { configValueAtom: AtomModule.family(() => state.configAtom) },
    environmentServerConfigsAtom: state.configsMapAtom,
  };
});

vi.mock("./threads", async () => {
  const { Atom: AtomModule, AsyncResult: AsyncResultModule } = await import("effect/reactivity");
  const EffectModule = await import("effect/Effect");
  state.threadShells = AtomModule.make<ReadonlyArray<unknown>>([]).pipe(AtomModule.keepAlive);
  return {
    threadEnvironment: {
      startTurn: state.command(EffectModule, state.start),
      updateMetadata: state.command(EffectModule, state.metadata),
      setRuntimeMode: state.command(EffectModule, state.runtime),
      setInteractionMode: state.command(EffectModule, state.interaction),
    },
    environmentThreadShells: { threadShellsAtom: state.threadShells },
    threadFamilies: {
      mount: vi.fn(() => () => {}),
      familyAtom: () => AtomModule.make(AsyncResultModule.success({})),
      refresh: vi.fn(),
    },
    environmentThreadDetails: { stateAtom: () => AtomModule.make(null) },
  };
});

vi.mock("./git", async () => ({
  gitEnvironment: {
    preparePullRequestThread: state.command(await import("effect/Effect"), state.checkout),
  },
}));
vi.mock("../lib/uuid", () => ({ uuidv4: () => "uuid", randomHex: () => "abcd" }));
vi.mock("../lib/attachmentUpload", () => ({ prepareTurnAttachments: state.prepare }));
vi.mock("./composer-attachment-uploads", () => ({ uploadComposerAttachmentShared: vi.fn() }));
vi.mock("./thread-outbox", async () => {
  const { createThreadOutboxManager } = await import("./thread-outbox-manager");
  const { appAtomRegistry: registry } = await import("./atom-registry");
  state.manager = createThreadOutboxManager({
    registry,
    storage: {
      load: async () => ({ messages: [], errors: [] }),
      write: async () => {},
      remove: async () => {},
    },
  });
  return {
    threadOutboxManager: state.manager,
    threadOutboxRevision: (id: MessageId) => state.manager.revisionOf(id),
    confirmThreadOutboxMessageQueued: (message: QueuedThreadMessage) =>
      state.manager.confirmQueued(message),
    updateThreadOutboxMessage: (message: QueuedThreadMessage, revision?: number) =>
      state.manager.update(message, revision),
  };
});
vi.mock("./thread-outbox-removal", () => ({
  removeThreadOutboxMessage: (message: QueuedThreadMessage, revision?: number) =>
    state.manager.remove(message, revision),
}));
vi.mock("./use-thread-outbox", async () => {
  const { Atom: AtomModule } = await import("effect/reactivity");
  return {
    editingQueuedMessageIdsAtom: AtomModule.make({}).pipe(AtomModule.keepAlive),
    dispatchingQueuedMessageIdsAtom: AtomModule.make<Readonly<Record<MessageId, true>>>({}).pipe(
      AtomModule.keepAlive,
    ),
    retryingQueuedMessageIdsAtom: AtomModule.make({}).pipe(AtomModule.keepAlive),
    threadOutboxShellStatusesAtom: AtomModule.make(new Map([["secondary", "live"]])),
  };
});
vi.mock("./use-composer-drafts", async () => {
  const { Atom: AtomModule } = await import("effect/reactivity");
  return {
    composerDraftsAtom: AtomModule.make({}),
    removeDeliveredCloudQueuedMessage: async () => {},
    appendComposerDraftAttachments: vi.fn(),
    flushComposerDrafts: vi.fn(async () => {}),
    getComposerDraftSnapshot: vi.fn(() => ({ text: state.draftText, attachments: [] })),
    mergeComposerDraftContent: state.mergeDraft,
    replaceComposerDraftAttachments: vi.fn(),
    setFreshSessionPending: vi.fn(),
    undoComposerDraftMerge: vi.fn(async () => {}),
    updateComposerDraftSettings: state.updateDraftSettings,
    waitForComposerDraftsLoaded: vi.fn(async () => {}),
  };
});

import { appAtomRegistry } from "./atom-registry";
import { restoredNewTaskDraftKey } from "./new-task-draft-key";
import { environmentSession } from "./session";
import { createThreadOutboxDelivery } from "./threadOutboxDelivery";
import { dispatchingQueuedMessageIdsAtom, editingQueuedMessageIdsAtom } from "./use-thread-outbox";

const makeAutoServerConfig = (options?: {
  readonly hideCodexModel?: boolean;
  readonly codexSupportedRuntimeModes?: ReadonlyArray<"approval-required" | "full-access">;
}) => ({
  shellThreadFamilies: false,
  environment: {
    capabilities: {
      autoRouting: true,
      multiAgentRouting: true,
      leadMultiAgentRouting: true,
    },
  },
  providers: [
    {
      instanceId: disabledInstanceId,
      driver: "claudeAgent",
      displayName: "Claude",
      enabled: true,
      installed: true,
      status: "ready",
      auth: { status: "authenticated" },
      models: [{ slug: "claude-sonnet-5", name: "Sonnet", isCustom: false, capabilities: null }],
    },
    {
      instanceId: codexInstanceId,
      driver: "codex",
      displayName: "Codex",
      enabled: true,
      installed: true,
      status: "ready",
      auth: { status: "authenticated" },
      supportsMcpTools: true,
      ...(options?.codexSupportedRuntimeModes === undefined
        ? {}
        : { supportedRuntimeModes: options.codexSupportedRuntimeModes }),
      models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
    },
  ],
  settings: {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: {
      [disabledInstanceId]: { driver: "claudeAgent", enabled: true },
      [codexInstanceId]: { driver: "codex", enabled: true },
    },
    providerModelPreferences:
      options?.hideCodexModel === true
        ? { [codexInstanceId]: { hiddenModels: ["gpt-5.4"], customModels: [] } }
        : {},
    autoOrchestration: {
      ...DEFAULT_SERVER_SETTINGS.autoOrchestration,
      enabled: true,
      defaultExecutionMode: "auto",
    },
    projectSettingsOverrides: {
      [projectId]: {
        providerInstances: {
          [disabledInstanceId]: { enabled: false },
        },
      },
    },
  },
});

const remaining = () =>
  Object.values(appAtomRegistry.get(state.manager.queuedMessagesByThreadKeyAtom)).flat();

function setOperateGrant(granted: boolean): void {
  const sessionAtom = environmentSession.sessionStateAtom(secondaryEnvironmentId);
  appAtomRegistry.set(sessionAtom as unknown as Atom.Writable<boolean>, granted);
}

function setServerConfig(config: unknown): void {
  appAtomRegistry.set(state.configAtom, config);
  appAtomRegistry.set(state.configsMapAtom, new Map([["secondary", config]]));
}

function runDrain() {
  const settled = Promise.withResolvers<void>();
  const release = appAtomRegistry.subscribe(dispatchingQueuedMessageIdsAtom, (ids) => {
    if (Object.keys(ids).length === 0) settled.resolve();
  });
  if (state.delivery !== null) {
    state.delivery.drain();
  } else {
    const delivery = createThreadOutboxDelivery();
    state.delivery = delivery;
    state.cleanups.push(() => {
      delivery.dispose();
      state.delivery = null;
    });
  }
  return settled.promise.finally(release);
}

const existingThread = (runtimeMode: "approval-required" | "full-access") => ({
  environmentId: secondaryEnvironmentId,
  id: ThreadId.make("thread-auto"),
  projectId,
  modelSelection: { instanceId: disabledInstanceId, model: "claude-sonnet-5" },
  runtimeMode,
  interactionMode: "default",
  worktreePath: null,
  session: null,
  runtime: null,
});

const queuedMessage = (overrides: Partial<QueuedThreadMessage> = {}): QueuedThreadMessage => ({
  environmentId: secondaryEnvironmentId,
  threadId: ThreadId.make("thread-auto"),
  commandId: CommandId.make("cmd-auto"),
  messageId: MessageId.make("msg-auto"),
  text: "Inspect auth and suggest improvements",
  attachments: [],
  executionMode: "auto",
  runtimeMode: "approval-required",
  createdAt: "2026-12-01T12:00:00.000Z",
  ...overrides,
});

beforeEach(() => {
  setOperateGrant(true);
  state.draftText = "Keep this draft separate";
  appAtomRegistry.set(state.projectsAtom, [
    { environmentId: secondaryEnvironmentId, id: projectId, workspaceRoot: "/repo" },
  ]);
  appAtomRegistry.set(state.threadShells, [existingThread("approval-required")]);
  appAtomRegistry.set(state.manager.queuedMessagesByThreadKeyAtom, {});
  appAtomRegistry.set(dispatchingQueuedMessageIdsAtom, {});
  appAtomRegistry.set(editingQueuedMessageIdsAtom, {});
  state.mergeDraft.mockReset().mockImplementation(async (_key: string, input: { text: string }) => {
    state.draftText += `\n${input.text}`;
  });
  state.updateDraftSettings.mockReset();
  for (const command of [
    state.start,
    state.metadata,
    state.runtime,
    state.interaction,
    state.checkout,
  ]) {
    command.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  }
  state.start.mockResolvedValue(AsyncResult.success({}));
  state.prepare.mockReset().mockImplementation(({ attachments }) =>
    Effect.succeed({
      status: "ready",
      attachments: [],
      draftAttachments: attachments,
      pendingAttachmentIds: [],
    }),
  );
});

afterEach(() => {
  state.cleanups.splice(0).forEach((cleanup) => cleanup());
});

describe("thread outbox Auto / Multi-Agent availability guards", () => {
  it("delivers Auto sends on existing threads and new tasks when the baseline provider is disabled but an eligible replacement exists", async () => {
    setServerConfig(makeAutoServerConfig());
    await state.manager.enqueue(queuedMessage());
    await runDrain();

    expect(state.start).toHaveBeenCalledOnce();
    expect(state.start.mock.calls[0]?.[0].input).toMatchObject({
      executionMode: "auto",
      threadId: "thread-auto",
    });
    expect(state.mergeDraft).not.toHaveBeenCalled();
    expect(remaining()).toEqual([]);

    state.start.mockClear();
    await state.manager.enqueue(
      queuedMessage({
        threadId: ThreadId.make("new-auto-thread"),
        messageId: MessageId.make("msg-create"),
        commandId: CommandId.make("cmd-create"),
        modelSelection: { instanceId: disabledInstanceId, model: "claude-sonnet-5" },
        creation: {
          projectId,
          projectCwd: "/repo",
          workspaceMode: "local",
          branch: null,
          worktreePath: null,
        },
      }),
    );
    await runDrain();

    expect(state.start).toHaveBeenCalledOnce();
    expect(state.start.mock.calls[0]?.[0].input).toMatchObject({
      executionMode: "auto",
      threadId: "new-auto-thread",
    });
    expect(state.mergeDraft).not.toHaveBeenCalled();
    expect(remaining()).toEqual([]);
  });

  it("restores Auto sends when the only replacement provider has only hidden models", async () => {
    setServerConfig(makeAutoServerConfig({ hideCodexModel: true }));
    await state.manager.enqueue(queuedMessage());
    await runDrain();

    expect(state.start).not.toHaveBeenCalled();
    expect(state.mergeDraft).toHaveBeenCalledOnce();
    expect(remaining()).toEqual([]);
  });

  it("restores Auto sends on approval-required threads when the only replacement supports full-access only", async () => {
    setServerConfig(makeAutoServerConfig({ codexSupportedRuntimeModes: ["full-access"] }));
    await state.manager.enqueue(queuedMessage({ runtimeMode: "approval-required" }));
    await runDrain();

    expect(state.start).not.toHaveBeenCalled();
    expect(state.mergeDraft).toHaveBeenCalledOnce();
    expect(remaining()).toEqual([]);
  });

  it("restores explicit executionMode and executionModeDefault when a rejected new task recovers to a draft", async () => {
    setServerConfig(makeAutoServerConfig());
    const createdMessageId = MessageId.make("msg-rejected-manual-new-task");
    await state.manager.enqueue(
      queuedMessage({
        threadId: ThreadId.make("new-manual-thread"),
        messageId: createdMessageId,
        commandId: CommandId.make("cmd-rejected-manual"),
        executionMode: "manual",
        modelSelection: { instanceId: disabledInstanceId, model: "claude-sonnet-5" },
        creation: {
          projectId,
          projectCwd: "/repo",
          workspaceMode: "local",
          branch: null,
          worktreePath: null,
        },
      }),
    );
    await runDrain();

    expect(state.start).not.toHaveBeenCalled();
    expect(state.mergeDraft).toHaveBeenCalledOnce();
    expect(state.updateDraftSettings).toHaveBeenCalledWith(
      restoredNewTaskDraftKey(createdMessageId),
      expect.objectContaining({
        executionMode: "manual",
        executionModeDefault: "auto",
      }),
    );
    expect(remaining()).toEqual([]);

    state.mergeDraft.mockClear();
    state.updateDraftSettings.mockClear();
    const explicitDefaultMessageId = MessageId.make("msg-rejected-explicit-default");
    await state.manager.enqueue(
      queuedMessage({
        threadId: ThreadId.make("new-manual-thread-explicit-default"),
        messageId: explicitDefaultMessageId,
        commandId: CommandId.make("cmd-rejected-explicit-default"),
        executionMode: "manual",
        executionModeDefault: "multi-agent",
        modelSelection: { instanceId: disabledInstanceId, model: "claude-sonnet-5" },
        creation: {
          projectId,
          projectCwd: "/repo",
          workspaceMode: "local",
          branch: null,
          worktreePath: null,
        },
      }),
    );
    await runDrain();

    expect(state.updateDraftSettings).toHaveBeenCalledWith(
      restoredNewTaskDraftKey(explicitDefaultMessageId),
      expect.objectContaining({
        executionMode: "manual",
        executionModeDefault: "multi-agent",
      }),
    );
    expect(remaining()).toEqual([]);
  });
});
