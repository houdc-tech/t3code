import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  DEFAULT_AUTO_ORCHESTRATION_SETTINGS,
  type ManagedPolicySummary,
  type ModelSelection,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type RuntimeMode,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { acpPermissionDisposition } from "@t3tools/provider-acp/server/clientPolicy";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";

const projectId = ProjectId.make("project:runtime-policy");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = {
  instanceId: providerInstanceId,
  model: "gpt-5.5",
} satisfies ModelSelection;

function makeThread(input: {
  readonly now: DateTime.Utc;
  readonly worktreePath: string | null;
  readonly runtimeMode?: RuntimeMode;
}): OrchestrationV2AppThread {
  const threadId = ThreadId.make("thread:runtime-policy");
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: "Runtime policy",
    providerInstanceId,
    modelSelection,
    runtimeMode: input.runtimeMode ?? "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: input.worktreePath,
    activeProviderThreadId: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId,
    },
    forkedFrom: null,
    createdAt: input.now,
    updatedAt: input.now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

const grokInstanceId = ProviderInstanceId.make("grok");
const antigravityInstanceId = ProviderInstanceId.make("antigravity");
const supportedRuntimeModesByInstance = new Map<ProviderInstanceId, ReadonlyArray<RuntimeMode>>([
  [grokInstanceId, ["approval-required", "auto", "full-access"]],
  [antigravityInstanceId, ["approval-required", "auto-accept-edits", "full-access"]],
]);
const providerInstanceFor = (instanceId: ProviderInstanceId) =>
  ({
    snapshot: {
      getSnapshot: Effect.succeed({
        supportedRuntimeModes: supportedRuntimeModesByInstance.get(instanceId),
      } as ServerProvider),
    },
  }) as ProviderInstance;

const noWorkspace = { folders: [], extraRoots: [] };
const trackedWorkspace = {
  folders: [
    { name: "api", path: "/project-root/api", isGitRepository: true },
    { name: "docs", path: "/elsewhere/docs", isGitRepository: false },
  ],
  extraRoots: ["/elsewhere/docs"],
};

const layerWorkspaceFoldersTest = Layer.mock(WorkspaceFolders.WorkspaceFolders)({
  forThread: (input) =>
    Effect.succeed(input.worktreePath === null ? trackedWorkspace : noWorkspace),
});

const layerWithPolicy = (
  policy?: ManagedPolicySummary,
  layerWorkspaceFolders: Layer.Layer<WorkspaceFolders.WorkspaceFolders> = layerWorkspaceFoldersTest,
) =>
  RuntimePolicy.layerFromProjectStore.pipe(
    Layer.provide(ServerSettings.layerTest({}, policy)),
    Layer.provide(layerWorkspaceFolders),
    Layer.provide(
      Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
        getInstance: (instanceId) => Effect.succeed(providerInstanceFor(instanceId)),
        listInstances: Effect.succeed([]),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.never,
      }),
    ),
    Layer.provide(
      Layer.mock(ProjectStore.ProjectStoreV2)({
        get: () =>
          Effect.succeedSome({
            projectId,
            title: "Project",
            workspaceRoot: "/project-root",
            defaultModelSelection: null,
            defaultThreadEnvMode: null,
            hasCustomTitle: false,
            autoPull: false,
            faviconPath: null,
            projectIcon: null,
            scripts: [],
            trackedFolders: [],
            pinnedAt: null,
            archivedAt: null,
            createdAt: "2026-06-21T00:00:00.000Z",
            updatedAt: "2026-06-21T00:00:00.000Z",
            deletedAt: null,
          }),
      }),
    ),
  );

const layerTest = layerWithPolicy();

// The real folder resolution over a recorded task folder, for a project that tracks `/tracked/api`.
const layerTaskFolderStore = TaskFolderStore.layer.pipe(
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(NodeServices.layer),
);
const layerTaskFolderPolicy = layerWithPolicy(
  undefined,
  WorkspaceFolders.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerTaskFolderStore,
        Layer.mock(GitVcsDriver.GitVcsDriver)({}),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          get: () =>
            Effect.succeedSome({
              projectId,
              workspaceRoot: "/project-root",
              trackedFolders: [{ name: "api", path: "/tracked/api" }],
            } as never),
        }),
      ),
    ),
    Layer.provide(NodeServices.layer),
    Layer.orDie,
  ),
).pipe(Layer.provideMerge(layerTaskFolderStore));

