import { TextGenerationError, type ModelSelection, type ProjectId } from "@t3tools/contracts";
import type { StructuredGenerationSchema } from "@t3tools/provider-core/server/textGeneration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";

export const generateAutoText = Effect.fn("AutoOrchestration.generateText")(function* <
  S extends StructuredGenerationSchema,
>(input: {
  readonly operation: TextGenerators.AutoTextOperation;
  readonly modelSelection: ModelSelection;
  readonly prompt: string;
  readonly outputSchema: S;
  readonly timeout: "5 seconds" | "20 seconds" | "30 seconds";
  readonly cwd?: string | null | undefined;
  readonly projectId?: ProjectId | null | undefined;
}) {
  const textGeneration = yield* Effect.serviceOption(TextGeneration.TextGeneration);
  const generators = yield* Effect.serviceOption(TextGenerators.TextGenerators);
  const cwd = input.cwd ?? ".";

  const invoke = Effect.gen(function* () {
    if (Option.isSome(textGeneration) && textGeneration.value.generateStructured !== undefined) {
      return yield* textGeneration.value.generateStructured({
        cwd,
        prompt: input.prompt,
        outputSchema: input.outputSchema,
        modelSelection: input.modelSelection,
        operation: input.operation,
        ...(input.projectId == null ? {} : { projectId: input.projectId }),
      });
    }
    if (Option.isSome(generators)) {
      const runner = yield* generators.value.runner(input.modelSelection.instanceId);
      if (runner === undefined) {
        return yield* new TextGenerationError({
          operation: input.operation,
          detail: `No text generator configured for '${input.modelSelection.instanceId}'.`,
        });
      }
      return yield* runner({
        operation: input.operation,
        modelSelection: input.modelSelection,
        prompt: input.prompt,
        outputSchema: input.outputSchema,
        cwd,
      });
    }
    return yield* new TextGenerationError({
      operation: input.operation,
      detail: "No text generation service is available.",
    });
  });

  return yield* invoke.pipe(
    Effect.timeout(input.timeout),
    Effect.catch((error) =>
      Effect.logWarning("Auto orchestration structured model unavailable; falling back", {
        operation: input.operation,
        instanceId: input.modelSelection.instanceId,
        model: input.modelSelection.model,
        detail: error instanceof Error ? error.message || error._tag : String(error),
      }).pipe(Effect.as(undefined)),
    ),
  );
});
