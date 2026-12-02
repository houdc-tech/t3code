import type {
  AutoRoutingDecision,
  CommandId,
  OrchestrationV2Run,
  RuntimeMode,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Schema from "effect/Schema";

export class RoutingDecisionForCommand extends Context.Reference<
  | {
      readonly commandIds: ReadonlyArray<CommandId>;
      readonly decision: AutoRoutingDecision;
      readonly expectedRuntimeMode?: RuntimeMode;
      readonly explicitMultiAgent?: boolean;
    }
  | undefined
>("t3/autoOrchestration/RoutingDecisionForCommand", { defaultValue: () => undefined }) {}

export class AutoManagedTaskForCommand extends Context.Reference<
  | {
      readonly commandId: CommandId;
      readonly outputSchema: Readonly<Record<string, Schema.Json>>;
    }
  | undefined
>("t3/autoOrchestration/ManagedTaskForCommand", { defaultValue: () => undefined }) {}

export function canFallbackFromStartup(run: OrchestrationV2Run) {
  return (
    run.status === "failed" &&
    run.startedAt === null &&
    run.autoStartupFailure === true &&
    run.autoRouting !== undefined &&
    run.autoRouting.previousRunId === undefined
  );
}

export function canAttemptAutoFallback(run: OrchestrationV2Run): boolean {
  return (
    run.status === "failed" &&
    run.autoRouting !== undefined &&
    (run.autoRouting.mode !== "multi-agent" || run.autoRouting.strategy === "lead") &&
    run.autoRouting.previousRunId === undefined &&
    run.autoManagedTask !== true
  );
}