it.layer(layerTest)("RuntimePolicyV2", (it) => {
  it.effect("asks for Antigravity command approval when a stored Auto thread falls back", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const resolve = (runtimeMode: RuntimeMode) =>
        policy.resolve({
          thread: makeThread({ now, worktreePath: null, runtimeMode }),
          modelSelection: { instanceId: antigravityInstanceId, model: "test-model" },
        });
      const request = {
        sessionId: "session-1",
        toolCall: { toolCallId: "command-1", title: "Run command", kind: "execute" as const },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" as const }],
      };
      const auto = yield* resolve("auto");
      assert.equal(auto.runtimeMode, "approval-required");
      assert.equal(acpPermissionDisposition(auto, request), "ask");
      assert.equal(acpPermissionDisposition(yield* resolve("auto-accept-edits"), request), "ask");
      assert.equal(acpPermissionDisposition(yield* resolve("full-access"), request), "allow");
    }),
  );

  it.effect("runs a mode the provider does not offer in Supervised", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const modeFor = (instanceId: ProviderInstanceId, runtimeMode: RuntimeMode) =>
        policy
          .resolve({
            thread: makeThread({ now, worktreePath: null, runtimeMode }),
            modelSelection: { instanceId, model: "test-model" },
          })
          .pipe(Effect.map((resolved) => resolved.runtimeMode));

      assert.equal(yield* modeFor(grokInstanceId, "auto-accept-edits"), "approval-required");
      assert.equal(yield* modeFor(grokInstanceId, "auto"), "auto");
      assert.equal(yield* modeFor(grokInstanceId, "full-access"), "full-access");
      assert.equal(yield* modeFor(providerInstanceId, "auto-accept-edits"), "auto-accept-edits");
    }),
  );

  it.effect("carries tracked folders only for a thread in the project's own checkout", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const resolve = (worktreePath: string | null) =>
        policy.resolve({ thread: makeThread({ now, worktreePath }), modelSelection });

      assert.deepEqual((yield* resolve(null)).workspace, trackedWorkspace);
      assert.notProperty(yield* resolve("/work"), "workspace");
    }),
  );
});

it.layer(layerTaskFolderPolicy)("RuntimePolicyV2 in a task folder", (it) => {
  it.effect("reaches the task folder's worktrees, never the checkouts they were made from", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const taskFolders = yield* TaskFolderStore.TaskFolderStore;
      const worktreePath = "/worktrees/task/project-root";
      yield* taskFolders.put({
        root: "/worktrees/task",
        projectId,
        projectRoot: "/project-root",
        anchor: "/",
        projectPath: worktreePath,
        projectIsWorktree: true,
        repositories: [
          {
            repositoryPath: "/tracked/api",
            worktreePath: "/worktrees/task/tracked/api",
            name: "api",
          },
        ],
      });

      const { workspace } = yield* policy.resolve({
        thread: makeThread({ now: yield* DateTime.now, worktreePath }),
        modelSelection,
      });

      assert.deepEqual(
        { folders: workspace?.folders.map((folder) => folder.path), roots: workspace?.extraRoots },
        { folders: ["/worktrees/task/tracked/api"], roots: ["/worktrees/task/tracked/api"] },
      );
    }),
  );
});

it.layer(
  layerWithPolicy({
    organization: "Example Corp",
    lockedSettings: [],
    limits: { maxRuntimeMode: "auto-accept-edits" },
  }),
)("RuntimePolicyV2 under a runtime mode ceiling", (it) => {
  it.effect("refuses to start a turn above the ceiling, such as one resumed after a restart", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const resolve = (runtimeMode: RuntimeMode) =>
        policy.resolve({
          thread: makeThread({ now, worktreePath: "/work", runtimeMode }),
          modelSelection,
        });

      const refused = yield* resolve("full-access").pipe(Effect.flip);
      assert.equal(refused._tag, "RuntimePolicyAboveCeilingError");
      assert.equal(
        refused.message,
        "Example Corp limits threads to Auto-accept edits. Switch this thread's mode to continue.",
      );
      const allowed = yield* resolve("auto-accept-edits");
      assert.equal(allowed.runtimeMode, "auto-accept-edits");
      assert.equal(allowed.maxRuntimeMode, "auto-accept-edits");
    }),
  );
});

