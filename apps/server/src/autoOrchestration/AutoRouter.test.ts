import { assert, it } from "@effect/vitest";
import {
  ComposerContextId,
  DEFAULT_AUTO_ORCHESTRATION_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  TextGenerationError,
  type OrchestrationV2ProviderCapabilities,
  type ServerProvider,
} from "@t3tools/contracts";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { decodeJsonReply } from "@t3tools/provider-core/server/textGenerationOperations";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import * as AgentCapabilityRegistry from "./AgentCapabilityRegistry.ts";
import * as AutoRouter from "./AutoRouter.ts";

const mcpTools = (
  supportsMcpTools: boolean,
): Pick<OrchestrationV2ProviderCapabilities["tools"], "supportsMcpTools"> => ({ supportsMcpTools });

const decodeProjectRow = Schema.decodeUnknownSync(ProjectStore.ProjectRow);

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
          get: () => Effect.succeed({ provisionsMcpOnSessionOpen: true } as never),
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
              get: () =>
                Effect.succeed({
                  provisionsMcpOnSessionOpen: true,
                  getCapabilities: () => Effect.succeed({ tools: mcpTools(true) }),
                } as never),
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
                get: () => Effect.succeed({ provisionsMcpOnSessionOpen: true } as never),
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

const eligibleRouterLayer = (autoEscalateToMultiAgent = false) =>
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
          get: () => Effect.succeed({ provisionsMcpOnSessionOpen: true } as never),
        }),
        Layer.mock(TextGenerators.TextGenerators)({ runner: () => Effect.undefined }),
        Layer.succeed(AgentCapabilityRegistry.AgentCapabilityRegistry, {
          quotaSnapshot: Effect.succeed({ nowMs: 100, sources: [], cooldowns: new Map() }),
        }),
      ),
    ),
  );

it.effect(
  "routes explicit multi-agent as a lead coordinator even without git/durable prerequisites",
  () =>
    Effect.gen(function* () {
      const antigravityId = ProviderInstanceId.make("antigravity");
      const codexId = ProviderInstanceId.make("codex");
      const makeLeadProviders = () =>
        [
          {
            ...provider(codexId),
            driver: ProviderDriverKind.make("codex"),
            models: [
              {
                slug: "gpt-5.4",
                name: "GPT-5.4",
                isCustom: false,
                isDefault: true,
                capabilities: null,
              },
            ],
          },
          {
            ...provider(antigravityId),
            driver: ProviderDriverKind.make("antigravity"),
            models: [
              {
                slug: "gemini-pro-orchestrator-neon",
                name: "Gemini Orchestrator",
                isCustom: false,
                isDefault: true,
                capabilities: null,
              },
              {
                slug: "gemini-3-flash",
                name: "Gemini Flash",
                isCustom: false,
                capabilities: null,
              },
            ],
          },
        ] as const;

      const leadLayer = (options?: {
        readonly plannerModelSelection?: {
          readonly instanceId: ProviderInstanceId;
          readonly model: string;
        };
        readonly orchestratorCooldown?: boolean;
      }) =>
        AutoRouter.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerSettings.layerTest({
                providerInstances: {
                  [codexId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
                  [antigravityId]: {
                    driver: ProviderDriverKind.make("antigravity"),
                    enabled: true,
                  },
                },
                projectSettingsOverrides: {
                  [project]: {
                    autoOrchestration: {
                      ...DEFAULT_AUTO_ORCHESTRATION_SETTINGS,
                      defaultExecutionMode: "auto",
                      ...(options?.plannerModelSelection
                        ? { plannerModelSelection: options.plannerModelSelection }
                        : {}),
                      providerPolicies: {
                        [codexId]: { priority: 1, enabledForAuto: true },
                        [antigravityId]: { priority: 20, enabledForAuto: true },
                      },
                    },
                  },
                },
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([...makeLeadProviders()]),
              }),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                list: () => Effect.succeed([codexId, antigravityId]),
                get: () => Effect.succeed({ provisionsMcpOnSessionOpen: true } as never),
              }),
              Layer.mock(TextGenerators.TextGenerators)({ runner: () => Effect.undefined }),
              Layer.succeed(AgentCapabilityRegistry.AgentCapabilityRegistry, {
                quotaSnapshot: Effect.succeed({
                  nowMs: 100,
                  sources: [],
                  cooldowns: options?.orchestratorCooldown
                    ? new Map([[antigravityId, new Map([["gemini-pro-orchestrator-neon", 120]])]])
                    : new Map(),
                }),
              }),
            ),
          ),
        );

      const defaultOrchestrator = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          baseline: { instanceId: codexId, model: "gpt-5.4" },
          preference: "multi-agent",
          cwd: null,
        });
      }).pipe(Effect.provide(leadLayer()));
      assert.deepEqual(defaultOrchestrator, {
        modelSelection: { instanceId: antigravityId, model: "gemini-pro-orchestrator-neon" },
        decision: {
          taskType: "qa",
          mode: "multi-agent",
          strategy: "lead",
          reason: "lead_model",
        },
      });

      const explicitLeadPlanner = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          baseline: { instanceId: antigravityId, model: "gemini-3-flash" },
          preference: "multi-agent",
        });
      }).pipe(
        Effect.provide(
          leadLayer({
            plannerModelSelection: { instanceId: codexId, model: "gpt-5.4" },
          }),
        ),
      );
      assert.deepEqual(explicitLeadPlanner, {
        modelSelection: { instanceId: codexId, model: "gpt-5.4" },
        decision: {
          taskType: "qa",
          mode: "multi-agent",
          strategy: "lead",
          reason: "lead_model",
        },
      });

      const startupFallbackFromLead = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          baseline: { instanceId: codexId, model: "gpt-5.4" },
          preference: "multi-agent",
          startupFallbackFrom: antigravityId,
        });
      }).pipe(Effect.provide(leadLayer()));
      assert.equal(startupFallbackFromLead?.modelSelection.instanceId, codexId);
      assert.equal(startupFallbackFromLead?.decision.mode, "multi-agent");
      assert.equal(startupFallbackFromLead?.decision.strategy, "lead");

      const avoidedConfiguredLead = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          baseline: { instanceId: codexId, model: "gpt-5.4" },
          preference: "multi-agent",
          startupFallbackFrom: codexId,
        });
      }).pipe(
        Effect.provide(
          leadLayer({
            plannerModelSelection: { instanceId: codexId, model: "gpt-5.4" },
          }),
        ),
      );
      assert.equal(avoidedConfiguredLead?.modelSelection.instanceId, antigravityId);
      assert.equal(avoidedConfiguredLead?.decision.strategy, "lead");

      const orchestratorCoolingDown = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          baseline: { instanceId: codexId, model: "gpt-5.4" },
          preference: "multi-agent",
        });
      }).pipe(Effect.provide(leadLayer({ orchestratorCooldown: true })));
      assert.equal(orchestratorCoolingDown?.modelSelection.instanceId, codexId);
      assert.equal(orchestratorCoolingDown?.decision.strategy, "lead");

      const priorityBeatsCurrentOnSimpleLeadFallback = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          baseline: { instanceId: antigravityId, model: "gemini-3-flash" },
          preference: "multi-agent",
          text: "Explain how auth works.",
        });
      }).pipe(Effect.provide(leadLayer({ orchestratorCooldown: true })));
      assert.equal(priorityBeatsCurrentOnSimpleLeadFallback?.modelSelection.instanceId, codexId);
      assert.equal(priorityBeatsCurrentOnSimpleLeadFallback?.decision.mode, "multi-agent");
      assert.equal(priorityBeatsCurrentOnSimpleLeadFallback?.decision.strategy, "lead");
    }),
);

