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

export const AutoGraphSummaryTask = Schema.Struct({
  id: AutoTaskId,
  title: Schema.String.check(Schema.isMaxLength(120)),
  kind: Schema.Literals(["analysis", "implementation", "review", "test"]),
  dependsOn: Schema.Array(AutoTaskId).check(Schema.isMaxLength(100)),
  ownedPaths: Schema.Array(AutoTaskPath).check(Schema.isMaxLength(20)),
  status: Schema.Literals(["pending", "running", "cancelling", "completed", "failed", "cancelled"]),
  threadId: Schema.optionalKey(ThreadId),
  runId: Schema.optionalKey(RunId),
  startedAtMs: Schema.optionalKey(NonNegativeInt),
  selection: Schema.optionalKey(ModelSelection),
  result: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
  sameProviderReview: Schema.optionalKey(Schema.Boolean),
});
export type AutoGraphSummaryTask = typeof AutoGraphSummaryTask.Type;

export const AutoGraphSummary = Schema.Struct({
  runId: RunId,
  threadId: ThreadId,
  revision: NonNegativeInt,
  startedAtMs: NonNegativeInt,
  phase: AutoGraphSnapshot.fields.phase,
  integrationCommit: Schema.optionalKey(Schema.String),
  integrationBranch: Schema.optionalKey(Schema.String),
  detail: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(700))),
  tasks: Schema.Array(AutoGraphSummaryTask).check(Schema.isMaxLength(100)),
});
export type AutoGraphSummary = typeof AutoGraphSummary.Type;

const SUMMARY_RESULT_MAX_CHARS = 500;

export function toAutoGraphSummary(snapshot: AutoGraphSnapshot): AutoGraphSummary {
  const specs = new Map((snapshot.plan?.tasks ?? []).map((spec) => [spec.id, spec]));
  const writerProviders = new Set<string>();
  for (const task of snapshot.tasks) {
    if (
      task.status === "completed" &&
      task.selection !== undefined &&
      specs.get(task.id)?.kind === "implementation"
    ) {
      writerProviders.add(task.selection.instanceId);
    }
  }
  return {
    runId: snapshot.runId,
    threadId: snapshot.threadId,
    revision: snapshot.revision,
    startedAtMs: snapshot.startedAtMs,
    phase: snapshot.phase,
    ...(snapshot.integrationCommit === undefined
      ? {}
      : { integrationCommit: snapshot.integrationCommit }),
    ...(snapshot.integrationBranch === undefined
      ? {}
      : { integrationBranch: snapshot.integrationBranch }),
    ...(snapshot.detail === undefined ? {} : { detail: snapshot.detail }),
    tasks: snapshot.tasks.map((task) => {
      const spec = specs.get(task.id);
      const kind = spec?.kind ?? "analysis";
      const sameProviderReview =
        kind === "review" &&
        task.selection !== undefined &&
        writerProviders.has(task.selection.instanceId);
      const truncatedResult =
        task.result === undefined
          ? undefined
          : task.result.length <= SUMMARY_RESULT_MAX_CHARS
            ? task.result
            : `${task.result.slice(0, SUMMARY_RESULT_MAX_CHARS - 1)}…`;
      return {
        id: task.id,
        title: (spec?.title ?? task.id).slice(0, 120),
        kind,
        dependsOn: spec?.dependsOn ?? [],
        ownedPaths: spec?.ownedPaths ?? [],
        status: task.status,
        ...(task.threadId === undefined ? {} : { threadId: task.threadId }),
        ...(task.runId === undefined ? {} : { runId: task.runId }),
        ...(task.startedAtMs === undefined ? {} : { startedAtMs: task.startedAtMs }),
        ...(task.selection === undefined ? {} : { selection: task.selection }),
        ...(truncatedResult === undefined ? {} : { result: truncatedResult }),
        ...(sameProviderReview ? { sameProviderReview: true } : {}),
      };
    }),
  };
}

export const AutoRoutingPreference = Schema.Literals(["manual", "auto", "multi-agent", "inherit"]);
export type AutoRoutingPreference = typeof AutoRoutingPreference.Type;
export const AUTO_MULTI_AGENT_MAX_PROMPT_CHARS = 24_000;

const ANTIGRAVITY_ORCHESTRATOR_MODEL_PATTERN = /(?:^|[-_/])orchestrator(?:$|[-_/])/i;

export function isAntigravityOrchestratorModel(model: string): boolean {
  return ANTIGRAVITY_ORCHESTRATOR_MODEL_PATTERN.test(model);
}

