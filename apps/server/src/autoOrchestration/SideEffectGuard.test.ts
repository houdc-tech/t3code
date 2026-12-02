import { assert, describe, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  ContextTransferId,
  MessageId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  assessRunSideEffects,
  blockedAutoRuntimeFallback,
  isFallbackableRuntimeFailure,
  latestRunErrorFailure,
} from "./SideEffectGuard.ts";

const now = DateTime.makeUnsafe("2026-11-28T00:00:00.000Z");
const threadId = ThreadId.make("thread:side-effect-guard");
const runId = RunId.make("run:side-effect-guard");
const otherRunId = RunId.make("run:other");
const rootNodeId = NodeId.make("node:root");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");

const baseRun: OrchestrationV2Run = {
  id: runId,
  threadId,
  ordinal: 1,
  providerInstanceId: instanceId,
  modelSelection: { instanceId, model: "gpt-5.1-codex" },
  providerThreadId: null,
  userMessageId: MessageId.make("message:user"),
  rootNodeId,
  activeAttemptId: null,
  status: "failed",
  requestedAt: now,
  startedAt: now,
  completedAt: now,
  checkpointId: null,
  contextHandoffId: null,
};

const baseItem = {
  id: TurnItemId.make("item:1"),
  threadId,
  runId,
  nodeId: rootNodeId,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed",
  title: null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
} as const;

