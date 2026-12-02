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
import {
  type AutoSideEffectTurnItem,
  blockedAutoRuntimeFallback,
} from "@t3tools/shared/autoSideEffectGuard";
import { useGT, useMessages } from "gt-react-native";

type MessageResolver = ReturnType<typeof useMessages>;
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";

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

function taskStatusTextClass(status: AutoGraphSummaryTask["status"]): string {
  switch (status) {
    case "completed":
      return "text-success-foreground";
    case "failed":
      return "text-danger-foreground";
    case "running":
    case "cancelling":
      return "text-warning-foreground";
    case "cancelled":
    case "pending":
      return "text-foreground-muted";
  }
}

function AutoGraphPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly onOpenChildThread?: ((childThreadId: ThreadId) => void) | undefined;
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
      <Text textRole="caption" className="mt-2 text-danger-foreground">
        {error}
      </Text>
    );
  }

  if (isPending && summary === null) {
    return (
      <Text textRole="caption" className="mt-2 text-foreground-muted">
        {gt("Loading Multi-Agent task graph…")}
      </Text>
    );
  }

  if (summary === null) {
    return (
      <Text textRole="caption" className="mt-2 text-foreground-muted">
        {gt("Task graph is unavailable for this run.")}
      </Text>
    );
  }

  return (
    <AutoGraphSummaryView
      summary={summary}
      m={m}
      gt={gt}
      onOpenChildThread={props.onOpenChildThread}
    />
  );
}