export const AutoRoutingDecision = Schema.Struct({
  taskType: AutoOrchestrationTaskType,
  mode: Schema.optionalKey(Schema.Literal("multi-agent")),
  strategy: Schema.optionalKey(Schema.Literal("lead")),
  classification: Schema.optionalKey(Schema.Literal("model")),
  reason: Schema.Literals([
    "current_model",
    "lead_model",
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

const AutoOrchestrationDelegationPatch = Schema.Struct({
  maxDepth: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5 }))),
  maxConcurrentTasks: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 })),
  ),
  maxTasksPerRun: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
  ),
  maxTotalRuns: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 })),
  ),
  maxEstimatedTokens: Schema.optionalKey(
    Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 50_000_000 }))),
  ),
  taskTimeoutSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 15, maximum: 3600 })),
  ),
  maxWallClockSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 60, maximum: 7200 })),
  ),
});
export type AutoOrchestrationDelegationPatch = typeof AutoOrchestrationDelegationPatch.Type;

const AutoOrchestrationProviderPolicyPatch = Schema.Struct({
  enabledForAuto: Schema.optionalKey(Schema.Boolean),
  priority: Schema.optionalKey(NonNegativeInt),
  allowedTaskTypes: Schema.optionalKey(Schema.NullOr(Schema.Array(AutoOrchestrationTaskType))),
  preferredModel: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type AutoOrchestrationProviderPolicyPatch = typeof AutoOrchestrationProviderPolicyPatch.Type;

const AutoOrchestrationTaskPreferencePatch = Schema.Struct({
  primary: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  fallbacks: Schema.optionalKey(Schema.Array(ModelSelection).check(Schema.isMaxLength(8))),
});
export type AutoOrchestrationTaskPreferencePatch = typeof AutoOrchestrationTaskPreferencePatch.Type;

export const AutoOrchestrationSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  defaultExecutionMode: Schema.optionalKey(ExecutionMode),
  routerModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  plannerModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  taskPreferences: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.NullOr(AutoOrchestrationTaskPreferencePatch)),
  ),
  globalFallbackChain: Schema.optionalKey(
    Schema.Array(ModelSelection).check(Schema.isMaxLength(8)),
  ),
  reviewPolicy: Schema.optionalKey(Schema.Literals(["off", "when-writing", "always"])),
  maxReviewRounds: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 })),
  ),
  fallbackOnStartupFailure: Schema.optionalKey(Schema.Boolean),
  fallbackOnRuntimeFailure: Schema.optionalKey(Schema.Boolean),
  allowCrossProviderDelegation: Schema.optionalKey(Schema.Boolean),
  autoEscalateToMultiAgent: Schema.optionalKey(Schema.Boolean),
  providerPolicies: Schema.optionalKey(
    Schema.Record(ProviderInstanceId, Schema.NullOr(AutoOrchestrationProviderPolicyPatch)),
  ),
  delegation: Schema.optionalKey(AutoOrchestrationDelegationPatch),
});
export type AutoOrchestrationSettingsPatch = typeof AutoOrchestrationSettingsPatch.Type;

function resolveNullableField<T>(base: T | undefined, patch: T | null | undefined): T | undefined {
  return patch === null ? undefined : patch !== undefined ? patch : base;
}

