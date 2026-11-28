import { CommandId, MessageId, type OrchestrationV2Run } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";
import * as AutoRouter from "./AutoRouter.ts";
import { canFallbackFromStartup, RoutingDecisionForCommand } from "./routingDecision.ts";

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const router = yield* AutoRouter.AutoRouter;

    const retry = Effect.fn("AutoStartupFallback.retry")(function* (run: OrchestrationV2Run) {
      const commandId = CommandId.make(`command:auto-startup-fallback:${run.id}`);
      if (yield* threads.hasReceipt(commandId)) return;
      const { thread, messages } = yield* threads.getThreadRecords(run.threadId, ["messages"], {
        messageIds: [run.userMessageId],
      });
      const original = messages.find((message) => message.id === run.userMessageId);
      if (
        thread.deletedAt !== null ||
        thread.archivedAt !== null ||
        thread.snoozedAt != null ||
        original === undefined ||
        original.role !== "user" ||
        original.attachments.length !== 0 ||
        original.context !== undefined ||
        original.text.trimStart().startsWith("/")
      )
        return;
      const fallback = yield* router
        .select({
          projectId: thread.projectId,
          preference: "auto",
          text: original.text,
          baseline: run.modelSelection,
          cwd: thread.worktreePath,
          runtimeMode: thread.runtimeMode,
          startupFallbackFrom: run.providerInstanceId,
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
          attachments: [],
          modelSelection: fallback.modelSelection,
          ...(run.freshContext === true ? { freshContext: true } : {}),
          createdBy: "system",
          creationSource: "server",
          dispatchMode: { type: "start_immediately" },
        })
        .pipe(
          Effect.provideService(RoutingDecisionForCommand, {
            commandIds: [commandId],
            expectedRuntimeMode: thread.runtimeMode,
            decision: { ...fallback.decision, reason: "startup_fallback", previousRunId: run.id },
          }),
        );
    });

    yield* forkParked(
      orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) => event.type === "run.updated" && canFallbackFromStartup(event.payload),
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
