import type {
  AutoGraphSummary,
  AutoGraphSummaryTask,
  AutoOrchestrationTaskType,
  AutoRoutingDecision,
  EnvironmentId,
  ExecutionEnvironmentCapabilities,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
  ProviderInstanceId,
  RunId,
  ServerProvider,
  ServerSettings,
} from "@t3tools/contracts";
import type { AutoSideEffectTurnItem } from "@t3tools/shared/autoSideEffectGuard";
import { resolveSelectableModel } from "@t3tools/shared/model";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

const TERMINAL_PHASES: ReadonlySet<AutoGraphSummary["phase"]> = new Set([
  "completed",
  "blocked",
  "failed",
  "cancelled",
]);

/** True once an Auto Multi-Agent task graph reaches a final phase and stops streaming. */
export function isAutoGraphTerminalPhase(phase: AutoGraphSummary["phase"]): boolean {
  return TERMINAL_PHASES.has(phase);
}

const ROUTING_REASON_LABELS: Readonly<Record<AutoRoutingDecision["reason"], string>> = {
  current_model: msg("Kept the current model"),
  lead_model: msg("Selected as Multi-Agent lead model"),
  task_preference: msg("Matched configured task preference"),
  provider_priority: msg("Selected by provider priority"),
  quota_fallback: msg("Switched due to quota or cooldown"),
  startup_fallback: msg("Retried on a fallback after startup failure"),
  runtime_fallback: msg("Retried on a fallback before side effects"),
};

/** Localized label explaining why Auto selected a model for a run. */
export function autoRoutingReasonLabel(
  reason: AutoRoutingDecision["reason"],
  resolve: MFunctionType = mFallback,
): string {
  return resolve(ROUTING_REASON_LABELS[reason]);
}

const TASK_TYPE_LABELS: Readonly<Record<AutoOrchestrationTaskType, string>> = {
  qa: msg("Q&A"),
  code_edit: msg("Code edit"),
  debug: msg("Debugging"),
  refactor: msg("Refactoring"),
  architecture: msg("Architecture"),
  research: msg("Research"),
  review: msg("Review", { $context: "auto-orchestration task type" }),
  test: msg("Testing"),
  ops: msg("Operations"),
};

/** Localized label for an Auto orchestration task category. */
export function autoTaskTypeLabel(
  taskType: AutoOrchestrationTaskType,
  resolve: MFunctionType = mFallback,
): string {
  return resolve(TASK_TYPE_LABELS[taskType]);
}

const GRAPH_PHASE_LABELS: Readonly<Record<AutoGraphSummary["phase"], string>> = {
  planning: msg("Planning tasks"),
  running: msg("Running tasks"),
  publishing: msg("Publishing branch"),
  cancelling: msg("Cancelling"),
  completed: msg("Completed"),
  blocked: msg("Blocked"),
  failed: msg("Failed"),
  cancelled: msg("Cancelled"),
};

/** Localized label for an Auto Multi-Agent graph phase. */
export function autoGraphPhaseLabel(
  phase: AutoGraphSummary["phase"],
  resolve: MFunctionType = mFallback,
): string {
  return resolve(GRAPH_PHASE_LABELS[phase]);
}

const TASK_KIND_LABELS: Readonly<Record<AutoGraphSummaryTask["kind"], string>> = {
  analysis: msg("Analysis"),
  implementation: msg("Implementation"),
  review: msg("Review", { $context: "auto-orchestration node kind" }),
  test: msg("Verification"),
};

/** Localized label for a DAG task node kind. */
export function autoTaskKindLabel(
  kind: AutoGraphSummaryTask["kind"],
  resolve: MFunctionType = mFallback,
): string {
  return resolve(TASK_KIND_LABELS[kind]);
}

const TASK_STATUS_LABELS: Readonly<Record<AutoGraphSummaryTask["status"], string>> = {
  pending: msg("Pending"),
  running: msg("Running", { $context: "auto-orchestration node status" }),
  cancelling: msg("Cancelling"),
  completed: msg("Completed"),
  failed: msg("Failed"),
  cancelled: msg("Cancelled"),
};

/** Localized label for a DAG task node status. */
export function autoTaskStatusLabel(
  status: AutoGraphSummaryTask["status"],
  resolve: MFunctionType = mFallback,
): string {
  return resolve(TASK_STATUS_LABELS[status]);
}

