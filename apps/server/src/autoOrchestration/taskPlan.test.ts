import { assert, it } from "@effect/vitest";
import { DEFAULT_AUTO_ORCHESTRATION_SETTINGS, type AutoTaskSpec } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import { nextTaskBatch, planAutoTasks, validateTaskPlan } from "./taskPlan.ts";

function task(
  id: string,
  dependsOn: ReadonlyArray<string> = [],
  ownedPaths: ReadonlyArray<string> = [],
): AutoTaskSpec {
  return { id, dependsOn, ownedPaths, title: id, task: `Complete ${id}`, kind: "implementation" };
}

it("rejects cycles, unknown dependencies, unbounded plans and unsafe paths", () => {
  assert.isUndefined(validateTaskPlan({ tasks: [task("a", ["b"]), task("b", ["a"])] }, 10));
  assert.isUndefined(validateTaskPlan({ tasks: [task("a", ["missing"])] }, 10));
  assert.isUndefined(validateTaskPlan({ tasks: [task("a"), task("b")] }, 1));
  assert.isUndefined(validateTaskPlan({ tasks: [task("a", [], ["src/../.git/config"])] }, 10));
  assert.isUndefined(validateTaskPlan({ tasks: [task("a"), task("a")] }, 10));
});

it("keeps dependencies and overlapping writers out of each parallel wave", () => {
  const plan = validateTaskPlan(
    {
      tasks: [
        task("after", ["first"]),
        task("first", [], ["src/db"]),
        task("overlap", [], ["SRC/db/query.ts"]),
        task("independent", [], ["src/ui"]),
      ],
    },
    8,
  )!;
  const ready = nextTaskBatch({ plan, completed: new Set(), running: new Set(), concurrency: 3 });
  assert.deepEqual(
    ready.map((entry) => entry.id),
    ["first", "independent"],
  );
  const next = nextTaskBatch({
    plan,
    completed: new Set(["first"]),
    running: new Set(["independent"]),
    concurrency: 2,
  });
  assert.deepEqual(
    next.map((entry) => entry.id),
    ["overlap"],
  );
});

it.effect("plans one step for simple work and verifies code changes when requested by policy", () =>
  Effect.gen(function* () {
    const settings = DEFAULT_AUTO_ORCHESTRATION_SETTINGS;
    const simple = yield* planAutoTasks({ text: "Explain it", taskType: "qa", settings });
    assert.deepEqual(
      simple?.tasks.map((entry) => entry.kind),
      ["analysis"],
    );
    const patch = yield* planAutoTasks({ text: "Fix it", taskType: "debug", settings });
    assert.deepEqual(
      patch?.tasks.map((entry) => [entry.kind, entry.dependsOn]),
      [
        ["implementation", []],
        ["review", ["execute"]],
      ],
    );
  }).pipe(Effect.provide(Layer.mock(TextGenerators.TextGenerators)({}))),
);
