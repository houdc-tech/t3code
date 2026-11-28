import type { ModelSelection } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as TextGenerators from "../textGeneration/TextGenerators.ts";

export const generateAutoText = Effect.fn("AutoOrchestration.generateText")(function* <
  S extends Schema.Top,
>(input: {
  readonly operation: TextGenerators.AutoTextOperation;
  readonly modelSelection: ModelSelection;
  readonly prompt: string;
  readonly outputSchema: S;
  readonly timeout: "5 seconds" | "30 seconds";
}) {
  const generators = yield* TextGenerators.TextGenerators;
  return yield* Effect.gen(function* () {
    const runner = yield* generators.runner(input.modelSelection.instanceId);
    if (runner === undefined) return undefined;
    return yield* runner({
      operation: input.operation,
      modelSelection: input.modelSelection,
      prompt: input.prompt,
      outputSchema: input.outputSchema,
      cwd: ".",
    });
  }).pipe(
    Effect.timeout(input.timeout),
    Effect.orElseSucceed(() => undefined),
  );
});
