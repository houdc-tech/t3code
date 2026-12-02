import { remapComposerContextAttachments } from "@t3tools/shared/composerContextReferences";
import { appendUserInputAttachmentPaths } from "../provider/userInputAttachments.ts";
import {
  AuthProvidersManageScope,
  CommandId,
  type AutoRoutingPreference,
  type ChatAttachment,
  type OrchestrationV2Command,
  type ProjectId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { resolveAttachmentPath } from "../attachmentStore.ts";
import { rpcAuthorizationError } from "../auth/RpcAuthorization.ts";
import * as AutoRouter from "../autoOrchestration/AutoRouter.ts";
import { RoutingDecisionForCommand } from "../autoOrchestration/routingDecision.ts";
import * as ServerConfig from "../config.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";

import * as AttachmentClaims from "./AttachmentClaims.ts";
import { isProviderSignOutPrompt } from "./CommandPolicy.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

// These failures precede commitCommand; generic dispatch errors can follow commits and remain ambiguous.
function dispatchWasNotAccepted(
  error: Orchestrator.OrchestratorV2Error | ThreadManagement.ThreadManagementError,
) {
  switch (error._tag) {
    case "OrchestratorCommandRejectedError":
    case "OrchestratorThreadAlreadyExistsError":
    case "OrchestratorProjectionError":
    case "OrchestratorProviderAdapterError":
    case "OrchestratorCommandPreviouslyRejectedError":
    case "OrchestratorCommandIdConflictError":
    case "OrchestratorSubagentThreadReadOnlyError":
    case "OrchestratorThreadMovedError":
    case "OrchestratorThreadAboveModeLimitError":
    case "OrchestratorProviderSelectionBusyError":
    case "OrchestratorRuntimeModeAboveCeilingError":
    case "ThreadManagementProviderInstanceDisabledError":
    case "ThreadManagementWorktreeRestoreError":
      return true;
    default:
      return false;
  }
}
const isOrchestratorError = Schema.is(Orchestrator.OrchestratorV2Error);
const isThreadManagementError = Schema.is(ThreadManagement.ThreadManagementError);

const releaseUnusedClaims = Effect.fn("ThreadMessageIntake.releaseUnusedClaims")(function* (
  claimedPaths: ReadonlyArray<string>,
  accepted: ReadonlyArray<ChatAttachment>,
) {
  if (claimedPaths.length === 0) return;
  const config = yield* ServerConfig.ServerConfig;
  const retained = new Set(
    accepted.flatMap((attachment) => {
      const path = resolveAttachmentPath({
        attachmentsDir: config.attachmentsDir,
        attachment,
      });
      return path ? [path, `${path}.txt`] : [];
    }),
  );
  yield* AttachmentClaims.releaseClaimedAttachments(
    claimedPaths.filter((path) => !retained.has(path)),
  );
});

/**
 * A guest message goes out with the files the guest attached, never ones a client names. They
 * are already the thread's attachments. A message no longer waiting gets none; the orchestrator
 * then refuses or replays the send.
 */
const withGuestAttachments = Effect.fn("ThreadMessageIntake.withGuestAttachments")(function* (
  command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
) {
  if (command.guestMessageId === undefined) return command;
  const threads = yield* ThreadManagement.ThreadManagementService;
  // Only the thread record is needed; the window keeps the read small.
  const { projection } = yield* threads
    .getThreadSnapshotWindow(command.threadId, { rowLimit: 1 })
    .pipe(
      Effect.mapError(
        (cause) =>
          new AttachmentClaims.AttachmentClaimError({
            message: "Failed to read the guest message.",
            cause,
          }),
      ),
    );
  const message = projection.thread.guestShare?.messages.find(
    (candidate) => candidate.id === command.guestMessageId && candidate.status === "pending",
  );
  return { ...command, attachments: message?.attachments ?? [] };
});

/**
 * For a caller without `providers:manage`. An edit that omits `attachments` keeps the queued
 * ones, so `/logout` signs out only when the queued message has none. The edit goes on with
 * the files read here, so an edit racing this one cannot strip them afterwards.
 */
export const withQueuedAttachmentsOnSignOutText = Effect.fn(
  "ThreadMessageIntake.withQueuedAttachmentsOnSignOutText",
)(function* (command: Extract<OrchestrationV2Command, { readonly type: "queued-run.edit" }>) {
  if (
    command.attachments !== undefined ||
    !isProviderSignOutPrompt({ text: command.text, attachments: [] })
  ) {
    return command;
  }
  const threads = yield* ThreadManagement.ThreadManagementService;
  // A retry of an accepted edit replays its receipt, even after its run left the queue.
  if (yield* threads.hasReceipt(command.commandId)) return command;
  const { runs } = yield* threads.getThreadRecords(command.threadId, ["runs"], {
    runIds: [command.runId],
  });
  const queuedRun = runs.find((run) => run.id === command.runId && run.status === "queued");
  const attachments =
    queuedRun === undefined
      ? []
      : ((yield* threads.getMessagesById(command.threadId, [queuedRun.userMessageId])).get(
          queuedRun.userMessageId,
        )?.attachments ?? []);
  if (attachments.length === 0) return yield* rpcAuthorizationError(AuthProvidersManageScope);
  return { ...command, attachments };
});

const ROUTING_PREVIEW_MAX_CHARS = 4_000;
const ROUTING_PREVIEW_MAX_BYTES = 512_000;

function canRoute(message: { readonly text: string }) {
  return !message.text.trimStart().startsWith("/");
}

function isRoutingTextAttachment(attachment: ChatAttachment) {
  return (
    attachment.type === "file" &&
    (("source" in attachment && attachment.source?._tag === "pasted-text") ||
      attachment.mimeType.startsWith("text/") ||
      attachment.mimeType === "application/json")
  );
}

function stripTrailingReplacementChars(text: string): string {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 0xfffd) {
    end -= 1;
  }
  return end === text.length ? text : text.slice(0, end);
}

