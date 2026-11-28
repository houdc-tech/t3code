import { assert, it } from "@effect/vitest";
import {
  DEFAULT_AUTO_ORCHESTRATION_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { decodeJsonReply } from "@t3tools/provider-core/server/textGenerationOperations";

import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import * as AgentCapabilityRegistry from "./AgentCapabilityRegistry.ts";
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
    Pick<
      typeof DEFAULT_AUTO_ORCHESTRATION_SETTINGS,
      "taskPreferences" | "coordinatorModelSelection"
    >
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

it.effect("prefers the configured Multi-Agent coordinator over provider priority", () =>
  Effect.gen(function* () {
    const router = yield* AutoRouter.AutoRouter;
    const selected = yield* router.select({
      ...input,
      text: "Design this architecture.",
      preference: "multi-agent",
    });
    assert.deepEqual(selected?.modelSelection, input.baseline);
    assert.equal(selected?.decision.mode, "multi-agent");
  }).pipe(
    Effect.provide(routerLayer(false, undefined, { coordinatorModelSelection: input.baseline })),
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
