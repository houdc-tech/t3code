import type {
  AutoGraphSummary,
  AutoGraphSummaryTask,
  AutoOrchestrationTaskType,
  AutoRoutingDecision,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
  RunId,
} from "@t3tools/contracts";
import type { AutoSideEffectTurnItem } from "@t3tools/shared/autoSideEffectGuard";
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
