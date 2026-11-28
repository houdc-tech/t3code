import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderInstanceId, RunId, ThreadId, type AutoGraphSnapshot } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as AutoOrchestrationStore from "./AutoOrchestrationStore.ts";

it.effect("persists active graph state and rejects duplicate or stale transitions", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped();
    const filename = path.join(directory, "auto-orchestration.sqlite");
    const graph: AutoGraphSnapshot = {
      runId: RunId.make("graph-run"),
      threadId: ThreadId.make("graph-thread"),
      phase: "planning",
      revision: 0,
      startedAtMs: 100,
      tasks: [],
    };
    yield* Effect.gen(function* () {
      const store = yield* AutoOrchestrationStore.AutoOrchestrationStore;
      assert.isTrue(store.durable);
      assert.isTrue(yield* store.saveGraph(graph));
      assert.isFalse(yield* store.saveGraph(graph));
      assert.isFalse(yield* store.saveGraph({ ...graph, phase: "running", revision: 2 }));
      assert.isTrue(yield* store.saveGraph({ ...graph, phase: "running", revision: 1 }));
    }).pipe(Effect.provide(AutoOrchestrationStore.layerDatabase(filename)), Effect.scoped);
    yield* Effect.gen(function* () {
      const store = yield* AutoOrchestrationStore.AutoOrchestrationStore;
      assert.deepEqual(yield* store.activeGraphs, [{ ...graph, phase: "running", revision: 1 }]);
      assert.isFalse(yield* store.saveGraph({ ...graph, phase: "cancelled", revision: 1 }));
      assert.isTrue(yield* store.saveGraph({ ...graph, phase: "completed", revision: 2 }));
      assert.deepEqual(yield* store.activeGraphs, []);
      assert.equal((yield* store.loadGraph(graph.runId))?.phase, "completed");
    }).pipe(Effect.provide(AutoOrchestrationStore.layerDatabase(filename)), Effect.scoped);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("persists cooldowns independently and drops expired entries after reopen", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped();
    const filename = path.join(directory, "auto-orchestration.sqlite");
    const instanceId = ProviderInstanceId.make("provider-a");
    const record = { instanceId, model: "model-a", untilMs: 5_000 };
    yield* Effect.gen(function* () {
      const store = yield* AutoOrchestrationStore.AutoOrchestrationStore;
      yield* store.recordCooldown(record, 0);
      yield* store.recordCooldown({ ...record, untilMs: 3_000 }, 0);
      yield* store.recordCooldown({ ...record, model: "model-b", untilMs: 1_000 }, 0);
    }).pipe(Effect.provide(AutoOrchestrationStore.layerDatabase(filename)), Effect.scoped);

    yield* Effect.gen(function* () {
      const store = yield* AutoOrchestrationStore.AutoOrchestrationStore;
      assert.deepEqual(yield* store.activeCooldowns(1_000), [record]);
      assert.deepEqual(yield* store.activeCooldowns(5_000), []);
    }).pipe(Effect.provide(AutoOrchestrationStore.layerDatabase(filename)), Effect.scoped);
    assert.isFalse(yield* fs.exists(path.join(directory, "statev2.sqlite")));
  }).pipe(Effect.provide(NodeServices.layer)),
);
