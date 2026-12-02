import * as DocumentText from "../provider/DocumentText.ts";
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  CommandId,
  ComposerContextId,
  EventId,
  GuestMessageId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Command,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2StoredEvent,
  type UserInputAttachments,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  createAttachmentId,
  createPendingAttachmentId,
  resolveAttachmentPath,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AutoRouter from "../autoOrchestration/AutoRouter.ts";
import { analyzeTaskIntent } from "../autoOrchestration/taskIntent.ts";
import { RoutingDecisionForCommand } from "../autoOrchestration/routingDecision.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import {
  OrchestratorCommandPreviouslyRejectedError,
  OrchestratorDispatchError,
} from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";

const decodeProjectRow = Schema.decodeUnknownSync(ProjectStore.ProjectRow);

const dispatchCommand = (command: OrchestrationV2Command, sender = { managesProviders: true }) =>
  ThreadMessageIntake.dispatchCommand(command, sender);

const layerIntakeTest = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-question-intake-",
}).pipe(
  Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  Layer.provideMerge(ServerSettings.layerTest()),
);

it.effect(
  "applies Auto only once for a new idle send and passes the server decision to dispatch",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("auto-routing-intake");
      const active = ThreadId.make("auto-routing-active");
      const replay = CommandId.make("auto-routing-replay");
      const modelSelection = { instanceId: ProviderInstanceId.make("fallback"), model: "fixture" };
      const decision = { taskType: "debug", reason: "quota_fallback" } as const;
      const dispatched: Array<{
        command: OrchestrationV2ServerCommand;
        routing: typeof RoutingDecisionForCommand.Service;
      }> = [];
      const threadLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
        hasReceipt: (commandId) => Effect.succeed(commandId === replay),
        getThreadShell: (id) =>
          Effect.succeed(
            liveThreadShell(id, { activeRunId: id === active ? RunId.make("active") : null }),
          ),
        dispatch: (command) =>
          Effect.gen(function* () {
            const routing = yield* RoutingDecisionForCommand;
            dispatched.push({ command, routing });
            return { sequence: 1, storedEvents: [] };
          }),
      });
      const command = {
        type: "message.dispatch",
        commandId: CommandId.make("auto-routing-fresh"),
        createdBy: "user",
        creationSource: "web",
        threadId,
        executionMode: "auto",
        messageId: MessageId.make("auto-message"),
        text: "Fix the bug",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        deliveryIntent: "auto",
      } as const;
      const router = AutoRouter.AutoRouter.of({
        select: () => Effect.succeed({ modelSelection, decision }),
      });
      yield* Effect.forEach(
        [
          command,
          { ...command, commandId: replay },
          { ...command, threadId: active },
          { ...command, text: "/compact" },
          { ...command, deliveryIntent: "steer" as const },
          { ...command, executionMode: "manual" as const },
        ],
        (request) => dispatchCommand(request),
        { discard: true },
      ).pipe(Effect.provide(threadLayer), Effect.provideService(AutoRouter.AutoRouter, router));
      const { command: routed, routing } = dispatched[0]!;
      expect(routed).toMatchObject({ modelSelection, dispatchMode: { type: "start_immediately" } });
      expect(routed).not.toHaveProperty("deliveryIntent");
      expect(routing).toEqual({ commandIds: [command.commandId], decision });
      for (const entry of dispatched.slice(1)) {
        expect(entry.command).not.toHaveProperty("modelSelection");
        expect(entry.routing).toBeUndefined();
      }
    }).pipe(Effect.provide(layerIntakeTest)),
);

const layerFailingDispatchHandler =
  (captured: OrchestrationV2ServerCommand[]) => (command: OrchestrationV2ServerCommand) => {
    captured.push(command);
    return Effect.fail(
      new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Stop after intake",
      }),
    );
  };

const noPendingRuntimeRequests: ThreadManagementService.ThreadManagementServiceShape["getThreadRecords"] =
  () =>
    Effect.succeed({ runtimeRequests: [] } as unknown as Effect.Success<
      ReturnType<ThreadManagementService.ThreadManagementServiceShape["getThreadRecords"]>
    >);

const layerFailingDispatch = (captured: OrchestrationV2ServerCommand[]) =>
  Layer.mock(ThreadManagementService.ThreadManagementService)({
    dispatch: layerFailingDispatchHandler(captured),
    getThreadRecords: noPendingRuntimeRequests,
  });

const NOW = DateTime.makeUnsafe("2026-09-13T00:00:00.000Z");

const answeredRespondEvents = (input: {
  readonly threadId: ThreadId;
  readonly requestId: string;
  readonly attachmentsByQuestionId: UserInputAttachments;
}): OrchestrationV2StoredEvent[] => [
  {
    sequence: 1,
    commandId: null,
    event: {
      id: EventId.make("evt-recorded-answer"),
      type: "turn-item.updated",
      threadId: input.threadId,
      occurredAt: NOW,
      payload: {
        id: TurnItemId.make("item-recorded-answer"),
        type: "user_input_request",
        threadId: input.threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        startedAt: null,
        completedAt: NOW,
        updatedAt: NOW,
        requestId: RuntimeRequestId.make(input.requestId),
        questions: [],
        questionAnswer: {
          requestId: input.requestId,
          answers: {},
          attachmentsByQuestionId: input.attachmentsByQuestionId,
        },
      },
    },
  },
];