export function mergeAutoOrchestrationSettings(
  base: AutoOrchestrationSettings,
  patch: AutoOrchestrationSettingsPatch,
): AutoOrchestrationSettings {
  const routerModelSelection = resolveNullableField(
    base.routerModelSelection,
    patch.routerModelSelection,
  );
  const plannerModelSelection = resolveNullableField(
    base.plannerModelSelection,
    patch.plannerModelSelection,
  );

  const delegationMaxTokens = resolveNullableField(
    base.delegation.maxEstimatedTokens,
    patch.delegation?.maxEstimatedTokens,
  );
  const delegation: AutoOrchestrationSettings["delegation"] = {
    maxDepth: patch.delegation?.maxDepth ?? base.delegation.maxDepth,
    maxConcurrentTasks: patch.delegation?.maxConcurrentTasks ?? base.delegation.maxConcurrentTasks,
    maxTasksPerRun: patch.delegation?.maxTasksPerRun ?? base.delegation.maxTasksPerRun,
    maxTotalRuns: patch.delegation?.maxTotalRuns ?? base.delegation.maxTotalRuns,
    taskTimeoutSeconds: patch.delegation?.taskTimeoutSeconds ?? base.delegation.taskTimeoutSeconds,
    maxWallClockSeconds:
      patch.delegation?.maxWallClockSeconds ?? base.delegation.maxWallClockSeconds,
    ...(delegationMaxTokens === undefined ? {} : { maxEstimatedTokens: delegationMaxTokens }),
  };

  const providerPoliciesMap = new Map<
    string,
    AutoOrchestrationSettings["providerPolicies"][ProviderInstanceId]
  >(Object.entries(base.providerPolicies));
  if (patch.providerPolicies !== undefined) {
    for (const [instanceId, policyPatch] of Object.entries(patch.providerPolicies)) {
      if (policyPatch === undefined) continue;
      if (policyPatch === null) {
        providerPoliciesMap.delete(instanceId);
        continue;
      }
      const existing = providerPoliciesMap.get(instanceId) ?? {
        enabledForAuto: true,
        priority: 100,
      };
      const allowedTaskTypes = resolveNullableField(
        existing.allowedTaskTypes,
        policyPatch.allowedTaskTypes,
      );
      const preferredModel = resolveNullableField(
        existing.preferredModel,
        policyPatch.preferredModel,
      );
      providerPoliciesMap.set(instanceId, {
        enabledForAuto: policyPatch.enabledForAuto ?? existing.enabledForAuto,
        priority: policyPatch.priority ?? existing.priority,
        ...(allowedTaskTypes === undefined ? {} : { allowedTaskTypes }),
        ...(preferredModel === undefined ? {} : { preferredModel }),
      });
    }
  }
  const providerPolicies = Object.fromEntries(providerPoliciesMap);

  const taskPreferencesMap = new Map<string, AutoOrchestrationSettings["taskPreferences"][string]>(
    Object.entries(base.taskPreferences),
  );
  if (patch.taskPreferences !== undefined) {
    for (const [taskType, prefPatch] of Object.entries(patch.taskPreferences)) {
      if (prefPatch === undefined) continue;
      if (prefPatch === null) {
        taskPreferencesMap.delete(taskType);
        continue;
      }
      const existing = taskPreferencesMap.get(taskType) ?? { fallbacks: [] };
      const primary = resolveNullableField(existing.primary, prefPatch.primary);
      taskPreferencesMap.set(taskType, {
        ...(primary === undefined ? {} : { primary }),
        fallbacks: prefPatch.fallbacks ?? existing.fallbacks,
      });
    }
  }
  const taskPreferences = Object.fromEntries(taskPreferencesMap);

  return {
    enabled: patch.enabled ?? base.enabled,
    defaultExecutionMode: patch.defaultExecutionMode ?? base.defaultExecutionMode,
    ...(routerModelSelection === undefined ? {} : { routerModelSelection }),
    ...(plannerModelSelection === undefined ? {} : { plannerModelSelection }),
    taskPreferences: taskPreferences as AutoOrchestrationSettings["taskPreferences"],
    globalFallbackChain: patch.globalFallbackChain ?? base.globalFallbackChain,
    reviewPolicy: patch.reviewPolicy ?? base.reviewPolicy,
    maxReviewRounds: patch.maxReviewRounds ?? base.maxReviewRounds,
    fallbackOnStartupFailure: patch.fallbackOnStartupFailure ?? base.fallbackOnStartupFailure,
    fallbackOnRuntimeFailure: patch.fallbackOnRuntimeFailure ?? base.fallbackOnRuntimeFailure,
    allowCrossProviderDelegation:
      patch.allowCrossProviderDelegation ?? base.allowCrossProviderDelegation,
    autoEscalateToMultiAgent: patch.autoEscalateToMultiAgent ?? base.autoEscalateToMultiAgent,
    providerPolicies: providerPolicies as AutoOrchestrationSettings["providerPolicies"],
    delegation,
  };
}

function mergeDefinedRecordEntries<T extends object>(
  current: Readonly<Record<string, T | null>> | undefined,
  patch: Readonly<Record<string, T | null>> | undefined,
): Record<string, T | null> | undefined {
  if (patch === undefined) return current === undefined ? undefined : { ...current };
  const merged: Record<string, T | null> = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const prev = merged[key];
    merged[key] =
      value !== null && prev !== undefined && prev !== null ? { ...prev, ...value } : value;
  }
  return Object.keys(merged).length === 0 ? undefined : merged;
}

export function mergeAutoOrchestrationOverride(
  current: AutoOrchestrationSettingsPatch | undefined,
  patch: AutoOrchestrationSettingsPatch,
): AutoOrchestrationSettingsPatch | undefined {
  const next: Record<string, unknown> = { ...current };
  const { delegation, providerPolicies, taskPreferences, ...scalars } = patch;
  for (const [key, value] of Object.entries<unknown>(scalars)) {
    if (value !== undefined) next[key] = value;
  }
  if (delegation !== undefined) {
    const mergedDelegation = Object.fromEntries(
      Object.entries({ ...current?.delegation, ...delegation }).filter(
        ([, value]) => value !== undefined,
      ),
    );
    if (Object.keys(mergedDelegation).length > 0) next.delegation = mergedDelegation;
  }
  const mergedProviders = mergeDefinedRecordEntries(current?.providerPolicies, providerPolicies);
  if (mergedProviders !== undefined) next.providerPolicies = mergedProviders;
  const mergedTasks = mergeDefinedRecordEntries(current?.taskPreferences, taskPreferences);
  if (mergedTasks !== undefined) next.taskPreferences = mergedTasks;
  return Object.keys(next).length === 0 ? undefined : (next as AutoOrchestrationSettingsPatch);
}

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