export const readRoutingPrompt = Effect.fn("ThreadMessageIntake.readRoutingPrompt")(
  function* (input: {
    readonly text: string;
    readonly attachments: ReadonlyArray<ChatAttachment>;
  }) {
    if (input.attachments.length === 0) {
      return { localRoutingText: input.text, classifierText: input.text, extraInputChars: 0 };
    }
    const config = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const metadata: Array<string> = [];
    const snippets: Array<string> = [];
    let extraInputChars = 0;
    let previewChars = 0;

    for (const attachment of input.attachments) {
      if (AttachmentClaims.attachmentIsPendingUpload(attachment)) {
        metadata.push(attachment.name);
        continue;
      }
      const filePath = resolveAttachmentPath({ attachmentsDir: config.attachmentsDir, attachment });
      if (filePath === null) {
        metadata.push(attachment.name);
        continue;
      }
      const info = yield* fileSystem.stat(filePath).pipe(Effect.orElseSucceed(() => undefined));
      const actualSize =
        info?.type === "File" && Number.isSafeInteger(Number(info.size))
          ? Number(info.size)
          : undefined;
      if (actualSize === undefined || actualSize !== attachment.sizeBytes) {
        metadata.push(attachment.name);
        continue;
      }
      metadata.push(`${attachment.name} (${actualSize} bytes)`);
      if (!isRoutingTextAttachment(attachment)) continue;
      extraInputChars += actualSize;
      const remaining = ROUTING_PREVIEW_MAX_CHARS - previewChars;
      if (remaining <= 0 || actualSize <= 0) continue;
      const maxBytes = Math.min(actualSize, remaining * 4, ROUTING_PREVIEW_MAX_BYTES);
      const bytes = yield* Effect.scoped(
        fileSystem
          .open(filePath, { flag: "r" })
          .pipe(Effect.flatMap((file) => file.readAlloc(maxBytes))),
      ).pipe(Effect.orElseSucceed(() => Option.none<Uint8Array>()));
      if (Option.isNone(bytes)) continue;
      const raw = stripTrailingReplacementChars(
        new TextDecoder("utf-8", { fatal: false }).decode(bytes.value),
      );
      if (raw.trim().length === 0) continue;
      const snippet = raw.slice(0, remaining);
      previewChars += snippet.length;
      snippets.push(snippet);
    }

    const metadataSection = metadata.length > 0 ? [`Attachments: ${metadata.join(", ")}`] : [];
    const localRoutingText = [input.text, ...snippets]
      .filter((section) => section.trim().length > 0)
      .join("\n\n");
    const classifierText = [input.text, ...metadataSection]
      .filter((section) => section.trim().length > 0)
      .join("\n\n");
    return { localRoutingText, classifierText, extraInputChars };
  },
);

