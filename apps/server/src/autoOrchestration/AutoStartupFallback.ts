import { CommandId, MessageId, type OrchestrationV2Run } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { readRoutingPrompt } from "../orchestration-v2/ThreadMessageIntake.ts";
import { forkParked } from "../serverActivation.ts";
import * as AutoRouter from "./AutoRouter.ts";
import {
  canAttemptAutoFallback,
  canFallbackFromStartup,
  RoutingDecisionForCommand,
} from "./routingDecision.ts";
import {
  assessRunSideEffects,
  isFallbackableRuntimeFailure,
  latestRunErrorFailure,
} from "./SideEffectGuard.ts";

export const AUTO_FALLBACK_RECOVERY_MAX_AGE_MS = 10 * 60_000;

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const router = yield* AutoRouter.AutoRouter;
    const projections = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
    const fileSystemOption = yield* Effect.serviceOption(FileSystem.FileSystem);
    const serverConfigOption = yield* Effect.serviceOption(ServerConfig.ServerConfig);

    const retry = Effect.fn("AutoStartupFallback.retry")(function* (run: OrchestrationV2Run) {
      if (!canAttemptAutoFallback(run)) return;
      const startup = canFallbackFromStartup(run);
      const commandId = CommandId.make(`command:auto-startup-fallback:${run.id}`);
      if (yield* threads.hasReceipt(commandId)) return;
      const { thread, messages, turnItems, subagents, runtimeRequests } =
        yield* threads.getThreadRecords(
          run.threadId,
          ["messages", "turnItems", "subagents", "runtimeRequests"],
          { messageIds: [run.userMessageId] },
        );
      const original = messages.find((message) => message.id === run.userMessageId);
      if (
        thread.deletedAt !== null ||
        thread.archivedAt !== null ||
        thread.snoozedAt != null ||
        thread.settledOverride === "settled" ||
        original === undefined ||
        original.role !== "user" ||
        original.delegatedCompletion !== undefined ||
        original.text.trimStart().startsWith("/")
      )
        return;

      if (!startup) {
        const failure = latestRunErrorFailure(run, turnItems);
        if (!isFallbackableRuntimeFailure(failure)) return;
        const sideEffects = assessRunSideEffects({
          run,
          turnItems,
          subagents,
          runtimeRequests,
        });
        if (sideEffects.tier !== "none") {
          yield* Effect.logDebug("Auto runtime fallback blocked by side-effect guard", {
            runId: run.id,
            tier: sideEffects.tier,
            reason: sideEffects.reason,
          });
          return;
        }
      }

      const fallbackAttachmentMetadata =
        original.attachments.length > 0
          ? [
              `Attachments: ${original.attachments.map((attachment) => `${attachment.name} (${attachment.sizeBytes} bytes)`).join(", ")}`,
            ]
          : [];
      const routingPrompt =
        original.attachments.length === 0
          ? {
              localRoutingText: original.text,
              classifierText: original.text,
              extraInputChars: 0,
            }
          : Option.isSome(fileSystemOption) && Option.isSome(serverConfigOption)
            ? yield* readRoutingPrompt({
                text: original.text,
                attachments: original.attachments,
              }).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystemOption.value),
                Effect.provideService(ServerConfig.ServerConfig, serverConfigOption.value),
              )
            : {
                localRoutingText: [original.text, ...fallbackAttachmentMetadata]
                  .filter((section) => section.trim().length > 0)
                  .join("\n\n"),
                classifierText: [original.text, ...fallbackAttachmentMetadata]
                  .filter((section) => section.trim().length > 0)
                  .join("\n\n"),
                extraInputChars: original.attachments.reduce(
                  (sum, attachment) =>
                    attachment.type === "file" &&
                    (("source" in attachment && attachment.source?._tag === "pasted-text") ||
                      attachment.mimeType.startsWith("text/") ||
                      attachment.mimeType === "application/json")
                      ? sum + attachment.sizeBytes
                      : sum,
                  0,
                ),
              };
      const isLeadMultiAgent =
        run.autoRouting?.mode === "multi-agent" && run.autoRouting.strategy === "lead";
      const fallback = yield* router
        .select({
          projectId: thread.projectId,
          preference: isLeadMultiAgent ? "multi-agent" : "auto",
          text: original.text,
          routingText: routingPrompt.localRoutingText,
          classifierText: routingPrompt.classifierText,
          extraInputChars: routingPrompt.extraInputChars,
          baseline: run.modelSelection,
          cwd: thread.worktreePath,
          runtimeMode: thread.runtimeMode,
          startupFallbackFrom: run.providerInstanceId,
          fallbackKind: startup ? "startup" : "runtime",
          ...(run.outputSchema === undefined ? {} : { hasOutputSchema: true }),
        })
        .pipe(Effect.orElseSucceed(() => undefined));
      if (fallback === undefined) return;
      yield* threads
        .dispatch({
          type: "message.dispatch",
          commandId,
          threadId: run.threadId,
          messageId: MessageId.make(`message:auto-startup-fallback:${run.id}`),
          text: original.text,
          ...(original.context === undefined ? {} : { context: original.context }),
          attachments: original.attachments,
          modelSelection: fallback.modelSelection,
          ...(run.freshContext === true ? { freshContext: true } : {}),
          ...(run.outputSchema === undefined ? {} : { outputSchema: run.outputSchema }),
          createdBy: "system",
          creationSource: "server",
          dispatchMode: { type: "start_immediately" },
        })
        .pipe(
          Effect.provideService(RoutingDecisionForCommand, {
            commandIds: [commandId],
            expectedRuntimeMode: thread.runtimeMode,
            decision: {
              ...fallback.decision,
              ...(isLeadMultiAgent
                ? { mode: "multi-agent" as const, strategy: "lead" as const }
                : {}),
              reason: startup ? "startup_fallback" : "runtime_fallback",
              previousRunId: run.id,
            },
          }),
        );
    });

    if (Option.isSome(projections)) {
      yield* forkParked(
        Effect.gen(function* () {
          const nowMs = yield* Clock.currentTimeMillis;
          const runs = yield* projections.value.getPendingAutoFallbackRuns;
          const recentRuns = runs.filter(
            (run) =>
              nowMs - DateTime.toEpochMillis(run.completedAt ?? run.requestedAt) <=
              AUTO_FALLBACK_RECOVERY_MAX_AGE_MS,
          );
          yield* Effect.forEach(
            recentRuns,
            (run) =>
              retry(run).pipe(
                Effect.catch(() =>
                  Effect.logDebug("Auto fallback recovery was not accepted", {
                    runId: run.id,
                  }),
                ),
              ),
            { concurrency: 4, discard: true },
          );
        }).pipe(
          Effect.catch(() =>
            Effect.logWarning("Auto fallback recovery could not read saved progress"),
          ),
        ),
      );
    }

    yield* forkParked(
      orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) => event.type === "run.updated" && canAttemptAutoFallback(event.payload),
        ),
        Stream.runForEach((event) =>
          event.type !== "run.updated"
            ? Effect.void
            : retry(event.payload).pipe(
                Effect.catch(() =>
                  Effect.logDebug("Auto startup fallback was not accepted", {
                    runId: event.payload.id,
                  }),
                ),
              ),
        ),
        Effect.catch(() => Effect.logWarning("Auto startup fallback event stream stopped")),
      ),
    );
  }),
);
