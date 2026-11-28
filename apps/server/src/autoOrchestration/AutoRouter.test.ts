import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  DEFAULT_AUTO_ORCHESTRATION_SETTINGS,
  GitCommandError,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  TextGenerationError,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { decodeJsonReply } from "@t3tools/provider-core/server/textGenerationOperations";

import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as AgentCapabilityRegistry from "./AgentCapabilityRegistry.ts";
import * as AutoOrchestrationStore from "./AutoOrchestrationStore.ts";
import * as AutoRouter from "./AutoRouter.ts";

const baselineId = ProviderInstanceId.make("first");
const alternativeId = ProviderInstanceId.make("second");
const project = ProjectId.make("routing-project");
const configured = {
  [baselineId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
  [alternativeId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
};

const provider = (instanceId: ProviderInstanceId): ServerProvider => ({
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  auth: { status: "authenticated" },
  status: "ready",
  version: null,
  checkedAt: "2026-11-27T00:00:00Z",
  supportedRuntimeModes: ["approval-required"],
  slashCommands: [],
  skills: [],
  models: [
    { slug: "fast", name: "Fast", isCustom: false, isDefault: true, capabilities: null },
    {
      slug: "capable",
      name: "Capable",
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "effort",
            label: "Effort",
            role: "reasoning",
            type: "select",
            options: [
              { id: "high", label: "High" },
              { id: "low", label: "Low" },
            ],
          },
        ],
      },
    },
  ],
});

const policy = {
  ...DEFAULT_AUTO_ORCHESTRATION_SETTINGS,
  providerPolicies: {
    [alternativeId]: { priority: 1, enabledForAuto: true, preferredModel: "capable" },
  },
};

function routerLayer(
  cooldown: boolean,
  modelReply?: string,
  overrides?: Partial<
    Pick<typeof DEFAULT_AUTO_ORCHESTRATION_SETTINGS, "taskPreferences" | "autoEscalateToMultiAgent">
  >,
) {
  return AutoRouter.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ServerSettings.layerTest({
          providerInstances: configured,
          projectSettingsOverrides: {
            [project]: {
              autoOrchestration: {
                ...policy,
                ...overrides,
                defaultExecutionMode: "auto",
                ...(modelReply === undefined
                  ? {}
                  : {
                      routerModelSelection: {
                        instanceId: ProviderInstanceId.make("classifier"),
                        model: "small",
                      },
                    }),
              },
            },
          },
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([provider(baselineId), provider(alternativeId)]),
        }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([baselineId, alternativeId]),
        }),
        Layer.mock(TextGenerators.TextGenerators)({
          runner: () =>
            Effect.succeed(
              modelReply === undefined
                ? undefined
                : (request) => decodeJsonReply(request, "Fixture", modelReply),
            ),
        }),
        Layer.succeed(AgentCapabilityRegistry.AgentCapabilityRegistry, {
          quotaSnapshot: Effect.succeed({
            nowMs: 100,
            sources: [],
            cooldowns: cooldown
              ? new Map([
                  [
                    baselineId,
                    new Map([
                      ["fast", 120],
                      ["capable", 120],
                    ]),
                  ],
                ])
              : new Map(),
          }),
        }),
      ),
    ),
  );
}
const input = {
  projectId: project,
  preference: "inherit",
  baseline: { instanceId: baselineId, model: "fast" },
  runtimeMode: "approval-required",
  cwd: null,
  text: "Explain this output.",
} as const;

it.effect(
  "keeps simple follow-ups on the current model and uses the project priority for architecture",
  () =>
    Effect.gen(function* () {
      const router = yield* AutoRouter.AutoRouter;
      const simple = yield* router.select(input);
      assert.deepEqual(simple, {
        modelSelection: input.baseline,
        decision: { taskType: "qa", reason: "current_model" },
      });
      const complex = yield* router.select({
        ...input,
        text: "Design an architecture for this feature.",
      });
      assert.deepEqual(complex, {
        modelSelection: {
          instanceId: alternativeId,
          model: "capable",
          options: [{ id: "effort", value: "high" }],
        },
        decision: { taskType: "architecture", reason: "provider_priority" },
      });
      assert.isUndefined(yield* router.select({ ...input, preference: "manual" }));
      assert.isUndefined(
        yield* router.select({ ...input, projectId: ProjectId.make("manual-project") }),
      );
    }).pipe(Effect.provide(routerLayer(false))),
);