const makeProviderStub = (input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: string;
  readonly enabled?: boolean;
  readonly unauthenticated?: boolean;
}) =>
  ({
    instanceId: input.instanceId,
    driverKind: ProviderDriverKind.make(input.driver),
    snapshot: {
      getSnapshot: Effect.succeed({
        instanceId: input.instanceId,
        driver: ProviderDriverKind.make(input.driver),
        enabled: input.enabled ?? true,
        installed: true,
        auth: { status: input.unauthenticated ? "unauthenticated" : "authenticated" },
        status: input.enabled === false ? "disabled" : "ready",
        version: null,
        checkedAt: "2026-11-27T00:00:00.000Z",
        supportedRuntimeModes: supportedRuntimeModesByInstance.get(input.instanceId) ?? [
          "approval-required",
          "auto-accept-edits",
          "full-access",
        ],
        slashCommands: [],
        skills: [],
        models: [],
      } as ServerProvider),
    },
  }) as ProviderInstance;

const collaborationLayer = (input: {
  readonly instances: ReadonlyArray<ReturnType<typeof makeProviderStub>>;
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
}) =>
  RuntimePolicy.layerFromProjectStore.pipe(
    Layer.provide(ServerSettings.layerTest(input.settings ?? {})),
    Layer.provide(layerWorkspaceFoldersTest),
    Layer.provide(
      Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
        getInstance: (instanceId) =>
          Effect.succeed(input.instances.find((entry) => entry.instanceId === instanceId)),
        listInstances: Effect.succeed(input.instances),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.never,
      }),
    ),
    Layer.provide(
      Layer.mock(ProjectStore.ProjectStoreV2)({
        get: () =>
          Effect.succeedSome({
            projectId,
            title: "Project",
            workspaceRoot: "/project-root",
            defaultModelSelection: null,
            defaultThreadEnvMode: null,
            hasCustomTitle: false,
            autoPull: false,
            faviconPath: null,
            projectIcon: null,
            scripts: [],
            trackedFolders: [],
            pinnedAt: null,
            archivedAt: null,
            createdAt: "2026-06-21T00:00:00.000Z",
            updatedAt: "2026-06-21T00:00:00.000Z",
            deletedAt: null,
          }),
      }),
    ),
  );

