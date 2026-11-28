import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, RunId, ThreadId } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const ExecutionMode = Schema.Literals(["manual", "auto", "multi-agent"]);
export type ExecutionMode = typeof ExecutionMode.Type;

export const AutoOrchestrationTaskType = Schema.Literals([
  "qa",
  "code_edit",
  "debug",
  "refactor",
  "architecture",
  "research",
  "review",
  "test",
  "ops",
]);
export type AutoOrchestrationTaskType = typeof AutoOrchestrationTaskType.Type;

const AutoTaskId = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,39}$/));
const AutoTaskPath = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300));
export const AutoTaskSpec = Schema.Struct({
  id: AutoTaskId,
  title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  task: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4_000)),
  kind: Schema.Literals(["analysis", "implementation", "review", "test"]),
  dependsOn: Schema.Array(AutoTaskId).check(Schema.isMaxLength(100)),
  ownedPaths: Schema.Array(AutoTaskPath).check(Schema.isMaxLength(20)),
});
export type AutoTaskSpec = typeof AutoTaskSpec.Type;

export const AutoTaskPlan = Schema.Struct({
  tasks: Schema.Array(AutoTaskSpec).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
});
export type AutoTaskPlan = typeof AutoTaskPlan.Type;

export const AutoGraphSnapshot = Schema.Struct({
  runId: RunId,
  threadId: ThreadId,
  revision: NonNegativeInt,
  startedAtMs: NonNegativeInt,
  phase: Schema.Literals([
    "planning",
    "running",
    "publishing",
    "cancelling",
    "completed",
    "blocked",
    "failed",
    "cancelled",
  ]),
  plan: Schema.optionalKey(AutoTaskPlan),
  integrationCommit: Schema.optionalKey(Schema.String),
  integrationBranch: Schema.optionalKey(Schema.String),
  pendingPublish: Schema.optionalKey(
    Schema.Struct({ branch: Schema.String, commit: Schema.String }),
  ),
  tasks: Schema.Array(
    Schema.Struct({
      id: AutoTaskId,
      status: Schema.Literals([
        "pending",
        "running",
        "cancelling",
        "completed",
        "failed",
        "cancelled",
      ]),
      threadId: Schema.optionalKey(ThreadId),
      runId: Schema.optionalKey(RunId),
      startedAtMs: Schema.optionalKey(NonNegativeInt),
      assignedBase: Schema.optionalKey(Schema.String),
      selection: Schema.optionalKey(ModelSelection),
      result: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2_000))),
    }),
  ).check(Schema.isMaxLength(100)),
  detail: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(700))),
});
export type AutoGraphSnapshot = typeof AutoGraphSnapshot.Type;

export const AutoRoutingPreference = Schema.Literals(["manual", "auto", "multi-agent", "inherit"]);
export type AutoRoutingPreference = typeof AutoRoutingPreference.Type;
export const AUTO_MULTI_AGENT_MAX_PROMPT_CHARS = 24_000;

export const AutoRoutingDecision = Schema.Struct({
  taskType: AutoOrchestrationTaskType,
  mode: Schema.optionalKey(Schema.Literal("multi-agent")),
  classification: Schema.optionalKey(Schema.Literal("model")),
  reason: Schema.Literals([
    "current_model",
    "task_preference",
    "provider_priority",
    "quota_fallback",
    "startup_fallback",
    "runtime_fallback",
  ]),
  previousRunId: Schema.optionalKey(RunId),
});
export type AutoRoutingDecision = typeof AutoRoutingDecision.Type;

