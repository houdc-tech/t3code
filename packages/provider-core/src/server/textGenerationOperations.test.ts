import { assert, it } from "@effect/vitest";
import { ProviderInstanceId, TextGenerationError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { decodeJsonReply, fromRunner } from "./textGenerationOperations.ts";

// regression: #23726 a reply that echoes the schema key replaced the seed title with "title"
it.effect("fails a thread title reply that is only the schema key", () =>
  Effect.gen(function* () {
    const textGeneration = fromRunner("Stub", (request) =>
      decodeJsonReply(request, "Stub", '{"title":"title","needsRefinement":false}'),
    );

    const outcome = yield* textGeneration
      .generateThreadTitle({
        cwd: process.cwd(),
        message: "$implement Issue #140",
        modelSelection: {
          instanceId: ProviderInstanceId.make("pi"),
          model: "anthropic/claude-haiku-4-5",
        },
      })
      .pipe(Effect.match({ onFailure: (error) => error, onSuccess: (result) => result }));

    assert.instanceOf(outcome, TextGenerationError);
    assert.strictEqual(outcome.operation, "generateThreadTitle");
  }),
);

it.effect("routes generateStructured through the underlying structured JSON runner", () =>
  Effect.gen(function* () {
    const seen: Array<string> = [];
    const textGeneration = fromRunner("Stub", (request) => {
      seen.push(request.operation);
      return decodeJsonReply(request, "Stub", '{"taskType":"code_edit","complex":true}');
    });

    const result = yield* textGeneration.generateStructured!({
      cwd: process.cwd(),
      prompt: "Classify this task",
      outputSchema: Schema.Struct({
        taskType: Schema.String,
        complex: Schema.Boolean,
      }),
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.1-codex",
      },
    });

    assert.deepEqual(seen, ["generateStructured"]);
    assert.deepEqual(result, { taskType: "code_edit", complex: true });
  }),
);