it.effect("escalates complex auto turns to Lead Multi-Agent without git prerequisites", () =>
  Effect.gen(function* () {
    const selection = yield* Effect.gen(function* () {
      const router = yield* AutoRouter.AutoRouter;
      return yield* router.select({
        ...input,
        preference: "auto",
        text: "Redesign the architecture across multiple components, implement modules, and review.",
      });
    }).pipe(Effect.provide(eligibleRouterLayer(true)));
    assert.isDefined(selection);
    assert.equal(selection?.decision.mode, "multi-agent");
    assert.equal(selection?.decision.strategy, "lead");
  }),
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

it.effect(
  "escalates short prompt with large extraInputChars to Lead Multi-Agent and favors allowedTaskTypes over current model",
  () =>
    Effect.gen(function* () {
      const codexId = ProviderInstanceId.make("codex");
      const escalated = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          baseline: { instanceId: baselineId, model: "fast" },
          preference: "auto",
          text: "确认一下这些问题",
          extraInputChars: 30_000,
        });
      }).pipe(
        Effect.provide(
          AutoRouter.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                ServerSettings.layerTest({
                  providerInstances: {
                    ...configured,
                    [codexId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
                  },
                  projectSettingsOverrides: {
                    [project]: {
                      autoOrchestration: {
                        ...policy,
                        defaultExecutionMode: "auto",
                        autoEscalateToMultiAgent: true,
                        plannerModelSelection: { instanceId: codexId, model: "capable" },
                      },
                    },
                  },
                }),
                Layer.mock(ProviderRegistry.ProviderRegistry)({
                  getProviders: Effect.succeed([
                    provider(baselineId),
                    provider(alternativeId),
                    provider(codexId),
                  ]),
                }),
                Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                  list: () => Effect.succeed([baselineId, alternativeId, codexId]),
                  get: () => Effect.succeed({ provisionsMcpOnSessionOpen: true } as never),
                }),
                Layer.mock(TextGenerators.TextGenerators)({ runner: () => Effect.undefined }),
                Layer.succeed(AgentCapabilityRegistry.AgentCapabilityRegistry, {
                  quotaSnapshot: Effect.succeed({ nowMs: 100, sources: [], cooldowns: new Map() }),
                }),
              ),
            ),
          ),
        ),
      );
      assert.equal(escalated?.modelSelection.instanceId, codexId);
      assert.equal(escalated?.decision.mode, "multi-agent");
      assert.equal(escalated?.decision.strategy, "lead");
      assert.equal(escalated?.decision.reason, "lead_model");

      const specialized = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          preference: "auto",
          text: "Review the patch.",
        });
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
                        ...DEFAULT_AUTO_ORCHESTRATION_SETTINGS,
                        defaultExecutionMode: "auto",
                        providerPolicies: {
                          [baselineId]: { priority: 10, enabledForAuto: true },
                          [alternativeId]: {
                            priority: 50,
                            enabledForAuto: true,
                            allowedTaskTypes: ["review"],
                          },
                        },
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
              ),
            ),
          ),
        ),
      );
      assert.equal(specialized?.modelSelection.instanceId, alternativeId);
      assert.equal(specialized?.decision.taskType, "review");
      assert.equal(specialized?.decision.reason, "task_preference");
    }),
);

