import "~/index.css";
import {
  type AutoGraphSummary,
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { decodeMsg } from "gt-react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const testState = vi.hoisted(() => ({
  summary: null as AutoGraphSummary | null,
  autoGraphCalls: [] as unknown[],
}));

vi.mock("../../state/orchestration", () => ({
  orchestrationEnvironment: {
    v2: {
      autoGraph: (arg: unknown) => {
        testState.autoGraphCalls.push(arg);
        return arg as never;
      },
    },
  },
}));

vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (atomArg: unknown) =>
    ({
      data: atomArg ? testState.summary : null,
      isPending: false,
      error: null,
      successResult: null,
      failure: null,
      isSuccess: atomArg !== null,
      refresh: () => {},
    }) as never,
}));

import { render } from "../../../test/render";
import {
  AutoOrchestrationRunCard,
  autoSideEffectBlockedBannerItem,
} from "./AutoOrchestrationRunCard";

const now = DateTime.makeUnsafe("2026-11-28T00:00:00.000Z");
const environmentId = EnvironmentId.make("env:run-card");
const threadId = ThreadId.make("thread:run-card");
const childThreadId = ThreadId.make("thread:worker-1");
const codex = ProviderInstanceId.make("codex");
const claude = ProviderInstanceId.make("claudeAgent");

function makeRun(
  id: string,
  ordinal: number,
  overrides: Partial<OrchestrationV2Run> = {},
): OrchestrationV2Run {
  return {
    id: RunId.make(id),
    threadId,
    ordinal,
    providerInstanceId: codex,
    modelSelection: { instanceId: codex, model: "gpt-5.4" },
    providerThreadId: null,
    userMessageId: MessageId.make(`msg:${id}`),
    rootNodeId: NodeId.make(`node:${id}`),
    activeAttemptId: null,
    status: "completed",
    requestedAt: now,
    startedAt: now,
    completedAt: now,
    checkpointId: null,
    contextHandoffId: null,
    ...overrides,
  };
}

it("renders nothing when runs are manual and displays audit timeline on fallback retries", async () => {
  testState.autoGraphCalls = [];
  const manualRun = makeRun("run:manual", 1);
  const manualView = await render(
    <AutoOrchestrationRunCard
      environmentId={environmentId}
      threadId={threadId}
      runs={[manualRun]}
      turnItems={[]}
    />,
  );
  await expect.element(page.getByTestId("auto-orchestration-run-card")).not.toBeInTheDocument();
  expect(testState.autoGraphCalls).toEqual([]);
  await manualView.unmount();

  const firstAttempt = makeRun("run:1", 1, {
    status: "failed",
    autoRouting: { taskType: "code_edit", reason: "provider_priority" },
  });
  const secondAttempt = makeRun("run:2", 2, {
    providerInstanceId: claude,
    modelSelection: { instanceId: claude, model: "claude-opus-4-6" },
    autoRouting: {
      taskType: "code_edit",
      classification: "model",
      reason: "runtime_fallback",
      previousRunId: firstAttempt.id,
    },
  });
  const errorItem: OrchestrationV2TurnItem = {
    id: TurnItemId.make("item:err"),
    threadId,
    runId: firstAttempt.id,
    nodeId: firstAttempt.rootNodeId,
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
    type: "error",
    failure: { class: "transport_error", code: "503", message: "Upstream reset", retryable: true },
  };
  const switchToManual = vi.fn();

  await using _card = await render(
    <AutoOrchestrationRunCard
      environmentId={environmentId}
      threadId={threadId}
      runs={[firstAttempt, secondAttempt]}
      turnItems={[errorItem]}
      currentExecutionMode="auto"
      onSwitchToManual={switchToManual}
    />,
  );

  expect(testState.autoGraphCalls).toEqual([]);
  await expect.element(page.getByText("Attempts (2)")).toBeVisible();
  await expect.element(page.getByText("Upstream reset")).toBeVisible();
  await expect.element(page.getByText(/Router model/)).toBeVisible();
  await page.getByRole("button", { name: "Switch to Manual" }).click();
  expect(switchToManual).toHaveBeenCalledOnce();
});

