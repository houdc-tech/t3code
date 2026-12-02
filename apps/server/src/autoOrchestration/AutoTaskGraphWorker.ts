import {
  AUTO_MULTI_AGENT_MAX_PROMPT_CHARS,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  CommandId,
  type AutoGraphSnapshot,
  type AutoOrchestrationTaskType,
  type AutoTaskSpec,
  type OrchestrationV2Run,
  type ProjectId,
  type RunId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { forkParked } from "../serverActivation.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as AutoOrchestrationStore from "./AutoOrchestrationStore.ts";
import * as AutoRouter from "./AutoRouter.ts";
import { AutoManagedTaskForCommand } from "./routingDecision.ts";
import { nextTaskBatch, planAutoTasks, planReviewRepair } from "./taskPlan.ts";
import * as WorktreeIntegration from "./WorktreeIntegration.ts";

const WorkerResult = Schema.Struct({
  passed: Schema.Boolean,
  summary: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2_000)),
  checksRun: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))).check(
      Schema.isMaxLength(20),
    ),
  ),
});
const decodeWorkerResult = Schema.decodeUnknownOption(WorkerResult);
const workerResultSchema = {
  type: "object",
  additionalProperties: false,
  required: ["passed", "summary"],
  properties: {
    passed: { type: "boolean" },
    summary: { type: "string", minLength: 1, maxLength: 2000 },
    checksRun: {
      type: "array",
      maxItems: 20,
      items: { type: "string", minLength: 1, maxLength: 200 },
    },
  },
} as const;
const taskTypes: Readonly<Record<AutoTaskSpec["kind"], AutoOrchestrationTaskType>> = {
  analysis: "qa",
  implementation: "code_edit",
  review: "review",
  test: "test",
};
const taskCommandId = (runId: RunId, taskId: string) =>
  CommandId.make(`command:auto-graph:${runId}:${taskId}`);

class GraphStopped extends Schema.TaggedError<GraphStopped>()("GraphStopped", {
  phase: Schema.Literals(["failed", "blocked", "cancelled"]),
  detail: Schema.String,
}) {}

const active = (run: OrchestrationV2Run | undefined): run is OrchestrationV2Run =>
  run?.status === "starting" &&
  run.autoRouting?.mode === "multi-agent" &&
  run.autoRouting.strategy !== "lead";

const withoutPendingPublish = (
  snapshot: AutoGraphSnapshot,
): Omit<AutoGraphSnapshot, "pendingPublish"> => {
  const { pendingPublish: _omitted, ...rest } = snapshot;
  return rest;
};