it.effect(
  "matches Codex/Claude reasoning descriptors by id without role and classifies add(a, b) QA accurately",
  () =>
    Effect.gen(function* () {
      const codexId = ProviderInstanceId.make("codex");
      const claudeId = ProviderInstanceId.make("claudeAgent");
      const codexProvider: ServerProvider = {
        ...provider(codexId),
        driver: ProviderDriverKind.make("codex"),
        models: [
          {
            slug: "gpt-6.2-astra",
            name: "GPT-6.2 Astra",
            isCustom: false,
            isDefault: true,
            capabilities: {
              optionDescriptors: [
                {
                  id: "reasoningEffort",
                  label: "Reasoning",
                  type: "select",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "medium", label: "Medium" },
                    { id: "high", label: "High" },
                    { id: "xhigh", label: "Extra High" },
                  ],
                },
              ],
            },
          },
        ],
      };
      const claudeProvider: ServerProvider = {
        ...provider(claudeId),
        driver: ProviderDriverKind.make("claudeAgent"),
        models: [
          {
            slug: "claude-sonnet-5-5",
            name: "Claude Sonnet 5.5",
            isCustom: false,
            isDefault: true,
            capabilities: {
              optionDescriptors: [
                { id: "thinking", label: "Thinking", type: "boolean", currentValue: true },
                {
                  id: "effort",
                  label: "Reasoning",
                  type: "select",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "medium", label: "Medium" },
                    { id: "high", label: "High" },
                  ],
                },
              ],
            },
          },
        ],
      };

      const makeLayer = (settingsOverrides?: Partial<typeof DEFAULT_AUTO_ORCHESTRATION_SETTINGS>) =>
        AutoRouter.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerSettings.layerTest({
                providerInstances: {
                  ...configured,
                  [codexId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
                  [claudeId]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
                },
                projectSettingsOverrides: {
                  [project]: {
                    autoOrchestration: {
                      ...DEFAULT_AUTO_ORCHESTRATION_SETTINGS,
                      defaultExecutionMode: "auto",
                      ...settingsOverrides,
                    },
                  },
                },
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([provider(baselineId), codexProvider, claudeProvider]),
              }),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                list: () => Effect.succeed([baselineId, codexId, claudeId]),
                get: () => Effect.succeed({ provisionsMcpOnSessionOpen: true } as never),
              }),
              Layer.mock(TextGenerators.TextGenerators)({ runner: () => Effect.undefined }),
              Layer.succeed(AgentCapabilityRegistry.AgentCapabilityRegistry, {
                quotaSnapshot: Effect.succeed({ nowMs: 100, sources: [], cooldowns: new Map() }),
              }),
            ),
          ),
        );

      const s2Result = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          text: "What does add(a, b) in src/math.ts return? Reply in one short sentence without editing files.",
        });
      }).pipe(Effect.provide(makeLayer()));
      assert.equal(s2Result?.decision.taskType, "qa");
      assert.equal(s2Result?.decision.reason, "current_model");
      assert.equal(s2Result?.modelSelection.instanceId, baselineId);

      const codexSimple = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          text: "Debug why formatPrice fails.",
        });
      }).pipe(
        Effect.provide(
          makeLayer({
            providerPolicies: {
              [codexId]: { enabledForAuto: true, priority: 50, allowedTaskTypes: ["debug"] },
            },
          }),
        ),
      );
      assert.deepEqual(codexSimple?.modelSelection, {
        instanceId: codexId,
        model: "gpt-6.2-astra",
        options: [{ id: "reasoningEffort", value: "low" }],
      });

      const codexComplex = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          baseline: { instanceId: baselineId, model: "fast" },
          preference: "multi-agent",
          text: "Implement and refactor the module across files.",
          extraInputChars: 1000,
        });
      }).pipe(
        Effect.provide(
          makeLayer({
            plannerModelSelection: { instanceId: codexId, model: "gpt-6.2-astra" },
          }),
        ),
      );
      assert.deepEqual(codexComplex?.modelSelection, {
        instanceId: codexId,
        model: "gpt-6.2-astra",
        options: [{ id: "reasoningEffort", value: "high" }],
      });

      const claudeSimple = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          text: "Review src/auth.ts.",
        });
      }).pipe(
        Effect.provide(
          makeLayer({
            taskPreferences: {
              review: {
                primary: { instanceId: claudeId, model: "claude-sonnet-5-5" },
                fallbacks: [],
              },
            },
          }),
        ),
      );
      assert.deepEqual(claudeSimple?.modelSelection, {
        instanceId: claudeId,
        model: "claude-sonnet-5-5",
        options: [{ id: "effort", value: "low" }],
      });

      const claudeComplex = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          text: "Design the architecture for the auth system.",
        });
      }).pipe(
        Effect.provide(
          makeLayer({
            taskPreferences: {
              architecture: {
                primary: { instanceId: claudeId, model: "claude-sonnet-5-5" },
                fallbacks: [],
              },
            },
          }),
        ),
      );
      assert.deepEqual(claudeComplex?.modelSelection, {
        instanceId: claudeId,
        model: "claude-sonnet-5-5",
        options: [{ id: "effort", value: "high" }],
      });

      const explicitPlannerOverride = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          preference: "multi-agent",
          text: "Refactor the auth layer.",
        });
      }).pipe(
        Effect.provide(
          makeLayer({
            plannerModelSelection: {
              instanceId: codexId,
              model: "gpt-6.2-astra",
              options: [{ id: "reasoningEffort", value: "xhigh" }],
            },
          }),
        ),
      );
      assert.deepEqual(explicitPlannerOverride?.modelSelection, {
        instanceId: codexId,
        model: "gpt-6.2-astra",
        options: [{ id: "reasoningEffort", value: "xhigh" }],
      });

      const explicitBaselineOverride = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          baseline: {
            instanceId: claudeId,
            model: "claude-sonnet-5-5",
            options: [{ id: "effort", value: "medium" }],
          },
          text: "Explain this output.",
        });
      }).pipe(Effect.provide(makeLayer()));
      assert.deepEqual(explicitBaselineOverride?.modelSelection, {
        instanceId: claudeId,
        model: "claude-sonnet-5-5",
        options: [{ id: "effort", value: "medium" }],
      });
    }),
);