describe("SideEffectGuard", () => {
  it("classifies unopened startup failures and read-only turns as tier 'none'", () => {
    assert.equal(
      assessRunSideEffects({
        run: { ...baseRun, startedAt: null, autoStartupFailure: true },
        turnItems: [],
      }).tier,
      "none",
    );

    const readOnlyItems: ReadonlyArray<OrchestrationV2TurnItem> = [
      {
        ...baseItem,
        id: TurnItemId.make("item:user"),
        type: "user_message",
        createdBy: "user",
        creationSource: "web",
        messageId: MessageId.make("message:user"),
        inputIntent: "turn_start",
        text: "Investigate",
        textOmitted: true,
        attachments: [],
      },
      {
        ...baseItem,
        id: TurnItemId.make("item:reason"),
        type: "reasoning",
        text: "Thinking",
        streaming: false,
      },
      {
        ...baseItem,
        id: TurnItemId.make("item:search"),
        type: "file_search",
        pattern: "*.ts",
      },
      {
        ...baseItem,
        id: TurnItemId.make("item:web"),
        type: "web_search",
        patterns: ["effect v4"],
      },
      {
        ...baseItem,
        id: TurnItemId.make("item:read-tool"),
        type: "dynamic_tool",
        toolName: "read_file",
        input: { path: "README.md" },
      },
      {
        ...baseItem,
        id: TurnItemId.make("item:cmd-other-run"),
        runId: otherRunId,
        type: "command_execution",
        input: "rm -rf build",
      },
    ];

    assert.equal(assessRunSideEffects({ run: baseRun, turnItems: readOnlyItems }).tier, "none");
  });

  it("classifies local edits and non-empty checkpoints as reversible_local", () => {
    assert.equal(
      assessRunSideEffects({
        run: baseRun,
        turnItems: [
          {
            ...baseItem,
            type: "file_change",
            fileName: "src/index.ts",
          },
        ],
      }).tier,
      "reversible_local",
    );

    assert.equal(
      assessRunSideEffects({
        run: baseRun,
        turnItems: [
          {
            ...baseItem,
            type: "checkpoint",
            checkpointId: CheckpointId.make("cp:1"),
            scopeId: CheckpointScopeId.make("scope:1"),
            files: [],
            filesTotal: { count: 2, additions: 10, deletions: 1 },
            filesOmitted: true,
          },
        ],
      }).tier,
      "reversible_local",
    );

    assert.equal(
      assessRunSideEffects({
        run: baseRun,
        turnItems: [],
        checkpointHasDiff: true,
      }).tier,
      "reversible_local",
    );
  });

  it("fail-closes to irreversible_or_unknown for commands, subagents, unknown tools, and requests", () => {
    assert.equal(
      assessRunSideEffects({
        run: baseRun,
        turnItems: [{ ...baseItem, type: "command_execution", input: "echo hi" }],
      }).tier,
      "irreversible_or_unknown",
    );

    assert.equal(
      assessRunSideEffects({
        run: baseRun,
        turnItems: [
          {
            ...baseItem,
            type: "dynamic_tool",
            toolName: "pull_request_create",
            input: {},
          },
        ],
      }).tier,
      "irreversible_or_unknown",
    );

    assert.equal(
      assessRunSideEffects({
        run: baseRun,
        turnItems: [{ ...baseItem, type: "dynamic_tool", toolName: null, input: {} }],
      }).tier,
      "irreversible_or_unknown",
    );

    const subagentRecord: OrchestrationV2Subagent = {
      id: NodeId.make("node:subagent"),
      threadId,
      runId,
      parentNodeId: rootNodeId,
      origin: "app_owned",
      createdBy: "agent",
      driver,
      providerInstanceId: instanceId,
      providerThreadId: null,
      childThreadId: ThreadId.make("thread:child"),
      nativeTaskRef: null,
      prompt: "Help",
      title: null,
      model: null,
      status: "running",
      result: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    };
    assert.equal(
      assessRunSideEffects({
        run: baseRun,
        turnItems: [],
        subagents: [subagentRecord],
      }).tier,
      "irreversible_or_unknown",
    );

    const runtimeRequest: OrchestrationV2RuntimeRequest = {
      id: RuntimeRequestId.make("req:1"),
      nodeId: rootNodeId,
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "command",
      status: "pending",
      responseCapability: { type: "message" },
      createdAt: now,
      resolvedAt: null,
    };
    assert.equal(
      assessRunSideEffects({
        run: baseRun,
        turnItems: [],
        runtimeRequests: [runtimeRequest],
      }).tier,
      "irreversible_or_unknown",
    );

    assert.equal(
      assessRunSideEffects({
        run: baseRun,
        turnItems: [
          {
            ...baseItem,
            providerThreadId: undefined,
            type: "fork" as const,
            source: { type: "run" as const, threadId, runId },
            targetThreadId: ThreadId.make(`fork:${ContextTransferId.make("t1")}`),
          },
        ],
      }).tier,
      "irreversible_or_unknown",
    );
  });

  it("gates runtime fallback by failure class and retryability", () => {
    assert.isTrue(
      isFallbackableRuntimeFailure({
        class: "usage_limit",
        code: null,
        message: "Quota exhausted",
        retryable: false,
      }),
    );
    assert.isTrue(
      isFallbackableRuntimeFailure({
        class: "unknown",
        code: "429",
        message: "Too many requests",
        retryable: null,
      }),
    );
    assert.isTrue(
      isFallbackableRuntimeFailure({
        class: "transport_error",
        code: null,
        message: "Connection reset",
        retryable: true,
      }),
    );
    assert.isTrue(
      isFallbackableRuntimeFailure({
        class: "provider_error",
        code: "503",
        message: "Overloaded",
        retryable: true,
      }),
    );
    assert.isFalse(
      isFallbackableRuntimeFailure({
        class: "provider_error",
        code: "400",
        message: "Invalid request",
        retryable: false,
      }),
    );
    assert.isFalse(
      isFallbackableRuntimeFailure({
        class: "validation_error",
        code: null,
        message: "Bad schema",
        retryable: false,
      }),
    );
    assert.isFalse(
      isFallbackableRuntimeFailure({
        class: "permission_error",
        code: null,
        message: "Denied",
        retryable: false,
      }),
    );
    assert.isUndefined(latestRunErrorFailure(baseRun, []));
  });

  it("reports blockedAutoRuntimeFallback only when side effects block a retryable failure", () => {
    const autoRun: OrchestrationV2Run = {
      ...baseRun,
      autoRouting: {
        taskType: "code_edit",
        reason: "provider_priority",
      },
    };
    const errorItem: OrchestrationV2TurnItem = {
      ...baseItem,
      id: TurnItemId.make("item:err"),
      ordinal: 2,
      type: "error",
      failure: {
        class: "usage_limit",
        code: "429",
        message: "Rate limit hit",
        retryable: true,
      },
    };
    const commandItem: OrchestrationV2TurnItem = {
      ...baseItem,
      id: TurnItemId.make("item:cmd"),
      ordinal: 1,
      type: "command_execution",
      input: "git status",
      output: "clean",
    };

    assert.isNull(blockedAutoRuntimeFallback({ runs: [autoRun], turnItems: [errorItem] }));
    assert.deepEqual(
      blockedAutoRuntimeFallback({ runs: [autoRun], turnItems: [commandItem, errorItem] }),
      {
        runId,
        tier: "irreversible_or_unknown",
        reason: "Run executed a shell command.",
        failureMessage: "Rate limit hit",
      },
    );
    assert.isNull(
      blockedAutoRuntimeFallback({
        runs: [
          {
            ...autoRun,
            autoRouting: {
              taskType: "code_edit",
              reason: "runtime_fallback",
              previousRunId: RunId.make("run:prev"),
            },
          },
        ],
        turnItems: [commandItem, errorItem],
      }),
    );
    assert.isNull(
      blockedAutoRuntimeFallback({
        runs: [{ ...autoRun, status: "completed" }],
        turnItems: [commandItem, errorItem],
      }),
    );
    assert.deepEqual(
      blockedAutoRuntimeFallback({
        runs: [
          {
            ...autoRun,
            autoRouting: {
              taskType: "code_edit",
              mode: "multi-agent",
              strategy: "lead",
              reason: "lead_model",
            },
          },
        ],
        turnItems: [commandItem, errorItem],
      }),
      {
        runId,
        tier: "irreversible_or_unknown",
        reason: "Run executed a shell command.",
        failureMessage: "Rate limit hit",
      },
    );
    assert.isNull(
      blockedAutoRuntimeFallback({
        runs: [
          {
            ...autoRun,
            autoRouting: {
              taskType: "code_edit",
              mode: "multi-agent",
              reason: "provider_priority",
            },
          },
        ],
        turnItems: [commandItem, errorItem],
      }),
    );
  });
});
