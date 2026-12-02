import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";

export type AutoSideEffectTurnItem =
  | Exclude<OrchestrationV2TurnItem, { readonly type: "assistant_message" | "reasoning" }>
  | Omit<
      Extract<OrchestrationV2TurnItem, { readonly type: "assistant_message" }>,
      "text" | "updatedAt"
    >
  | Omit<Extract<OrchestrationV2TurnItem, { readonly type: "reasoning" }>, "text" | "updatedAt">;

export type SideEffectTier = "none" | "reversible_local" | "irreversible_or_unknown";

export interface SideEffectAssessment {
  readonly tier: SideEffectTier;
  readonly reason: string;
}

const READ_ONLY_DYNAMIC_TOOLS = new Set([
  "read",
  "read_file",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "list_dir",
  "ls",
  "glob",
  "grep",
  "grep_search",
  "find_by_name",
  "list_resources",
  "read_resource",
]);

export function assessRunSideEffects(input: {
  readonly run: OrchestrationV2Run;
  readonly turnItems: ReadonlyArray<AutoSideEffectTurnItem>;
  readonly subagents?: ReadonlyArray<OrchestrationV2Subagent>;
  readonly runtimeRequests?: ReadonlyArray<OrchestrationV2RuntimeRequest>;
  readonly checkpointHasDiff?: boolean;
}): SideEffectAssessment {
  if (input.run.startedAt === null && input.run.autoStartupFailure === true) {
    return { tier: "none", reason: "Provider session never opened." };
  }

  const runItems = input.turnItems.filter((item) => item.runId === input.run.id);

  if (
    input.subagents?.some((subagent) => subagent.runId === input.run.id) ||
    runItems.some((item) => item.type === "subagent")
  ) {
    return { tier: "irreversible_or_unknown", reason: "Run spawned a subagent." };
  }

  if (
    (input.run.rootNodeId !== null &&
      input.runtimeRequests?.some((request) => request.nodeId === input.run.rootNodeId)) ||
    runItems.some((item) => item.type === "approval_request" || item.type === "user_input_request")
  ) {
    return {
      tier: "irreversible_or_unknown",
      reason: "Run initiated an interactive approval or user input request.",
    };
  }

  for (const item of runItems) {
    if (item.type === "command_execution") {
      return { tier: "irreversible_or_unknown", reason: "Run executed a shell command." };
    }
    if (
      item.type === "thread_created" ||
      item.type === "fork" ||
      item.type === "secret_request" ||
      item.type === "link_request" ||
      item.type === "feedback_request"
    ) {
      return { tier: "irreversible_or_unknown", reason: `Run emitted ${item.type}.` };
    }
    if (item.type === "dynamic_tool") {
      const normalized = (item.toolName ?? "").trim().toLowerCase();
      if (!READ_ONLY_DYNAMIC_TOOLS.has(normalized)) {
        return {
          tier: "irreversible_or_unknown",
          reason: `Run invoked tool '${item.toolName ?? "unknown"}'.`,
        };
      }
    }
  }

  if (runItems.some((item) => item.type === "file_change")) {
    return { tier: "reversible_local", reason: "Run edited local files." };
  }

  if (
    runItems.some(
      (item) =>
        item.type === "checkpoint" && (item.files.length > 0 || (item.filesTotal?.count ?? 0) > 0),
    )
  ) {
    return {
      tier: "reversible_local",
      reason: "Run recorded local file changes in a checkpoint.",
    };
  }

  if (input.checkpointHasDiff === true) {
    return {
      tier: "reversible_local",
      reason: "Checkpoint diff detected local workspace changes.",
    };
  }

  return { tier: "none", reason: "No workspace or external side effects detected." };
}

export function isFallbackableRuntimeFailure(
  failure: OrchestrationV2ProviderFailure | undefined,
): boolean {
  if (failure === undefined) return false;
  if (
    failure.class === "usage_limit" ||
    failure.code === "429" ||
    failure.class === "transport_error"
  ) {
    return true;
  }
  return failure.class === "provider_error" && failure.retryable !== false;
}

export function latestRunErrorFailure(
  run: OrchestrationV2Run,
  turnItems: ReadonlyArray<AutoSideEffectTurnItem>,
): OrchestrationV2ProviderFailure | undefined {
  const runErrors = turnItems.filter(
    (item): item is Extract<OrchestrationV2TurnItem, { readonly type: "error" }> =>
      item.runId === run.id && item.type === "error",
  );
  if (runErrors.length === 0) return undefined;
  const rootErrors =
    run.rootNodeId === null ? [] : runErrors.filter((item) => item.nodeId === run.rootNodeId);
  return (rootErrors.length > 0 ? rootErrors : runErrors).at(-1)?.failure;
}

export interface BlockedAutoRuntimeFallback {
  readonly runId: OrchestrationV2Run["id"];
  readonly tier: Exclude<SideEffectTier, "none">;
  readonly reason: string;
  readonly failureMessage?: string;
}

export function blockedAutoRuntimeFallback(input: {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly turnItems: ReadonlyArray<AutoSideEffectTurnItem>;
  readonly subagents?: ReadonlyArray<OrchestrationV2Subagent>;
  readonly runtimeRequests?: ReadonlyArray<OrchestrationV2RuntimeRequest>;
}): BlockedAutoRuntimeFallback | null {
  const latest = input.runs.reduce<OrchestrationV2Run | null>(
    (current, run) => (current === null || run.ordinal > current.ordinal ? run : current),
    null,
  );
  if (
    latest === null ||
    latest.status !== "failed" ||
    latest.autoRouting === undefined ||
    (latest.autoRouting.mode === "multi-agent" && latest.autoRouting.strategy !== "lead") ||
    latest.autoRouting.previousRunId !== undefined ||
    latest.autoManagedTask === true ||
    (latest.startedAt === null && latest.autoStartupFailure === true)
  ) {
    return null;
  }
  const failure = latestRunErrorFailure(latest, input.turnItems);
  if (!isFallbackableRuntimeFailure(failure)) return null;
  const sideEffects = assessRunSideEffects({
    run: latest,
    turnItems: input.turnItems,
    ...(input.subagents === undefined ? {} : { subagents: input.subagents }),
    ...(input.runtimeRequests === undefined ? {} : { runtimeRequests: input.runtimeRequests }),
  });
  if (sideEffects.tier === "none") return null;
  return {
    runId: latest.id,
    tier: sideEffects.tier,
    reason: sideEffects.reason,
    ...(failure?.message === undefined ? {} : { failureMessage: failure.message }),
  };
}