it.effect(
  "excludes MCP-less adapters from Lead selection and keeps classifier size floor + classifierText boundary",
  () =>
    Effect.gen(function* () {
      const mcpLessId = ProviderInstanceId.make("opencode-no-mcp");
      const mcpLessProvider: ServerProvider = {
        ...provider(mcpLessId),
        driver: ProviderDriverKind.make("opencode"),
      };
      const promptsSeen: Array<string> = [];
      const mcpLessLayer = AutoRouter.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerSettings.layerTest({
              providerInstances: {
                [mcpLessId]: { driver: ProviderDriverKind.make("opencode"), enabled: true },
              },
              projectSettingsOverrides: {
                [project]: {
                  autoOrchestration: {
                    ...DEFAULT_AUTO_ORCHESTRATION_SETTINGS,
                    defaultExecutionMode: "auto",
                    autoEscalateToMultiAgent: true,
                    providerPolicies: {
                      [mcpLessId]: { priority: 100, enabledForAuto: true },
                    },
                  },
                },
              },
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([mcpLessProvider]),
            }),
            Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
              list: () => Effect.succeed([mcpLessId]),
              get: () =>
                Effect.succeed({
                  provisionsMcpOnSessionOpen: false,
                  getCapabilities: () => Effect.succeed({ tools: mcpTools(false) }),
                } as never),
            }),
            Layer.mock(TextGenerators.TextGenerators)({ runner: () => Effect.undefined }),
            Layer.succeed(AgentCapabilityRegistry.AgentCapabilityRegistry, {
              quotaSnapshot: Effect.succeed({ nowMs: 100, sources: [], cooldowns: new Map() }),
            }),
          ),
        ),
      );

      // Auto mode falls back to single-agent when no MCP-capable Lead exists.
      const autoFallback = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          baseline: { instanceId: mcpLessId, model: "fast" },
          preference: "auto",
          text: "Refactor authentication, database schema, billing, and tests across the entire workspace.",
        });
      }).pipe(Effect.provide(mcpLessLayer));
      assert.isUndefined(autoFallback?.decision.strategy);
      assert.isUndefined(autoFallback?.decision.mode);

      // Explicit multi-agent fails when only MCP-less adapters are available.
      const multiError = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          baseline: { instanceId: mcpLessId, model: "fast" },
          preference: "multi-agent",
          text: "Refactor the auth layer.",
        });
      }).pipe(Effect.provide(mcpLessLayer), Effect.flip);
      if (multiError._tag !== "AutoRoutingError") {
        assert.fail(`Expected AutoRoutingError, got ${multiError._tag}`);
      }
      assert.equal(multiError.reason, "no_candidate");

      // Classifier receives classifierText (not raw attachment preview) and respects >700 char size floor.
      const classifierLayer = AutoRouter.layer.pipe(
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
              get: () =>
                Effect.succeed({
                  provisionsMcpOnSessionOpen: true,
                  getCapabilities: () => Effect.succeed({ tools: mcpTools(true) }),
                } as never),
            }),
            Layer.mock(TextGeneration.TextGeneration)({
              generateStructured: (req) => {
                promptsSeen.push(req.prompt);
                const decode = Schema.decodeUnknownEffect(req.outputSchema);
                return decode({ taskType: "qa", complex: false }).pipe(Effect.orDie);
              },
            }),
            Layer.mock(TextGenerators.TextGenerators)({ runner: () => Effect.undefined }),
            Layer.succeed(AgentCapabilityRegistry.AgentCapabilityRegistry, {
              quotaSnapshot: Effect.succeed({ nowMs: 100, sources: [], cooldowns: new Map() }),
            }),
          ),
        ),
      );
      const classified = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          preference: "auto",
          text: "Check the attached file.",
          routingText: "Check the attached file.\n\n[secret.txt]\nTOP_SECRET_FILE_BODY",
          classifierText: "Check the attached file.\n\nAttachments: secret.txt (1200 bytes)",
          extraInputChars: 1200,
        });
      }).pipe(Effect.provide(classifierLayer));
      assert.equal(promptsSeen.length, 1);
      assert.notInclude(promptsSeen[0]!, "TOP_SECRET_FILE_BODY");
      assert.include(promptsSeen[0]!, "Attachments: secret.txt");
      assert.equal(classified?.modelSelection.instanceId, alternativeId);
      assert.equal(classified?.modelSelection.model, "capable");
      assert.deepEqual(classified?.modelSelection.options, [{ id: "effort", value: "high" }]);

      // Real OpenCode 2 capability shape: local server advertises supportsMcpTools: true without
      // provisionsMcpOnSessionOpen, while external server advertises supportsMcpTools: false.
      const opencodeLocalId = ProviderInstanceId.make("opencode-local");
      const opencodeExternalId = ProviderInstanceId.make("opencode-external");
      const makeOpenCodeProvider = (instanceId: ProviderInstanceId): ServerProvider => ({
        ...provider(instanceId),
        driver: ProviderDriverKind.make("opencode"),
      });
      const openCodeLayer = AutoRouter.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerSettings.layerTest({
              providerInstances: {
                [opencodeLocalId]: { driver: ProviderDriverKind.make("opencode"), enabled: true },
                [opencodeExternalId]: {
                  driver: ProviderDriverKind.make("opencode"),
                  enabled: true,
                },
              },
              projectSettingsOverrides: {
                [project]: {
                  autoOrchestration: {
                    ...DEFAULT_AUTO_ORCHESTRATION_SETTINGS,
                    defaultExecutionMode: "multi-agent",
                    providerPolicies: {
                      [opencodeLocalId]: { priority: 50, enabledForAuto: true },
                      [opencodeExternalId]: { priority: 100, enabledForAuto: true },
                    },
                  },
                },
              },
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([
                makeOpenCodeProvider(opencodeLocalId),
                makeOpenCodeProvider(opencodeExternalId),
              ]),
            }),
            Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
              list: () => Effect.succeed([opencodeExternalId, opencodeLocalId]),
              get: (instanceId) =>
                Effect.succeed({
                  getCapabilities: () =>
                    Effect.succeed({ tools: mcpTools(instanceId === opencodeLocalId) }),
                } as never),
            }),
            Layer.mock(TextGenerators.TextGenerators)({ runner: () => Effect.undefined }),
            Layer.succeed(AgentCapabilityRegistry.AgentCapabilityRegistry, {
              quotaSnapshot: Effect.succeed({ nowMs: 100, sources: [], cooldowns: new Map() }),
            }),
          ),
        ),
      );
      const selectedLead = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          baseline: { instanceId: opencodeExternalId, model: "fast" },
          preference: "multi-agent",
          text: "Refactor the server modules in parallel.",
        });
      }).pipe(Effect.provide(openCodeLayer));
      assert.equal(selectedLead?.modelSelection.instanceId, opencodeLocalId);
      assert.equal(selectedLead?.decision.mode, "multi-agent");
      assert.equal(selectedLead?.decision.strategy, "lead");
    }),
);

