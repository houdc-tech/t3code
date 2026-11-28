import { AutoGraphSnapshot, type ProviderInstanceId, type RunId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";

interface Cooldown {
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  readonly untilMs: number;
}

const graphJson = Schema.fromJsonString(AutoGraphSnapshot);
type GraphStoreFailure = SqlError | Schema.SchemaError;

const TERMINAL_GRAPH_PHASES: ReadonlySet<AutoGraphSnapshot["phase"]> = new Set([
  "completed",
  "blocked",
  "failed",
  "cancelled",
]);

export class AutoOrchestrationStore extends Context.Service<
  AutoOrchestrationStore,
  {
    readonly durable: boolean;
    readonly loadGraph: (
      runId: RunId,
    ) => Effect.Effect<AutoGraphSnapshot | undefined, GraphStoreFailure>;
    readonly activeGraphs: Effect.Effect<ReadonlyArray<AutoGraphSnapshot>, GraphStoreFailure>;
    readonly saveGraph: (snapshot: AutoGraphSnapshot) => Effect.Effect<boolean, GraphStoreFailure>;
    readonly subscribeGraph: (
      runId: RunId,
    ) => Stream.Stream<AutoGraphSnapshot | undefined, GraphStoreFailure>;
    readonly activeCooldowns: (nowMs: number) => Effect.Effect<ReadonlyArray<Cooldown>, SqlError>;
    readonly recordCooldown: (cooldown: Cooldown, nowMs: number) => Effect.Effect<void, SqlError>;
  }
>()("t3/autoOrchestration/AutoOrchestrationStore") {}

const make = Effect.fn("AutoOrchestrationStore.make")(function* (durable: boolean) {
  const sql = yield* SqlClient.SqlClient;
  const graphPubSub = yield* PubSub.unbounded<AutoGraphSnapshot>();
  yield* sql`PRAGMA journal_mode = WAL`;
  yield* sql`PRAGMA synchronous = NORMAL`;
  yield* sql`CREATE TABLE IF NOT EXISTS provider_cooldowns (
    instance_id TEXT NOT NULL,
    model TEXT NOT NULL,
    until_ms INTEGER NOT NULL,
    PRIMARY KEY (instance_id, model)
  ) STRICT`;
  yield* sql`CREATE TABLE IF NOT EXISTS task_graphs (
    run_id TEXT PRIMARY KEY NOT NULL,
    phase TEXT NOT NULL,
    revision INTEGER NOT NULL,
    snapshot TEXT NOT NULL
  ) STRICT`;
  yield* sql`CREATE INDEX IF NOT EXISTS task_graphs_phase ON task_graphs(phase, run_id)`;

  const loadGraph = Effect.fn("AutoOrchestrationStore.loadGraph")(function* (runId: RunId) {
    const [row] = yield* sql<{
      snapshot: string;
    }>`SELECT snapshot FROM task_graphs WHERE run_id = ${runId}`;
    return row === undefined ? undefined : yield* Schema.decodeEffect(graphJson)(row.snapshot);
  });
  const activeGraphs = sql<{ snapshot: string }>`SELECT snapshot FROM task_graphs
    WHERE phase IN ('planning', 'running', 'publishing', 'cancelling') ORDER BY run_id`.pipe(
    Effect.flatMap((rows) =>
      Effect.forEach(rows, ({ snapshot }) => Schema.decodeEffect(graphJson)(snapshot)),
    ),
  );
  const saveGraph = Effect.fn("AutoOrchestrationStore.saveGraph")(function* (
    graph: AutoGraphSnapshot,
  ) {
    const snapshot = yield* Schema.encodeEffect(graphJson)(graph);
    const { runId, phase, revision } = graph;
    const changed =
      revision === 0
        ? yield* sql`INSERT INTO task_graphs (run_id, phase, revision, snapshot)
        VALUES (${runId}, ${phase}, 0, ${snapshot}) ON CONFLICT DO NOTHING RETURNING revision`
        : yield* sql`UPDATE task_graphs SET phase = ${phase}, revision = ${revision}, snapshot = ${snapshot}
        WHERE run_id = ${runId} AND revision = ${revision - 1} RETURNING revision`;
    if (changed.length === 1) {
      yield* PubSub.publish(graphPubSub, graph);
    }
    return changed.length === 1;
  });

  const subscribeGraph = (
    runId: RunId,
  ): Stream.Stream<AutoGraphSnapshot | undefined, GraphStoreFailure> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(graphPubSub);
        const initial = yield* loadGraph(runId);
        if (initial !== undefined && TERMINAL_GRAPH_PHASES.has(initial.phase)) {
          return Stream.make(initial);
        }
        let lastRevision = initial?.revision ?? -1;
        const updates = Stream.fromSubscription(subscription).pipe(
          Stream.filter((snapshot) => {
            if (snapshot.runId !== runId || snapshot.revision <= lastRevision) return false;
            lastRevision = snapshot.revision;
            return true;
          }),
          Stream.takeUntil((snapshot) => TERMINAL_GRAPH_PHASES.has(snapshot.phase)),
        );
        return Stream.concat(Stream.make(initial), updates);
      }),
    );

  const activeCooldowns = Effect.fn("AutoOrchestrationStore.activeCooldowns")(function* (
    nowMs: number,
  ) {
    return yield* sql<Cooldown>`SELECT instance_id AS instanceId, model, until_ms AS untilMs
      FROM provider_cooldowns WHERE until_ms > ${nowMs}`;
  });
  const recordCooldown = Effect.fn("AutoOrchestrationStore.recordCooldown")(function* (
    { instanceId, model, untilMs }: Cooldown,
    nowMs: number,
  ) {
    if (untilMs <= nowMs) return;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`DELETE FROM provider_cooldowns WHERE until_ms <= ${nowMs}`;
        yield* sql`INSERT INTO provider_cooldowns (instance_id, model, until_ms)
        VALUES (${instanceId}, ${model}, ${untilMs})
        ON CONFLICT (instance_id, model) DO UPDATE SET until_ms = max(until_ms, excluded.until_ms)`;
      }),
    );
  });
  return AutoOrchestrationStore.of({
    durable,
    loadGraph,
    activeGraphs,
    saveGraph,
    subscribeGraph,
    activeCooldowns,
    recordCooldown,
  });
});

export const layerDatabase = (filename: string) =>
  Layer.effect(AutoOrchestrationStore, make(filename !== ":memory:")).pipe(
    Layer.provide(NodeSqliteClient.layer({ filename, writerWorker: true })),
  );

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return layerDatabase(path.join(stateDir, "auto-orchestration.sqlite")).pipe(
      Layer.catch(() =>
        Layer.effectDiscard(
          Effect.logWarning("Auto orchestration database unavailable; using memory storage"),
        ).pipe(Layer.provideMerge(layerDatabase(":memory:"))),
      ),
    );
  }),
);
