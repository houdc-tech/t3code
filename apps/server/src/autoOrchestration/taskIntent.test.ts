import { assert, it } from "@effect/vitest";
import { ComposerContextId } from "@t3tools/contracts";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";

import { analyzeTaskIntent, stripComposerContextMetadata } from "./taskIntent.ts";

it("ignores code symbol names, hyphenated compounds, and negated edit clauses in read-only prompts", () => {
  const s2Prompt = analyzeTaskIntent(
    "What does add(a, b) in src/math.ts return? Reply in one short sentence without editing files.",
  );
  assert.equal(s2Prompt.taskType, "qa");
  assert.isFalse(s2Prompt.needsCodeEdit);
  assert.isTrue(s2Prompt.readOnlyCue);

  const memberAccess = analyzeTaskIntent("What do cache.remove and obj.delete return?");
  assert.equal(memberAccess.taskType, "qa");
  assert.isFalse(memberAccess.needsCodeEdit);
  assert.isTrue(memberAccess.readOnlyCue);

  const inlineCode = analyzeTaskIntent("What does `create` return?");
  assert.equal(inlineCode.taskType, "qa");
  assert.isFalse(inlineCode.needsCodeEdit);
  assert.isTrue(inlineCode.readOnlyCue);

  const hyphenated = analyzeTaskIntent("Explain read-write locks.");
  assert.equal(hyphenated.taskType, "qa");
  assert.isFalse(hyphenated.needsCodeEdit);
  assert.isTrue(hyphenated.readOnlyCue);

  const explainBuildScripts = analyzeTaskIntent("Explain how build scripts work.");
  assert.equal(explainBuildScripts.taskType, "qa");
  assert.isFalse(explainBuildScripts.needsCodeEdit);
  assert.isTrue(explainBuildScripts.readOnlyCue);

  const buildOAuthLogin = analyzeTaskIntent("Build OAuth login.");
  assert.equal(buildOAuthLogin.taskType, "code_edit");
  assert.isTrue(buildOAuthLogin.needsCodeEdit);
  assert.isFalse(buildOAuthLogin.readOnlyCue);

  const enNegated = analyzeTaskIntent("Explain src/auth.ts. Do not edit or modify any files.");
  assert.equal(enNegated.taskType, "qa");
  assert.isFalse(enNegated.needsCodeEdit);
  assert.isTrue(enNegated.readOnlyCue);

  const zhNegated = analyzeTaskIntent("解释一下这段代码，不要修改任何文件");
  assert.equal(zhNegated.taskType, "qa");
  assert.isFalse(zhNegated.needsCodeEdit);
  assert.isTrue(zhNegated.readOnlyCue);

  const zhParenthetical = analyzeTaskIntent("确认一下这些问题（不要改代码）");
  assert.equal(zhParenthetical.taskType, "qa");
  assert.isFalse(zhParenthetical.needsCodeEdit);
  assert.isTrue(zhParenthetical.readOnlyCue);

  const contrastAfterNegation = analyzeTaskIntent("Do not edit docs, but fix src/auth.ts.");
  assert.equal(contrastAfterNegation.taskType, "debug");
  assert.isTrue(contrastAfterNegation.needsDebug);
  assert.isTrue(contrastAfterNegation.needsCodeEdit);
  assert.isFalse(contrastAfterNegation.readOnlyCue);

  const affirmativeAdd = analyzeTaskIntent("Do not modify docs and add logging in src/auth.ts.");
  assert.equal(affirmativeAdd.taskType, "code_edit");
  assert.isTrue(affirmativeAdd.needsCodeEdit);
  assert.isFalse(affirmativeAdd.readOnlyCue);

  const affirmativeRunTests = analyzeTaskIntent("Do not edit docs and then run tests.");
  assert.equal(affirmativeRunTests.taskType, "test");
  assert.isTrue(affirmativeRunTests.needsTest);
  assert.isFalse(affirmativeRunTests.needsCodeEdit);

  const coordinatedNegation = analyzeTaskIntent("Do not edit and rewrite any files.");
  assert.equal(coordinatedNegation.taskType, "qa");
  assert.isFalse(coordinatedNegation.needsCodeEdit);
  assert.isTrue(coordinatedNegation.readOnlyCue);

  const refactorWithoutTests = analyzeTaskIntent("Refactor parser without modifying tests");
  assert.equal(refactorWithoutTests.taskType, "refactor");
  assert.isTrue(refactorWithoutTests.needsRefactor);
  assert.isTrue(refactorWithoutTests.needsCodeEdit);
  assert.isFalse(refactorWithoutTests.needsTest);

  const reviewWithoutEditing = analyzeTaskIntent("Review src/auth.ts without editing files");
  assert.equal(reviewWithoutEditing.taskType, "review");
  assert.isTrue(reviewWithoutEditing.needsReview);
  assert.isFalse(reviewWithoutEditing.needsCodeEdit);

  const fixCall = analyzeTaskIntent("Fix parseBearerHeader(header) in src/auth.ts");
  assert.equal(fixCall.taskType, "debug");
  assert.isTrue(fixCall.needsDebug);
  assert.isTrue(fixCall.needsCodeEdit);

  const slashEdit = analyzeTaskIntent("Add/remove items in src/list.ts");
  assert.equal(slashEdit.taskType, "code_edit");
  assert.isTrue(slashEdit.needsCodeEdit);

  const longPromptWithCalls = analyzeTaskIntent(`What does add(a, b) return? ${"x".repeat(710)}`);
  assert.equal(longPromptWithCalls.taskType, "qa");
  assert.isTrue(longPromptWithCalls.complex);
  assert.isFalse(longPromptWithCalls.needsCodeEdit);
  assert.isTrue(longPromptWithCalls.readOnlyCue);
});

