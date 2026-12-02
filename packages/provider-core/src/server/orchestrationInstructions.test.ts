import { assert, describe, it } from "@effect/vitest";

import {
  T3_CODE_COLLABORATION_OFF_INSTRUCTIONS,
  T3_CODE_CROSS_PROVIDER_ORCHESTRATION_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH,
  T3_CODE_MULTI_AGENT_LEAD_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  t3AcpPromptWithInstructions,
  t3CollaborationInstructions,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("T3 device instructions", () => {
  it("route device work through device_open and give Claude the line that loads the tools", () => {
    for (const intent of [
      "`device_list`",
      "`device_open`",
      "`agent-device`",
      "ssh",
      "`hostId`",
      "`deviceId`",
    ]) {
      assert.include(T3_CODE_DEVICE_TOOL_INSTRUCTIONS, intent);
    }
    // device_open rejects `id`, which is only device_list's field for the device.
    assert.notInclude(T3_CODE_DEVICE_TOOL_INSTRUCTIONS, "`id`");
    assert.notInclude(T3_CODE_DEVICE_TOOL_INSTRUCTIONS, "ToolSearch");
    const loadLine =
      " Load them with ToolSearch `select:mcp__t3-code__device_list,mcp__t3-code__device_open,mcp__t3-code__device_screenshot,mcp__t3-code__device_close`.";
    assert.include(T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH, loadLine);
    assert.equal(
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH.replace(loadLine, ""),
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
    );
  });

  it("open the app before the returned command's snapshots, screenshots and input", () => {
    assert.include(
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
      "its snapshots, screenshots and input need `open <app>` first,",
    );
  });

  it("keep the failure rule from taking over or closing a session another thread holds", () => {
    // agent-device's DEVICE_IN_USE advice is to rerun with the owner's --session or close it first.
    assert.include(
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
      "follow its advice once, but never reuse or close another session unless the user explicitly asked; if it still fails,",
    );
  });

  it("reach OpenCode and Cursor only when the session holds device access", () => {
    assert.include(t3OrchestrationSystemPrompt(true, true), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(t3OrchestrationSystemPrompt(true, false), "## T3 Code devices");
    assert.isUndefined(t3OrchestrationSystemPrompt(false, true));

    const firstRun = (hasDeviceTools: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools,
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
      });
    assert.include(firstRun(true), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(firstRun(false), "## T3 Code devices");

    const laterRun = (deviceInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: true,
        orchestrationDelivered: true,
        deviceInstructionsDelivered,
      });
    assert.include(laterRun(false), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(laterRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(laterRun(true), "Check the login screen.");

    // A provider's own guidance reaches a conversation that already had the rest.
    const providerRun = (providerInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = { interactionMode: "default", hasT3Mcp: true, hasDeviceTools: false } as const;
    const withDevices = t3AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    assert.include(withDevices, T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "## T3 Code devices");
    const withProxy = t3AcpPromptWithInstructions({
      prompt: "Render a chart.",
      state: { ...state, toolExposure: "deferred-proxy" },
    });
    assert.include(withProxy, "including `delegate_task`");
    assert.include(withProxy, "tool_call({ name, arguments })");
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "tool_call(");
  });

  it("adds cross-provider and multi-agent collaboration guidance only when active", () => {
    assert.isUndefined(t3CollaborationInstructions(undefined));
    assert.equal(
      t3CollaborationInstructions("cross-provider"),
      T3_CODE_CROSS_PROVIDER_ORCHESTRATION_INSTRUCTIONS,
    );
    assert.equal(t3CollaborationInstructions("multi-agent"), T3_CODE_MULTI_AGENT_LEAD_INSTRUCTIONS);

    assert.equal(t3OrchestrationSystemPrompt(true, false), T3_CODE_ORCHESTRATION_INSTRUCTIONS);
    assert.include(
      t3OrchestrationSystemPrompt(true, false, "cross-provider") ?? "",
      T3_CODE_CROSS_PROVIDER_ORCHESTRATION_INSTRUCTIONS,
    );
    assert.include(
      t3OrchestrationSystemPrompt(true, false, "multi-agent") ?? "",
      T3_CODE_MULTI_AGENT_LEAD_INSTRUCTIONS,
    );

    const baseState = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
    } as const;
    assert.notInclude(
      t3AcpPromptWithInstructions({ prompt: "Simple fix.", state: baseState }),
      "Cross-provider orchestration",
    );
    const crossAcp = t3AcpPromptWithInstructions({
      prompt: "Delegate across providers.",
      state: { ...baseState, collaborationMode: "cross-provider" },
      previousState: baseState,
    });
    assert.include(crossAcp, T3_CODE_CROSS_PROVIDER_ORCHESTRATION_INSTRUCTIONS);

    const promptFirst = t3OrchestrationPrompt({
      prompt: "Coordinate.",
      hasT3Mcp: true,
      hasDeviceTools: false,
      orchestrationDelivered: true,
      deviceInstructionsDelivered: false,
      collaborationMode: "multi-agent",
      deliveredCollaborationMode: undefined,
    });
    assert.include(promptFirst, T3_CODE_MULTI_AGENT_LEAD_INSTRUCTIONS);
    assert.notInclude(promptFirst, T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(
      t3OrchestrationPrompt({
        prompt: "Follow up.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        collaborationMode: "multi-agent",
        deliveredCollaborationMode: "multi-agent",
      }),
      "Follow up.",
    );

    // Review policy guidance appears for always, when-writing, and off.
    assert.include(
      t3CollaborationInstructions("multi-agent", { mode: "always", maxReviewRounds: 2 }) ?? "",
      "always obtain an independent verification/review before answering (up to 2 review round(s))",
    );
    assert.include(
      t3CollaborationInstructions("cross-provider", { mode: "when-writing", maxReviewRounds: 2 }) ??
        "",
      "when changes modify files or touch complex logic (up to 2 review round(s))",
    );
    assert.include(
      t3CollaborationInstructions("multi-agent", { mode: "off", maxReviewRounds: 1 }) ?? "",
      "do not spawn an extra independent review step",
    );

    // Switching from Lead to Manual injects direct-execution notice once in ACP and prompt providers.
    const acpLeadState = {
      ...baseState,
      collaborationMode: "multi-agent" as const,
      reviewPolicy: { mode: "always" as const, maxReviewRounds: 2 },
    };
    const acpReviewChanged = t3AcpPromptWithInstructions({
      prompt: "Continue.",
      state: {
        ...acpLeadState,
        reviewPolicy: { mode: "off", maxReviewRounds: 2 },
      },
      previousState: acpLeadState,
    });
    assert.include(acpReviewChanged, "do not spawn an extra independent review step");

    const acpBackToManual = t3AcpPromptWithInstructions({
      prompt: "Answer directly.",
      state: baseState,
      previousState: acpLeadState,
    });
    assert.include(acpBackToManual, T3_CODE_COLLABORATION_OFF_INSTRUCTIONS);
    assert.equal(
      t3AcpPromptWithInstructions({
        prompt: "Still manual.",
        state: baseState,
        previousState: baseState,
      }),
      "Still manual.",
    );

    const promptBackToManual = t3OrchestrationPrompt({
      prompt: "Answer directly.",
      hasT3Mcp: true,
      hasDeviceTools: false,
      orchestrationDelivered: true,
      deviceInstructionsDelivered: false,
      collaborationMode: undefined,
      deliveredCollaborationMode: "cross-provider",
      reviewPolicy: undefined,
      deliveredReviewPolicy: { mode: "always", maxReviewRounds: 2 },
    });
    assert.include(promptBackToManual, T3_CODE_COLLABORATION_OFF_INSTRUCTIONS);
    assert.equal(
      t3OrchestrationPrompt({
        prompt: "Still manual.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        collaborationMode: undefined,
        deliveredCollaborationMode: undefined,
      }),
      "Still manual.",
    );

    // Resumed or compacted native sessions with unknown prior collaboration state still retract Lead instructions once.
    const acpRetractedUnknown = t3AcpPromptWithInstructions({
      prompt: "Resumed in manual.",
      state: baseState,
      retractCollaborationIfOff: true,
    });
    assert.include(acpRetractedUnknown, T3_CODE_COLLABORATION_OFF_INSTRUCTIONS);

    const promptRetractedUnknown = t3OrchestrationPrompt({
      prompt: "Resumed in manual.",
      hasT3Mcp: true,
      hasDeviceTools: false,
      orchestrationDelivered: true,
      deviceInstructionsDelivered: false,
      collaborationMode: undefined,
      deliveredCollaborationMode: undefined,
      collaborationUnknown: true,
    });
    assert.include(promptRetractedUnknown, T3_CODE_COLLABORATION_OFF_INSTRUCTIONS);
  });
});