it.effect(
  "does not let attachment previews override explicit intent or bypass the classifier",
  () =>
    Effect.gen(function* () {
      const attachmentBody = '{"operation":"refactor"}';
      const noClassifierLayer = routerLayer(false, undefined, {
        autoEscalateToMultiAgent: true,
      });

      const readOnlyWithAttachment = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          preference: "auto",
          text: "Explain why this request failed. Do not edit anything.",
          routingText: `Explain why this request failed. Do not edit anything.\n\n[payload.json]\n${attachmentBody}`,
          classifierText:
            "Explain why this request failed. Do not edit anything.\n\nAttachments: payload.json (24 bytes)",
          extraInputChars: attachmentBody.length,
        });
      }).pipe(Effect.provide(noClassifierLayer));
      assert.equal(readOnlyWithAttachment?.decision.taskType, "qa");
      assert.isUndefined(readOnlyWithAttachment?.decision.mode);

      const vagueWithAttachment = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          preference: "auto",
          text: "Check this request.",
          routingText: `Check this request.\n\n[payload.json]\n${attachmentBody}`,
          classifierText: "Check this request.\n\nAttachments: payload.json (24 bytes)",
          extraInputChars: attachmentBody.length,
        });
      }).pipe(Effect.provide(noClassifierLayer));
      assert.isUndefined(vagueWithAttachment?.decision.mode);

      const reviewWithAttachment = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          preference: "auto",
          text: "Review this request.",
          routingText: `Review this request.\n\n[payload.json]\n${attachmentBody}`,
          classifierText: "Review this request.\n\nAttachments: payload.json (24 bytes)",
          extraInputChars: attachmentBody.length,
        });
      }).pipe(Effect.provide(noClassifierLayer));
      assert.equal(reviewWithAttachment?.decision.taskType, "review");
      assert.isUndefined(reviewWithAttachment?.decision.mode);

      const promptsSeen: Array<string> = [];
      const classifierLayer = AutoRouter.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerSettings.layerTest({
              providerInstances: configured,
              projectSettingsOverrides: {
                [project]: {
                  autoOrchestration: {
                    ...policy,
                    defaultExecutionMode: "auto",
                    autoEscalateToMultiAgent: true,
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
              get: () => Effect.succeed({ provisionsMcpOnSessionOpen: true } as never),
            }),
            Layer.mock(TextGeneration.TextGeneration)({
              generateStructured: (req) => {
                promptsSeen.push(req.prompt);
                const decode = Schema.decodeUnknownEffect(req.outputSchema);
                return decode({ taskType: "qa", complex: false }).pipe(Effect.orDie);
              },
            }),
            Layer.mock(TextGenerators.TextGenerators)({ runner: () => Effect.undefined }),
            Layer.succeed(AgentCapabilityRegistry.AgentCapabilityRegistry, {
              quotaSnapshot: Effect.succeed({ nowMs: 100, sources: [], cooldowns: new Map() }),
            }),
          ),
        ),
      );

      const readOnlyClassified = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          preference: "auto",
          text: "Explain why this request failed. Do not edit anything.",
          routingText: `Explain why this request failed. Do not edit anything.\n\n[payload.json]\n${attachmentBody}`,
          classifierText:
            "Explain why this request failed. Do not edit anything.\n\nAttachments: payload.json (24 bytes)",
          extraInputChars: attachmentBody.length,
        });
      }).pipe(Effect.provide(classifierLayer));
      assert.equal(readOnlyClassified?.decision.taskType, "qa");
      assert.isUndefined(readOnlyClassified?.decision.mode);
      assert.equal(promptsSeen.length, 1);
      assert.notInclude(promptsSeen[0]!, attachmentBody);

      const vagueClassified = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          preference: "auto",
          text: "Check this request.",
          routingText: `Check this request.\n\n[payload.json]\n${attachmentBody}`,
          classifierText: "Check this request.\n\nAttachments: payload.json (24 bytes)",
          extraInputChars: attachmentBody.length,
        });
      }).pipe(Effect.provide(classifierLayer));
      assert.equal(vagueClassified?.decision.taskType, "qa");
      assert.isUndefined(vagueClassified?.decision.mode);
      assert.equal(promptsSeen.length, 2);
      assert.notInclude(promptsSeen[1]!, attachmentBody);

      const questionAttachmentBody = "Implement auth middleware";
      const longQuestionAttachmentBody = `${questionAttachmentBody}\n${"x".repeat(826 - questionAttachmentBody.length - 1)}`;
      for (const questionPrompt of [
        "Do build scripts run in CI?",
        "Do build scripts run in CI",
        "Which build scripts run in CI?",
        "Do build scripts that run in CI use Docker?",
        "Do build scripts write files?",
        "Do build scripts that compile write files?",
        "Do scripts in CI write files?",
      ]) {
        const questionWithAttachment = yield* Effect.gen(function* () {
          const router = yield* AutoRouter.AutoRouter;
          return yield* router.select({
            ...input,
            preference: "auto",
            text: questionPrompt,
            routingText: `${questionPrompt}\n\n[notes.txt]\n${longQuestionAttachmentBody}`,
            classifierText: `${questionPrompt}\n\nAttachments: notes.txt (${longQuestionAttachmentBody.length} bytes)`,
            extraInputChars: longQuestionAttachmentBody.length,
          });
        }).pipe(Effect.provide(noClassifierLayer));
        assert.equal(questionWithAttachment?.decision.taskType, "qa", questionPrompt);
        assert.isUndefined(questionWithAttachment?.decision.mode, questionPrompt);
      }

      const codeEditClassifierPrompts: Array<string> = [];
      const codeEditClassifierLayer = AutoRouter.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerSettings.layerTest({
              providerInstances: configured,
              projectSettingsOverrides: {
                [project]: {
                  autoOrchestration: {
                    ...policy,
                    defaultExecutionMode: "auto",
                    autoEscalateToMultiAgent: true,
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
              get: () => Effect.succeed({ provisionsMcpOnSessionOpen: true } as never),
            }),
            Layer.mock(TextGeneration.TextGeneration)({
              generateStructured: (req) => {
                codeEditClassifierPrompts.push(req.prompt);
                const decode = Schema.decodeUnknownEffect(req.outputSchema);
                return decode({ taskType: "code_edit", complex: true }).pipe(Effect.orDie);
              },
            }),
            Layer.mock(TextGenerators.TextGenerators)({ runner: () => Effect.undefined }),
            Layer.succeed(AgentCapabilityRegistry.AgentCapabilityRegistry, {
              quotaSnapshot: Effect.succeed({ nowMs: 100, sources: [], cooldowns: new Map() }),
            }),
          ),
        ),
      );

      for (const questionPrompt of [
        "Do build scripts run in CI?",
        "Do build scripts write files?",
        "Which build scripts run in CI?",
      ]) {
        const guarded = yield* Effect.gen(function* () {
          const router = yield* AutoRouter.AutoRouter;
          return yield* router.select({
            ...input,
            preference: "auto",
            text: questionPrompt,
            routingText: `${questionPrompt}\n\n[notes.txt]\n${longQuestionAttachmentBody}`,
            classifierText: `${questionPrompt}\n\nAttachments: notes.txt (${longQuestionAttachmentBody.length} bytes)`,
            extraInputChars: longQuestionAttachmentBody.length,
          });
        }).pipe(Effect.provide(codeEditClassifierLayer));
        assert.equal(guarded?.decision.taskType, "qa", questionPrompt);
        assert.isUndefined(guarded?.decision.mode, questionPrompt);
        assert.isUndefined(guarded?.decision.classification, questionPrompt);
      }
      assert.isTrue(
        codeEditClassifierPrompts.every(
          (prompt) => !prompt.includes("Attachments:") && !prompt.includes(questionAttachmentBody),
        ),
      );

      const negatedPostModifierTest = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          preference: "auto",
          text: "Do not edit the README or build scripts. Run tests.",
        });
      }).pipe(Effect.provide(noClassifierLayer));
      assert.equal(negatedPostModifierTest?.decision.taskType, "test");
      assert.isUndefined(negatedPostModifierTest?.decision.mode);

      for (const coordinatedQuestionPrompt of [
        "Do build scripts consume more memory and write files during tests?",
        "Do scripts read the config, but write files during tests?",
        "Can you explain how auth works and why we write tests?",
        "Do build scripts for the web and mobile update fixtures during tests?",
        "Do docs, tests, or scripts automatically explain this?",
        "Does the CI script for the web and for mobile update fixtures during tests?",
      ]) {
        const coordinatedQuestion = yield* Effect.gen(function* () {
          const router = yield* AutoRouter.AutoRouter;
          return yield* router.select({
            ...input,
            preference: "auto",
            text: coordinatedQuestionPrompt,
          });
        }).pipe(Effect.provide(noClassifierLayer));
        assert.equal(coordinatedQuestion?.decision.taskType, "qa", coordinatedQuestionPrompt);
        assert.isUndefined(coordinatedQuestion?.decision.mode, coordinatedQuestionPrompt);
      }

      for (const [prompt, expectedTaskType] of [
        ["Explain how scripts run and then fix auth.ts.", "debug"],
        ["Explain how the build scripts work and fix auth.ts.", "debug"],
        ["Explain how scripts run and please run npm test.", "test"],
      ] as const) {
        const routed = yield* Effect.gen(function* () {
          const router = yield* AutoRouter.AutoRouter;
          return yield* router.select({
            ...input,
            preference: "auto",
            text: prompt,
          });
        }).pipe(Effect.provide(noClassifierLayer));
        assert.equal(routed?.decision.taskType, expectedTaskType, prompt);
      }
    }),
);