it.effect("uses an explicitly configured classifier only when rules are uncertain", () =>
  Effect.gen(function* () {
    const router = yield* AutoRouter.AutoRouter;
    const ambiguous = yield* router.select(input);
    assert.equal(ambiguous?.decision.classification, "model");
    assert.equal(ambiguous?.decision.taskType, "architecture");
    const clear = yield* router.select({ ...input, text: "Review the patch." });
    assert.equal(clear?.decision.taskType, "review");
    assert.isUndefined(clear?.decision.classification);
  }).pipe(Effect.provide(routerLayer(false, '{"taskType":"architecture","complex":true}'))),
);

it.effect("keeps the rules result when the classifier replies outside the supported schema", () =>
  Effect.gen(function* () {
    const router = yield* AutoRouter.AutoRouter;
    const selected = yield* router.select(input);
    assert.equal(selected?.decision.taskType, "qa");
    assert.isUndefined(selected?.decision.classification);
  }).pipe(Effect.provide(routerLayer(false, '{"taskType":"unsupported","complex":false}'))),
);

it.effect("uses the configured task backup when the primary cannot run", () =>
  Effect.gen(function* () {
    const router = yield* AutoRouter.AutoRouter;
    const selected = yield* router.select(input);
    assert.deepEqual(selected?.modelSelection, { instanceId: alternativeId, model: "fast" });
    assert.equal(selected?.decision.reason, "quota_fallback");
  }).pipe(
    Effect.provide(
      routerLayer(true, undefined, {
        taskPreferences: {
          qa: {
            primary: input.baseline,
            fallbacks: [{ instanceId: alternativeId, model: "fast" }],
          },
        },
      }),
    ),
  ),
);

it.effect("selects a fallback before execution without widening runtime modes", () =>
  Effect.gen(function* () {
    const router = yield* AutoRouter.AutoRouter;
    const selected = yield* router.select(input);
    assert.equal(selected?.modelSelection.instanceId, alternativeId);
    assert.equal(selected?.decision.reason, "quota_fallback");
    const unavailable = yield* router
      .select({ ...input, runtimeMode: "full-access" })
      .pipe(Effect.flip);
    assert.equal(unavailable.reason, "no_candidate");
  }).pipe(Effect.provide(routerLayer(true))),
);

it.effect("routes compound EN/ZH intents and real providers without supportedRuntimeModes", () =>
  Effect.gen(function* () {
    const router = yield* AutoRouter.AutoRouter;
    const implAndTest = yield* router.select({
      ...input,
      text: "Implement caching and run tests.",
      runtimeMode: "full-access",
    });
    assert.equal(implAndTest?.decision.taskType, "code_edit");
    assert.equal(implAndTest?.modelSelection.instanceId, alternativeId);

    const designAndImpl = yield* router.select({
      ...input,
      text: "Design and implement auth middleware.",
      runtimeMode: "full-access",
    });
    assert.equal(designAndImpl?.decision.taskType, "code_edit");
    assert.equal(designAndImpl?.modelSelection.instanceId, alternativeId);

    const addTests = yield* router.select({
      ...input,
      text: "Add unit tests for AutoRouter.",
    });
    assert.equal(addTests?.decision.taskType, "code_edit");

    const reviewChange = yield* router.select({
      ...input,
      text: "Review this change.",
    });
    assert.equal(reviewChange?.decision.taskType, "review");

    const zhDesignImplTest = yield* router.select({
      ...input,
      text: "设计并实现缓存层并补充测试",
    });
    assert.equal(zhDesignImplTest?.decision.taskType, "code_edit");

    const zhReviewFix = yield* router.select({
      ...input,
      text: "审查代码并修复问题",
    });
    assert.equal(zhReviewFix?.decision.taskType, "debug");
  }).pipe(
    Effect.provide(
      AutoRouter.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerSettings.layerTest({
              providerInstances: configured,
              projectSettingsOverrides: {
                [project]: {
                  autoOrchestration: {
                    ...policy,
                    defaultExecutionMode: "auto",
                  },
                },
              },
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([
                { ...provider(baselineId), supportedRuntimeModes: undefined },
                { ...provider(alternativeId), supportedRuntimeModes: undefined },
              ]),
            }),
            Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
              list: () => Effect.succeed([baselineId, alternativeId]),
            }),
            Layer.succeed(AgentCapabilityRegistry.AgentCapabilityRegistry, {
              quotaSnapshot: Effect.succeed({ nowMs: 100, sources: [], cooldowns: new Map() }),
            }),
          ),
        ),
      ),
    ),
  ),
);

