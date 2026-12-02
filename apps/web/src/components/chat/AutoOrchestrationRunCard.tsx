import {
  autoClassificationLabel,
  autoGraphPhaseLabel,
  autoRoutingReasonLabel,
  autoTaskKindLabel,
  autoTaskStatusLabel,
  autoTaskTypeLabel,
  deriveAutoRunAuditChain,
} from "@t3tools/client-runtime/autoOrchestration";
import type {
  AutoGraphSummary,
  AutoGraphSummaryTask,
  EnvironmentId,
  ExecutionMode,
  OrchestrationV2Run,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import type {
  AutoSideEffectTurnItem,
  BlockedAutoRuntimeFallback,
} from "@t3tools/shared/autoSideEffectGuard";
import { msg, T, useGT, useMessages } from "gt-react";

type MessageResolver = ReturnType<typeof useMessages>;
import {
  AlertTriangleIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  GitBranchIcon,
  GitCompareIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  WorkflowIcon,
} from "lucide-react";
import { useState } from "react";

import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

function latestAutoRoutedRun(runs: ReadonlyArray<OrchestrationV2Run>): OrchestrationV2Run | null {
  let latest: OrchestrationV2Run | null = null;
  for (const run of runs) {
    if (run.autoRouting === undefined) continue;
    if (latest === null || run.ordinal > latest.ordinal) latest = run;
  }
  return latest;
}

function isRunActiveStatus(status: OrchestrationV2Run["status"]): boolean {
  return (
    status === "queued" || status === "starting" || status === "running" || status === "waiting"
  );
}

function statusBadgeVariant(
  status: AutoGraphSummaryTask["status"] | OrchestrationV2Run["status"],
): "secondary" | "warning" | "success" | "destructive" | "outline" {
  switch (status) {
    case "completed":
      return "success";
    case "failed":
      return "destructive";
    case "cancelled":
    case "interrupted":
    case "rolled_back":
      return "outline";
    case "running":
    case "starting":
    case "preparing":
    case "queued":
    case "waiting":
    case "cancelling":
      return "warning";
    case "pending":
      return "secondary";
  }
}

export function autoSideEffectBlockedBannerItem(
  input: {
    readonly blocked: BlockedAutoRuntimeFallback;
    readonly canSwitchToManual: boolean;
    readonly onSwitchToManual: () => void;
    readonly onDismiss: () => void;
  },
  resolve: MessageResolver,
): ComposerBannerStackItem {
  return {
    id: `auto-side-effect-blocked:${input.blocked.runId}`,
    variant: "warning",
    icon: <AlertTriangleIcon />,
    title: resolve(msg("Auto paused retry after side effects")),
    description: input.blocked.failureMessage
      ? resolve(
          msg("{reason} ({error})", {
            reason: input.blocked.reason,
            error: input.blocked.failureMessage,
          }),
        )
      : input.blocked.reason,
    ...(input.canSwitchToManual
      ? {
          actions: (
            <Button type="button" size="xs" variant="ghost" onClick={input.onSwitchToManual}>
              {resolve(msg("Switch to Manual"))}
            </Button>
          ),
        }
      : {}),
    dismissLabel: resolve(msg("Dismiss retry warning")),
    onDismiss: input.onDismiss,
  };
}

function AutoGraphPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly onOpenChildThread?: ((childThreadId: ThreadId) => void) | undefined;
  readonly onOpenDiff?: (() => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const {
    data: summary,
    isPending,
    error,
  } = useEnvironmentQuery(
    orchestrationEnvironment.v2.autoGraph({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, runId: props.runId },
    }),
  );

  if (error) {
    return (
      <div className="mt-2 rounded-lg border border-destructive/30 bg-destructive/5 px-2.5 py-2 text-xs text-destructive-foreground">
        {error}
      </div>
    );
  }

  if (isPending && summary === null) {
    return (
      <div className="mt-2 text-xs text-muted-foreground">
        <T>Loading Multi-Agent task graph…</T>
      </div>
    );
  }

  if (summary === null) {
    return (
      <div className="mt-2 text-xs text-muted-foreground">
        <T>Task graph is unavailable for this run.</T>
      </div>
    );
  }

  return (
    <AutoGraphSummaryBody
      summary={summary}
      m={m}
      gt={gt}
      onOpenChildThread={props.onOpenChildThread}
      onOpenDiff={props.onOpenDiff}
    />
  );
}