it("streams Multi-Agent task graph summary, opens child thread and diff, and builds side-effect banner", async () => {
  testState.autoGraphCalls = [];
  const multiRun = makeRun("run:multi", 1, {
    status: "running",
    autoRouting: { taskType: "refactor", mode: "multi-agent", reason: "provider_priority" },
  });
  testState.summary = {
    runId: multiRun.id,
    threadId,
    revision: 2,
    startedAtMs: 1_000,
    phase: "completed",
    integrationBranch: "t3-auto/refactor-1",
    integrationCommit: "abcdef123456",
    tasks: [
      {
        id: "impl",
        title: "Refactor auth helper",
        kind: "implementation",
        dependsOn: [],
        ownedPaths: ["src/auth.ts"],
        status: "completed",
        threadId: childThreadId,
        selection: { instanceId: codex, model: "gpt-5.4" },
        result: "Updated helper cleanly.",
      },
      {
        id: "review",
        title: "Review auth changes",
        kind: "review",
        dependsOn: ["impl"],
        ownedPaths: [],
        status: "completed",
        sameProviderReview: true,
      },
    ],
  };

  const openChildThread = vi.fn();
  const openDiff = vi.fn();

  await using _card = await render(
    <AutoOrchestrationRunCard
      environmentId={environmentId}
      threadId={threadId}
      runs={[multiRun]}
      turnItems={[]}
      currentExecutionMode="multi-agent"
      onOpenChildThread={openChildThread}
      onOpenDiff={openDiff}
    />,
  );

  expect(testState.autoGraphCalls).toEqual([
    { environmentId, input: { threadId, runId: multiRun.id } },
  ]);
  await expect.element(page.getByText("Refactor auth helper")).toBeVisible();
  await expect.element(page.getByText(/t3-auto\/refactor-1/)).toBeVisible();
  await expect.element(page.getByText("Same provider review")).toBeVisible();

  await page.getByRole("button", { name: "Open thread" }).click();
  expect(openChildThread).toHaveBeenCalledWith(childThreadId);

  await page.getByRole("button", { name: "View diff" }).click();
  expect(openDiff).toHaveBeenCalledOnce();

  const onSwitch = vi.fn();
  const onDismiss = vi.fn();
  const banner = autoSideEffectBlockedBannerItem(
    {
      blocked: {
        runId: multiRun.id,
        tier: "irreversible_or_unknown",
        reason: "Run executed a shell command.",
        failureMessage: "Rate limit hit",
      },
      canSwitchToManual: true,
      onSwitchToManual: onSwitch,
      onDismiss,
    },
    decodeMsg,
  );
  expect(banner.variant).toBe("warning");
  expect(banner.id).toContain(multiRun.id);
});

it("renders Lead Multi-Agent routing notice without legacy task graph toggle or query", async () => {
  testState.autoGraphCalls = [];
  const leadRun = makeRun("run:lead-multi", 1, {
    modelSelection: {
      instanceId: ProviderInstanceId.make("antigravity"),
      model: "gemini-pro-orchestrator-neon",
    },
    autoRouting: {
      taskType: "code_edit",
      mode: "multi-agent",
      strategy: "lead",
      reason: "lead_model",
    },
  });
  const onSwitchToManual = vi.fn();

  await using _card = await render(
    <AutoOrchestrationRunCard
      environmentId={environmentId}
      threadId={threadId}
      runs={[leadRun]}
      turnItems={[]}
      currentExecutionMode="multi-agent"
      onSwitchToManual={onSwitchToManual}
    />,
  );

  expect(testState.autoGraphCalls).toEqual([]);
  await expect.element(page.getByText("Multi-Agent")).toBeVisible();
  await expect.element(page.getByText(/Selected as Multi-Agent lead model/)).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Task graph" })).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Switch to Manual" }).click();
  expect(onSwitchToManual).toHaveBeenCalledOnce();
});