/** Localized label for whether Auto classified the request via local rules or a router model. */
export function autoClassificationLabel(
  classification: AutoRoutingDecision["classification"],
  resolve: MFunctionType = mFallback,
): string {
  return resolve(classification === "model" ? msg("Router model") : msg("Local rules"));
}

export interface AutoRunAuditEntry {
  readonly runId: OrchestrationV2Run["id"];
  readonly providerInstanceId: OrchestrationV2Run["providerInstanceId"];
  readonly model: string;
  readonly status: OrchestrationV2Run["status"];
  readonly reason: AutoRoutingDecision["reason"];
  readonly errorMessage?: string;
}

const MAX_AUDIT_CHAIN_LENGTH = 8;

/**
 * Walks `previousRunId` links backward from `targetRunId` (bounded to 8 entries) and returns
 * the chronological attempt timeline for Auto routing and fallback auditing.
 */
export function deriveAutoRunAuditChain(
  runs: ReadonlyArray<OrchestrationV2Run>,
  turnItems: ReadonlyArray<AutoSideEffectTurnItem>,
  targetRunId: RunId,
): ReadonlyArray<AutoRunAuditEntry> {
  const runsById = new Map(runs.map((run) => [run.id, run]));
  const chain: AutoRunAuditEntry[] = [];
  const visited = new Set<RunId>();
  let cursor: RunId | undefined = targetRunId;

  while (cursor !== undefined && !visited.has(cursor) && chain.length < MAX_AUDIT_CHAIN_LENGTH) {
    visited.add(cursor);
    const run = runsById.get(cursor);
    if (run?.autoRouting === undefined) break;
    const errorItem = turnItems.findLast(
      (item): item is Extract<OrchestrationV2TurnItem, { readonly type: "error" }> =>
        item.runId === run.id && item.type === "error",
    );
    chain.push({
      runId: run.id,
      providerInstanceId: run.providerInstanceId,
      model: run.modelSelection.model,
      status: run.status,
      reason: run.autoRouting.reason,
      ...(errorItem?.failure.message === undefined
        ? {}
        : { errorMessage: errorItem.failure.message }),
    });
    cursor = run.autoRouting.previousRunId;
  }

  return [...chain].reverse();
}

/**
 * Whether an environment supports Multi-Agent for the given project (or overall when omitted).
 * Legacy servers advertise only `multiAgentRouting` and reject projects with tracked folders.
 */
export function supportsMultiAgentRouting(
  capabilities: ExecutionEnvironmentCapabilities | null | undefined,
  project?: { readonly trackedFolders?: ReadonlyArray<unknown> | undefined } | null,
): boolean {
  if (capabilities?.leadMultiAgentRouting === true) return true;
  return capabilities?.multiAgentRouting === true && (project?.trackedFolders?.length ?? 0) === 0;
}

/** Whether an environment supports Lead Multi-Agent routing (picking an agent lead vs planner). */
export function supportsLeadMultiAgentRouting(
  capabilities: ExecutionEnvironmentCapabilities | null | undefined,
): boolean {
  return capabilities?.leadMultiAgentRouting === true;
}

export interface ScopedAutoOrchestrationTarget {
  readonly environmentId: EnvironmentId;
  readonly capabilities: ExecutionEnvironmentCapabilities | null | undefined;
  readonly settings: Pick<ServerSettings, "autoOrchestration" | "textGenerators">;
}

export type LeadModelIneligibilityReason = "unsupported_mcp" | "unavailable";

export type ScopedLeadProviderSnapshot = Pick<ServerProvider, "instanceId" | "supportsMcpTools"> & {
  readonly driver?: ServerProvider["driver"] | undefined;
  readonly models?:
    | ReadonlyArray<{
        readonly slug: string;
        readonly name?: string | undefined;
        readonly aliases?: ReadonlyArray<string> | undefined;
      }>
    | undefined;
};

/**
 * Explains why `instanceId` (and optional `model`) cannot lead Multi-Agent runs across Lead
 * targets in scope (standalone text generator, `supportsMcpTools === false`, or absent from a
 * loaded Lead catalog).
 */