function AutoGraphSummaryView(props: {
  readonly summary: AutoGraphSummary;
  readonly m: MessageResolver;
  readonly gt: ReturnType<typeof useGT>;
  readonly onOpenChildThread?: ((childThreadId: ThreadId) => void) | undefined;
}) {
  const { summary, m, gt } = props;
  const verificationTasks = summary.tasks.filter(
    (task) => task.kind === "test" || task.kind === "review",
  );
  const verificationPassed = verificationTasks.filter((task) => task.status === "completed").length;
  const hasSameProviderReview = summary.tasks.some((task) => task.sameProviderReview === true);

  return (
    <View className="mt-2 gap-1.5 border-t border-border-subtle pt-2">
      <View className="flex-row flex-wrap items-center justify-between gap-2">
        <Text textRole="caption" className="font-t3-medium text-foreground">
          {autoGraphPhaseLabel(summary.phase, m)}
        </Text>
        {summary.integrationBranch ? (
          <Text textRole="caption" className="font-mono text-foreground-muted" numberOfLines={1}>
            {summary.integrationBranch}
            {summary.integrationCommit ? ` · ${summary.integrationCommit.slice(0, 7)}` : ""}
          </Text>
        ) : null}
      </View>

      {summary.detail ? (
        <Text textRole="caption" className="text-foreground-muted">
          {summary.detail}
        </Text>
      ) : null}

      {verificationTasks.length > 0 ? (
        <Text textRole="caption" className="text-foreground-muted">
          {gt("Verification & review: {passed}/{total} passed", {
            passed: verificationPassed,
            total: verificationTasks.length,
          })}
          {hasSameProviderReview ? ` · ${gt("Same provider review")}` : ""}
        </Text>
      ) : null}

      {summary.tasks.map((task) => {
        const canOpen = task.threadId !== undefined && props.onOpenChildThread !== undefined;
        const inner = (
          <View className="gap-1 rounded-xl border border-border-subtle bg-grouped-card px-2.5 py-2">
            <View className="flex-row items-center justify-between gap-2">
              <Text textRole="caption" className="min-w-0 flex-1 font-t3-medium text-foreground">
                {task.title}
              </Text>
              <Text
                textRole="caption"
                className={cn("font-t3-medium", taskStatusTextClass(task.status))}
              >
                {autoTaskKindLabel(task.kind, m)} · {autoTaskStatusLabel(task.status, m)}
              </Text>
            </View>
            {task.selection ? (
              <Text textRole="caption" className="font-mono text-foreground-muted">
                {task.selection.instanceId} · {task.selection.model}
              </Text>
            ) : null}
            {task.result ? (
              <Text textRole="caption" className="text-foreground-muted" numberOfLines={3}>
                {task.result}
              </Text>
            ) : null}
          </View>
        );
        return canOpen ? (
          <Pressable
            key={task.id}
            accessibilityRole="button"
            accessibilityLabel={task.title}
            onPress={() => props.onOpenChildThread!(task.threadId!)}
            className="active:opacity-75"
          >
            {inner}
          </Pressable>
        ) : (
          <View key={task.id}>{inner}</View>
        );
      })}
    </View>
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
}) {
  const gt = useGT();
  const m = useMessages();
  const [dismissedSideEffectRunId, setDismissedSideEffectRunId] = useState<RunId | null>(null);
  const [graphToggle, setGraphToggle] = useState<{
    readonly runId: RunId;
    readonly open: boolean;
  } | null>(null);
  const [auditToggle, setAuditToggle] = useState<{
    readonly runId: RunId;
    readonly open: boolean;
  } | null>(null);

  const latestAutoRun = latestAutoRoutedRun(props.runs);
  const blocked = blockedAutoRuntimeFallback({
    runs: props.runs,
    turnItems: props.turnItems,
  });
  const showBlockedNotice = blocked !== null && blocked.runId !== dismissedSideEffectRunId;

  if (latestAutoRun?.autoRouting === undefined && !showBlockedNotice) {
    return null;
  }

  const routing = latestAutoRun?.autoRouting;
  const isMultiAgent = routing?.mode === "multi-agent";
  const hasLegacyTaskGraph = isMultiAgent && routing?.strategy !== "lead";
  const isRunActive = latestAutoRun !== null && isRunActiveStatus(latestAutoRun.status);
  const auditChain =
    latestAutoRun !== null
      ? deriveAutoRunAuditChain(props.runs, props.turnItems, latestAutoRun.id)
      : [];
  const hasAuditDetails =
    auditChain.length > 1 || auditChain.some((entry) => entry.errorMessage !== undefined);

  const graphExpanded =
    latestAutoRun !== null &&
    hasLegacyTaskGraph &&
    (graphToggle?.runId === latestAutoRun.id ? graphToggle.open : isRunActive);
  const auditExpanded =
    latestAutoRun !== null &&
    hasAuditDetails &&
    (auditToggle?.runId === latestAutoRun.id
      ? auditToggle.open
      : auditChain.length > 1 || latestAutoRun.status === "failed");

  return (
    <View className="gap-2 px-3 pb-2">
      {showBlockedNotice && blocked !== null ? (
        <View className="gap-1.5 rounded-2xl border border-border-subtle bg-grouped-card px-3 py-2.5">
          <View className="flex-row items-center gap-2">
            <SymbolView
              name="exclamationmark.triangle"
              size={15}
              tintColorClassName="accent-warning"
            />
            <Text textRole="footnote" className="min-w-0 flex-1 font-t3-medium text-foreground">
              {gt("Auto paused retry after side effects")}
            </Text>
          </View>
          <Text textRole="caption" className="text-foreground-muted">
            {blocked.failureMessage
              ? `${blocked.reason} (${blocked.failureMessage})`
              : blocked.reason}
          </Text>
          <View className="flex-row flex-wrap items-center gap-3 pt-0.5">
            {props.currentExecutionMode !== "manual" && props.onSwitchToManual ? (
              <Pressable
                accessibilityRole="button"
                onPress={props.onSwitchToManual}
                className="active:opacity-70"
              >
                <Text textRole="caption" className="font-t3-medium text-primary-text">
                  {gt("Switch to Manual")}
                </Text>
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              onPress={() => setDismissedSideEffectRunId(blocked.runId)}
              className="active:opacity-70"
            >
              <Text textRole="caption" className="text-foreground-muted">
                {gt("Dismiss")}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {latestAutoRun !== null && routing !== undefined ? (
        <View className="gap-1 rounded-2xl border border-border-subtle bg-grouped-card px-3 py-2.5">
          <View className="flex-row flex-wrap items-center justify-between gap-2">
            <View className="min-w-0 flex-1 flex-row flex-wrap items-center gap-1.5">
              <Text textRole="footnote" className="font-t3-medium text-foreground">
                {isMultiAgent
                  ? gt("Multi-Agent", { $context: "coordinated execution mode" })
                  : gt("Auto", { $context: "automatic model selection" })}
              </Text>
              <Text textRole="caption" className="font-mono text-foreground-muted">
                {latestAutoRun.providerInstanceId} · {latestAutoRun.modelSelection.model}
              </Text>
            </View>
            {props.currentExecutionMode !== "manual" && props.onSwitchToManual ? (
              <Pressable
                accessibilityRole="button"
                onPress={props.onSwitchToManual}
                className="active:opacity-70"
              >
                <Text textRole="caption" className="font-t3-medium text-primary-text">
                  {gt("Switch to Manual")}
                </Text>
              </Pressable>
            ) : null}
          </View>

          <Text textRole="caption" className="text-foreground-muted">
            {autoTaskTypeLabel(routing.taskType, m)} ·{" "}
            {autoClassificationLabel(routing.classification, m)} ·{" "}
            {autoRoutingReasonLabel(routing.reason, m)}
          </Text>

          <View className="flex-row flex-wrap items-center gap-3 pt-0.5">
            {hasLegacyTaskGraph ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => setGraphToggle({ runId: latestAutoRun.id, open: !graphExpanded })}
                className="active:opacity-70"
              >
                <Text textRole="caption" className="font-t3-medium text-primary-text">
                  {graphExpanded ? gt("Hide task graph") : gt("Task graph")}
                </Text>
              </Pressable>
            ) : null}
            {hasAuditDetails ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => setAuditToggle({ runId: latestAutoRun.id, open: !auditExpanded })}
                className="active:opacity-70"
              >
                <Text textRole="caption" className="text-foreground-muted">
                  {gt("Attempts ({count})", { count: auditChain.length })}
                </Text>
              </Pressable>
            ) : null}
          </View>

          {auditExpanded ? (
            <View className="mt-1 gap-1 border-t border-border-subtle pt-1.5">
              {auditChain.map((entry) => (
                <Text key={entry.runId} textRole="caption" className="text-foreground-muted">
                  {entry.status} · {entry.providerInstanceId}/{entry.model} ·{" "}
                  {autoRoutingReasonLabel(entry.reason, m)}
                  {entry.errorMessage ? ` · ${entry.errorMessage}` : ""}
                </Text>
              ))}
            </View>
          ) : null}

          {hasLegacyTaskGraph && graphExpanded ? (
            <AutoGraphPanel
              environmentId={props.environmentId}
              threadId={props.threadId}
              runId={latestAutoRun.id}
              onOpenChildThread={props.onOpenChildThread}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
