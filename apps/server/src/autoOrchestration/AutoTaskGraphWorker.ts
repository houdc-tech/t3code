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
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { forkParked } from "../serverActivation.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as AutoOrchestrationStore from "./AutoOrchestrationStore.ts";
import * as AutoRouter from "./AutoRouter.ts";
import { AutoManagedTaskForCommand } from "./routingDecision.ts";
import { nextTaskBatch, planAutoTasks, planReviewRepair } from "./taskPlan.ts";
import * as WorktreeIntegration from "./WorktreeIntegration.ts";

const WorkerResult = Schema.Struct({
  passed: Schema.Boolean,
  summary: Schema.String.check(Schema.isMaxLength(2_000)),
});
const decodeWorkerResult = Schema.decodeUnknownOption(WorkerResult);
const workerResultSchema = {
  type: "object",
  additionalProperties: false,
  required: ["passed", "summary"],
  properties: { passed: { type: "boolean" }, summary: { type: "string", maxLength: 2000 } },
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
  run?.status === "starting" && run.autoRouting?.mode === "multi-agent";

const make = Effect.gen(function* () {
  const store = yield* AutoOrchestrationStore.AutoOrchestrationStore;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const projects = yield* ProjectService.ProjectService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const router = yield* AutoRouter.AutoRouter;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const merger = yield* WorktreeIntegration.WorktreeIntegration;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const digest = yield* Digest.Digest;
  const jobs = yield* FiberMap.make<RunId, void>();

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
    const current = yield* settings.getSettings;
    const effective = resolveProjectSettings(current, thread.projectId, Option.getOrNull(project))
      .settings.autoOrchestration;
    let graph: AutoGraphSnapshot = (yield* store.loadGraph(run.id)) ?? {
      runId: run.id,
      threadId: run.threadId,
      startedAtMs: yield* Clock.currentTimeMillis,
      revision: 0,
      phase: "planning",
      tasks: [],
    };
    const initial = graph;
    if (graph.phase !== "planning" && graph.phase !== "running") return yield* finish(graph);
    const save = Effect.fn("AutoTaskGraphWorker.save")(function* (
      patch: Partial<AutoGraphSnapshot>,
    ) {
      const updated = { ...graph, ...patch, revision: graph.revision + 1 };
      if (!(yield* store.saveGraph(updated)))
        return yield* new GraphStopped({
          phase: "failed",
          detail: "The graph changed while it was running.",
        });
      graph = updated;
    });
    const stopWorkers = (projectId: ProjectId) =>
      Effect.forEach(
        graph.tasks.filter((task) => task.status === "running"),
        (task) =>
          task.threadId === undefined
            ? Effect.void
            : threads
                .interruptThread({
                  projectId,
                  threadId: task.threadId,
                  ...(task.runId === undefined ? {} : { runId: task.runId }),
                  commandId: CommandId.make(`command:auto-task-stop:${run.id}:${task.id}`),
                  reason: "Auto Orchestration stopped",
                })
                .pipe(Effect.ignore),
        { discard: true, concurrency: 4 },
      );

    if (!store.durable)
      return yield* finish({
        ...graph,
        phase: "failed",
        detail: "Multi-Agent needs durable local storage.",
      });
    if (graph.revision === 0) yield* store.saveGraph(graph);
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
        const plan = yield* planAutoTasks({
          text: request.text,
          taskType: run.autoRouting?.taskType ?? "qa",
          settings: effective,
        });
        if (plan === undefined)
          return yield* new GraphStopped({
            phase: "failed",
            detail: "No plan fits the task and review budget.",
          });
        yield* save({
          phase: "running",
          plan,
          integrationCommit: base.commitSha,
          tasks: plan.tasks.map((task) => ({ id: task.id, status: "pending" })),
        });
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
      const setTask = (taskId: string, patch: Partial<AutoGraphSnapshot["tasks"][number]>) =>
        graph.tasks.map((step) => (step.id === taskId ? { ...step, ...patch } : step));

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
        const integration = graph.integrationCommit!;
        for (const spec of batch) {
          const existing = graph.tasks.find((task) => task.id === spec.id)!;
          if (existing.status === "running") continue;
          const lastWriter =
            spec.kind === "review"
              ? graph.tasks.findLast(
                  (task) =>
                    task.status === "completed" &&
                    plan.tasks.some(
                      (entry) => entry.id === task.id && entry.kind === "implementation",
                    ),
                )
              : undefined;
          const selected = yield* router.select({
            projectId: thread.projectId,
            preference: "auto",
            text: spec.task,
            baseline: run.modelSelection,
            runtimeMode: thread.runtimeMode,
            cwd: thread.worktreePath,
            workerTaskType: taskTypes[spec.kind],
            ...(effective.allowCrossProviderDelegation
              ? {}
              : { onlyProvider: run.providerInstanceId }),
            ...(lastWriter?.selection === undefined
              ? {}
              : { avoidProvider: lastWriter.selection.instanceId }),
          });
          if (selected === undefined)
            return yield* new GraphStopped({
              phase: "failed",
              detail: "No eligible worker was selected.",
            });
          yield* save({
            tasks: setTask(spec.id, {
              status: "running",
              startedAtMs: time,
              assignedBase: integration,
              selection: selected.modelSelection,
              threadId: ids.derive.delegatedTaskThread({
                commandId: taskCommandId(run.id, spec.id),
              }),
            }),
          });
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
                "Submit the structured result with `t3_submit_output`. Set passed to false if the task is incomplete or required verification fails.",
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
              if (started?.type !== "run.created")
                return yield* new GraphStopped({
                  phase: "failed",
                  detail: `Task ${spec.id} did not get its own run.`,
                });
              yield* launches.prepareRun({
                commandId,
                threadId: step.threadId,
                runId: started.payload.id,
              });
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
                runId: started.payload.id,
                timeoutMs,
                untilDelegatedWorkSettled: true,
              });
              if (result.timedOut)
                return yield* new GraphStopped({
                  phase: "cancelled",
                  detail: `Task ${spec.id} exceeded its time budget.`,
                });
              const output =
                result.run?.status === "completed"
                  ? decodeWorkerResult(result.run.output?.value)
                  : Option.none();
              const child = yield* threads.getThreadShell(step.threadId);
              return {
                spec,
                runId: started.payload.id,
                output: Option.getOrUndefined(output),
                worktree: child?.latestRunId === started.payload.id ? child.worktreePath : null,
                assignedBase: step.assignedBase,
              };
            }),
          { concurrency: "unbounded" },
        );

        for (const result of results) {
          const { spec, output, worktree, assignedBase } = result;
          if (output?.passed === false && worktree !== null && spec.kind === "review") {
            const repair = planReviewRepair({
              plan,
              review: spec,
              findings: output.summary,
              settings: effective,
            });
            if (repair !== undefined) {
              yield* merger.integrate({
                worktree,
                assignedBase,
                target: graph.integrationCommit!,
                ownedPaths: [],
                readOnly: true,
              });
              const added = repair.tasks.filter(
                (task) => !plan.tasks.some((old) => old.id === task.id),
              );
              yield* save({
                plan: repair,
                tasks: [
                  ...setTask(spec.id, {
                    status: "completed",
                    runId: result.runId,
                    result: `Review found blockers: ${output.summary}`.slice(0, 2_000),
                  }),
                  ...added.map((task) => ({ id: task.id, status: "pending" as const })),
                ],
              });
              plan = repair;
              continue;
            }
          }
          if (output?.passed !== true || worktree === null) {
            yield* save({
              tasks: setTask(spec.id, {
                status: "failed",
                runId: result.runId,
                ...(output === undefined ? {} : { result: output.summary }),
              }),
            });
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
          yield* save({
            integrationCommit: commit,
            tasks: setTask(spec.id, {
              status: "completed",
              runId: result.runId,
              result: output.summary,
            }),
          });
        }
      }
      if (
        plan.tasks.some((spec) => spec.kind === "implementation") &&
        graph.integrationCommit !== undefined
      ) {
        const hash = yield* digest.digest(Digest.sha256, new TextEncoder().encode(run.id));
        const branch = `t3-auto/${Hex.encode(hash).slice(0, 24)}`;
        yield* merger.publish({ repository: projectRoot, branch, commit: graph.integrationCommit });
        yield* save({ integrationBranch: branch });
      }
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
      yield* stopWorkers(thread.projectId);
      yield* save({
        phase: failure._tag === "GraphStopped" ? failure.phase : "failed",
        detail:
          failure._tag === "GraphStopped"
            ? failure.detail
            : failure._tag === "AutoRoutingError"
              ? failure.message
              : "The graph could not complete. Worker checkouts were kept for inspection.",
        tasks: graph.tasks.map((step) =>
          step.status === "running" || step.status === "pending"
            ? { ...step, status: "cancelled" }
            : step,
        ),
      });
    } else {
      yield* save({ phase: "completed" });
    }
    yield* finish(graph);
  });

  const schedule = (run: OrchestrationV2Run) =>
    FiberMap.run(jobs, run.id, { onlyIfMissing: true })(
      execute(run).pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          () =>
            finish({
              runId: run.id,
              threadId: run.threadId,
              revision: 0,
              phase: "failed",
              startedAtMs: 0,
              tasks: [],
              detail: "The orchestration worker could not recover this graph.",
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
    projections.getStartingAutoGraphRuns.pipe(
      Effect.flatMap((pending) =>
        Effect.forEach(pending, schedule, { discard: true, concurrency: 4 }),
      ),
      Effect.catch(() =>
        Effect.logWarning("Auto task graph recovery could not read saved progress"),
      ),
    ),
  );
});

export const layer = Layer.effectDiscard(make);