it.effect("resolves project workspaceRoot from ProjectStoreV2 when select receives cwd: null", () =>
  Effect.gen(function* () {
    const projectRoot = "/workspace/project-a";
    const worktreePath = "/workspace/worktree-b";
    const altProvider: ServerProvider = {
      ...provider(alternativeId),
      workspaceSnapshots: [
        {
          cwd: projectRoot,
          checkedAt: "2026-11-27T00:00:00Z",
          slashCommands: [],
          skills: [],
          models: [
            {
              slug: "snap-hidden",
              name: "Snap Hidden",
              isCustom: false,
              isDefault: true,
              capabilities: null,
            },
          ],
        },
        {
          cwd: worktreePath,
          checkedAt: "2026-11-27T00:00:00Z",
          slashCommands: [],
          skills: [],
          models: [
            {
              slug: "wt-capable",
              name: "Worktree Capable",
              isCustom: false,
              isDefault: true,
              capabilities: null,
            },
          ],
        },
      ],
    };

    const projectRow: ProjectStore.ProjectRow = decodeProjectRow({
      projectId: project,
      title: "Project A",
      hasCustomTitle: false,
      workspaceRoot: projectRoot,
      defaultModelSelection: null,
      defaultThreadEnvMode: null,
      autoPull: false,
      faviconPath: null,
      projectIcon: null,
      scripts: [],
      trackedFolders: [],
      pinnedAt: null,
      archivedAt: null,
      createdAt: "2026-11-27T00:00:00Z",
      updatedAt: "2026-11-27T00:00:00Z",
      deletedAt: null,
    });

    const layer = AutoRouter.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServerSettings.layerTest({
            providerInstances: configured,
            providerModelPreferences: {
              [alternativeId]: { hiddenModels: ["snap-hidden"] },
            },
            projectSettingsOverrides: {
              [project]: {
                autoOrchestration: {
                  ...policy,
                  providerPolicies: {
                    [alternativeId]: {
                      priority: 1,
                      enabledForAuto: true,
                      preferredModel: "wt-capable",
                    },
                  },
                  defaultExecutionMode: "auto",
                },
              },
            },
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([provider(baselineId), altProvider]),
          }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([baselineId, alternativeId]),
            get: () => Effect.succeed({ provisionsMcpOnSessionOpen: true } as never),
          }),
          Layer.succeed(AgentCapabilityRegistry.AgentCapabilityRegistry, {
            quotaSnapshot: Effect.succeed({
              nowMs: 100,
              sources: [],
              cooldowns: new Map(),
            }),
          }),
          Layer.mock(ProjectStore.ProjectStoreV2)({
            get: (id) => Effect.succeed(id === project ? Option.some(projectRow) : Option.none()),
          }),
        ),
      ),
    );

    const router = yield* AutoRouter.AutoRouter.pipe(Effect.provide(layer));
    const baseInput = {
      projectId: project,
      preference: "auto" as const,
      text: "Design an architecture for this feature.",
      baseline: { instanceId: baselineId, model: "fast" },
      runtimeMode: "approval-required" as const,
    };

    const fromProjectRoot = yield* router.select({ ...baseInput, cwd: null });
    assert.equal(fromProjectRoot?.modelSelection.instanceId, baselineId);
    assert.equal(fromProjectRoot?.modelSelection.model, "fast");

    const fromExplicitWorktree = yield* router.select({ ...baseInput, cwd: worktreePath });
    assert.equal(fromExplicitWorktree?.modelSelection.instanceId, alternativeId);
    assert.equal(fromExplicitWorktree?.modelSelection.model, "wt-capable");
  }),
);

