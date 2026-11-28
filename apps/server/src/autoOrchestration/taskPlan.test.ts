import { assert, it } from "@effect/vitest";
import {
  DEFAULT_AUTO_ORCHESTRATION_SETTINGS,
  ProviderInstanceId,
  TextGenerationError,
  type AutoTaskSpec,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import { nextTaskBatch, planAutoTasks, planReviewRepair, validateTaskPlan } from "./taskPlan.ts";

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

it.effect("plans compound baseline DAGs safely without downgrading write intent to read-only", () =>
  Effect.gen(function* () {
    const settings = DEFAULT_AUTO_ORCHESTRATION_SETTINGS;

    const implTest = yield* planAutoTasks({
      text: "Implement feature X and run tests",
      taskType: "code_edit",
      settings,
    });
    assert.deepEqual(
      implTest?.tasks.map((entry) => [entry.id, entry.kind, entry.dependsOn]),
      [
        ["implement", "implementation", []],
        ["verify", "test", ["implement"]],
        ["independent-review", "review", ["implement", "verify"]],
      ],
    );

    const designImpl = yield* planAutoTasks({
      text: "Design and implement caching",
      taskType: "code_edit",
      settings,
    });
    assert.deepEqual(
      designImpl?.tasks.map((entry) => [entry.id, entry.kind, entry.dependsOn]),
      [
        ["design", "analysis", []],
        ["implement", "implementation", ["design"]],
        ["independent-review", "review", ["design", "implement"]],
      ],
    );

    const addTests = yield* planAutoTasks({
      text: "Add unit tests for AutoRouter",
      taskType: "code_edit",
      settings,
    });
    assert.isTrue(addTests?.tasks.some((entry) => entry.kind === "implementation"));

    const zhDesignImplTest = yield* planAutoTasks({
      text: "设计并实现限流模块并补充测试",
      taskType: "code_edit",
      settings,
    });
    assert.deepEqual(
      zhDesignImplTest?.tasks.map((entry) => [entry.id, entry.kind]),
      [
        ["design", "analysis"],
        ["implement", "implementation"],
        ["verify", "test"],
        ["independent-review", "review"],
      ],
    );

    const tight = yield* planAutoTasks({
      text: "Design and implement caching",
      taskType: "code_edit",
      settings: {
        ...settings,
        delegation: { ...settings.delegation, maxTasksPerRun: 2 },
      },
    });
    assert.deepEqual(
      tight?.tasks.map((entry) => [entry.id, entry.kind]),
      [
        ["execute", "implementation"],
        ["independent-review", "review"],
      ],
    );
  }),
);

it.effect(
  "uses TextGeneration.generateStructured for plannerModelSelection and falls back on error",
  () =>
    Effect.gen(function* () {
      const planner = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.1-codex" };
      const settings = {
        ...DEFAULT_AUTO_ORCHESTRATION_SETTINGS,
        plannerModelSelection: planner,
      };

      const planned = yield* planAutoTasks({
        text: "Split API and UI updates",
        taskType: "code_edit",
        settings,
      });
      assert.equal(planned?.tasks[0]?.id, "api");

      const fallback = yield* planAutoTasks({
        text: "Trigger planner error and add unit tests",
        taskType: "code_edit",
        settings,
      });
      assert.isTrue(fallback?.tasks.some((entry) => entry.kind === "implementation"));
    }).pipe(
      Effect.provide(
        Layer.mock(TextGeneration.TextGeneration)({
          generateStructured: (req) => {
            if (req.prompt.includes("Trigger planner error")) {
              return Effect.fail(
                new TextGenerationError({ operation: "planAutoTasks", detail: "fail" }),
              );
            }
            const decode = Schema.decodeUnknownEffect(req.outputSchema);
            return decode({
              tasks: [
                {
                  id: "api",
                  title: "API",
                  task: "Update API",
                  kind: "implementation",
                  dependsOn: [],
                  ownedPaths: ["apps/server"],
                },
              ],
            }).pipe(Effect.orDie);
          },
        }),
      ),
    ),
);

it("repairs failed test verification nodes and rewires downstream independent reviews", () => {
  const settings = DEFAULT_AUTO_ORCHESTRATION_SETTINGS;
  const plan = validateTaskPlan(
    {
      tasks: [
        {
          id: "implement",
          title: "Implement feature",
          task: "Write code",
          kind: "implementation",
          dependsOn: [],
          ownedPaths: ["apps/server"],
        },
        {
          id: "verify",
          title: "Run tests",
          task: "Run vitest",
          kind: "test",
          dependsOn: ["implement"],
          ownedPaths: [],
        },
        {
          id: "independent-review",
          title: "Independent review",
          task: "Review changes",
          kind: "review",
          dependsOn: ["implement", "verify"],
          ownedPaths: [],
        },
      ],
    },
    settings.delegation.maxTasksPerRun,
  )!;

  const verifySpec = plan.tasks.find((entry) => entry.id === "verify")!;
  const repaired = planReviewRepair({
    plan,
    review: verifySpec,
    findings: "AutoRouter test failed on edge case",
    settings: { ...settings, reviewPolicy: "off" },
  });
  assert.isDefined(repaired);
  assert.deepEqual(
    repaired?.tasks.map((entry) => [entry.id, entry.kind, entry.dependsOn]),
    [
      ["implement", "implementation", []],
      ["verify", "test", ["implement"]],
      ["t3-repair-1", "implementation", ["verify"]],
      ["t3-verify-1", "test", ["t3-repair-1"]],
      ["independent-review", "review", ["implement", "t3-verify-1"]],
    ],
  );
  assert.isUndefined(
    planReviewRepair({
      plan: repaired!,
      review: verifySpec,
      findings: "Duplicate repair",
      settings,
    }),
  );
});