function canRouteTurn(command: Extract<OrchestrationV2Command, { type: "message.dispatch" }>) {
  return (
    command.guestMessageId === undefined &&
    command.notification === undefined &&
    command.sourcePlanRef === undefined &&
    command.manualContinuationOfRunId === undefined &&
    command.restartContinuationOfRunId === undefined &&
    command.usageLimitContinuationOfRunId === undefined &&
    command.steerFollowUpOfRunId === undefined &&
    command.idleCompaction === undefined &&
    command.deliveryIntent !== "steer" &&
    command.deliveryIntent !== "restart" &&
    (command.dispatchMode.type === "start_immediately" ||
      command.dispatchMode.type === "queue_after_active") &&
    canRoute(command)
  );
}

const selectRoute = Effect.fn("ThreadMessageIntake.selectRoute")(function* (
  input: Parameters<AutoRouter.AutoRouter["Service"]["select"]>[0],
) {
  const router = yield* Effect.serviceOption(AutoRouter.AutoRouter);
  if (Option.isSome(router)) return yield* router.value.select(input);
  if (input.preference === "auto")
    return yield* new AutoRouter.AutoRoutingError({ reason: "unavailable" });
});

const resolveRoutingCwd = Effect.fn("ThreadMessageIntake.resolveRoutingCwd")(function* (
  worktreePath: string | null | undefined,
  projectId: ProjectId,
) {
  if (worktreePath !== null && worktreePath !== undefined) return worktreePath;
  const projects = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
  if (Option.isNone(projects)) return null;
  return yield* projects.value.get(projectId).pipe(
    Effect.map((project) => (Option.isSome(project) ? project.value.workspaceRoot : null)),
    Effect.orElseSucceed(() => null),
  );
});

function applyClaimedAttachments<
  T extends {
    readonly attachments: ReadonlyArray<ChatAttachment>;
    readonly context?: import("@t3tools/contracts").OrchestrationMessageContext | undefined;
  },
>(message: T, claimed: ReadonlyArray<ChatAttachment>): T {
  return {
    ...message,
    attachments: claimed,
    ...(message.context
      ? { context: remapComposerContextAttachments(message.context, message.attachments, claimed) }
      : {}),
  };
}

/**
 * `sender.managesProviders` is whether the caller holds `providers:manage`. RPC authorization
 * has already checked every command whose payload shows a provider sign-out; a queued edit
 * that keeps its attachments is the one case decided here.
 */