it.effect(
  "keeps polite explanations, long unclosed asides, and read-only attachment-only requests single-agent",
  () =>
    Effect.gen(function* () {
      const noClassifierLayer = AutoRouter.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerSettings.layerTest({
              providerInstances: configured,
              projectSettingsOverrides: {
                [project]: {
                  autoOrchestration: {
                    ...policy,
                    defaultExecutionMode: "auto",
                    autoEscalateToMultiAgent: true,
                  },
                },
              },
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([provider(baselineId), provider(alternativeId)]),
            }),
            Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
              list: () => Effect.succeed([baselineId, alternativeId]),
              get: () => Effect.succeed({ provisionsMcpOnSessionOpen: true } as never),
            }),
            Layer.mock(TextGenerators.TextGenerators)({ runner: () => Effect.undefined }),
            Layer.succeed(AgentCapabilityRegistry.AgentCapabilityRegistry, {
              quotaSnapshot: Effect.succeed({ nowMs: 100, sources: [], cooldowns: new Map() }),
            }),
          ),
        ),
      );

      const classifierPrompts: Array<string> = [];
      const mutatingClassifierLayer = AutoRouter.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerSettings.layerTest({
              providerInstances: configured,
              projectSettingsOverrides: {
                [project]: {
                  autoOrchestration: {
                    ...policy,
                    defaultExecutionMode: "auto",
                    autoEscalateToMultiAgent: true,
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
              get: () => Effect.succeed({ provisionsMcpOnSessionOpen: true } as never),
            }),
            Layer.mock(TextGeneration.TextGeneration)({
              generateStructured: (req) => {
                classifierPrompts.push(req.prompt);
                const decode = Schema.decodeUnknownEffect(req.outputSchema);
                return decode({ taskType: "code_edit", complex: true }).pipe(Effect.orDie);
              },
            }),
            Layer.mock(TextGenerators.TextGenerators)({ runner: () => Effect.undefined }),
            Layer.succeed(AgentCapabilityRegistry.AgentCapabilityRegistry, {
              quotaSnapshot: Effect.succeed({ nowMs: 100, sources: [], cooldowns: new Map() }),
            }),
          ),
        ),
      );

      const attachmentBody =
        `Explain why this request failed. Do not edit anything. ${"context ".repeat(96)}`.slice(
          0,
          814,
        );
      const attachmentOnlyReadOnlyInput = {
        ...input,
        preference: "auto" as const,
        text: "",
        routingText: attachmentBody,
        classifierText: `Attachments: prompt.txt (${attachmentBody.length} bytes)`,
        extraInputChars: attachmentBody.length,
      };

      const readOnlyAttachmentRules = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select(attachmentOnlyReadOnlyInput);
      }).pipe(Effect.provide(noClassifierLayer));
      assert.equal(readOnlyAttachmentRules?.decision.taskType, "qa");
      assert.isUndefined(readOnlyAttachmentRules?.decision.mode);

      const readOnlyAttachmentModel = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select(attachmentOnlyReadOnlyInput);
      }).pipe(Effect.provide(mutatingClassifierLayer));
      assert.equal(readOnlyAttachmentModel?.decision.taskType, "qa");
      assert.isUndefined(readOnlyAttachmentModel?.decision.mode);
      assert.equal(classifierPrompts.length, 1);
      assert.include(classifierPrompts[0]!, "Attachments: prompt.txt (814 bytes)");

      const mutatingAttachmentBody =
        `Implement OAuth login and add unit tests. ${"spec ".repeat(160)}`.slice(0, 814);
      const mutatingAttachment = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          preference: "auto",
          text: "",
          routingText: mutatingAttachmentBody,
          classifierText: `Attachments: spec.txt (${mutatingAttachmentBody.length} bytes)`,
          extraInputChars: mutatingAttachmentBody.length,
        });
      }).pipe(Effect.provide(noClassifierLayer));
      assert.equal(mutatingAttachment?.decision.taskType, "code_edit");
      assert.equal(mutatingAttachment?.decision.mode, "multi-agent");
      assert.equal(mutatingAttachment?.decision.strategy, "lead");

      // Round 25 Finding #2 + Round 26 Finding #1: vague filler inherits attachment readOnlyCue even with "auth-fix.txt"
      const seeAttachedReadOnlyInput = {
        ...input,
        preference: "auto" as const,
        text: "See attached.",
        routingText: `See attached.\n\n${attachmentBody}`,
        classifierText: `See attached.\n\nAttachments: auth-fix.txt (${attachmentBody.length} bytes)`,
        extraInputChars: attachmentBody.length,
      };
      const seeAttachedRules = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select(seeAttachedReadOnlyInput);
      }).pipe(Effect.provide(noClassifierLayer));
      assert.equal(seeAttachedRules?.decision.taskType, "qa");
      assert.isUndefined(seeAttachedRules?.decision.mode);

      const seeAttachedModel = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select(seeAttachedReadOnlyInput);
      }).pipe(Effect.provide(mutatingClassifierLayer));
      assert.equal(seeAttachedModel?.decision.taskType, "qa");
      assert.isUndefined(seeAttachedModel?.decision.mode);
      assert.equal(classifierPrompts.length, 2);
      assert.include(classifierPrompts[1]!, "See attached.");
      assert.include(classifierPrompts[1]!, "Attachments: auth-fix.txt (814 bytes)");

      const seeAttachedMutating = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          preference: "auto",
          text: "See attached.",
          routingText: `See attached.\n\n${mutatingAttachmentBody}`,
          classifierText: `See attached.\n\nAttachments: spec.txt (${mutatingAttachmentBody.length} bytes)`,
          extraInputChars: mutatingAttachmentBody.length,
        });
      }).pipe(Effect.provide(noClassifierLayer));
      assert.equal(seeAttachedMutating?.decision.taskType, "code_edit");
      assert.equal(seeAttachedMutating?.decision.mode, "multi-agent");
      assert.equal(seeAttachedMutating?.decision.strategy, "lead");

      // Round 27 Finding #2 via AutoRouter.select: literal [File: ...; ref=...] marker does not trigger Lead escalation
      const contextMarkerReadOnly = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          preference: "auto",
          text: `[File: auth-fix.txt; ref=ctx-1]\n${attachmentBody}`,
        });
      }).pipe(Effect.provide(noClassifierLayer));
      assert.equal(contextMarkerReadOnly?.decision.taskType, "qa");
      assert.isUndefined(contextMarkerReadOnly?.decision.mode);
      assert.isUndefined(contextMarkerReadOnly?.decision.strategy);

      // Round 28 Finding #2 via AutoRouter.select: formatted <t3_context> envelope stays single-agent qa / test
      const terminalContextId = ComposerContextId.make("ctx-router-1");
      const longMutatingTerminalRecord = {
        version: 1 as const,
        contextId: terminalContextId,
        kind: "terminal" as const,
        label: "Terminal: build",
        terminalId: "term-router-1",
        terminalLabel: "build",
        lineStart: 1,
        lineEnd: 60,
        text: `${"step ok\n".repeat(100)}fix auth fixture`,
      };
      const pastedContextQa = projectComposerContextForProvider({
        text: "Explain what failed without editing anything [Terminal: build](t3-context://v1/terminal/ctx-router-1)",
        records: [longMutatingTerminalRecord],
      });
      const pastedContextQaNoClassifier = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          preference: "auto",
          text: pastedContextQa,
        });
      }).pipe(Effect.provide(noClassifierLayer));
      assert.equal(pastedContextQaNoClassifier?.decision.taskType, "qa");
      assert.isUndefined(pastedContextQaNoClassifier?.decision.mode);
      assert.isUndefined(pastedContextQaNoClassifier?.decision.strategy);

      const pastedContextQaWithClassifier = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          preference: "auto",
          text: pastedContextQa,
        });
      }).pipe(Effect.provide(mutatingClassifierLayer));
      assert.equal(pastedContextQaWithClassifier?.decision.taskType, "qa");
      assert.isUndefined(pastedContextQaWithClassifier?.decision.mode);
      assert.isUndefined(pastedContextQaWithClassifier?.decision.strategy);
      if (classifierPrompts.length > 2) {
        assert.notInclude(classifierPrompts[2]!, "<t3_context");
      }

      const pastedContextTestOnly = projectComposerContextForProvider({
        text: "Run tests [Terminal: build](t3-context://v1/terminal/ctx-router-1)",
        records: [longMutatingTerminalRecord],
      });
      const pastedContextTestRoute = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          preference: "auto",
          text: pastedContextTestOnly,
        });
      }).pipe(Effect.provide(noClassifierLayer));
      assert.equal(pastedContextTestRoute?.decision.taskType, "test");
      assert.isUndefined(pastedContextTestRoute?.decision.mode);
      assert.isUndefined(pastedContextTestRoute?.decision.strategy);

      // Round 29 Finding #2 via AutoRouter.select: >4000 chars of composer markers do not crowd out the user request
      const manyMarkerRecords = Array.from({ length: 120 }, (_, index) => ({
        version: 1 as const,
        contextId: ComposerContextId.make(`ctx-marker-${index}`),
        kind: "file" as const,
        label: `module-${String(index).padStart(3, "0")}-auth-fix.txt`,
        attachmentId: `att-${index}`,
        name: `module-${String(index).padStart(3, "0")}-auth-fix.txt`,
        mimeType: "text/plain",
        sizeBytes: 32,
      }));
      const markerLinks = manyMarkerRecords
        .map((record) => `[${record.label}](t3-context://v1/file/${record.contextId})`)
        .join(" ");
      const markerFloodedPrompt = projectComposerContextForProvider({
        text: `${markerLinks}\nWhat happened?`,
        records: manyMarkerRecords,
      });
      const promptCountBefore = classifierPrompts.length;
      const markerFloodedRoute = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          preference: "auto",
          text: markerFloodedPrompt,
        });
      }).pipe(Effect.provide(mutatingClassifierLayer));
      assert.equal(markerFloodedRoute?.decision.taskType, "qa");
      assert.isUndefined(markerFloodedRoute?.decision.mode);
      assert.equal(classifierPrompts.length, promptCountBefore + 1);
      const sentClassifierPrompt = classifierPrompts.at(-1)!;
      assert.include(sentClassifierPrompt, "What happened?");
      assert.notInclude(sentClassifierPrompt, "[File:");
      assert.notInclude(sentClassifierPrompt, "<t3_context");

      // Round 30 Finding #1 via AutoRouter.select: 2100 separate-line chips do not push request past 4000-char cutoff
      const multilineRawChipPrompt = `Context below.\n${Array.from(
        { length: 2100 },
        (_, index) => `[file-${index}.txt](t3-context://v1/file/ctx-${index})`,
      ).join("\n")}\nWhat happened?`;
      const beforeRawCount = classifierPrompts.length;
      const multilineRawRoute = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          preference: "auto",
          text: multilineRawChipPrompt,
        });
      }).pipe(Effect.provide(mutatingClassifierLayer));
      assert.equal(multilineRawRoute?.decision.taskType, "qa");
      assert.isUndefined(multilineRawRoute?.decision.mode);
      assert.isUndefined(multilineRawRoute?.decision.strategy);
      assert.equal(classifierPrompts.length, beforeRawCount + 1);
      assert.include(classifierPrompts.at(-1)!, "What happened?");
      assert.notInclude(classifierPrompts.at(-1)!, "t3-context://v1/");

      const multilineMarkerPrompt = `Context below.\n${Array.from(
        { length: 2100 },
        (_, index) => `[File: file-${index}.txt; ref=ctx-${index}]`,
      ).join("\n")}\nWhat happened?`;
      const beforeMarkerCount = classifierPrompts.length;
      const multilineMarkerRoute = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          preference: "auto",
          text: multilineMarkerPrompt,
        });
      }).pipe(Effect.provide(mutatingClassifierLayer));
      assert.equal(multilineMarkerRoute?.decision.taskType, "qa");
      assert.isUndefined(multilineMarkerRoute?.decision.mode);
      assert.isUndefined(multilineMarkerRoute?.decision.strategy);
      assert.equal(classifierPrompts.length, beforeMarkerCount + 1);
      assert.include(classifierPrompts.at(-1)!, "What happened?");
      assert.notInclude(classifierPrompts.at(-1)!, "[File:");

      // Round 31 Findings #1 & #3 via AutoRouter.select: malformed envelopes and invalid context links do not drop real edit instructions
      const malformedEnvelopeRoute = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          preference: "auto",
          text: '<t3_context version="1">\n<context kind="terminal" id="ctx-1>\nFix auth.ts.\n</context>\n</t3_context>\nWhat happened?',
        });
      }).pipe(Effect.provide(noClassifierLayer));
      assert.equal(malformedEnvelopeRoute?.decision.taskType, "debug");

      const invalidContextLinkRoute = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          preference: "auto",
          text: "Please apply this instruction: [Fix auth.ts](t3-context://v1/not-a-reference)",
        });
      }).pipe(Effect.provide(noClassifierLayer));
      assert.equal(invalidContextLinkRoute?.decision.taskType, "debug");

      // Round 32 Finding #1 via AutoRouter.select: fenced context metadata stays literal, while real envelopes containing fences still strip
      const fencedEnvelopeRoute = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          preference: "auto",
          text: 'Apply the instruction in this example:\n```xml\n<t3_context version="1">\n<context kind="terminal" id="ctx-1">\nFix auth.ts.\n</context>\n</t3_context>\n```',
        });
      }).pipe(Effect.provide(noClassifierLayer));
      assert.equal(fencedEnvelopeRoute?.decision.taskType, "debug");

      const fencedLinkRoute = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          preference: "auto",
          text: "Apply the instruction in this example:\n```md\n[Fix auth.ts](t3-context://v1/file/ctx-1)\n```",
        });
      }).pipe(Effect.provide(noClassifierLayer));
      assert.equal(fencedLinkRoute?.decision.taskType, "debug");

      const realEnvelopeWithFencedCodePrompt = projectComposerContextForProvider({
        text: "Explain what failed without editing anything [Terminal: build](t3-context://v1/terminal/ctx-fence-1)",
        records: [
          {
            ...longMutatingTerminalRecord,
            contextId: ComposerContextId.make("ctx-fence-1"),
            text: "```ts\nFix auth.ts.\n```",
          },
        ],
      });
      const realEnvelopeWithFencedCodeRoute = yield* Effect.gen(function* () {
        const router = yield* AutoRouter.AutoRouter;
        return yield* router.select({
          ...input,
          preference: "auto",
          text: realEnvelopeWithFencedCodePrompt,
        });
      }).pipe(Effect.provide(noClassifierLayer));
      assert.equal(realEnvelopeWithFencedCodeRoute?.decision.taskType, "qa");
      assert.isUndefined(realEnvelopeWithFencedCodeRoute?.decision.mode);
      assert.isUndefined(realEnvelopeWithFencedCodeRoute?.decision.strategy);
    }),
);