it.effect(
  "resolves orchestrationCollaboration for Lead Multi-Agent and Antigravity Orchestrator",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const antigravity = makeProviderStub({
        instanceId: antigravityInstanceId,
        driver: "antigravity",
      });
      const codex = makeProviderStub({ instanceId: providerInstanceId, driver: "codex" });
      const disabledCodex = makeProviderStub({
        instanceId: providerInstanceId,
        driver: "codex",
        enabled: false,
      });
      const topThread = makeThread({ now, worktreePath: "/work" });
      const childThread: OrchestrationV2AppThread = {
        ...topThread,
        id: ThreadId.make("thread:child"),
        lineage: {
          parentThreadId: topThread.id,
          relationshipToParent: "subagent",
          rootThreadId: topThread.id,
        },
      };
      const orchestratorSelection = {
        instanceId: antigravityInstanceId,
        model: "gemini-pro-orchestrator-neon",
      };
      const resolveWith = <E>(
        layer: Layer.Layer<RuntimePolicy.RuntimePolicyV2, E>,
        args: Parameters<RuntimePolicy.RuntimePolicyV2Shape["resolve"]>[0],
      ) =>
        Effect.gen(function* () {
          const policy = yield* RuntimePolicy.RuntimePolicyV2;
          return yield* policy.resolve(args);
        }).pipe(Effect.provide(layer));

      const multiWithPeer = yield* resolveWith(
        collaborationLayer({ instances: [antigravity, codex] }),
        {
          thread: topThread,
          modelSelection: orchestratorSelection,
          autoRouting: {
            taskType: "code_edit",
            mode: "multi-agent",
            strategy: "lead",
            reason: "lead_model",
          },
        },
      );
      assert.equal(multiWithPeer.orchestrationCollaboration, "cross-provider");
      assert.deepEqual(multiWithPeer.orchestrationReviewPolicy, {
        mode: "when-writing",
        maxReviewRounds: 2,
      });

      const multiSingleProvider = yield* resolveWith(
        collaborationLayer({
          instances: [antigravity, disabledCodex],
          settings: {
            autoOrchestration: {
              ...DEFAULT_AUTO_ORCHESTRATION_SETTINGS,
              reviewPolicy: "always",
              maxReviewRounds: 1,
            },
          },
        }),
        {
          thread: topThread,
          modelSelection: orchestratorSelection,
          autoRouting: {
            taskType: "code_edit",
            mode: "multi-agent",
            strategy: "lead",
            reason: "lead_model",
          },
        },
      );
      assert.equal(multiSingleProvider.orchestrationCollaboration, "multi-agent");
      assert.deepEqual(multiSingleProvider.orchestrationReviewPolicy, {
        mode: "always",
        maxReviewRounds: 1,
      });

      const manualOrchestratorWithPeer = yield* resolveWith(
        collaborationLayer({ instances: [antigravity, codex] }),
        { thread: topThread, modelSelection: orchestratorSelection },
      );
      assert.equal(manualOrchestratorWithPeer.orchestrationCollaboration, "cross-provider");

      const manualOrchestratorSingleProvider = yield* resolveWith(
        collaborationLayer({ instances: [antigravity] }),
        { thread: topThread, modelSelection: orchestratorSelection },
      );
      assert.isUndefined(manualOrchestratorSingleProvider.orchestrationCollaboration);

      const manualOrchestratorCrossDisabled = yield* resolveWith(
        collaborationLayer({
          instances: [antigravity, codex],
          settings: {
            autoOrchestration: {
              ...DEFAULT_AUTO_ORCHESTRATION_SETTINGS,
              allowCrossProviderDelegation: false,
            },
          },
        }),
        { thread: topThread, modelSelection: orchestratorSelection },
      );
      assert.isUndefined(manualOrchestratorCrossDisabled.orchestrationCollaboration);

      const manualOrchestratorAutoDisabled = yield* resolveWith(
        collaborationLayer({
          instances: [antigravity, codex],
          settings: {
            autoOrchestration: {
              ...DEFAULT_AUTO_ORCHESTRATION_SETTINGS,
              enabled: false,
            },
          },
        }),
        { thread: topThread, modelSelection: orchestratorSelection },
      );
      assert.isUndefined(manualOrchestratorAutoDisabled.orchestrationCollaboration);

      const manualPlainModel = yield* resolveWith(
        collaborationLayer({ instances: [antigravity, codex] }),
        { thread: topThread, modelSelection },
      );
      assert.isUndefined(manualPlainModel.orchestrationCollaboration);
      assert.isUndefined(manualPlainModel.orchestrationReviewPolicy);

      const childTurn = yield* resolveWith(
        collaborationLayer({ instances: [antigravity, codex] }),
        {
          thread: childThread,
          modelSelection: orchestratorSelection,
          autoRouting: {
            taskType: "code_edit",
            mode: "multi-agent",
            strategy: "lead",
            reason: "lead_model",
          },
        },
      );
      assert.isUndefined(childTurn.orchestrationCollaboration);
      assert.isUndefined(childTurn.orchestrationReviewPolicy);

      const forkThread: OrchestrationV2AppThread = {
        ...topThread,
        id: ThreadId.make("thread:fork"),
        lineage: {
          parentThreadId: topThread.id,
          relationshipToParent: "fork",
          rootThreadId: topThread.id,
        },
      };
      const forkTurn = yield* resolveWith(collaborationLayer({ instances: [antigravity, codex] }), {
        thread: forkThread,
        modelSelection: orchestratorSelection,
        autoRouting: {
          taskType: "code_edit",
          mode: "multi-agent",
          strategy: "lead",
          reason: "lead_model",
        },
      });
      assert.equal(forkTurn.orchestrationCollaboration, "cross-provider");
      assert.deepEqual(forkTurn.orchestrationReviewPolicy, {
        mode: "when-writing",
        maxReviewRounds: 2,
      });

      const delegatedTurn = yield* resolveWith(
        collaborationLayer({ instances: [antigravity, codex] }),
        {
          thread: {
            ...topThread,
            delegatedFrom: {} as NonNullable<OrchestrationV2AppThread["delegatedFrom"]>,
          },
          modelSelection: orchestratorSelection,
          autoRouting: {
            taskType: "code_edit",
            mode: "multi-agent",
            strategy: "lead",
            reason: "lead_model",
          },
        },
      );
      assert.isUndefined(delegatedTurn.orchestrationCollaboration);
      assert.isUndefined(delegatedTurn.orchestrationReviewPolicy);
    }),
);