it.effect("claims question uploads and passes readable paths through the V2 request command", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const id = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: OrchestrationV2ServerCommand[] = [];
    yield* dispatchCommand({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-1"),
      threadId: ThreadId.make("thread-answer"),
      requestId: RuntimeRequestId.make("request-1"),
      answers: { q: ["Selected option"] },
      attachmentsByQuestionId: {
        q: [{ type: "image", id, name: "screen.png", mimeType: "image/png", sizeBytes: 3 }],
      },
    }).pipe(Effect.provide(layerFailingDispatch(captured)), Effect.result);
    expect(captured).toHaveLength(1);
    const command = captured[0]!;
    expect(command.type).toBe("runtime-request.respond");
    if (command.type !== "runtime-request.respond") return;
    const attachment = command.attachmentsByQuestionId?.q?.[0];
    expect(attachment).toBeDefined();
    const path = resolveAttachmentPath({
      attachmentsDir: config.attachmentsDir,
      attachment: attachment!,
    });
    expect(path).not.toBeNull();
    expect(NodeFS.readFileSync(path!)).toEqual(Buffer.from([1, 2, 3]));
    expect(command.answers?.q).toEqual([
      "Selected option",
      `Attached image "screen.png": ${JSON.stringify(path)}`,
    ]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("leaves an async answer's text alone so its files travel as message attachments", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const id = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const threadId = ThreadId.make("thread-async-answer");
    const requestId = RuntimeRequestId.make("request-async");
    const captured: OrchestrationV2ServerCommand[] = [];
    yield* dispatchCommand({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-async"),
      threadId,
      requestId,
      answers: { q: "" },
      attachmentsByQuestionId: {
        q: [{ type: "image", id, name: "screen.png", mimeType: "image/png", sizeBytes: 3 }],
      },
    }).pipe(
      Effect.provide(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          dispatch: layerFailingDispatchHandler(captured),
          getThreadRecords: () =>
            Effect.succeed({
              runtimeRequests: [
                {
                  id: requestId,
                  nodeId: null,
                  providerTurnId: null,
                  nativeRequestRef: null,
                  kind: "user_input",
                  status: "pending",
                  responseCapability: { type: "message" },
                  createdAt: NOW,
                  resolvedAt: null,
                },
              ],
            } as unknown as Effect.Success<
              ReturnType<ThreadManagementService.ThreadManagementServiceShape["getThreadRecords"]>
            >),
        }),
      ),
      Effect.result,
    );
    expect(captured).toHaveLength(1);
    const command = captured[0]!;
    if (command.type !== "runtime-request.respond") throw new Error("expected a response");
    expect(command.answers).toEqual({ q: "" });
    expect(command.attachmentsByQuestionId?.q).toHaveLength(1);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("retains claimed copies when dispatch failure may have been accepted", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${pendingId}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: OrchestrationV2ServerCommand[] = [];
    const result = yield* dispatchCommand({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-ambiguous"),
      threadId: ThreadId.make("thread-ambiguous"),
      requestId: RuntimeRequestId.make("request-ambiguous"),
      answers: { q: ["one"] },
      attachmentsByQuestionId: {
        q: [
          {
            type: "image",
            id: pendingId,
            name: "screen.png",
            mimeType: "image/png",
            sizeBytes: 3,
          },
        ],
      },
    }).pipe(Effect.provide(layerFailingDispatch(captured)), Effect.result);
    expect(result._tag).toBe("Failure");
    expect(captured).toHaveLength(1);
    const threadFiles = NodeFS.readdirSync(config.attachmentsDir).filter((entry) =>
      entry.startsWith("thread-ambiguous-"),
    );
    expect(threadFiles).toHaveLength(1);
    expect(NodeFS.existsSync(NodePath.join(config.attachmentsDir, `${pendingId}.png`))).toBe(true);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("releases claimed copies when the command was already rejected", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${pendingId}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const result = yield* dispatchCommand({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-rejected"),
      threadId: ThreadId.make("thread-rejected"),
      requestId: RuntimeRequestId.make("request-rejected"),
      answers: { q: ["one"] },
      attachmentsByQuestionId: {
        q: [
          {
            type: "image",
            id: pendingId,
            name: "screen.png",
            mimeType: "image/png",
            sizeBytes: 3,
          },
        ],
      },
    }).pipe(
      Effect.provide(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: noPendingRuntimeRequests,
          dispatch: (command) =>
            Effect.fail(
              new OrchestratorCommandPreviouslyRejectedError({
                commandId: command.commandId,
                commandType: command.type,
                detail: "rejected earlier",
              }),
            ),
        }),
      ),
      Effect.result,
    );
    expect(result._tag).toBe("Failure");
    expect(
      NodeFS.readdirSync(config.attachmentsDir).filter((entry) =>
        entry.startsWith("thread-rejected-"),
      ),
    ).toEqual([]);
    expect(NodeFS.existsSync(NodePath.join(config.attachmentsDir, `${pendingId}.png`))).toBe(true);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("releases claimed copies when dispatch replays an earlier accepted response", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const threadId = ThreadId.make("thread-replay");
    const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${pendingId}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const earlierAttachment = {
      type: "image" as const,
      id: ChatAttachmentId.make("thread-replay-00000000-0000-4000-8000-0000000000aa"),
      name: "screen.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${earlierAttachment.id}.png`),
      new Uint8Array([4, 4, 4]),
    );
    const storedEvents = answeredRespondEvents({
      threadId,
      requestId: "request-replay",
      attachmentsByQuestionId: { q: [earlierAttachment] },
    });
    const result = yield* dispatchCommand({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-replay"),
      threadId,
      requestId: RuntimeRequestId.make("request-replay"),
      answers: { q: ["one"] },
      attachmentsByQuestionId: {
        q: [
          {
            type: "image",
            id: pendingId,
            name: "screen.png",
            mimeType: "image/png",
            sizeBytes: 3,
          },
        ],
      },
    }).pipe(
      Effect.provide(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: noPendingRuntimeRequests,
          dispatch: () => Effect.succeed({ sequence: 1, storedEvents }),
        }),
      ),
      Effect.result,
    );
    expect(result._tag).toBe("Success");
    expect(
      NodeFS.readdirSync(config.attachmentsDir).filter((entry) =>
        entry.startsWith("thread-replay-"),
      ),
    ).toEqual([`${earlierAttachment.id}.png`]);
    expect(
      NodeFS.readFileSync(NodePath.join(config.attachmentsDir, `${earlierAttachment.id}.png`)),
    ).toEqual(Buffer.from([4, 4, 4]));
    expect(NodeFS.existsSync(NodePath.join(config.attachmentsDir, `${pendingId}.png`))).toBe(true);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("a retried response re-claims the preserved pending uploads", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const threadId = ThreadId.make("thread-retry");
    const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
    const lateId = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${pendingId}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const command: OrchestrationV2Command = {
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-retry"),
      threadId,
      requestId: RuntimeRequestId.make("request-retry"),
      answers: { q1: ["one"], q2: ["two"] },
      attachmentsByQuestionId: {
        q1: [
          {
            type: "image",
            id: pendingId,
            name: "screen.png",
            mimeType: "image/png",
            sizeBytes: 3,
          },
        ],
        q2: [
          {
            type: "image",
            id: lateId,
            name: "late.png",
            mimeType: "image/png",
            sizeBytes: 2,
          },
        ],
      },
    };
    const captured: OrchestrationV2ServerCommand[] = [];
    const first = yield* dispatchCommand(command).pipe(
      Effect.provide(layerFailingDispatch(captured)),
      Effect.result,
    );
    expect(first._tag).toBe("Failure");
    expect(captured).toHaveLength(0);

    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${lateId}.png`),
      new Uint8Array([7, 7]),
    );
    const retry = yield* dispatchCommand(command).pipe(
      Effect.provide(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: noPendingRuntimeRequests,
          dispatch: (dispatched) => {
            captured.push(dispatched);
            return Effect.succeed({ sequence: 1, storedEvents: [] });
          },
        }),
      ),
      Effect.result,
    );
    expect(retry._tag).toBe("Success");
    const dispatched = captured[0]!;
    expect(dispatched.type).toBe("runtime-request.respond");
    if (dispatched.type !== "runtime-request.respond") return;
    for (const attachment of [
      ...(dispatched.attachmentsByQuestionId?.q1 ?? []),
      ...(dispatched.attachmentsByQuestionId?.q2 ?? []),
    ]) {
      const path = resolveAttachmentPath({
        attachmentsDir: config.attachmentsDir,
        attachment,
      });
      expect(path).not.toBeNull();
      expect(NodeFS.existsSync(path!)).toBe(true);
    }
    expect(
      NodeFS.readdirSync(config.attachmentsDir).filter((entry) =>
        entry.startsWith("thread-retry-"),
      ),
    ).toHaveLength(2);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("sends a guest message with the guest's files, never ones the client names", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const guestFile = {
      type: "image" as const,
      id: ChatAttachmentId.make(createAttachmentId("thread-guest")!),
      name: "screen.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${guestFile.id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const guestMessageId = GuestMessageId.make("guest-message:files");
    const captured: OrchestrationV2ServerCommand[] = [];
    const layerGuestShare = Layer.mock(ThreadManagementService.ThreadManagementService)({
      dispatch: layerFailingDispatchHandler(captured),
      // Only the share is read.
      getThreadSnapshotWindow: () =>
        Effect.succeed({
          projection: {
            thread: {
              guestShare: {
                messages: [{ id: guestMessageId, status: "pending", attachments: [guestFile] }],
              },
            },
          },
        } as unknown as Effect.Success<
          ReturnType<
            ThreadManagementService.ThreadManagementServiceShape["getThreadSnapshotWindow"]
          >
        >),
    });
    yield* dispatchCommand({
      type: "message.dispatch",
      commandId: CommandId.make("send-guest-message"),
      threadId: ThreadId.make("thread-guest"),
      messageId: MessageId.make("message-guest"),
      guestMessageId,
      text: "",
      attachments: [{ ...guestFile, id: ChatAttachmentId.make("thread-guest-owner-file") }],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
    }).pipe(Effect.provide(layerGuestShare), Effect.result);
    const command = captured[0];
    if (command?.type !== "message.dispatch") throw new Error("Expected a message dispatch.");
    expect(command.attachments).toHaveLength(1);
    // The guest's file, which is already the thread's.
    expect(command.attachments).toEqual([guestFile]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("refuses a queued edit that keeps a file another edit already deleted", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const storedFile = (name: string) => ({
      type: "image" as const,
      id: ChatAttachmentId.make(createAttachmentId("thread-queued-edit")!),
      name,
      mimeType: "image/png",
      sizeBytes: 3,
    });
    const kept = storedFile("kept.png");
    const deleted = storedFile("deleted.png");
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${kept.id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: OrchestrationV2ServerCommand[] = [];
    const edit = (attachments: ReadonlyArray<typeof kept>) =>
      dispatchCommand({
        type: "queued-run.edit",
        commandId: CommandId.make(`queued-edit-${attachments.length}`),
        threadId: ThreadId.make("thread-queued-edit"),
        runId: RunId.make("run-queued-edit"),
        text: "Edited from a stale view.",
        attachments,
      }).pipe(
        Effect.provide(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            dispatch: layerFailingDispatchHandler(captured),
            hasReceipt: (commandId) =>
              Effect.succeed(captured.some((command) => command.commandId === commandId)),
          }),
        ),
        Effect.result,
      );

    yield* edit([kept]);
    expect(captured).toHaveLength(1);
    const result = yield* edit([kept, deleted]);
    expect(result._tag).toBe("Failure");
    expect(captured).toHaveLength(1);
    // A retry of the accepted edit replays its receipt even after a later cleanup removed its file.
    NodeFS.rmSync(NodePath.join(config.attachmentsDir, `${kept.id}.png`));
    yield* edit([kept]);
    expect(captured).toHaveLength(2);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("a queued /logout edit without provider management must keep an attachment", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread-sign-out-edit");
    const image = {
      type: "image" as const,
      id: ChatAttachmentId.make(createAttachmentId(threadId)!),
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    const config = yield* ServerConfig.ServerConfig;
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${image.id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: OrchestrationV2ServerCommand[] = [];
    // The edit omits `attachments`, as an older client's does, so the queued ones stay.
    const edit = (run: string, managesProviders: boolean) =>
      dispatchCommand(
        {
          type: "queued-run.edit",
          commandId: CommandId.make(`edit-${run}-${managesProviders}`),
          threadId,
          runId: RunId.make(run),
          text: " /LOGOUT ",
        },
        { managesProviders },
      ).pipe(
        Effect.provide(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            dispatch: layerFailingDispatchHandler(captured),
            hasReceipt: (commandId) => Effect.succeed(commandId === "edit-replayed-false"),
            getThreadRecords: () =>
              Effect.succeed({
                runs: ["attached", "bare"].map((id) => ({
                  id: RunId.make(id),
                  status: "queued",
                  userMessageId: MessageId.make(id),
                })),
              } as never),
            getMessagesById: (_threadId, [id]) =>
              Effect.succeed(
                new Map([[id, { attachments: id === "attached" ? [image] : [] }]]) as never,
              ),
          }),
        ),
        Effect.flip,
      );

    expect((yield* edit("bare", false))._tag).toBe("EnvironmentAuthorizationError");
    expect((yield* edit("started", false))._tag).toBe("EnvironmentAuthorizationError");
    expect(captured).toEqual([]);
    yield* edit("attached", false);
    yield* edit("bare", true);
    // A retry of an accepted edit reaches its receipt after its run left the queue.
    yield* edit("replayed", false);
    // The kept files are pinned, so an edit racing this one cannot strip them afterwards.
    expect(captured).toMatchObject([
      { runId: "attached", attachments: [image] },
      { runId: "bare" },
      { runId: "replayed" },
    ]);
    expect(captured[1]).not.toHaveProperty("attachments");
    expect(captured[2]).not.toHaveProperty("attachments");
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("rejects multi-agent with outputSchema in dispatchCommand and launchThread", () =>
  Effect.gen(function* () {
    const modelSelection = { instanceId: ProviderInstanceId.make("fallback"), model: "fixture" };
    const dispatchRejected = yield* dispatchCommand({
      type: "message.dispatch",
      commandId: CommandId.make("cmd-multi-schema-dispatch"),
      threadId: ThreadId.make("thread-multi-schema"),
      messageId: MessageId.make("msg-multi-schema"),
      text: "Analyze cleanly",
      attachments: [],
      outputSchema: { type: "object" },
      executionMode: "multi-agent",
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    }).pipe(
      Effect.provide(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          hasReceipt: () => Effect.succeed(false),
        }),
      ),
      Effect.provideService(
        AutoRouter.AutoRouter,
        AutoRouter.AutoRouter.of({
          select: () =>
            Effect.die("AutoRouter should not run when outputSchema blocks multi-agent"),
        }),
      ),
      Effect.flip,
    );
    expect(dispatchRejected._tag).toBe("AutoRoutingError");
    if (dispatchRejected._tag === "AutoRoutingError") {
      expect(dispatchRejected.reason).toBe("multi_requires_idle_text");
    }

    const launchRejected = yield* ThreadMessageIntake.launchThread({
      commandId: CommandId.make("cmd-multi-schema-launch"),
      projectId: ProjectId.make("project-multi-schema"),
      title: "Multi schema",
      modelSelection,
      runtimeMode: "approval-required",
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
      executionMode: "multi-agent",
      initialMessage: {
        text: "Analyze cleanly",
        attachments: [],
        outputSchema: { type: "object" },
      },
      createdBy: "user",
      creationSource: "web",
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(ThreadManagementService.ThreadManagementService)({}),
          Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
        ),
      ),
      Effect.provideService(
        AutoRouter.AutoRouter,
        AutoRouter.AutoRouter.of({
          select: () => Effect.die("AutoRouter should not run on launch outputSchema"),
        }),
      ),
      Effect.flip,
    );
    expect(launchRejected._tag).toBe("AutoRoutingError");
    if (launchRejected._tag === "AutoRoutingError") {
      expect(launchRejected.reason).toBe("multi_requires_idle_text");
    }
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("handles launchThread reuseExistingThread on a busy thread without routing", () =>
  Effect.gen(function* () {
    const modelSelection = { instanceId: ProviderInstanceId.make("fallback"), model: "fixture" };
    const threadId = ThreadId.make("thread-reuse-busy");
    const launched: Array<{
      readonly routing: typeof RoutingDecisionForCommand.Service;
      readonly selection: typeof modelSelection;
    }> = [];
    const baseLaunch = {
      projectId: ProjectId.make("project-reuse-busy"),
      threadId,
      reuseExistingThread: true,
      title: "Busy reuse",
      modelSelection,
      runtimeMode: "approval-required" as const,
      interactionMode: "default" as const,
      workspaceStrategy: { type: "root" as const },
      initialMessage: { text: "Queue onto busy reused thread", attachments: [] },
      createdBy: "user" as const,
      creationSource: "web" as const,
    };
    const deps = Layer.mergeAll(
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        hasReceipt: () => Effect.succeed(false),
        getThreadShell: () =>
          Effect.succeed({
            ...liveThreadShell(threadId, { activeRunId: RunId.make("run:busy") }),
            worktreePath: "/repo/wt",
          }),
      }),
      Layer.mock(ThreadLaunch.ThreadLaunchService)({
        launch: (input) =>
          Effect.gen(function* () {
            const routing = yield* RoutingDecisionForCommand;
            launched.push({ routing, selection: input.modelSelection });
            return {
              threadId,
              resumed: false,
            } as ThreadLaunch.ThreadLaunchResult;
          }),
      }),
    );

    const rejectedMulti = yield* ThreadMessageIntake.launchThread({
      ...baseLaunch,
      commandId: CommandId.make("cmd-reuse-busy-multi"),
      executionMode: "multi-agent",
    }).pipe(
      Effect.provide(deps),
      Effect.provideService(
        AutoRouter.AutoRouter,
        AutoRouter.AutoRouter.of({
          select: () => Effect.die("AutoRouter must not run on busy reused thread"),
        }),
      ),
      Effect.flip,
    );
    expect(rejectedMulti._tag).toBe("AutoRoutingError");
    if (rejectedMulti._tag === "AutoRoutingError") {
      expect(rejectedMulti.reason).toBe("multi_requires_idle_text");
    }

    yield* ThreadMessageIntake.launchThread({
      ...baseLaunch,
      commandId: CommandId.make("cmd-reuse-busy-auto"),
      executionMode: "auto",
    }).pipe(
      Effect.provide(deps),
      Effect.provideService(
        AutoRouter.AutoRouter,
        AutoRouter.AutoRouter.of({
          select: () => Effect.die("AutoRouter must not run on busy reused thread"),
        }),
      ),
    );
    expect(launched).toEqual([{ routing: undefined, selection: modelSelection }]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("routes dispatchCommand and launchThread with pasted-text attachments and context", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const pastedBody = `Please audit and refactor auth flow.\n${"x".repeat(1200)}`;
    const dispatchThreadId = ThreadId.make("thread-intake-pasted-dispatch");
    const launchThreadId = ThreadId.make("thread-intake-pasted-launch");

    const dispatchPendingId = ChatAttachmentId.make(createPendingAttachmentId("txt"));
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${dispatchPendingId}.txt`),
      pastedBody,
    );
    const dispatchAttachment = {
      type: "file" as const,
      id: dispatchPendingId,
      name: "pasted-text.txt",
      mimeType: "text/plain;charset=utf-8",
      sizeBytes: Buffer.byteLength(pastedBody),
      source: { _tag: "pasted-text" as const },
    };
    const dispatchContext = {
      version: 1 as const,
      records: [
        {
          version: 1 as const,
          contextId: ComposerContextId.make("pasted-ctx-dispatch"),
          kind: "file" as const,
          label: dispatchAttachment.name,
          attachmentId: dispatchAttachment.id,
          name: dispatchAttachment.name,
          mimeType: dispatchAttachment.mimeType,
          sizeBytes: dispatchAttachment.sizeBytes,
        },
      ],
    };

    const launchPendingId = ChatAttachmentId.make(createPendingAttachmentId("txt"));
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${launchPendingId}.txt`),
      pastedBody,
    );
    const launchAttachment = {
      type: "file" as const,
      id: launchPendingId,
      name: "pasted-text.txt",
      mimeType: "text/plain;charset=utf-8",
      sizeBytes: Buffer.byteLength(pastedBody),
      source: { _tag: "pasted-text" as const },
    };
    const launchContext = {
      version: 1 as const,
      records: [
        {
          version: 1 as const,
          contextId: ComposerContextId.make("pasted-ctx-launch"),
          kind: "file" as const,
          label: launchAttachment.name,
          attachmentId: launchAttachment.id,
          name: launchAttachment.name,
          mimeType: launchAttachment.mimeType,
          sizeBytes: launchAttachment.sizeBytes,
        },
      ],
    };

    const routerCalls: Array<Parameters<AutoRouter.AutoRouter["Service"]["select"]>[0]> = [];
    const routedSelection = {
      instanceId: ProviderInstanceId.make("fallback"),
      model: "routed-model",
    };
    const leadDecision = {
      taskType: "refactor" as const,
      mode: "multi-agent" as const,
      strategy: "lead" as const,
      reason: "lead_model" as const,
    };

    const dispatched: Array<{
      command: OrchestrationV2ServerCommand;
      routing: typeof RoutingDecisionForCommand.Service;
    }> = [];
    yield* dispatchCommand({
      type: "message.dispatch",
      commandId: CommandId.make("cmd-pasted-dispatch"),
      createdBy: "user",
      creationSource: "web",
      threadId: dispatchThreadId,
      executionMode: "auto",
      messageId: MessageId.make("msg-pasted-dispatch"),
      text: "[pasted-text.txt](t3-context://v1/file/pasted-ctx-dispatch)\n确认一下这些问题",
      context: dispatchContext,
      attachments: [dispatchAttachment],
      dispatchMode: { type: "start_immediately" },
      deliveryIntent: "auto",
    }).pipe(
      Effect.provide(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          hasReceipt: () => Effect.succeed(false),
          getThreadShell: (id) => Effect.succeed(liveThreadShell(id, { activeRunId: null })),
          dispatch: (command) =>
            Effect.gen(function* () {
              const routing = yield* RoutingDecisionForCommand;
              dispatched.push({ command, routing });
              return { sequence: 1, storedEvents: [] };
            }),
        }),
      ),
      Effect.provideService(
        AutoRouter.AutoRouter,
        AutoRouter.AutoRouter.of({
          select: (input) => {
            routerCalls.push(input);
            return Effect.succeed({
              modelSelection: routedSelection,
              decision: { taskType: "refactor", reason: "task_preference" },
            });
          },
        }),
      ),
    );

    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]!.command).toMatchObject({ modelSelection: routedSelection });
    expect(dispatched[0]!.routing).toEqual({
      commandIds: [CommandId.make("cmd-pasted-dispatch")],
      decision: { taskType: "refactor", reason: "task_preference" },
    });

    const launched: Array<{
      selection: typeof routedSelection;
      routing: typeof RoutingDecisionForCommand.Service;
    }> = [];
    yield* ThreadMessageIntake.launchThread({
      commandId: CommandId.make("cmd-pasted-launch"),
      projectId: ProjectId.make("project-pasted-launch"),
      threadId: launchThreadId,
      title: "Pasted launch",
      modelSelection: { instanceId: ProviderInstanceId.make("baseline"), model: "default" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
      executionMode: "multi-agent",
      initialMessage: {
        messageId: MessageId.make("msg-pasted-launch"),
        text: "[pasted-text.txt](t3-context://v1/file/pasted-ctx-launch)\n确认一下这些问题",
        context: launchContext,
        attachments: [launchAttachment],
      },
      createdBy: "user",
      creationSource: "web",
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
          }),
          Layer.mock(ThreadLaunch.ThreadLaunchService)({
            launch: (input) =>
              Effect.gen(function* () {
                const routing = yield* RoutingDecisionForCommand;
                launched.push({ selection: input.modelSelection, routing });
                return {
                  threadId: launchThreadId,
                  projection: { messages: [] },
                } as unknown as ThreadLaunch.ThreadLaunchResult;
              }),
          }),
        ),
      ),
      Effect.provideService(
        AutoRouter.AutoRouter,
        AutoRouter.AutoRouter.of({
          select: (input) => {
            routerCalls.push(input);
            return Effect.succeed({
              modelSelection: routedSelection,
              decision: leadDecision,
            });
          },
        }),
      ),
    );

    expect(routerCalls).toHaveLength(2);
    for (const call of routerCalls) {
      expect(call.extraInputChars).toBe(Buffer.byteLength(pastedBody));
      expect(call.routingText).toContain("[pasted-text.txt]");
      expect(call.routingText).toContain("Please audit and refactor auth flow.");
      expect(call.classifierText).toContain("Attachments: pasted-text.txt");
      expect(call.classifierText).not.toContain("Please audit and refactor auth flow.");
    }
    expect(launched).toEqual([
      {
        selection: routedSelection,
        routing: {
          commandIds: [
            CommandId.make("cmd-pasted-launch"),
            CommandId.make("cmd-pasted-launch:initial-message"),
          ],
          decision: leadDecision,
          explicitMultiAgent: true,
        },
      },
    ]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect(
  "claims uploads before routing, releases claims on routing failure, and caps local previews for >8KB files",
  () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const threadId = ThreadId.make("thread-intake-claim-order");
      const missingPendingId = ChatAttachmentId.make(createPendingAttachmentId("txt"));
      let routerCalled = false;

      const invalidPendingError = yield* dispatchCommand({
        type: "message.dispatch",
        commandId: CommandId.make("cmd-invalid-pending"),
        createdBy: "user",
        creationSource: "web",
        threadId,
        executionMode: "auto",
        messageId: MessageId.make("msg-invalid-pending"),
        text: "Review the file",
        attachments: [
          {
            type: "file",
            id: missingPendingId,
            name: "missing.txt",
            mimeType: "text/plain",
            sizeBytes: 10,
          },
        ],
        dispatchMode: { type: "start_immediately" },
        deliveryIntent: "auto",
      }).pipe(
        Effect.provide(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            getThreadShell: (id) => Effect.succeed(liveThreadShell(id, { activeRunId: null })),
          }),
        ),
        Effect.provideService(
          AutoRouter.AutoRouter,
          AutoRouter.AutoRouter.of({
            select: () => {
              routerCalled = true;
              return Effect.die("AutoRouter must not run for invalid pending upload");
            },
          }),
        ),
        Effect.flip,
      );
      expect(invalidPendingError._tag).toBe("AttachmentClaimError");
      expect(routerCalled).toBe(false);

      const largeBody = `Refactor this module cleanly.\n${"y".repeat(20_000)}`;
      const pendingId = ChatAttachmentId.make(createPendingAttachmentId("txt"));
      NodeFS.writeFileSync(NodePath.join(config.attachmentsDir, `${pendingId}.txt`), largeBody);
      let seenRoutingText: string | undefined;
      let seenClassifierText: string | undefined;
      const routingError = yield* dispatchCommand({
        type: "message.dispatch",
        commandId: CommandId.make("cmd-fail-release"),
        createdBy: "user",
        creationSource: "web",
        threadId,
        executionMode: "auto",
        messageId: MessageId.make("msg-fail-release"),
        text: "Handle this file",
        attachments: [
          {
            type: "file",
            id: pendingId,
            name: "large.txt",
            mimeType: "text/plain",
            sizeBytes: Buffer.byteLength(largeBody),
          },
        ],
        dispatchMode: { type: "start_immediately" },
        deliveryIntent: "auto",
      }).pipe(
        Effect.provide(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            getThreadShell: (id) => Effect.succeed(liveThreadShell(id, { activeRunId: null })),
          }),
        ),
        Effect.provideService(
          AutoRouter.AutoRouter,
          AutoRouter.AutoRouter.of({
            select: (input) => {
              seenRoutingText = input.routingText;
              seenClassifierText = input.classifierText;
              return Effect.fail(new AutoRouter.AutoRoutingError({ reason: "no_candidate" }));
            },
          }),
        ),
        Effect.flip,
      );
      expect(routingError._tag).toBe("AutoRoutingError");
      expect(seenRoutingText).toContain("Refactor this module cleanly.");
      expect(seenRoutingText!.length).toBeLessThan(4_200);
      expect(seenClassifierText).toContain("Attachments: large.txt");
      expect(seenClassifierText).not.toContain("Refactor this module cleanly.");
      const residual = NodeFS.readdirSync(config.attachmentsDir).filter((name) =>
        name.includes("thread-intake-claim-order"),
      );
      expect(residual).toEqual([]);
    }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect(
  "retains claimed launch attachments on post-commit resolve-project failure and releases them on reused-thread rejection",
  () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const keepThreadId = ThreadId.make("thread-launch-keep-attachments");
      const dropThreadId = ThreadId.make("thread-launch-drop-attachments");
      const keepPendingId = ChatAttachmentId.make(createPendingAttachmentId("png")!);
      const dropPendingId = ChatAttachmentId.make(createPendingAttachmentId("png")!);
      NodeFS.writeFileSync(
        NodePath.join(config.attachmentsDir, `${keepPendingId}.png`),
        new Uint8Array([1, 2, 3]),
      );
      NodeFS.writeFileSync(
        NodePath.join(config.attachmentsDir, `${dropPendingId}.png`),
        new Uint8Array([4, 5, 6]),
      );

      const postCommitError = yield* ThreadMessageIntake.launchThread({
        commandId: CommandId.make("cmd-launch-keep"),
        projectId: ProjectId.make("project-launch-keep"),
        threadId: keepThreadId,
        title: "Keep attachments",
        modelSelection: { instanceId: ProviderInstanceId.make("baseline"), model: "default" },
        runtimeMode: "approval-required",
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        initialMessage: {
          messageId: MessageId.make("msg-launch-keep"),
          text: "See image",
          attachments: [
            {
              type: "image",
              id: keepPendingId,
              name: "keep.png",
              mimeType: "image/png",
              sizeBytes: 3,
            },
          ],
        },
        createdBy: "user",
        creationSource: "web",
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ThreadManagementService.ThreadManagementService)({}),
            Layer.mock(ThreadLaunch.ThreadLaunchService)({
              launch: (input) =>
                Effect.fail(
                  new ThreadLaunch.ThreadLaunchError({
                    operation: "resolve-project",
                    commandId: input.commandId,
                    projectId: input.projectId,
                    threadId: input.threadId,
                    initialMessageNotAccepted: false,
                    cause: "Project identity changed.",
                  }),
                ),
            }),
          ),
        ),
        Effect.flip,
      );
      expect(postCommitError._tag).toBe("ThreadLaunchError");
      expect(
        NodeFS.readdirSync(config.attachmentsDir).filter((name) =>
          name.startsWith(`${keepThreadId}-`),
        ),
      ).toHaveLength(1);

      const reusedRejectError = yield* ThreadMessageIntake.launchThread({
        commandId: CommandId.make("cmd-launch-drop"),
        projectId: ProjectId.make("project-launch-drop"),
        threadId: dropThreadId,
        reuseExistingThread: true,
        title: "Drop attachments",
        modelSelection: { instanceId: ProviderInstanceId.make("baseline"), model: "default" },
        runtimeMode: "approval-required",
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        initialMessage: {
          messageId: MessageId.make("msg-launch-drop"),
          text: "See image",
          attachments: [
            {
              type: "image",
              id: dropPendingId,
              name: "drop.png",
              mimeType: "image/png",
              sizeBytes: 3,
            },
          ],
        },
        createdBy: "user",
        creationSource: "web",
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ThreadManagementService.ThreadManagementService)({}),
            Layer.mock(ThreadLaunch.ThreadLaunchService)({
              launch: (input) =>
                Effect.fail(
                  new ThreadLaunch.ThreadLaunchError({
                    operation: "update-thread",
                    commandId: input.commandId,
                    projectId: input.projectId,
                    threadId: input.threadId,
                    initialMessageNotAccepted: true,
                    cause:
                      "Only an empty active thread in the target project can change workspace during launch.",
                  }),
                ),
            }),
          ),
        ),
        Effect.flip,
      );
      expect(reusedRejectError._tag).toBe("ThreadLaunchError");
      expect(
        NodeFS.readdirSync(config.attachmentsDir).filter((name) =>
          name.startsWith(`${dropThreadId}-`),
        ),
      ).toEqual([]);
    }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect(
  "forwards project workspaceRoot fallback and explicit worktree paths to AutoRouter.select",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project-routing-cwd");
      const projectRoot = "/repo/project-cwd";
      const localThreadId = ThreadId.make("thread-routing-local");
      const worktreeThreadId = ThreadId.make("thread-routing-wt");
      const staleDraftThreadId = ThreadId.make("thread-routing-stale-draft");
      const cwdsSeen: Array<string | null> = [];

      const projectRow = decodeProjectRow({
        projectId,
        title: "Routing Cwd",
        hasCustomTitle: false,
        workspaceRoot: projectRoot,
        defaultModelSelection: null,
        defaultThreadEnvMode: null,
        autoPull: false,
        faviconPath: null,
        projectIcon: null,
        scripts: [],
        trackedFolders: [],
        pinnedAt: null,
        archivedAt: null,
        createdAt: "2026-11-27T00:00:00Z",
        updatedAt: "2026-11-27T00:00:00Z",
        deletedAt: null,
      });

      const routerLayer = Layer.succeed(
        AutoRouter.AutoRouter,
        AutoRouter.AutoRouter.of({
          select: (input) => {
            cwdsSeen.push(input.cwd);
            return Effect.succeed({
              modelSelection: {
                instanceId: ProviderInstanceId.make("baseline"),
                model: "default",
              },
              decision: { taskType: "debug", reason: "task_preference" },
            });
          },
        }),
      );
      const projectStoreLayer = Layer.mock(ProjectStore.ProjectStoreV2)({
        get: (id) => Effect.succeed(id === projectId ? Option.some(projectRow) : Option.none()),
      });

      const threadLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
        hasReceipt: () => Effect.succeed(false),
        getThreadShell: (id) =>
          Effect.succeed({
            ...liveThreadShell(id, { activeRunId: null }),
            projectId,
            worktreePath:
              id === worktreeThreadId
                ? "/repo/.wt/1"
                : id === staleDraftThreadId
                  ? "/repo/.wt/old"
                  : null,
          }),
        dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }),
      });

      const launchLayer = Layer.mock(ThreadLaunch.ThreadLaunchService)({
        launch: () =>
          Effect.succeed({
            threadId: ThreadId.make("thread-launched"),
            projection: { messages: [] },
          } as unknown as ThreadLaunch.ThreadLaunchResult),
      });

      const testLayers = Layer.mergeAll(routerLayer, projectStoreLayer, threadLayer, launchLayer);

      yield* dispatchCommand({
        type: "message.dispatch",
        commandId: CommandId.make("cmd-cwd-local"),
        createdBy: "user",
        creationSource: "web",
        threadId: localThreadId,
        executionMode: "auto",
        messageId: MessageId.make("msg-cwd-local"),
        text: "Fix bug",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        deliveryIntent: "auto",
      }).pipe(Effect.provide(testLayers));

      yield* dispatchCommand({
        type: "message.dispatch",
        commandId: CommandId.make("cmd-cwd-wt"),
        createdBy: "user",
        creationSource: "web",
        threadId: worktreeThreadId,
        executionMode: "auto",
        messageId: MessageId.make("msg-cwd-wt"),
        text: "Fix bug",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        deliveryIntent: "auto",
      }).pipe(Effect.provide(testLayers));

      yield* ThreadMessageIntake.launchThread({
        commandId: CommandId.make("cmd-launch-cwd-root"),
        projectId,
        title: "Root launch",
        modelSelection: { instanceId: ProviderInstanceId.make("baseline"), model: "default" },
        runtimeMode: "approval-required",
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        executionMode: "auto",
        initialMessage: { text: "Fix bug", attachments: [] },
        createdBy: "user",
        creationSource: "web",
      }).pipe(Effect.provide(testLayers));

      yield* ThreadMessageIntake.launchThread({
        commandId: CommandId.make("cmd-launch-cwd-existing"),
        projectId,
        title: "Existing wt launch",
        modelSelection: { instanceId: ProviderInstanceId.make("baseline"), model: "default" },
        runtimeMode: "approval-required",
        interactionMode: "default",
        workspaceStrategy: { type: "existing_worktree", worktreePath: "/repo/.wt/2" },
        executionMode: "auto",
        initialMessage: { text: "Fix bug", attachments: [] },
        createdBy: "user",
        creationSource: "web",
      }).pipe(Effect.provide(testLayers));

      yield* ThreadMessageIntake.launchThread({
        commandId: CommandId.make("cmd-launch-reused-new-wt"),
        projectId,
        threadId: staleDraftThreadId,
        reuseExistingThread: true,
        title: "Reused draft new wt launch",
        modelSelection: { instanceId: ProviderInstanceId.make("baseline"), model: "default" },
        runtimeMode: "approval-required",
        interactionMode: "default",
        workspaceStrategy: { type: "worktree", baseRef: "origin/main" },
        executionMode: "auto",
        initialMessage: { text: "Fix bug", attachments: [] },
        createdBy: "user",
        creationSource: "web",
      }).pipe(Effect.provide(testLayers));

      yield* ThreadMessageIntake.launchThread({
        commandId: CommandId.make("cmd-launch-reused-root"),
        projectId,
        threadId: staleDraftThreadId,
        reuseExistingThread: true,
        title: "Reused draft root launch",
        modelSelection: { instanceId: ProviderInstanceId.make("baseline"), model: "default" },
        runtimeMode: "approval-required",
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        executionMode: "auto",
        initialMessage: { text: "Fix bug", attachments: [] },
        createdBy: "user",
        creationSource: "web",
      }).pipe(Effect.provide(testLayers));

      yield* ThreadMessageIntake.launchThread({
        commandId: CommandId.make("cmd-launch-reused-existing-wt"),
        projectId,
        threadId: staleDraftThreadId,
        reuseExistingThread: true,
        title: "Reused draft existing wt launch",
        modelSelection: { instanceId: ProviderInstanceId.make("baseline"), model: "default" },
        runtimeMode: "approval-required",
        interactionMode: "default",
        workspaceStrategy: { type: "existing_worktree", worktreePath: "/repo/.wt/new" },
        executionMode: "auto",
        initialMessage: { text: "Fix bug", attachments: [] },
        createdBy: "user",
        creationSource: "web",
      }).pipe(Effect.provide(testLayers));

      expect(cwdsSeen).toEqual([
        projectRoot,
        "/repo/.wt/1",
        projectRoot,
        "/repo/.wt/2",
        projectRoot,
        projectRoot,
        "/repo/.wt/new",
      ]);
    }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect(
  "readRoutingPrompt strips trailing UTF-8 replacement chars without altering interior content",
  () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const threadId = ThreadId.make("thread-routing-fffd-trim");
      const interiorId = ChatAttachmentId.make(createAttachmentId(threadId, "txt")!);
      const interiorBytes = new Uint8Array(4_000);
      interiorBytes.fill(0xff, 0, 3_999);
      interiorBytes[3_999] = 0x61; // "a"
      const interiorAttachment = {
        type: "file" as const,
        id: interiorId,
        name: "corrupt-interior.txt",
        mimeType: "text/plain",
        sizeBytes: interiorBytes.byteLength,
      };
      NodeFS.writeFileSync(
        resolveAttachmentPath({
          attachmentsDir: config.attachmentsDir,
          attachment: interiorAttachment,
        })!,
        interiorBytes,
      );

      const largeBadId = ChatAttachmentId.make(createAttachmentId(threadId, "txt")!);
      const largeBadBytes = new Uint8Array(16_000);
      largeBadBytes.fill(0xff, 0, 15_999);
      largeBadBytes[15_999] = 0x61;
      const largeBadAttachment = {
        type: "file" as const,
        id: largeBadId,
        name: "large-bad.txt",
        mimeType: "text/plain",
        sizeBytes: largeBadBytes.byteLength,
      };
      NodeFS.writeFileSync(
        resolveAttachmentPath({
          attachmentsDir: config.attachmentsDir,
          attachment: largeBadAttachment,
        })!,
        largeBadBytes,
      );

      const trailingId = ChatAttachmentId.make(createAttachmentId(threadId, "txt")!);
      const trailingTextBytes = Buffer.from("Explain auth");
      const trailingBytes = new Uint8Array(trailingTextBytes.length + 3);
      trailingBytes.set(trailingTextBytes, 0);
      trailingBytes.fill(0xff, trailingTextBytes.length);
      const trailingAttachment = {
        type: "file" as const,
        id: trailingId,
        name: "trailing-bad.txt",
        mimeType: "text/plain",
        sizeBytes: trailingBytes.byteLength,
      };
      NodeFS.writeFileSync(
        resolveAttachmentPath({
          attachmentsDir: config.attachmentsDir,
          attachment: trailingAttachment,
        })!,
        trailingBytes,
      );

      const onlyBadId = ChatAttachmentId.make(createAttachmentId(threadId, "txt")!);
      const onlyBadBytes = new Uint8Array(16_000).fill(0xff);
      const onlyBadAttachment = {
        type: "file" as const,
        id: onlyBadId,
        name: "only-bad.txt",
        mimeType: "text/plain",
        sizeBytes: onlyBadBytes.byteLength,
      };
      NodeFS.writeFileSync(
        resolveAttachmentPath({
          attachmentsDir: config.attachmentsDir,
          attachment: onlyBadAttachment,
        })!,
        onlyBadBytes,
      );

      const interiorPreview = yield* ThreadMessageIntake.readRoutingPrompt({
        text: "",
        attachments: [interiorAttachment],
      });
      expect(interiorPreview.localRoutingText).not.toContain("corrupt-interior.txt");
      expect(interiorPreview.localRoutingText.endsWith("\uFFFDa")).toBe(true);
      expect(interiorPreview.classifierText).toBe(
        `Attachments: corrupt-interior.txt (${interiorBytes.byteLength} bytes)`,
      );

      const largePreview = yield* ThreadMessageIntake.readRoutingPrompt({
        text: "",
        attachments: [largeBadAttachment],
      });
      expect(largePreview.localRoutingText).toBe("\uFFFD".repeat(4_000));
      expect(largePreview.classifierText).toBe(
        `Attachments: large-bad.txt (${largeBadBytes.byteLength} bytes)`,
      );

      const trailingPreview = yield* ThreadMessageIntake.readRoutingPrompt({
        text: "",
        attachments: [trailingAttachment, onlyBadAttachment],
      });
      expect(trailingPreview.localRoutingText).toBe("Explain auth");
      expect(trailingPreview.classifierText).toBe(
        `Attachments: trailing-bad.txt (${trailingBytes.byteLength} bytes), only-bad.txt (${onlyBadBytes.byteLength} bytes)`,
      );

      // Round 26 Finding #1: attachment filenames stay in classifier metadata, out of local intent text
      const authFixId = ChatAttachmentId.make(createAttachmentId(threadId, "txt")!);
      const readOnlyBody =
        `Explain why this request failed. Do not edit anything. ${"context ".repeat(96)}`.slice(
          0,
          814,
        );
      const authFixAttachment = {
        type: "file" as const,
        id: authFixId,
        name: "auth-fix.txt",
        mimeType: "text/plain",
        sizeBytes: Buffer.byteLength(readOnlyBody),
      };
      NodeFS.writeFileSync(
        resolveAttachmentPath({
          attachmentsDir: config.attachmentsDir,
          attachment: authFixAttachment,
        })!,
        readOnlyBody,
      );

      const seeAttachedPreview = yield* ThreadMessageIntake.readRoutingPrompt({
        text: "See attached.",
        attachments: [authFixAttachment],
      });
      expect(seeAttachedPreview.localRoutingText).not.toContain("auth-fix.txt");
      expect(seeAttachedPreview.localRoutingText).not.toContain("Attachments:");
      expect(seeAttachedPreview.classifierText).toContain("Attachments: auth-fix.txt (814 bytes)");

      const localIntent = analyzeTaskIntent(seeAttachedPreview.localRoutingText);
      expect(localIntent.taskType).toBe("qa");
      expect(localIntent.needsCodeEdit).toBe(false);
      expect(localIntent.readOnlyCue).toBe(true);

      const contextPillIntent = analyzeTaskIntent(
        "[auth-fix.txt](t3-context://v1/file/ctx-1)\nSee attached.\n\n" + readOnlyBody,
      );
      expect(contextPillIntent.taskType).toBe("qa");
      expect(contextPillIntent.needsCodeEdit).toBe(false);
      expect(contextPillIntent.readOnlyCue).toBe(true);
    }).pipe(Effect.provide(layerIntakeTest)),
);