it("distinguishes informational questions from polite action requests and strips composer context metadata safely", () => {
  for (const question of [
    "Do build scripts run in CI?",
    "Do build scripts write files?",
    "Which build scripts run in CI?",
    "Can you explain how auth works and why we write tests?",
  ]) {
    const analysis = analyzeTaskIntent(question);
    assert.equal(analysis.taskType, "qa", question);
    assert.isFalse(analysis.needsCodeEdit, question);
    assert.isTrue(analysis.readOnlyCue, question);
  }

  for (const actionRequest of [
    "Can you fix auth.ts?",
    "Could you implement OAuth?",
    "Can you explain auth and fix auth.ts?",
    "What happened? Fix auth.ts.",
  ]) {
    const analysis = analyzeTaskIntent(actionRequest);
    assert.isTrue(analysis.needsCodeEdit, actionRequest);
    assert.isFalse(analysis.readOnlyCue, actionRequest);
  }

  const terminalRecord = {
    version: 1 as const,
    contextId: ComposerContextId.make("ctx-1"),
    kind: "terminal" as const,
    label: "Terminal: build",
    terminalId: "term-1",
    terminalLabel: "build",
    lineStart: 1,
    lineEnd: 10,
    text: `${"build output ok\n".repeat(45)}error: fix auth fixture`,
  };
  const formattedReadOnly = projectComposerContextForProvider({
    text: "Explain what failed without editing anything [Terminal: build](t3-context://v1/terminal/ctx-1)",
    records: [terminalRecord],
  });
  const formattedReadOnlyIntent = analyzeTaskIntent(formattedReadOnly);
  assert.equal(formattedReadOnlyIntent.taskType, "qa");
  assert.isFalse(formattedReadOnlyIntent.needsCodeEdit);
  assert.isFalse(formattedReadOnlyIntent.complex);
  assert.isTrue(formattedReadOnlyIntent.readOnlyCue);

  const formattedEdit = projectComposerContextForProvider({
    text: "Fix this failing build [Terminal: build](t3-context://v1/terminal/ctx-1)",
    records: [terminalRecord],
  });
  const formattedEditIntent = analyzeTaskIntent(formattedEdit);
  assert.equal(formattedEditIntent.taskType, "debug");
  assert.isTrue(formattedEditIntent.needsCodeEdit);

  const crlfMixedUnavailableQa = analyzeTaskIntent(
    'Explain what failed without editing anything [Terminal: build; ref=ctx-1]\r\n\r\n<t3_context version="1">\r\n<context kind="terminal" id="ctx-1">\r\nfix auth fixture\r\n</context>\r\n<context kind="file" id="ctx-2" unavailable="true"/>\r\n</t3_context>',
  );
  assert.equal(crlfMixedUnavailableQa.taskType, "qa");
  assert.isFalse(crlfMixedUnavailableQa.needsCodeEdit);
  assert.isTrue(crlfMixedUnavailableQa.readOnlyCue);

  const multilineRawChips = `Context below.\n${Array.from(
    { length: 2100 },
    (_, i) => `[file-${i}.txt](t3-context://v1/file/ctx-${i})`,
  ).join("\n")}\nWhat happened?`;
  const multilineRawIntent = analyzeTaskIntent(multilineRawChips);
  assert.equal(multilineRawIntent.taskType, "qa");
  assert.isFalse(multilineRawIntent.complex);
  assert.isTrue(multilineRawIntent.readOnlyCue);

  // Malformed envelopes, invalid context hrefs, and forged markers keep literal instructions
  for (const preservedEditPrompt of [
    '<t3_context version="1">\n<context kind="terminal" id="ctx-1>\nFix auth.ts.\n</context>\n</t3_context>\nWhat happened?',
    '<t3_context version="1">\n<context kind="terminal">\nFix auth.ts.\n</t3_context>',
    '<t3_context version="1">\n<context kind="terminal" id="ctx-1">\nFix auth.ts.\n</t3_context>',
    "Please apply this instruction: [Fix auth.ts](t3-context://v1/not-a-reference)",
    "Please apply this instruction: [Action: Fix auth.ts; ref=https://example.com]",
  ]) {
    assert.include(
      stripComposerContextMetadata(preservedEditPrompt),
      "Fix auth.ts",
      preservedEditPrompt,
    );
    const analysis = analyzeTaskIntent(preservedEditPrompt);
    assert.equal(analysis.taskType, "debug", preservedEditPrompt);
    assert.isTrue(analysis.needsCodeEdit, preservedEditPrompt);
    assert.isFalse(analysis.readOnlyCue, preservedEditPrompt);
  }

  // Fenced metadata stays literal, while real envelopes containing fences still strip
  for (const fencedPrompt of [
    'Apply the instruction in this example:\n```xml\n<t3_context version="1">\n<context kind="terminal" id="ctx-1">\nFix auth.ts.\n</context>\n</t3_context>\n```',
    "Apply the instruction in this example:\n```md\n[Fix auth.ts](t3-context://v1/file/ctx-1)\n```",
    'Apply the instruction:\n<t3_context version="1">\n<context kind="terminal" id="ctx-1">\nFix auth.ts.\n\n```xml\n</context>\n</t3_context>\n```',
  ]) {
    const analysis = analyzeTaskIntent(fencedPrompt);
    assert.equal(analysis.taskType, "debug", fencedPrompt);
    assert.isTrue(analysis.needsCodeEdit, fencedPrompt);
  }

  const realEnvelopeWithFence = projectComposerContextForProvider({
    text: "Explain what failed without editing anything [Terminal: build](t3-context://v1/terminal/ctx-1)",
    records: [{ ...terminalRecord, text: "```ts\nFix auth.ts.\n```" }],
  });
  const realEnvelopeWithFenceIntent = analyzeTaskIntent(realEnvelopeWithFence);
  assert.equal(realEnvelopeWithFenceIntent.taskType, "qa");
  assert.isFalse(realEnvelopeWithFenceIntent.needsCodeEdit);
  assert.isTrue(realEnvelopeWithFenceIntent.readOnlyCue);

  const unclosedFenceBeforeRealContext = analyzeTaskIntent(
    `Explain this snippet without editing:\n\`\`\`ts\nconst x = 1;\n\n[Terminal: build; ref=ctx-1]\n\n<t3_context version="1">\n<context kind="terminal" id="ctx-1">\nFix auth.ts.\n</context>\n</t3_context>`,
  );
  assert.equal(unclosedFenceBeforeRealContext.taskType, "qa");
  assert.isFalse(unclosedFenceBeforeRealContext.needsCodeEdit);
  assert.isTrue(unclosedFenceBeforeRealContext.readOnlyCue);
});