export const dispatchCommand = Effect.fn("ThreadMessageIntake.dispatchCommand")(function* (
  incoming: OrchestrationV2Command,
  sender: { readonly managesProviders: boolean },
) {
  let command =
    incoming.type === "message.dispatch"
      ? yield* withGuestAttachments(incoming)
      : incoming.type === "queued-run.edit" && !sender.managesProviders
        ? yield* withQueuedAttachmentsOnSignOutText(incoming)
        : incoming;
  const threads = yield* ThreadManagement.ThreadManagementService;
  let routing: typeof RoutingDecisionForCommand.Service;
  let preclaimed: AttachmentClaims.ClaimedAttachments | undefined;
  if (
    command.type === "message.dispatch" &&
    command.executionMode !== undefined &&
    command.executionMode !== "manual" &&
    (command.executionMode === "multi-agent" || canRouteTurn(command)) &&
    !(yield* threads.hasReceipt(command.commandId))
  ) {
    if (
      !canRouteTurn(command) ||
      (command.executionMode === "multi-agent" && command.outputSchema !== undefined)
    )
      return yield* new AutoRouter.AutoRoutingError({ reason: "multi_requires_idle_text" });
    const shell = yield* threads.getThreadShell(command.threadId);
    if (shell !== null && shell.activeRunId === null && shell.pendingRuntimeRequest === null) {
      const dispatchCommand = command;
      const claimResult = yield* AttachmentClaims.claimPendingAttachments({
        threadId: dispatchCommand.threadId,
        attachments: dispatchCommand.attachments,
      });
      preclaimed = claimResult;
      const selection = yield* Effect.gen(function* () {
        const routingPrompt = yield* readRoutingPrompt({
          text: dispatchCommand.text,
          attachments: claimResult.attachments,
        });
        return yield* selectRoute({
          projectId: shell.projectId,
          preference: dispatchCommand.executionMode!,
          text: dispatchCommand.text,
          routingText: routingPrompt.localRoutingText,
          classifierText: routingPrompt.classifierText,
          extraInputChars: routingPrompt.extraInputChars,
          baseline: dispatchCommand.modelSelection ?? shell.modelSelection,
          runtimeMode: shell.runtimeMode,
          ...(dispatchCommand.outputSchema === undefined ? {} : { hasOutputSchema: true }),
          cwd: yield* resolveRoutingCwd(shell.worktreePath, shell.projectId),
        });
      }).pipe(
        Effect.onError(() => AttachmentClaims.releaseClaimedAttachments(claimResult.claimedPaths)),
      );
      const claimedDispatch = applyClaimedAttachments(dispatchCommand, claimResult.attachments);
      if (selection !== undefined) {
        routing = {
          commandIds: [claimedDispatch.commandId],
          decision: selection.decision,
          ...(claimedDispatch.executionMode === "multi-agent" ? { explicitMultiAgent: true } : {}),
        };
        const { deliveryIntent: _intent, ...request } = claimedDispatch;
        command = { ...request, modelSelection: selection.modelSelection };
      } else {
        command = claimedDispatch;
      }
    } else if (command.executionMode === "multi-agent") {
      return yield* new AutoRouter.AutoRoutingError({ reason: "multi_requires_idle_text" });
    }
  }
  if (command.type === "runtime-request.respond" && command.attachmentsByQuestionId) {
    const config = yield* ServerConfig.ServerConfig;
    const incomingByQuestionId = command.attachmentsByQuestionId;
    yield* AttachmentClaims.validateAttachmentLimits(Object.values(incomingByQuestionId).flat());
    const claimedPaths: string[] = [];
    const prepared = yield* Effect.gen(function* () {
      const attachmentsByQuestionId: import("@t3tools/contracts").UserInputAttachments = {};
      for (const [questionId, attachments] of Object.entries(incomingByQuestionId)) {
        const claimed = yield* AttachmentClaims.claimPendingAttachments({
          threadId: command.threadId,
          attachments,
        });
        claimedPaths.push(...claimed.claimedPaths);
        Object.defineProperty(attachmentsByQuestionId, questionId, {
          value: claimed.attachments,
          enumerable: true,
        });
      }
      // An answer by message carries its files as message attachments, not paths in its text.
      const { runtimeRequests } = yield* threads
        .getThreadRecords(command.threadId, ["runtimeRequests"], {
          runtimeRequestStatuses: ["pending"],
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new AttachmentClaims.AttachmentClaimError({
                message: "Failed to read the question.",
                cause,
              }),
          ),
        );
      const answersByMessage =
        runtimeRequests.find((request) => request.id === command.requestId)?.responseCapability
          .type === "message";
      const answers = answersByMessage
        ? (command.answers ?? {})
        : yield* appendUserInputAttachmentPaths({
            answers: command.answers ?? {},
            attachmentsByQuestionId,
            attachmentsDir: config.attachmentsDir,
          }).pipe(
            Effect.mapError(
              (cause) => new AttachmentClaims.AttachmentClaimError({ message: cause.issue }),
            ),
          );
      return { answers, attachmentsByQuestionId };
    }).pipe(Effect.onError(() => AttachmentClaims.releaseClaimedAttachments(claimedPaths)));
    return yield* threads
      .dispatch({
        ...command,
        answers: prepared.answers,
        attachmentsByQuestionId: prepared.attachmentsByQuestionId,
      })
      .pipe(
        Effect.tap((result) => {
          // Replayed receipts refer to the first answer; release this attempt's unused copies only with a resolved item.
          // Missing questionAnswer means no accepted attachments; missing resolution leaves delivery ambiguous.
          const answeredItems = result.storedEvents.flatMap(({ event }) =>
            event.type === "turn-item.updated" &&
            event.payload.type === "user_input_request" &&
            event.payload.requestId === command.requestId
              ? [event.payload]
              : [],
          );
          return answeredItems.length > 0
            ? releaseUnusedClaims(
                claimedPaths,
                answeredItems.flatMap((item) =>
                  item.questionAnswer === undefined
                    ? []
                    : Object.values(item.questionAnswer.attachmentsByQuestionId).flat(),
                ),
              )
            : Effect.void;
        }),
        Effect.tapError((error) =>
          dispatchWasNotAccepted(error)
            ? AttachmentClaims.releaseClaimedAttachments(claimedPaths)
            : Effect.void,
        ),
      );
  }
  if (
    command.type !== "message.dispatch" &&
    (command.type !== "queued-run.edit" || command.attachments === undefined)
  )
    return yield* threads.dispatch(command);
  // An accepted edit's retry replays its receipt even if a later cleanup removed its files.
  if (command.type === "queued-run.edit" && !(yield* threads.hasReceipt(command.commandId))) {
    const config = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    // A stale view can keep a file that another client's edit dropped and deleted.
    for (const attachment of command.attachments ?? []) {
      if (AttachmentClaims.attachmentIsPendingUpload(attachment)) continue;
      const path = resolveAttachmentPath({ attachmentsDir: config.attachmentsDir, attachment });
      if (
        path !== null &&
        !(yield* fileSystem.exists(path).pipe(Effect.orElseSucceed(() => false)))
      ) {
        return yield* new AttachmentClaims.AttachmentClaimError({
          message: `Attachment '${attachment.name}' cannot be sent: attachment not found.`,
        });
      }
    }
  }
  const claimed =
    preclaimed ??
    (yield* AttachmentClaims.claimPendingAttachments({
      threadId: command.threadId,
      attachments: command.attachments ?? [],
    }));
  const nextCommand: OrchestrationV2Command = preclaimed
    ? command
    : command.type === "message.dispatch"
      ? applyClaimedAttachments(command, claimed.attachments)
      : {
          ...command,
          attachments: claimed.attachments,
          ...(command.context !== undefined
            ? {
                context: remapComposerContextAttachments(
                  command.context,
                  command.attachments ?? [],
                  claimed.attachments,
                ),
              }
            : {}),
        };
  return yield* threads.dispatch(nextCommand).pipe(
    Effect.provideService(RoutingDecisionForCommand, routing),
    Effect.tap((result) =>
      releaseUnusedClaims(
        claimed.claimedPaths,
        result.storedEvents.flatMap(({ event }) =>
          event.type === "message.updated" ? event.payload.attachments : [],
        ),
      ),
    ),
    Effect.tapError((error) =>
      dispatchWasNotAccepted(error)
        ? AttachmentClaims.releaseClaimedAttachments(claimed.claimedPaths)
        : Effect.void,
    ),
  );
});