function AutoGraphSummaryBody(props: {
  readonly summary: AutoGraphSummary;
  readonly m: MessageResolver;
  readonly gt: ReturnType<typeof useGT>;
  readonly onOpenChildThread?: ((childThreadId: ThreadId) => void) | undefined;
  readonly onOpenDiff?: (() => void) | undefined;
}) {
  const { summary, m, gt, onOpenDiff } = props;
  const verificationTasks = summary.tasks.filter(
    (task) => task.kind === "test" || task.kind === "review",
  );
  const verificationPassed = verificationTasks.filter((task) => task.status === "completed").length;
  const verificationFailed = verificationTasks.filter((task) => task.status === "failed").length;
  const hasSameProviderReview = summary.tasks.some((task) => task.sameProviderReview === true);
  const hasDiffChanges =
    summary.integrationBranch !== undefined ||
    summary.tasks.some((task) => task.kind === "implementation" && task.status === "completed");

  return (
    <div className="mt-2 space-y-2 border-t border-border/60 pt-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <Badge variant="outline" size="sm">
            {autoGraphPhaseLabel(summary.phase, m)}
          </Badge>
          {summary.integrationBranch ? (
            <span className="inline-flex items-center gap-1 font-mono text-2xs text-muted-foreground">
              <GitBranchIcon className="size-3" aria-hidden />
              {summary.integrationBranch}
              {summary.integrationCommit ? ` · ${summary.integrationCommit.slice(0, 7)}` : ""}
            </span>
          ) : null}
        </div>
        {onOpenDiff !== undefined && hasDiffChanges ? (
          <Button type="button" size="xs" variant="outline" onClick={onOpenDiff}>
            <GitCompareIcon aria-hidden />
            <T>View diff</T>
          </Button>
        ) : null}
      </div>

      {summary.detail ? <p className="text-xs text-muted-foreground">{summary.detail}</p> : null}

      {verificationTasks.length > 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/60 bg-background/60 px-2.5 py-1.5 text-xs">
          <span className="font-medium text-foreground">
            {gt("Verification & review: {passed}/{total} passed", {
              passed: verificationPassed,
              total: verificationTasks.length,
            })}
            {verificationFailed > 0
              ? ` · ${gt("{count} failed", { count: verificationFailed })}`
              : ""}
          </span>
          {hasSameProviderReview ? (
            <Badge variant="warning" size="sm">
              <ShieldAlertIcon aria-hidden />
              <T>Same provider review</T>
            </Badge>
          ) : null}
        </div>
      ) : null}

      <div className="space-y-1.5">
        {summary.tasks.map((task) => {
          const openChild =
            task.threadId !== undefined && props.onOpenChildThread !== undefined
              ? () => props.onOpenChildThread!(task.threadId!)
              : undefined;
          return (
            <div
              key={task.id}
              className="rounded-md border border-border/60 bg-background/50 px-2.5 py-2 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <span className="truncate font-medium text-foreground">{task.title}</span>
                  <Badge variant="outline" size="sm">
                    {autoTaskKindLabel(task.kind, m)}
                  </Badge>
                  <Badge variant={statusBadgeVariant(task.status)} size="sm">
                    {autoTaskStatusLabel(task.status, m)}
                  </Badge>
                  {task.sameProviderReview ? (
                    <Badge variant="warning" size="sm">
                      <T>Same provider</T>
                    </Badge>
                  ) : null}
                </div>
                {openChild ? (
                  <Button type="button" size="xs" variant="ghost" onClick={openChild}>
                    <ExternalLinkIcon aria-hidden />
                    <T>Open thread</T>
                  </Button>
                ) : null}
              </div>
              {task.selection ? (
                <div className="mt-1 font-mono text-2xs text-muted-foreground">
                  {task.selection.instanceId} · {task.selection.model}
                </div>
              ) : null}
              {task.result ? (
                <p className="mt-1 line-clamp-3 whitespace-pre-wrap text-2xs text-muted-foreground">
                  {task.result}
                </p>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function AutoOrchestrationRunCard(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly turnItems: ReadonlyArray<AutoSideEffectTurnItem>;
  readonly currentExecutionMode?: ExecutionMode | undefined;
  readonly onSwitchToManual?: (() => void) | undefined;
  readonly onOpenChildThread?: ((childThreadId: ThreadId) => void) | undefined;
  readonly onOpenDiff?: (() => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const latestAutoRun = latestAutoRoutedRun(props.runs);
  const [graphToggle, setGraphToggle] = useState<{
    readonly runId: RunId;
    readonly open: boolean;
  } | null>(null);
  const [auditToggle, setAuditToggle] = useState<{
    readonly runId: RunId;
    readonly open: boolean;
  } | null>(null);

  if (latestAutoRun?.autoRouting === undefined) {
    return null;
  }

  const routing = latestAutoRun.autoRouting;
  const isMultiAgent = routing.mode === "multi-agent";
  const hasLegacyTaskGraph = isMultiAgent && routing.strategy !== "lead";
  const isRunActive = isRunActiveStatus(latestAutoRun.status);
  const auditChain = deriveAutoRunAuditChain(props.runs, props.turnItems, latestAutoRun.id);
  const hasAuditDetails =
    auditChain.length > 1 || auditChain.some((entry) => entry.errorMessage !== undefined);

  const graphExpanded =
    hasLegacyTaskGraph &&
    (graphToggle?.runId === latestAutoRun.id ? graphToggle.open : isRunActive);
  const auditExpanded =
    hasAuditDetails &&
    (auditToggle?.runId === latestAutoRun.id
      ? auditToggle.open
      : auditChain.length > 1 || latestAutoRun.status === "failed");

  return (
    <div
      data-testid="auto-orchestration-run-card"
      className="mb-2 rounded-xl border border-border/70 bg-card/85 px-3 py-2 text-xs shadow-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {isMultiAgent ? (
            <WorkflowIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          ) : (
            <ShieldCheckIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          )}
          <Badge variant="secondary" size="sm">
            {isMultiAgent
              ? gt("Multi-Agent", { $context: "coordinated execution mode" })
              : gt("Auto", { $context: "automatic model selection" })}
          </Badge>
          <span className="truncate font-mono text-2xs font-medium text-foreground">
            {latestAutoRun.providerInstanceId} · {latestAutoRun.modelSelection.model}
          </span>
          <Badge variant="outline" size="sm">
            {autoTaskTypeLabel(routing.taskType, m)}
          </Badge>
          <span className="text-muted-foreground">
            {autoClassificationLabel(routing.classification, m)} ·{" "}
            {autoRoutingReasonLabel(routing.reason, m)}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {hasLegacyTaskGraph ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => setGraphToggle({ runId: latestAutoRun.id, open: !graphExpanded })}
            >
              {graphExpanded ? <ChevronDownIcon aria-hidden /> : <ChevronRightIcon aria-hidden />}
              {graphExpanded ? gt("Hide task graph") : gt("Task graph")}
            </Button>
          ) : null}
          {hasAuditDetails ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => setAuditToggle({ runId: latestAutoRun.id, open: !auditExpanded })}
            >
              {gt("Attempts ({count})", { count: auditChain.length })}
            </Button>
          ) : null}
          {props.currentExecutionMode !== "manual" && props.onSwitchToManual ? (
            <Button type="button" size="xs" variant="ghost" onClick={props.onSwitchToManual}>
              <T>Switch to Manual</T>
            </Button>
          ) : null}
        </div>
      </div>

      {auditExpanded ? (
        <div className="mt-2 space-y-1 border-t border-border/60 pt-2">
          {auditChain.map((entry) => (
            <div
              key={entry.runId}
              className="flex flex-wrap items-center justify-between gap-2 text-2xs"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <Badge variant={statusBadgeVariant(entry.status)} size="sm">
                  {entry.status}
                </Badge>
                <span className="font-mono font-medium text-foreground">
                  {entry.providerInstanceId} · {entry.model}
                </span>
                <span className="text-muted-foreground">
                  {autoRoutingReasonLabel(entry.reason, m)}
                </span>
              </div>
              {entry.errorMessage ? (
                <span className="truncate text-destructive-foreground">{entry.errorMessage}</span>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}

      {hasLegacyTaskGraph && graphExpanded ? (
        <AutoGraphPanel
          environmentId={props.environmentId}
          threadId={props.threadId}
          runId={latestAutoRun.id}
          onOpenChildThread={props.onOpenChildThread}
          onOpenDiff={props.onOpenDiff}
        />
      ) : null}
    </div>
  );
}