it.effect(
  "preserves user baseline options when keeping current model and supports TextGeneration classifiers",
  () =>
    Effect.gen(function* () {
      const router = yield* AutoRouter.AutoRouter;
      const kept = yield* router.select({
        ...input,
        baseline: {
          instanceId: baselineId,
          model: "capable",
          options: [{ id: "effort", value: "high" }],
        },
        text: "Explain this output.",
      });
      assert.deepEqual(kept?.modelSelection, {
        instanceId: baselineId,
        model: "capable",
        options: [{ id: "effort", value: "high" }],
      });
      assert.equal(kept?.decision.classification, "model");
      assert.equal(kept?.decision.taskType, "qa");

      const failedFallback = yield* router.select({
        ...input,
        text: "Trigger classifier error.",
      });
      assert.equal(failedFallback?.decision.taskType, "qa");
      assert.isUndefined(failedFallback?.decision.classification);
    }).pipe(
      Effect.provide(
        AutoRouter.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerSettings.layerTest({
                providerInstances: configured,
                projectSettingsOverrides: {
                  [project]: {
                    autoOrchestration: {
                      ...policy,
                      defaultExecutionMode: "auto",
                      routerModelSelection: { instanceId: alternativeId, model: "capable" },
                    },
                  },
                },
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([provider(baselineId), provider(alternativeId)]),
              }),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                list: () => Effect.succeed([baselineId, alternativeId]),
              }),
              Layer.mock(TextGeneration.TextGeneration)({
                generateStructured: (req) => {
                  if (req.prompt.includes("Trigger classifier error")) {
                    return Effect.fail(
                      new TextGenerationError({ operation: "classifyAutoTask", detail: "boom" }),
                    );
                  }
                  const decode = Schema.decodeUnknownEffect(req.outputSchema);
                  return decode({ taskType: "qa", complex: false }).pipe(Effect.orDie);
                },
              }),
              Layer.succeed(AgentCapabilityRegistry.AgentCapabilityRegistry, {
                quotaSnapshot: Effect.succeed({ nowMs: 100, sources: [], cooldowns: new Map() }),
              }),
            ),
          ),
        ),
      ),
    ),
);

const eligibleRouterLayer = (
  extraLayers: ReadonlyArray<Layer.Layer<never, unknown, never>>,
  autoEscalateToMultiAgent = false,
) =>
  AutoRouter.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ServerSettings.layerTest({
          providerInstances: configured,
          projectSettingsOverrides: {
            [project]: {
              autoOrchestration: {
                ...policy,
                autoEscalateToMultiAgent,
                defaultExecutionMode: "auto",
              },
            },
          },
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([provider(baselineId), provider(alternativeId)]),
        }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([baselineId, alternativeId]),
        }),
        Layer.mock(TextGenerators.TextGenerators)({ runner: () => Effect.undefined }),
        Layer.succeed(AgentCapabilityRegistry.AgentCapabilityRegistry, {
          quotaSnapshot: Effect.succeed({ nowMs: 100, sources: [], cooldowns: new Map() }),
        }),
        ...(extraLayers as [Layer.Layer<never>, ...Layer.Layer<never>[]]),
      ),
    ),
  );

const expectRoutingError = (
  error: { readonly _tag: string; readonly reason?: AutoRouter.AutoRoutingError["reason"] },
  reason: AutoRouter.AutoRoutingError["reason"],
) => {
  assert.equal(error._tag, "AutoRoutingError");
  assert.equal(error.reason, reason);
};

