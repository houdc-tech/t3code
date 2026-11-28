import type {
  AutoOrchestrationSettings,
  OrchestrationV2AppThread,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export interface DelegationUsage {
  readonly active: number;
  readonly inRun: number;
  readonly totalRuns: number;
  readonly estimatedTokens: number;
}

class DelegationLimitError extends Schema.TaggedError<DelegationLimitError>()(
  "DelegationLimitError",
  {
    resource: Schema.Literals([
      "depth",
      "concurrent tasks",
      "tasks per run",
      "total runs",
      "estimated tokens",
    ]),
    limit: Schema.Int,
  },
) {
  override get message() {
    return `Delegation limit reached (${this.resource}: ${this.limit}).`;
  }
}

type Lineage = Pick<OrchestrationV2AppThread, "lineage" | "delegatedFrom">;

export const assertDelegationAllowed = Effect.fn("DelegationGuardrails.assertAllowed")(function* <
  E,
  F,
>(input: {
  readonly parent: Lineage;
  readonly limits: AutoOrchestrationSettings["delegation"];
  readonly findAncestor: (id: ThreadId) => Effect.Effect<Lineage | null, E>;
  readonly loadUsage: Effect.Effect<DelegationUsage, F>;
}) {
  let parent: Lineage | null = input.parent;
  let depth = 1;
  while (parent !== null) {
    if (parent.delegatedFrom != null || parent.lineage.relationshipToParent === "subagent") {
      depth += 1;
    }
    if (depth > input.limits.maxDepth) {
      return yield* new DelegationLimitError({ resource: "depth", limit: input.limits.maxDepth });
    }
    const ancestorId: ThreadId | null = parent.lineage.parentThreadId;
    if (parent.lineage.relationshipToParent !== "subagent" || ancestorId === null) break;
    parent = yield* input.findAncestor(ancestorId);
  }
  const usage = yield* input.loadUsage;
  if (usage.active >= input.limits.maxConcurrentTasks) {
    return yield* new DelegationLimitError({
      resource: "concurrent tasks",
      limit: input.limits.maxConcurrentTasks,
    });
  }
  if (usage.inRun >= input.limits.maxTasksPerRun) {
    return yield* new DelegationLimitError({
      resource: "tasks per run",
      limit: input.limits.maxTasksPerRun,
    });
  }
  if (usage.totalRuns >= input.limits.maxTotalRuns) {
    return yield* new DelegationLimitError({
      resource: "total runs",
      limit: input.limits.maxTotalRuns,
    });
  }
  if (
    input.limits.maxEstimatedTokens !== undefined &&
    usage.estimatedTokens >= input.limits.maxEstimatedTokens
  ) {
    return yield* new DelegationLimitError({
      resource: "estimated tokens",
      limit: input.limits.maxEstimatedTokens,
    });
  }
});
