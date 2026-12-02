import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  EventId,
  MessageId,
  type ModelSelection,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { runMigrations } from "../Migrations.ts";

const driver = ProviderDriverKind.make("codex");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection: ModelSelection = {
  instanceId: providerInstanceId,
  model: "gpt-5.4",
};

const traceSqlStatements = () => {
  const statements: Array<string> = [];
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        const query = span.attributes.get("db.query.text");
        if (typeof query === "string") {
          statements.push(query);
        }
      };
      return span;
    },
  });
  return {
    tracer,
    statements,
  };
};

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))(
  "121_DelegatedCompletionParentRunIndex",
  (it) => {
    it.effect(
      "migrates malformed message payloads safely and indexes exact production delegation queries",
      () =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* runMigrations({ toMigrationInclusive: 120 });

          const timestamp = "2026-12-01T12:00:00.000Z";
          yield* sql`
            INSERT INTO orchestration_v2_projection_messages (
              message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
            ) VALUES
              ('msg-bad', 'thread-1', 'run-bad', NULL, 'user', 0, ${timestamp}, ${timestamp}, '{not-valid-json'),
              (
                'msg-good',
                'thread-1',
                'run-2',
                NULL,
                'user',
                0,
                ${timestamp},
                ${timestamp},
                '{"delegatedCompletion":{"parentRunId":"run-1","generation":1,"taskIds":[]}}'
              )
          `;

          yield* runMigrations();

          const now = DateTime.makeUnsafe(timestamp);
          const threadId = ThreadId.make("thread-1");
          const projectId = ProjectId.make("project-1");
          const run1 = RunId.make("run-1");
          const run2 = RunId.make("run-2");
          const runBad = RunId.make("run-bad");
          const msg1 = MessageId.make("msg-1");
          const msgGood = MessageId.make("msg-good");
          const msgBad = MessageId.make("msg-bad");
          const traced = traceSqlStatements();

          const { usage, badUsage } = yield* Effect.gen(function* () {
            const store = yield* ProjectionStore.ProjectionStoreV2;
            yield* store.apply({
              id: EventId.make("evt:thread-1"),
              type: "thread.created",
              threadId,
              occurredAt: now,
              payload: {
                createdBy: "user",
                creationSource: "web",
                id: threadId,
                projectId,
                title: "Thread 1",
                providerInstanceId,
                modelSelection,
                runtimeMode: "approval-required",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                activeProviderThreadId: null,
                lineage: {
                  parentThreadId: null,
                  relationshipToParent: null,
                  rootThreadId: threadId,
                },
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
                archivedAt: null,
                settledOverride: null,
                settledAt: null,
                lastVisitedAt: null,
                deletedAt: null,
              },
            });
            yield* store.apply({
              id: EventId.make("evt:msg-1"),
              type: "message.updated",
              threadId,
              runId: run1,
              occurredAt: now,
              payload: {
                id: msg1,
                threadId,
                runId: run1,
                nodeId: null,
                role: "user",
                text: "Start lead task",
                attachments: [],
                streaming: false,
                createdBy: "user",
                creationSource: "web",
                createdAt: now,
                updatedAt: now,
              },
            });
            yield* store.apply({
              id: EventId.make("evt:run-1"),
              type: "run.created",
              threadId,
              runId: run1,
              driver,
              providerInstanceId,
              occurredAt: now,
              payload: {
                id: run1,
                threadId,
                ordinal: 1,
                providerInstanceId,
                modelSelection,
                providerThreadId: null,
                userMessageId: msg1,
                rootNodeId: null,
                activeAttemptId: null,
                status: "completed",
                requestedAt: now,
                startedAt: now,
                completedAt: now,
                checkpointId: null,
                contextHandoffId: null,
                autoRouting: {
                  taskType: "code_edit",
                  mode: "multi-agent",
                  strategy: "lead",
                  reason: "lead_model",
                },
              },
            });
            yield* store.apply({
              id: EventId.make("evt:run-2"),
              type: "run.created",
              threadId,
              runId: run2,
              driver,
              providerInstanceId,
              occurredAt: now,
              payload: {
                id: run2,
                threadId,
                ordinal: 2,
                providerInstanceId,
                modelSelection,
                providerThreadId: null,
                userMessageId: msgGood,
                rootNodeId: null,
                activeAttemptId: null,
                status: "completed",
                requestedAt: now,
                startedAt: now,
                completedAt: now,
                checkpointId: null,
                contextHandoffId: null,
              },
            });

            yield* store.apply({
              id: EventId.make("evt:run-bad"),
              type: "run.created",
              threadId,
              runId: runBad,
              driver,
              providerInstanceId,
              occurredAt: now,
              payload: {
                id: runBad,
                threadId,
                ordinal: 3,
                providerInstanceId,
                modelSelection,
                providerThreadId: null,
                userMessageId: msgBad,
                rootNodeId: null,
                activeAttemptId: null,
                status: "completed",
                requestedAt: now,
                startedAt: now,
                completedAt: now,
                checkpointId: null,
                contextHandoffId: null,
              },
            });

            const usage = yield* store
              .getDelegationUsage(threadId, run2)
              .pipe(Effect.withTracer(traced.tracer));
            const badUsage = yield* store.getDelegationUsage(threadId, runBad);
            return { usage, badUsage };
          }).pipe(
            Effect.provide(ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest))),
          );

          assert.equal(usage.autoRoot?.runId, run1);
          assert.equal(usage.totalRuns, 2);
          assert.deepEqual(badUsage, {
            autoRoot: null,
            active: 0,
            inRun: 0,
            totalRuns: 0,
            estimatedTokens: 0,
          });

          const lineageStatement = traced.statements.find((statement) =>
            statement.includes("WITH RECURSIVE lineage("),
          );
          const usageStatement = traced.statements.find((statement) =>
            statement.includes("WITH RECURSIVE root_runs("),
          );
          assert.isDefined(lineageStatement);
          assert.isDefined(usageStatement);

          const scanPattern =
            /\bSCAN (?:(?:cm|cr|r|pr|ra|n|pt|s)\b|orchestration_v2_projection_\w+)/;

          const lineagePlan = (yield* sql.unsafe<{ readonly detail: string }>(
            `EXPLAIN QUERY PLAN ${lineageStatement}`,
          ))
            .map((row) => row.detail)
            .join("\n");
          assert.include(lineagePlan, "orchestration_v2_projection_subagents_child_thread_idx");
          assert.include(
            lineagePlan,
            "sqlite_autoindex_orchestration_v2_projection_runs_1 (run_id=?)",
          );
          assert.include(
            lineagePlan,
            "sqlite_autoindex_orchestration_v2_projection_messages_1 (message_id=?)",
          );
          assert.notMatch(lineagePlan, scanPattern);

          const usagePlan = (yield* sql.unsafe<{ readonly detail: string }>(
            `EXPLAIN QUERY PLAN ${usageStatement}`,
          ))
            .map((row) => row.detail)
            .join("\n");
          assert.include(
            usagePlan,
            "orchestration_v2_projection_messages_delegated_parent_run_idx (thread_id=? AND <expr>=? AND run_id>?)",
          );
          assert.include(usagePlan, "orchestration_v2_projection_subagents_thread_run_idx");
          assert.include(usagePlan, "orchestration_v2_projection_run_attempts_thread_idx");
          assert.include(usagePlan, "orchestration_v2_projection_nodes_thread_run_idx");
          assert.include(usagePlan, "orchestration_v2_projection_provider_turns_attempt_idx");
          assert.include(usagePlan, "orchestration_v2_projection_provider_turns_node_idx");
          assert.include(
            usagePlan,
            "SEARCH pt USING INDEX sqlite_autoindex_orchestration_v2_projection_provider_turns_1 (provider_turn_id=?)",
          );
          assert.include(
            usagePlan,
            "SEARCH pt USING INDEX orchestration_v2_projection_provider_turns_thread_idx (thread_id=?)",
          );
          assert.notMatch(usagePlan, scanPattern);
        }),
    );
  },
);