it.effect(
  "rejects explicit multi-agent when durable storage, single repo, or git HEAD is missing",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-router-eligible-" });
      const durableStore = AutoOrchestrationStore.layerDatabase(path.join(tempDir, "auto.sqlite"));

      const nonDurable = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({ ...input, preference: "multi-agent" });
      }).pipe(
        Effect.provide(eligibleRouterLayer([AutoOrchestrationStore.layerDatabase(":memory:")])),
        Effect.flip,
      );
      expectRoutingError(nonDurable, "multi_unavailable");

      const multiRootProject = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({ ...input, preference: "multi-agent" });
      }).pipe(
        Effect.provide(
          eligibleRouterLayer([
            durableStore,
            Layer.mock(ProjectService.ProjectService)({
              getById: () =>
                Effect.succeedSome({
                  workspaceRoot: "/repo",
                  trackedFolders: [{ name: "extra", path: "/extra" }],
                } as never),
            }),
          ]),
        ),
        Effect.flip,
      );
      expectRoutingError(multiRootProject, "multi_requires_single_git_repo");

      const noHead = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({ ...input, preference: "multi-agent" });
      }).pipe(
        Effect.provide(
          eligibleRouterLayer([
            durableStore,
            Layer.mock(ProjectService.ProjectService)({
              getById: () =>
                Effect.succeedSome({
                  workspaceRoot: "/repo",
                  trackedFolders: [],
                } as never),
            }),
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              resolveCommit: () =>
                Effect.fail(
                  new GitCommandError({
                    operation: "resolveCommit",
                    command: "git rev-parse HEAD",
                    cwd: "/repo",
                    detail: "unknown revision HEAD",
                  }),
                ),
            }),
          ]),
        ),
        Effect.flip,
      );
      expectRoutingError(noHead, "multi_requires_single_git_repo");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "degrades auto escalation to single-agent selection when multi-agent prerequisites are absent",
  () =>
    Effect.gen(function* () {
      const selection = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          preference: "auto",
          text: "Redesign the architecture across multiple components, implement modules, and review.",
        });
      }).pipe(
        Effect.provide(
          eligibleRouterLayer([AutoOrchestrationStore.layerDatabase(":memory:")], true),
        ),
      );
      assert.isDefined(selection);
      assert.isUndefined(selection?.decision.mode);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "avoids multiple writer providers when selecting independent reviewers and honors runtime fallback toggle",
  () =>
    Effect.gen(function* () {
      const thirdId = ProviderInstanceId.make("third");
      const router = yield* AutoRouter.AutoRouter;

      const independent = yield* router.select({
        ...input,
        workerTaskType: "review",
        avoidProviders: [baselineId, alternativeId],
      });
      assert.equal(independent?.modelSelection.instanceId, thirdId);

      const sameProviderAllowed = yield* router.select({
        ...input,
        workerTaskType: "review",
        avoidProviders: [baselineId, alternativeId, thirdId],
      });
      assert.isDefined(sameProviderAllowed?.modelSelection.instanceId);

      const runtimeBlocked = yield* router.select({
        ...input,
        startupFallbackFrom: baselineId,
        fallbackKind: "runtime",
      });
      assert.isUndefined(runtimeBlocked);

      const startupStillAllowed = yield* router.select({
        ...input,
        startupFallbackFrom: baselineId,
        fallbackKind: "startup",
      });
      assert.isDefined(startupStillAllowed);
    }).pipe(
      Effect.provide(
        AutoRouter.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerSettings.layerTest({
                providerInstances: {
                  ...configured,
                  [ProviderInstanceId.make("third")]: {
                    driver: ProviderDriverKind.make("codex"),
                    enabled: true,
                  },
                },
                projectSettingsOverrides: {
                  [project]: {
                    autoOrchestration: {
                      ...policy,
                      defaultExecutionMode: "auto",
                      fallbackOnRuntimeFailure: false,
                      fallbackOnStartupFailure: true,
                      providerPolicies: {
                        [alternativeId]: { priority: 1, enabledForAuto: true },
                        [ProviderInstanceId.make("third")]: { priority: 50, enabledForAuto: true },
                      },
                    },
                  },
                },
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([
                  provider(baselineId),
                  provider(alternativeId),
                  provider(ProviderInstanceId.make("third")),
                ]),
              }),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                list: () =>
                  Effect.succeed([baselineId, alternativeId, ProviderInstanceId.make("third")]),
                get: () => Effect.succeed({ provisionsMcpOnSessionOpen: true } as never),
              }),
              Layer.succeed(AgentCapabilityRegistry.AgentCapabilityRegistry, {
                quotaSnapshot: Effect.succeed({ nowMs: 100, sources: [], cooldowns: new Map() }),
              }),
            ),
          ),
        ),
      ),
    ),
);