export const sendToThread = Effect.fn("ThreadMessageIntake.sendToThread")(function* (
  input: ThreadManagement.ThreadManagementSendInput,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const claimed = yield* AttachmentClaims.claimPendingAttachments(input);
  return yield* threads.sendToThread({ ...input, attachments: claimed.attachments }).pipe(
    Effect.tap((result) => releaseUnusedClaims(claimed.claimedPaths, result.message.attachments)),
    Effect.tapError((error) =>
      dispatchWasNotAccepted(error)
        ? AttachmentClaims.releaseClaimedAttachments(claimed.claimedPaths)
        : Effect.void,
    ),
  );
});

export const launchThread = Effect.fn("ThreadMessageIntake.launchThread")(function* ({
  executionMode: preference,
  ...incoming
}: ThreadLaunch.ThreadLaunchInput & {
  readonly executionMode?: AutoRoutingPreference;
}) {
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  let input = incoming;
  let routing: typeof RoutingDecisionForCommand.Service;
  let claimed: AttachmentClaims.ClaimedAttachments | undefined;
  yield* AttachmentClaims.validateAttachmentLimits(input.initialMessage?.attachments ?? []);
  if (
    preference === "multi-agent" &&
    (input.initialMessage === undefined ||
      input.initialMessage.outputSchema !== undefined ||
      !canRoute(input.initialMessage))
  ) {
    return yield* new AutoRouter.AutoRoutingError({ reason: "multi_requires_idle_text" });
  }
  if (
    preference !== undefined &&
    preference !== "manual" &&
    input.initialMessage !== undefined &&
    canRoute(input.initialMessage)
  ) {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const messageCommandId = CommandId.make(`${input.commandId}:initial-message`);
    const receiptId = input.reuseExistingThread === true ? messageCommandId : input.commandId;
    if (!(yield* threads.hasReceipt(receiptId))) {
      const existingShell =
        input.reuseExistingThread === true && input.threadId !== undefined
          ? yield* threads.getThreadShell(input.threadId).pipe(
              Effect.mapError(
                (cause) =>
                  new ThreadLaunch.ThreadLaunchError({
                    operation: "dispatch-message",
                    commandId: input.commandId,
                    projectId: input.projectId,
                    threadId: input.threadId,
                    cause,
                  }),
              ),
            )
          : null;
      const existingBusy =
        existingShell !== null &&
        (existingShell.activeRunId !== null || existingShell.pendingRuntimeRequest !== null);
      if (existingBusy) {
        if (preference === "multi-agent") {
          return yield* new AutoRouter.AutoRoutingError({ reason: "multi_requires_idle_text" });
        }
      } else {
        const initialMessage = input.initialMessage;
        if (initialMessage.attachments.some(AttachmentClaims.attachmentIsPendingUpload)) {
          if (input.threadId === undefined) {
            return yield* new AttachmentClaims.AttachmentClaimError({
              message: "Uploaded attachments need a thread id at launch.",
            });
          }
          claimed = yield* AttachmentClaims.claimPendingAttachments({
            threadId: input.threadId,
            attachments: initialMessage.attachments,
          });
          input = {
            ...input,
            initialMessage: applyClaimedAttachments(initialMessage, claimed.attachments),
          };
        }
        const preclaimedPaths = claimed?.claimedPaths ?? [];
        const routedMessage = input.initialMessage!;
        const selection = yield* Effect.gen(function* () {
          const routingPrompt = yield* readRoutingPrompt({
            text: routedMessage.text,
            attachments: routedMessage.attachments,
          });
          return yield* selectRoute({
            projectId: input.projectId,
            preference,
            text: routedMessage.text,
            routingText: routingPrompt.localRoutingText,
            classifierText: routingPrompt.classifierText,
            extraInputChars: routingPrompt.extraInputChars,
            baseline: input.modelSelection,
            runtimeMode: input.runtimeMode,
            ...(routedMessage.outputSchema === undefined ? {} : { hasOutputSchema: true }),
            cwd: yield* resolveRoutingCwd(
              input.workspaceStrategy.type === "existing_worktree"
                ? input.workspaceStrategy.worktreePath
                : null,
              input.projectId,
            ),
          });
        }).pipe(Effect.onError(() => AttachmentClaims.releaseClaimedAttachments(preclaimedPaths)));
        if (selection !== undefined) {
          input = { ...input, modelSelection: selection.modelSelection };
          routing = {
            commandIds: [input.commandId, messageCommandId],
            decision: selection.decision,
            ...(preference === "multi-agent" ? { explicitMultiAgent: true } : {}),
          };
        }
      }
    }
  }
  if (
    claimed === undefined &&
    input.initialMessage?.attachments.some(AttachmentClaims.attachmentIsPendingUpload)
  ) {
    if (input.threadId === undefined) {
      return yield* new AttachmentClaims.AttachmentClaimError({
        message: "Uploaded attachments need a thread id at launch.",
      });
    }
    claimed = yield* AttachmentClaims.claimPendingAttachments({
      threadId: input.threadId,
      attachments: input.initialMessage.attachments,
    });
    input = {
      ...input,
      initialMessage: applyClaimedAttachments(input.initialMessage, claimed.attachments),
    };
  }
  if (claimed === undefined) {
    return yield* launches
      .launch(input)
      .pipe(Effect.provideService(RoutingDecisionForCommand, routing));
  }
  const claimedPaths = claimed.claimedPaths;
  return yield* launches.launch(input).pipe(
    Effect.provideService(RoutingDecisionForCommand, routing),
    Effect.tap((result) =>
      releaseUnusedClaims(
        claimedPaths,
        result.projection.messages.flatMap((message) => message.attachments),
      ),
    ),
    Effect.tapError((error) => {
      if (error._tag === "ThreadManagementProviderInstanceDisabledError") {
        return AttachmentClaims.releaseClaimedAttachments(claimedPaths);
      }
      const notAccepted =
        error.initialMessageNotAccepted === true ||
        ((error.operation === "create-thread" || error.operation === "dispatch-message") &&
          error.initialMessageNotAccepted !== false &&
          (isOrchestratorError(error.cause) || isThreadManagementError(error.cause)) &&
          (error.operation !== "create-thread" ||
            error.cause._tag !== "OrchestratorProjectionError") &&
          dispatchWasNotAccepted(error.cause));
      return notAccepted ? AttachmentClaims.releaseClaimedAttachments(claimedPaths) : Effect.void;
    }),
  );
});