const DelegationLimits = Schema.Struct({
  maxDepth: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5 })).pipe(
    Schema.withDecodingDefault(Effect.succeed(2)),
  ),
  maxConcurrentTasks: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 })).pipe(
    Schema.withDecodingDefault(Effect.succeed(3)),
  ),
  maxTasksPerRun: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })).pipe(
    Schema.withDecodingDefault(Effect.succeed(10)),
  ),
  maxTotalRuns: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 })).pipe(
    Schema.withDecodingDefault(Effect.succeed(25)),
  ),
  maxEstimatedTokens: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 50_000_000 })),
  ),
  taskTimeoutSeconds: Schema.Int.check(Schema.isBetween({ minimum: 15, maximum: 3600 })).pipe(
    Schema.withDecodingDefault(Effect.succeed(600)),
  ),
  maxWallClockSeconds: Schema.Int.check(Schema.isBetween({ minimum: 60, maximum: 7200 })).pipe(
    Schema.withDecodingDefault(Effect.succeed(1800)),
  ),
});

const defaultDelegationLimits = Schema.decodeSync(DelegationLimits)({});

export const AutoOrchestrationSettings = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  defaultExecutionMode: ExecutionMode.pipe(Schema.withDecodingDefault(Effect.succeed("manual"))),
  routerModelSelection: Schema.optionalKey(ModelSelection),
  plannerModelSelection: Schema.optionalKey(ModelSelection),
  taskPreferences: Schema.Record(
    Schema.String,
    Schema.Struct({
      primary: Schema.optionalKey(ModelSelection),
      fallbacks: Schema.Array(ModelSelection)
        .check(Schema.isMaxLength(8))
        .pipe(Schema.withDecodingDefault(Effect.succeed([]))),
    }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  globalFallbackChain: Schema.Array(ModelSelection)
    .check(Schema.isMaxLength(8))
    .pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  reviewPolicy: Schema.Literals(["off", "when-writing", "always"]).pipe(
    Schema.withDecodingDefault(Effect.succeed("when-writing")),
  ),
  maxReviewRounds: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 })).pipe(
    Schema.withDecodingDefault(Effect.succeed(2)),
  ),
  fallbackOnStartupFailure: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  fallbackOnRuntimeFailure: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  allowCrossProviderDelegation: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(true)),
  ),
  autoEscalateToMultiAgent: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  providerPolicies: Schema.Record(
    ProviderInstanceId,
    Schema.Struct({
      enabledForAuto: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
      priority: NonNegativeInt.pipe(Schema.withDecodingDefault(Effect.succeed(100))),
      allowedTaskTypes: Schema.optionalKey(Schema.Array(AutoOrchestrationTaskType)),
      preferredModel: Schema.optionalKey(Schema.String),
    }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  delegation: DelegationLimits.pipe(
    Schema.withDecodingDefault(Effect.succeed(defaultDelegationLimits)),
  ),
});
export type AutoOrchestrationSettings = typeof AutoOrchestrationSettings.Type;

export const DEFAULT_AUTO_ORCHESTRATION_SETTINGS = Schema.decodeSync(AutoOrchestrationSettings)({});

export const AutoOrchestrationQuotaState = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("unknown"),
    reason: Schema.Literals(["unsupported", "probe_failed", "not_reported"]),
  }),
  Schema.Struct({
    status: Schema.Literals(["available", "near_limit", "exhausted"]),
    headroomPercent: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
    resetsAt: Schema.optionalKey(IsoDateTime),
  }),
  Schema.Struct({ status: Schema.Literal("rate_limited"), cooldownUntil: IsoDateTime }),
]);
export type AutoOrchestrationQuotaState = typeof AutoOrchestrationQuotaState.Type;

export const AutoOrchestrationProviderProfile = Schema.Struct({
  availability: Schema.Literals(["ready", "degraded", "unavailable", "disabled"]),
  enabledForAuto: Schema.Boolean,
  priority: NonNegativeInt,
  supportsMcpTools: Schema.NullOr(Schema.Boolean),
  reportsContextWindow: Schema.NullOr(Schema.Boolean),
  allowedTaskTypes: Schema.optionalKey(Schema.Array(AutoOrchestrationTaskType)),
  quota: AutoOrchestrationQuotaState,
});
export type AutoOrchestrationProviderProfile = typeof AutoOrchestrationProviderProfile.Type;