const make = Effect.gen(function* () {
  const store = yield* AutoOrchestrationStore.AutoOrchestrationStore;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const projects = yield* ProjectService.ProjectService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const router = yield* AutoRouter.AutoRouter;
  const textGeneration = yield* Effect.serviceOption(TextGeneration.TextGeneration);
  const textGenerators = yield* Effect.serviceOption(TextGenerators.TextGenerators);
  const git = yield* GitVcsDriver.GitVcsDriver;
  const merger = yield* WorktreeIntegration.WorktreeIntegration;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const digest = yield* Digest.Digest;
  const jobs = yield* FiberMap.make<RunId, void>();

  const isTerminalRunStatus = (status: OrchestrationV2Run["status"]) =>
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted";

  const integrationInfoFor = (runId: RunId) =>
    digest.digest(Digest.sha256, new TextEncoder().encode(runId)).pipe(
      Effect.map((hash) => {
        const runHash = Hex.encode(hash).slice(0, 24);
        return {
          branch: `t3-auto/${runHash}`,
          refName: `refs/t3/auto-graph/${runHash}/integration`,
        };
      }),
    );

  const clearRef = (repository: string | undefined, refName: string) =>
    repository === undefined
      ? Effect.void
      : merger.clearIntegrationRef({ repository, refName }).pipe(Effect.ignore);

  const finish = Effect.fn("AutoTaskGraphWorker.finish")(function* (graph: AutoGraphSnapshot) {
    const status =
      graph.phase === "completed"
        ? "completed"
        : graph.phase === "cancelled"
          ? "cancelled"
          : "failed";
    const summary = [
      graph.detail ?? `Multi-Agent work ${graph.phase}.`,
      ...(graph.integrationBranch === undefined
        ? []
        : [`Integration branch: ${graph.integrationBranch}`]),
      ...graph.tasks.map(
        (task) =>
          `${task.id}: ${task.status}${task.result === undefined ? "" : `. ${task.result}`}`,
      ),
    ]
      .join("\n")
      .slice(0, 8_000);
    yield* orchestrator.dispatch({
      type: "auto-graph.report",
      commandId: CommandId.make(`command:auto-graph-finish:${graph.runId}`),
      threadId: graph.threadId,
      runId: graph.runId,
      status,
      summary,
    });
  });

  const stopWorkers = Effect.fn("AutoTaskGraphWorker.stopWorkers")(function* (
    projectId: ProjectId,
    initialGraph: AutoGraphSnapshot,
  ) {
    let current = initialGraph;
    const hasActiveTasks = current.tasks.some(
      (task) => task.status === "running" || task.status === "cancelling",
    );
    if (!hasActiveTasks) {
      return { snapshot: current, warning: undefined as string | undefined };
    }
    const savedCancelling: AutoGraphSnapshot = {
      ...current,
      phase: "cancelling",
      tasks: current.tasks.map((task) =>
        task.status === "running" ? { ...task, status: "cancelling" as const } : task,
      ),
      revision: current.revision + 1,
    };
    if (yield* store.saveGraph(savedCancelling).pipe(Effect.orElseSucceed(() => false))) {
      current = savedCancelling;
    } else {
      const reloaded = yield* store
        .loadGraph(current.runId)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (reloaded !== undefined) {
        current = reloaded;
      }
    }

    const resolved = yield* Effect.forEach(
      current.tasks.filter((task) => task.status === "running" || task.status === "cancelling"),
      (task) =>
        Effect.gen(function* () {
          const threadId = task.threadId;
          if (threadId === undefined) {
            return {
              taskId: task.id,
              status: "cancelled" as const,
              runId: task.runId,
              warning: undefined as string | undefined,
            };
          }
          let targetRunId = task.runId;
          if (targetRunId === undefined) {
            const shellResult = yield* threads.getThreadShell(threadId).pipe(Effect.result);
            if (shellResult._tag === "Failure") {
              return {
                taskId: task.id,
                status: "cancelling" as const,
                runId: undefined,
                warning: `Task ${task.id} stop could not read child thread: ${shellResult.failure.message}`,
              };
            }
            if (shellResult.success === null) {
              return {
                taskId: task.id,
                status: "cancelled" as const,
                runId: undefined,
                warning: undefined as string | undefined,
              };
            }
            const childRecords = yield* threads
              .getThreadRecords(threadId, ["runs"])
              .pipe(Effect.result);
            if (childRecords._tag === "Failure") {
              return {
                taskId: task.id,
                status: "cancelling" as const,
                runId: undefined,
                warning: `Task ${task.id} stop could not read child runs: ${childRecords.failure.message}`,
              };
            }
            targetRunId = childRecords.success.runs.findLast(
              (candidate) => candidate.autoManagedTask === true,
            )?.id;
            if (targetRunId === undefined) {
              return {
                taskId: task.id,
                status: "cancelled" as const,
                runId: undefined,
                warning: undefined as string | undefined,
              };
            }
          }

          const interruptResult = yield* threads
            .interruptThread({
              projectId,
              threadId,
              runId: targetRunId,
              commandId: CommandId.make(`command:auto-task-stop:${current.runId}:${task.id}`),
              reason: "Auto Orchestration stopped",
            })
            .pipe(Effect.result);
          const waitResult = yield* threads
            .waitForThread({
              projectId,
              threadId,
              runId: targetRunId,
              timeoutMs: 5_000,
            })
            .pipe(Effect.result);

          const confirmedTerminal =
            waitResult._tag === "Success" &&
            !waitResult.success.timedOut &&
            waitResult.success.run !== undefined &&
            waitResult.success.run !== null &&
            isTerminalRunStatus(waitResult.success.run.status);
          if (confirmedTerminal) {
            return {
              taskId: task.id,
              status: "cancelled" as const,
              runId: targetRunId,
              warning: undefined as string | undefined,
            };
          }
          const reason =
            waitResult._tag === "Failure"
              ? waitResult.failure.message
              : waitResult.success.timedOut
                ? "timed out waiting 5s for child run to settle"
                : interruptResult._tag === "Failure"
                  ? interruptResult.failure.message
                  : `child run remained ${waitResult.success.run?.status ?? "unknown"}`;
          return {
            taskId: task.id,
            status: "cancelling" as const,
            runId: targetRunId,
            warning: `Task ${task.id} (${reason})`,
          };
        }),
      { concurrency: 4 },
    );

    const byId = new Map(resolved.map((entry) => [entry.taskId, entry]));
    const nextTasks = current.tasks.map((task) => {
      const outcome = byId.get(task.id);
      if (outcome === undefined) return task;
      return {
        ...task,
        status: outcome.status,
        ...(outcome.runId === undefined ? {} : { runId: outcome.runId }),
      };
    });
    const warnings = resolved
      .map((entry) => entry.warning)
      .filter((entry): entry is string => entry !== undefined);
    const warning =
      warnings.length === 0
        ? undefined
        : `Some worker tasks did not confirm termination: ${warnings.join("; ")}.`;
    const finalSnapshot: AutoGraphSnapshot = {
      ...current,
      tasks: nextTasks,
      revision: current.revision + 1,
    };
    const savedFinal = yield* store
      .saveGraph(finalSnapshot)
      .pipe(Effect.orElseSucceed(() => false));
    return {
      snapshot: savedFinal ? finalSnapshot : { ...current, tasks: nextTasks },
      warning,
    };
  });

  const execute = Effect.fn("AutoTaskGraphWorker.execute")(function* (root: OrchestrationV2Run) {
    const records = yield* threads.getThreadRecords(root.threadId, ["runs", "messages"], {
      runIds: [root.id],
      messageIds: [root.userMessageId],
    });
    const run = records.runs.find((run) => run.id === root.id);
    if (!active(run) || run.rootNodeId === null) return;
    const rootNode = run.rootNodeId;
    const thread = records.thread;
    const request = records.messages.find((message) => message.id === run.userMessageId);
    const project = yield* projects.getById(thread.projectId);
    const projectRoot = Option.getOrNull(project)?.workspaceRoot;
    const integration = yield* integrationInfoFor(run.id);
    const current = yield* settings.getSettings;
    const effective = resolveProjectSettings(current, thread.projectId, Option.getOrNull(project))
      .settings.autoOrchestration;
    const storedGraph = yield* store.loadGraph(run.id);
    let graph: AutoGraphSnapshot = storedGraph ?? {
      runId: run.id,
      threadId: run.threadId,
      startedAtMs: yield* Clock.currentTimeMillis,
      revision: 0,
      phase: "planning",
      tasks: [],
    };
    const initial = graph;
    if (!store.durable)
      return yield* finish({
        ...graph,
        phase: "failed",
        detail: "Multi-Agent needs durable local storage.",
      });
    if (storedGraph === undefined && !(yield* store.saveGraph(graph)))
      return yield* finish({
        ...graph,
        phase: "failed",
        detail: "The graph could not initialize its durable state.",
      });

    const saveLock = yield* Semaphore.make(1);
    const patchTask = (
      current: AutoGraphSnapshot,
      taskId: string,
      patch: Partial<AutoGraphSnapshot["tasks"][number]>,
    ) => current.tasks.map((step) => (step.id === taskId ? { ...step, ...patch } : step));
    const save = Effect.fn("AutoTaskGraphWorker.save")(function* (
      patch:
        | Partial<AutoGraphSnapshot>
        | ((current: AutoGraphSnapshot) => Partial<AutoGraphSnapshot>),
      options?: { readonly clearPendingPublish?: boolean },
    ) {
      return yield* saveLock.withPermits(1)(
        Effect.gen(function* () {
          const nextPatch = typeof patch === "function" ? patch(graph) : patch;
          const base = options?.clearPendingPublish === true ? withoutPendingPublish(graph) : graph;
          const updated: AutoGraphSnapshot = {
            ...base,
            ...nextPatch,
            revision: graph.revision + 1,
          };
          if (!(yield* store.saveGraph(updated)))
            return yield* new GraphStopped({
              phase: "failed",
              detail: "The graph changed while it was running.",
            });
          graph = updated;
          return updated;
        }),
      );
    });
    const pinRef = (repository: string, commit: string) =>
      merger.pinIntegrationRef({ repository, refName: integration.refName, commit }).pipe(
        Effect.mapError(
          (failure) =>
            new GraphStopped({
              phase: "failed",
              detail: failure.message,
            }),
        ),
      );
    const performPublish = Effect.fn("AutoTaskGraphWorker.performPublish")(function* (
      repository: string,
      target: { readonly branch: string; readonly commit: string },
    ) {
      if (
        graph.phase !== "publishing" ||
        graph.pendingPublish?.branch !== target.branch ||
        graph.pendingPublish?.commit !== target.commit
      ) {
        yield* save({
          phase: "publishing",
          pendingPublish: target,
        });
      }
      yield* merger.publish({
        repository,
        branch: target.branch,
        commit: target.commit,
      });
      yield* save(
        {
          phase: "completed",
          integrationBranch: target.branch,
        },
        { clearPendingPublish: true },
      );
      yield* clearRef(repository, integration.refName);
    });

    if (
      graph.phase === "completed" ||
      graph.phase === "failed" ||
      graph.phase === "blocked" ||
      graph.phase === "cancelled"
    ) {
      yield* clearRef(projectRoot, integration.refName);
      return yield* finish(graph);
    }

    if (graph.phase === "cancelling") {
      const stopped = yield* stopWorkers(thread.projectId, graph);
      graph = stopped.snapshot;
      const detail = [graph.detail ?? "Multi-Agent work was stopped.", stopped.warning]
        .filter((entry): entry is string => entry !== undefined)
        .join(" ");
      yield* save(
        (current) => ({
          phase: "cancelled",
          detail,
          tasks: current.tasks.map((step) =>
            step.status === "pending" ? { ...step, status: "cancelled" } : step,
          ),
        }),
        { clearPendingPublish: true },
      ).pipe(Effect.ignore);
      yield* clearRef(projectRoot, integration.refName);
      return yield* finish(graph);
    }

    if (
      (graph.phase === "publishing" && graph.pendingPublish !== undefined) ||
      run.autoPublishReserved !== undefined
    ) {
      const targetPublish = run.autoPublishReserved ?? graph.pendingPublish;
      if (projectRoot === undefined || targetPublish === undefined) {
        yield* save(
          {
            phase: "failed",
            detail: "The project or task is no longer available.",
          },
          { clearPendingPublish: true },
        ).pipe(Effect.ignore);
        yield* clearRef(projectRoot, integration.refName);
        return yield* finish(graph);
      }
      const publishResult = yield* performPublish(projectRoot, targetPublish).pipe(Effect.result);
      if (publishResult._tag === "Failure") {
        const detail =
          publishResult.failure._tag === "GraphStopped"
            ? publishResult.failure.detail
            : publishResult.failure.message;
        yield* save(
          {
            phase: "failed",
            detail,
          },
          { clearPendingPublish: true },
        ).pipe(Effect.ignore);
        yield* clearRef(projectRoot, integration.refName);
      }
      return yield* finish(graph);
    }

    if (graph.phase === "publishing") {
      yield* save(
        {
          phase: "failed",
          detail: "The orchestration publish state was incomplete.",
        },
        { clearPendingPublish: true },
      ).pipe(Effect.ignore);
      yield* clearRef(projectRoot, integration.refName);
      return yield* finish(graph);
    }

    const deadline = initial.startedAtMs + effective.delegation.maxWallClockSeconds * 1_000;

    const work = Effect.gen(function* () {
      if (
        !effective.enabled ||
        Option.isNone(project) ||
        request === undefined ||
        thread.archivedAt !== null ||
        thread.deletedAt !== null
      ) {
        return yield* new GraphStopped({
          phase: "failed",
          detail: "The project or task is no longer available.",
        });
      }
      const projectRoot = project.value.workspaceRoot;
      if (
        (project.value.trackedFolders?.length ?? 0) > 0 ||
        request.text.length > AUTO_MULTI_AGENT_MAX_PROMPT_CHARS
      ) {
        return yield* new GraphStopped({
          phase: "failed",
          detail:
            "Multi-Agent needs a single-repository project and a prompt within its length limit.",
        });
      }
      if (graph.plan === undefined || graph.integrationCommit === undefined) {
        const base = yield* git
          .resolveCommit({
            cwd: thread.worktreePath ?? projectRoot,
            revision: "HEAD",
          })
          .pipe(
            Effect.mapError(
              () =>
                new GraphStopped({
                  phase: "failed",
                  detail:
                    "Multi-Agent needs a Git repository with an initial commit for isolated worker checkouts.",
                }),
            ),
          );
        let planEffect = planAutoTasks({
          text: request.text,
          taskType: run.autoRouting?.taskType ?? "qa",
          settings: effective,
          cwd: thread.worktreePath ?? projectRoot,
          projectId: thread.projectId,
        });
        if (Option.isSome(textGeneration)) {
          planEffect = planEffect.pipe(
            Effect.provideService(TextGeneration.TextGeneration, textGeneration.value),
          );
        }
        if (Option.isSome(textGenerators)) {
          planEffect = planEffect.pipe(
            Effect.provideService(TextGenerators.TextGenerators, textGenerators.value),
          );
        }
        const plan = yield* planEffect;
        if (plan === undefined)
          return yield* new GraphStopped({
            phase: "failed",
            detail: "No plan fits the task and review budget.",
          });
        yield* pinRef(projectRoot, base.commitSha);
        yield* save({
          phase: "running",
          plan,
          integrationCommit: base.commitSha,
          tasks: plan.tasks.map((task) => ({ id: task.id, status: "pending" })),
        });
      } else {
        yield* pinRef(projectRoot, graph.integrationCommit);
      }
      let plan = graph.plan!;
      yield* orchestrator.dispatch({
        type: "auto-graph.report",
        commandId: CommandId.make(`command:auto-graph-plan:${run.id}`),
        threadId: run.threadId,
        runId: run.id,
        summary: plan.tasks
          .map(
            (spec) =>
              `${spec.id}: ${spec.title}${spec.dependsOn.length === 0 ? "" : ` (after ${spec.dependsOn.join(", ")})`}`,
          )
          .join("\n")
          .slice(0, 8_000),
      });

      while (graph.tasks.some((task) => task.status !== "completed")) {
        const time = yield* Clock.currentTimeMillis;
        if (time >= deadline)
          return yield* new GraphStopped({
            phase: "cancelled",
            detail: "The orchestration time budget was reached.",
          });
        const running = new Set(
          graph.tasks.filter((step) => step.status === "running").map((step) => step.id),
        );
        const batch =
          running.size > 0
            ? plan.tasks.filter((spec) => running.has(spec.id))
            : nextTaskBatch({
                plan,
                running,
                completed: new Set(
                  graph.tasks.filter((step) => step.status === "completed").map((step) => step.id),
                ),
                concurrency: effective.delegation.maxConcurrentTasks,
              });
        if (batch.length === 0)
          return yield* new GraphStopped({ phase: "failed", detail: "No task is ready to run." });
        const integrationCommit = graph.integrationCommit!;
        for (const spec of batch) {
          const existing = graph.tasks.find((task) => task.id === spec.id)!;
          if (existing.status === "running") continue;
          const writerProviders =
            spec.kind === "review"
              ? [
                  ...new Set(
                    graph.tasks.flatMap((task) =>
                      task.status === "completed" &&
                      task.selection !== undefined &&
                      plan.tasks.some(
                        (entry) => entry.id === task.id && entry.kind === "implementation",
                      )
                        ? [task.selection.instanceId]
                        : [],
                    ),
                  ),
                ]
              : [];
          const selected = yield* router.select({
            projectId: thread.projectId,
            preference: "auto",
            text: spec.task,
            baseline: run.modelSelection,
            runtimeMode: thread.runtimeMode,
            cwd: thread.worktreePath ?? projectRoot,
            workerTaskType: taskTypes[spec.kind],
            ...(effective.allowCrossProviderDelegation
              ? {}
              : { onlyProvider: run.providerInstanceId }),
            ...(writerProviders.length === 0 ? {} : { avoidProviders: writerProviders }),
          });
          if (selected === undefined)
            return yield* new GraphStopped({
              phase: "failed",
              detail: "No eligible worker was selected.",
            });
          yield* save((current) => ({
            tasks: patchTask(current, spec.id, {
              status: "running",
              startedAtMs: time,
              assignedBase: integrationCommit,
              selection: selected.modelSelection,
              threadId: ids.derive.delegatedTaskThread({
                commandId: taskCommandId(run.id, spec.id),
              }),
            }),
          }));
        }

        const results = yield* Effect.forEach(
          batch,
          (spec) =>
            Effect.gen(function* () {
              const step = graph.tasks.find((step) => step.id === spec.id)!;
              if (
                step.threadId === undefined ||
                step.selection === undefined ||
                step.assignedBase === undefined ||
                step.startedAtMs === undefined
              ) {
                return yield* new GraphStopped({
                  phase: "failed",
                  detail: "The stored task is missing its launch state.",
                });
              }
              const commandId = taskCommandId(run.id, spec.id);
              const brief = [
                spec.task,
                spec.kind === "implementation"
                  ? "Work only in your assigned checkout. Commit your changes locally; do not push, deploy, or edit another checkout."
                  : "Do not edit this checkout. Investigate or verify only, and report what you checked.",
                ...(spec.ownedPaths.length === 0
                  ? []
                  : [`Assigned paths: ${spec.ownedPaths.join(", ")}`]),
                "Submit the structured result with `t3_submit_output`. Include any verification commands run in `checksRun` when applicable. Set passed to false if the task is incomplete or required verification fails.",
                `Original user request:\n${request.text}`,
                ...spec.dependsOn.map(
                  (id) =>
                    `Dependency ${id}: ${graph.tasks.find((task) => task.id === id)?.result ?? "No result"}`,
                ),
              ].join("\n\n");
              if (brief.length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
                return yield* new GraphStopped({
                  phase: "failed",
                  detail: `Task ${spec.id} exceeds the worker's input budget.`,
                });
              }
              const launch = yield* threads
                .dispatch({
                  type: "delegated_task.request",
                  commandId,
                  createdBy: "system",
                  creationSource: "server",
                  parentThreadId: thread.id,
                  parentRunId: run.id,
                  parentNodeId: rootNode,
                  task: brief,
                  title: spec.title,
                  modelSelection: step.selection,
                  runtimeMode: thread.runtimeMode,
                  interactionMode: thread.interactionMode,
                  workspaceStrategy: {
                    type: "worktree",
                    baseRef: step.assignedBase,
                    startFromOrigin: false,
                  },
                })
                .pipe(
                  Effect.provideService(AutoManagedTaskForCommand, {
                    commandId,
                    outputSchema: workerResultSchema,
                  }),
                );
              const started = launch.storedEvents.find(
                ({ event }) => event.type === "run.created" && event.threadId === step.threadId,
              )?.event;
              let childRun = started?.type === "run.created" ? started.payload : undefined;
              if (childRun === undefined) {
                const childRecords = yield* threads.getThreadRecords(step.threadId, ["runs"]);
                childRun =
                  (step.runId === undefined
                    ? undefined
                    : childRecords.runs.find((candidate) => candidate.id === step.runId)) ??
                  childRecords.runs.findLast((candidate) => candidate.autoManagedTask === true);
              }
              if (childRun === undefined)
                return yield* new GraphStopped({
                  phase: "failed",
                  detail: `Task ${spec.id} did not get its own run.`,
                });
              if (step.runId !== childRun.id) {
                yield* save((current) => ({
                  tasks: patchTask(current, spec.id, { runId: childRun.id }),
                }));
              }
              if (childRun.status === "preparing") {
                yield* launches.prepareRun({
                  commandId,
                  threadId: step.threadId,
                  runId: childRun.id,
                });
              }
              const timeoutMs =
                Math.min(
                  deadline,
                  step.startedAtMs + effective.delegation.taskTimeoutSeconds * 1_000,
                ) - (yield* Clock.currentTimeMillis);
              if (timeoutMs <= 0)
                return yield* new GraphStopped({
                  phase: "cancelled",
                  detail: `Task ${spec.id} exceeded its time budget.`,
                });
              const result = yield* threads.waitForThread({
                projectId: thread.projectId,
                threadId: step.threadId,
                runId: childRun.id,
                timeoutMs,
                untilDelegatedWorkSettled: true,
              });
              if (result.timedOut)
                return yield* new GraphStopped({
                  phase: "cancelled",
                  detail: `Task ${spec.id} exceeded its time budget.`,
                });
              const decodedOutput =
                result.run?.status === "completed"
                  ? decodeWorkerResult(result.run.output?.value)
                  : Option.none();
              const rawOutput = Option.getOrUndefined(decodedOutput);
              const output =
                rawOutput !== undefined && rawOutput.summary.trim().length > 0
                  ? rawOutput
                  : undefined;
              const child = yield* threads.getThreadShell(step.threadId);
              return {
                spec,
                runId: childRun.id,
                selection: step.selection,
                output,
                worktree: child?.latestRunId === childRun.id ? child.worktreePath : null,
                assignedBase: step.assignedBase,
              };
            }),
          { concurrency: "unbounded" },
        );

        for (const result of results) {
          const { spec, output, worktree, assignedBase } = result;
          const writerProviders =
            spec.kind === "review"
              ? new Set(
                  graph.tasks.flatMap((task) =>
                    task.status === "completed" &&
                    task.selection !== undefined &&
                    plan.tasks.some(
                      (entry) => entry.id === task.id && entry.kind === "implementation",
                    )
                      ? [task.selection.instanceId]
                      : [],
                  ),
                )
              : undefined;
          const sameProviderNote =
            spec.kind === "review" &&
            writerProviders !== undefined &&
            writerProviders.has(result.selection.instanceId)
              ? " (same provider as writer; no independent provider available)"
              : "";
          const formatSummary = (summary: string) =>
            sameProviderNote.length === 0
              ? summary.slice(0, 2_000)
              : `${summary.slice(0, 2_000 - sameProviderNote.length)}${sameProviderNote}`;
          if (
            output?.passed === false &&
            worktree !== null &&
            (spec.kind === "review" || spec.kind === "test")
          ) {
            const repair = planReviewRepair({
              plan,
              review: spec,
              findings: output.summary,
              settings: effective,
            });
            if (repair !== undefined) {
              yield* merger
                .integrate({
                  worktree,
                  assignedBase,
                  target: graph.integrationCommit!,
                  ownedPaths: [],
                  readOnly: true,
                })
                .pipe(
                  Effect.mapError(
                    (failure) => new GraphStopped({ phase: "blocked", detail: failure.message }),
                  ),
                );
              const added = repair.tasks.filter(
                (task) => !plan.tasks.some((old) => old.id === task.id),
              );
              const updatedPlan = repair;
              yield* save((current) => ({
                plan: updatedPlan,
                tasks: [
                  ...patchTask(current, spec.id, {
                    status: "completed",
                    runId: result.runId,
                    result: formatSummary(
                      `${spec.kind === "test" ? "Tests" : "Review"} found blockers: ${output.summary}`,
                    ),
                  }),
                  ...added.map((task) => ({ id: task.id, status: "pending" as const })),
                ],
              }));
              plan = updatedPlan;
              continue;
            }
          }
          if (output?.passed !== true || worktree === null) {
            yield* save((current) => ({
              tasks: patchTask(current, spec.id, {
                status: "failed",
                runId: result.runId,
                ...(output === undefined ? {} : { result: formatSummary(output.summary) }),
              }),
            }));
            return yield* new GraphStopped({
              phase: "failed",
              detail: `Task ${spec.id} did not pass verification.`,
            });
          }
          const commit = yield* merger
            .integrate({
              worktree,
              assignedBase,
              target: graph.integrationCommit!,
              ownedPaths: spec.ownedPaths,
              readOnly: spec.kind !== "implementation",
            })
            .pipe(
              Effect.mapError(
                (failure) => new GraphStopped({ phase: "blocked", detail: failure.message }),
              ),
            );
          yield* pinRef(projectRoot, commit);
          yield* save((current) => ({
            integrationCommit: commit,
            tasks: patchTask(current, spec.id, {
              status: "completed",
              runId: result.runId,
              result: formatSummary(output.summary),
            }),
          }));
        }
      }
      return {
        needsPublish:
          plan.tasks.some((spec) => spec.kind === "implementation") &&
          graph.integrationCommit !== undefined,
      };
    });

    const stop = Effect.gen(function* () {
      const time = yield* Clock.currentTimeMillis;
      if (deadline > time)
        yield* threads.waitForThread({
          projectId: thread.projectId,
          threadId: run.threadId,
          runId: run.id,
          timeoutMs: deadline - time,
        });
      return yield* new GraphStopped({
        phase: "cancelled",
        detail: "The root turn stopped or its time budget expired.",
      });
    });
    const result = yield* Effect.result(Effect.raceFirst(work, stop));
    if (result._tag === "Failure") {
      const failure = result.failure;
      const stopped = yield* stopWorkers(thread.projectId, graph);
      graph = stopped.snapshot;
      const baseDetail =
        failure._tag === "GraphStopped"
          ? failure.detail
          : failure._tag === "AutoRoutingError"
            ? failure.message
            : "The graph could not complete. Worker checkouts were kept for inspection.";
      const detail =
        stopped.warning === undefined ? baseDetail : `${baseDetail} ${stopped.warning}`;
      yield* save(
        (current) => ({
          phase: failure._tag === "GraphStopped" ? failure.phase : "failed",
          detail,
          tasks: current.tasks.map((step) =>
            step.status === "pending" ? { ...step, status: "cancelled" } : step,
          ),
        }),
        { clearPendingPublish: true },
      ).pipe(Effect.ignore);
      yield* clearRef(projectRoot, integration.refName);
      return yield* finish(graph);
    }

    if (
      !result.success.needsPublish ||
      graph.integrationCommit === undefined ||
      projectRoot === undefined
    ) {
      yield* save({ phase: "completed" }).pipe(Effect.ignore);
      yield* clearRef(projectRoot, integration.refName);
      return yield* finish(graph);
    }

    const publishTarget = {
      branch: integration.branch,
      commit: graph.integrationCommit,
    };
    yield* orchestrator.dispatch({
      type: "auto-graph.report",
      commandId: CommandId.make(`command:auto-graph-reserve:${run.id}`),
      threadId: graph.threadId,
      runId: graph.runId,
      reservePublish: publishTarget,
      summary: "",
    });
    const reservedRun = yield* projections.getRun(run.threadId, run.id);
    if (reservedRun?.autoPublishReserved === undefined || reservedRun.status !== "starting") {
      yield* save(
        {
          phase: "cancelled",
          detail: "The root turn stopped before publishing changes.",
        },
        { clearPendingPublish: true },
      ).pipe(Effect.ignore);
      yield* clearRef(projectRoot, integration.refName);
      return yield* finish(graph);
    }

    const publishResult = yield* performPublish(projectRoot, reservedRun.autoPublishReserved).pipe(
      Effect.result,
    );
    if (publishResult._tag === "Failure") {
      const detail =
        publishResult.failure._tag === "GraphStopped"
          ? publishResult.failure.detail
          : publishResult.failure.message;
      yield* save(
        {
          phase: "failed",
          detail,
        },
        { clearPendingPublish: true },
      ).pipe(Effect.ignore);
      yield* clearRef(projectRoot, integration.refName);
    }
    yield* finish(graph);
  });

  const reconcileSettledGraph = Effect.fn("AutoTaskGraphWorker.reconcileSettledGraph")(function* (
    snapshot: AutoGraphSnapshot,
  ) {
    const records = yield* projections
      .getThreadRecords(snapshot.threadId, ["runs"], { runIds: [snapshot.runId] })
      .pipe(
        Effect.map((result) => ({
          thread: result.thread,
          rootRun: result.runs.find((item) => item.id === snapshot.runId),
        })),
        Effect.orElseSucceed(() => undefined),
      );
    const info = yield* integrationInfoFor(snapshot.runId);
    const project =
      records === undefined
        ? Option.none()
        : yield* projects.getById(records.thread.projectId).pipe(Effect.orElseSucceed(Option.none));
    const repository = Option.getOrNull(project)?.workspaceRoot;
    const rootRun = records?.rootRun;

    if (
      rootRun?.status === "completed" &&
      rootRun.autoPublishReserved !== undefined &&
      snapshot.phase === "publishing" &&
      snapshot.pendingPublish !== undefined &&
      repository !== undefined
    ) {
      const publishResult = yield* merger
        .publish({
          repository,
          branch: rootRun.autoPublishReserved.branch,
          commit: rootRun.autoPublishReserved.commit,
        })
        .pipe(Effect.result);
      yield* clearRef(repository, info.refName);
      const updated: AutoGraphSnapshot =
        publishResult._tag === "Success"
          ? {
              ...withoutPendingPublish(snapshot),
              phase: "completed",
              integrationBranch: rootRun.autoPublishReserved.branch,
              revision: snapshot.revision + 1,
            }
          : {
              ...withoutPendingPublish(snapshot),
              phase: "failed",
              detail: publishResult.failure.message,
              revision: snapshot.revision + 1,
            };
      yield* store.saveGraph(updated);
      return;
    }

    let current = snapshot;
    let stopWarning: string | undefined;
    if (records !== undefined) {
      const stopped = yield* stopWorkers(records.thread.projectId, current);
      current = stopped.snapshot;
      stopWarning = stopped.warning;
    }
    yield* clearRef(repository, info.refName);

    const phase: AutoGraphSnapshot["phase"] =
      rootRun?.status === "completed"
        ? "completed"
        : rootRun?.status === "cancelled" ||
            rootRun?.status === "interrupted" ||
            (records !== undefined &&
              (records.thread.archivedAt !== null || records.thread.deletedAt !== null))
          ? "cancelled"
          : "failed";
    const baseDetail =
      current.detail ??
      (phase === "completed"
        ? "Multi-Agent work completed."
        : phase === "cancelled"
          ? "Multi-Agent work stopped before settling its graph state."
          : "The root run ended before this graph finished.");
    const detail = stopWarning === undefined ? baseDetail : `${baseDetail} ${stopWarning}`;
    const nextTasks =
      phase === "completed"
        ? current.tasks
        : current.tasks.map((task) =>
            task.status === "pending" ? { ...task, status: "cancelled" as const } : task,
          );
    const finalSnapshot: AutoGraphSnapshot = {
      ...withoutPendingPublish(current),
      phase,
      detail,
      tasks: nextTasks,
      revision: current.revision + 1,
    };
    yield* store.saveGraph(finalSnapshot);
  });

  const schedule = (run: OrchestrationV2Run) =>
    FiberMap.run(jobs, run.id, { onlyIfMissing: true })(
      execute(run).pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          () =>
            Effect.gen(function* () {
              const loaded = yield* store.loadGraph(run.id);
              const thread = yield* projections.getThreadRecords(run.threadId, []).pipe(
                Effect.map((result) => result.thread),
                Effect.orElseSucceed(() => undefined),
              );
              const project =
                thread === undefined
                  ? Option.none()
                  : yield* projects
                      .getById(thread.projectId)
                      .pipe(Effect.orElseSucceed(Option.none));
              const info = yield* integrationInfoFor(run.id);
              const repository = Option.getOrNull(project)?.workspaceRoot;
              if (loaded !== undefined) {
                let failedGraph = loaded;
                let stopWarning: string | undefined;
                if (thread !== undefined) {
                  const stopped = yield* stopWorkers(thread.projectId, loaded);
                  failedGraph = stopped.snapshot;
                  stopWarning = stopped.warning;
                }
                const baseDetail =
                  failedGraph.detail ?? "The orchestration worker encountered an unexpected error.";
                const detail =
                  stopWarning === undefined ? baseDetail : `${baseDetail} ${stopWarning}`;
                const next: AutoGraphSnapshot = {
                  ...withoutPendingPublish(failedGraph),
                  phase: "failed",
                  detail,
                  tasks: failedGraph.tasks.map((task) =>
                    task.status === "pending" ? { ...task, status: "cancelled" as const } : task,
                  ),
                  revision: failedGraph.revision + 1,
                };
                if (yield* store.saveGraph(next)) {
                  failedGraph = next;
                }
                yield* clearRef(repository, info.refName);
                yield* finish(failedGraph);
                return;
              }
              yield* clearRef(repository, info.refName);
              yield* finish({
                runId: run.id,
                threadId: run.threadId,
                revision: 0,
                phase: "failed",
                startedAtMs: 0,
                tasks: [],
                detail: "The orchestration worker could not recover this graph.",
              });
            }).pipe(
              Effect.catch(() =>
                Effect.logWarning("Auto graph could not settle", { runId: run.id }),
              ),
            ),
        ),
      ),
    ).pipe(Effect.asVoid);

  yield* forkParked(
    orchestrator.streamDomainEvents.pipe(
      Stream.runForEach((event) =>
        (event.type === "run.created" || event.type === "run.updated") && active(event.payload)
          ? schedule(event.payload)
          : Effect.void,
      ),
      Effect.catch(() => Effect.logWarning("Auto task graph event stream stopped")),
    ),
  );
  yield* forkParked(
    Effect.gen(function* () {
      const [pendingRuns, activeGraphs] = yield* Effect.all([
        projections.getStartingAutoGraphRuns,
        store.activeGraphs,
      ]);
      const startingIds = new Set(pendingRuns.map((run) => run.id));
      yield* Effect.forEach(pendingRuns, schedule, { discard: true, concurrency: 4 });
      const settledOrphanGraphs = activeGraphs.filter((graph) => !startingIds.has(graph.runId));
      yield* Effect.forEach(settledOrphanGraphs, reconcileSettledGraph, {
        discard: true,
        concurrency: 4,
      });
    }).pipe(
      Effect.catch(() =>
        Effect.logWarning("Auto task graph recovery could not read saved progress"),
      ),
    ),
  );
});

export const layer = Layer.effectDiscard(make);