export function getLeadModelIneligibilityReason(input: {
  readonly targets: ReadonlyArray<ScopedAutoOrchestrationTarget>;
  readonly providersByEnvironment: ReadonlyMap<
    EnvironmentId,
    ReadonlyArray<ScopedLeadProviderSnapshot>
  >;
  readonly instanceId: ProviderInstanceId;
  readonly model?: string | undefined;
  readonly referenceTextGenerators?: Readonly<Record<string, unknown>> | undefined;
}): LeadModelIneligibilityReason | null {
  const leadTargets = input.targets.filter((target) =>
    supportsLeadMultiAgentRouting(target.capabilities),
  );
  if (leadTargets.length === 0) return null;
  if (
    input.referenceTextGenerators !== undefined &&
    Object.hasOwn(input.referenceTextGenerators, input.instanceId)
  ) {
    return "unsupported_mcp";
  }
  for (const target of leadTargets) {
    if (Object.hasOwn(target.settings.textGenerators, input.instanceId)) {
      return "unsupported_mcp";
    }
    const targetProviders = input.providersByEnvironment.get(target.environmentId);
    if (
      targetProviders?.some(
        (provider) =>
          provider.instanceId === input.instanceId && provider.supportsMcpTools === false,
      ) === true
    ) {
      return "unsupported_mcp";
    }
  }
  for (const target of leadTargets) {
    const targetProviders = input.providersByEnvironment.get(target.environmentId);
    if (targetProviders === undefined || targetProviders.length === 0) continue;
    const match = targetProviders.find((provider) => provider.instanceId === input.instanceId);
    if (!match) {
      return "unavailable";
    }
    if (input.model !== undefined && match.models !== undefined) {
      const selectableOptions = match.models.map((candidate) => ({
        slug: candidate.slug,
        name: candidate.name ?? candidate.slug,
        ...(candidate.aliases === undefined ? {} : { aliases: candidate.aliases }),
      }));
      const resolved =
        match.driver !== undefined
          ? resolveSelectableModel(match.driver, input.model, selectableOptions)
          : null;
      const targetSlug = resolved ?? input.model;
      if (!match.models.some((candidate) => candidate.slug === targetSlug)) {
        return "unavailable";
      }
    }
  }
  return null;
}

/**
 * True when any Lead-capable target in scope cannot use `instanceId` (and optional `model`) as
 * a Multi-Agent lead.
 */
export function isLeadModelIneligibleForTargets(input: {
  readonly targets: ReadonlyArray<ScopedAutoOrchestrationTarget>;
  readonly providersByEnvironment: ReadonlyMap<
    EnvironmentId,
    ReadonlyArray<ScopedLeadProviderSnapshot>
  >;
  readonly instanceId: ProviderInstanceId;
  readonly model?: string | undefined;
  readonly referenceTextGenerators?: Readonly<Record<string, unknown>> | undefined;
}): boolean {
  return getLeadModelIneligibilityReason(input) !== null;
}

/**
 * Explains why any Lead-capable target in scope cannot run its already-saved Lead model
 * (standalone text generator, `supportsMcpTools === false`, or absent from its loaded catalog).
 */
export function getSavedLeadSelectionIneligibilityReason(input: {
  readonly targets: ReadonlyArray<ScopedAutoOrchestrationTarget>;
  readonly providersByEnvironment: ReadonlyMap<
    EnvironmentId,
    ReadonlyArray<ScopedLeadProviderSnapshot>
  >;
}): LeadModelIneligibilityReason | null {
  let unavailable = false;
  for (const target of input.targets) {
    if (!supportsLeadMultiAgentRouting(target.capabilities)) continue;
    const selection = target.settings.autoOrchestration.plannerModelSelection;
    if (selection === undefined) continue;
    const reason = getLeadModelIneligibilityReason({
      targets: [target],
      providersByEnvironment: input.providersByEnvironment,
      instanceId: selection.instanceId,
      model: selection.model,
    });
    if (reason === "unsupported_mcp") return "unsupported_mcp";
    if (reason === "unavailable") unavailable = true;
  }
  return unavailable ? "unavailable" : null;
}

/** True when any Lead-capable target in scope already saved an ineligible Lead model. */
export function hasIneligibleSavedLeadSelection(input: {
  readonly targets: ReadonlyArray<ScopedAutoOrchestrationTarget>;
  readonly providersByEnvironment: ReadonlyMap<
    EnvironmentId,
    ReadonlyArray<ScopedLeadProviderSnapshot>
  >;
}): boolean {
  return getSavedLeadSelectionIneligibilityReason(input) !== null;
}
