import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ExecutionEnvironmentCapabilities,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  getLeadModelIneligibilityReason,
  getSavedLeadSelectionIneligibilityReason,
  hasIneligibleSavedLeadSelection,
  isLeadModelIneligibleForTargets,
  supportsLeadMultiAgentRouting,
  supportsMultiAgentRouting,
} from "./autoOrchestration.ts";

const legacyCapabilities: ExecutionEnvironmentCapabilities = {
  repositoryIdentity: true,
  autoRouting: true,
  multiAgentRouting: true,
};

const leadOnlyCapabilities: ExecutionEnvironmentCapabilities = {
  repositoryIdentity: true,
  autoRouting: true,
  leadMultiAgentRouting: true,
};

const leadAndLegacyCapabilities: ExecutionEnvironmentCapabilities = {
  repositoryIdentity: true,
  autoRouting: true,
  multiAgentRouting: true,
  leadMultiAgentRouting: true,
};

describe("supportsMultiAgentRouting", () => {
  it("gates legacy servers to projects without tracked folders", () => {
    expect(supportsMultiAgentRouting(legacyCapabilities)).toBe(true);
    expect(supportsMultiAgentRouting(legacyCapabilities, { trackedFolders: [] })).toBe(true);
    expect(
      supportsMultiAgentRouting(legacyCapabilities, {
        trackedFolders: [{ name: "api", path: "/repo/api" }],
      }),
    ).toBe(false);
  });

  it("allows Lead-capable servers with or without tracked folders", () => {
    expect(supportsMultiAgentRouting(leadOnlyCapabilities)).toBe(true);
    expect(
      supportsMultiAgentRouting(leadOnlyCapabilities, {
        trackedFolders: [{ name: "api", path: "/repo/api" }],
      }),
    ).toBe(true);
    expect(
      supportsMultiAgentRouting(leadAndLegacyCapabilities, {
        trackedFolders: [{ name: "api", path: "/repo/api" }],
      }),
    ).toBe(true);
  });

  it("returns false when neither Multi-Agent capability is advertised", () => {
    expect(supportsMultiAgentRouting(null)).toBe(false);
    expect(supportsMultiAgentRouting({ repositoryIdentity: true, autoRouting: true })).toBe(false);
  });
});

describe("supportsLeadMultiAgentRouting", () => {
  it("returns true only when leadMultiAgentRouting is advertised", () => {
    expect(supportsLeadMultiAgentRouting(leadOnlyCapabilities)).toBe(true);
    expect(supportsLeadMultiAgentRouting(leadAndLegacyCapabilities)).toBe(true);
    expect(supportsLeadMultiAgentRouting(legacyCapabilities)).toBe(false);
    expect(supportsLeadMultiAgentRouting({ repositoryIdentity: true, autoRouting: true })).toBe(
      false,
    );
    expect(supportsLeadMultiAgentRouting(null)).toBe(false);
    expect(supportsLeadMultiAgentRouting(undefined)).toBe(false);
  });
});

describe("multi-environment Lead eligibility", () => {
  const primaryId = EnvironmentId.make("primary");
  const secondaryId = EnvironmentId.make("secondary");
  const openCodeId = ProviderInstanceId.make("opencode");
  const codexId = ProviderInstanceId.make("codex");
  const textGenId = ProviderInstanceId.make("openai-tg");

  it("blocks a shared instance when a secondary Lead server reports supportsMcpTools: false", () => {
    const targets = [
      {
        environmentId: primaryId,
        capabilities: leadAndLegacyCapabilities,
        settings: DEFAULT_SERVER_SETTINGS,
      },
      {
        environmentId: secondaryId,
        capabilities: leadAndLegacyCapabilities,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          autoOrchestration: {
            ...DEFAULT_SERVER_SETTINGS.autoOrchestration,
            plannerModelSelection: { instanceId: openCodeId, model: "opencode/ext" },
          },
        },
      },
    ];
    const providersByEnvironment = new Map([
      [
        primaryId,
        [
          { instanceId: openCodeId, supportsMcpTools: true },
          { instanceId: codexId, supportsMcpTools: true },
        ],
      ],
      [
        secondaryId,
        [
          { instanceId: openCodeId, supportsMcpTools: false },
          { instanceId: codexId, supportsMcpTools: true },
        ],
      ],
    ]);

    expect(
      isLeadModelIneligibleForTargets({
        targets,
        providersByEnvironment,
        instanceId: openCodeId,
      }),
    ).toBe(true);
    expect(
      isLeadModelIneligibleForTargets({
        targets,
        providersByEnvironment,
        instanceId: codexId,
      }),
    ).toBe(false);
    expect(hasIneligibleSavedLeadSelection({ targets, providersByEnvironment })).toBe(true);
  });

  it("enforces Lead MCP eligibility when mixed Lead and legacy environments are in scope", () => {
    const targets = [
      {
        environmentId: primaryId,
        capabilities: legacyCapabilities,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          textGenerators: {
            [textGenId]: {
              kind: "openaiCompatible" as const,
              baseUrl: "https://api.openai.com/v1",
              apiKey: "",
              enabled: true,
            },
          },
        },
      },
      {
        environmentId: secondaryId,
        capabilities: leadAndLegacyCapabilities,
        settings: DEFAULT_SERVER_SETTINGS,
      },
    ];
    const providersByEnvironment = new Map([
      [primaryId, [{ instanceId: openCodeId }, { instanceId: codexId }]],
      [
        secondaryId,
        [
          { instanceId: openCodeId, supportsMcpTools: false },
          { instanceId: codexId, supportsMcpTools: true },
        ],
      ],
    ]);

    expect(
      isLeadModelIneligibleForTargets({
        targets,
        providersByEnvironment,
        instanceId: openCodeId,
        referenceTextGenerators: targets[0]!.settings.textGenerators,
      }),
    ).toBe(true);
    expect(
      isLeadModelIneligibleForTargets({
        targets,
        providersByEnvironment,
        instanceId: textGenId,
        referenceTextGenerators: targets[0]!.settings.textGenerators,
      }),
    ).toBe(true);
    expect(
      isLeadModelIneligibleForTargets({
        targets,
        providersByEnvironment,
        instanceId: codexId,
        referenceTextGenerators: targets[0]!.settings.textGenerators,
      }),
    ).toBe(false);
    expect(hasIneligibleSavedLeadSelection({ targets, providersByEnvironment })).toBe(false);

    // A non-MCP provider on a legacy-only server must not block an MCP-capable Lead server.
    const reversedProviders = new Map([
      [primaryId, [{ instanceId: openCodeId, supportsMcpTools: false }]],
      [secondaryId, [{ instanceId: openCodeId, supportsMcpTools: true }]],
    ]);
    expect(
      isLeadModelIneligibleForTargets({
        targets,
        providersByEnvironment: reversedProviders,
        instanceId: openCodeId,
      }),
    ).toBe(false);
  });

  it("does not apply Lead restrictions when all targets in scope are legacy", () => {
    const targets = [
      {
        environmentId: primaryId,
        capabilities: legacyCapabilities,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          textGenerators: {
            [textGenId]: {
              kind: "openaiCompatible" as const,
              baseUrl: "https://api.openai.com/v1",
              apiKey: "",
              enabled: true,
            },
          },
        },
      },
    ];
    const providersByEnvironment = new Map([
      [primaryId, [{ instanceId: openCodeId, supportsMcpTools: false }]],
    ]);

    expect(
      isLeadModelIneligibleForTargets({
        targets,
        providersByEnvironment,
        instanceId: openCodeId,
        referenceTextGenerators: targets[0]!.settings.textGenerators,
      }),
    ).toBe(false);
    expect(
      isLeadModelIneligibleForTargets({
        targets,
        providersByEnvironment,
        instanceId: textGenId,
        referenceTextGenerators: targets[0]!.settings.textGenerators,
      }),
    ).toBe(false);
    expect(hasIneligibleSavedLeadSelection({ targets, providersByEnvironment })).toBe(false);
  });

  it("blocks providers missing from a loaded Lead catalog while ignoring unloaded catalogs", () => {
    const targets = [
      {
        environmentId: primaryId,
        capabilities: legacyCapabilities,
        settings: DEFAULT_SERVER_SETTINGS,
      },
      {
        environmentId: secondaryId,
        capabilities: leadAndLegacyCapabilities,
        settings: DEFAULT_SERVER_SETTINGS,
      },
    ];
    const mixedCatalogs = new Map([
      [primaryId, [{ instanceId: openCodeId }, { instanceId: codexId }]],
      [secondaryId, [{ instanceId: codexId, supportsMcpTools: true }]],
    ]);

    expect(
      getLeadModelIneligibilityReason({
        targets,
        providersByEnvironment: mixedCatalogs,
        instanceId: openCodeId,
      }),
    ).toBe("unavailable");
    expect(
      isLeadModelIneligibleForTargets({
        targets,
        providersByEnvironment: mixedCatalogs,
        instanceId: openCodeId,
      }),
    ).toBe(true);
    expect(
      getLeadModelIneligibilityReason({
        targets,
        providersByEnvironment: mixedCatalogs,
        instanceId: codexId,
      }),
    ).toBeNull();
    expect(
      hasIneligibleSavedLeadSelection({ targets, providersByEnvironment: mixedCatalogs }),
    ).toBe(false);

    const unloadedLeadCatalog = new Map([
      [primaryId, [{ instanceId: openCodeId }, { instanceId: codexId }]],
      [secondaryId, []],
    ]);
    expect(
      getLeadModelIneligibilityReason({
        targets,
        providersByEnvironment: unloadedLeadCatalog,
        instanceId: openCodeId,
      }),
    ).toBeNull();

    const thirdId = EnvironmentId.make("third");
    const dualLeadTargets = [
      {
        environmentId: primaryId,
        capabilities: leadAndLegacyCapabilities,
        settings: DEFAULT_SERVER_SETTINGS,
      },
      {
        environmentId: secondaryId,
        capabilities: leadAndLegacyCapabilities,
        settings: DEFAULT_SERVER_SETTINGS,
      },
      {
        environmentId: thirdId,
        capabilities: leadAndLegacyCapabilities,
        settings: DEFAULT_SERVER_SETTINGS,
      },
    ];
    const reasonPrecedence = new Map([
      [primaryId, [{ instanceId: openCodeId, supportsMcpTools: true }, { instanceId: codexId }]],
      [secondaryId, [{ instanceId: codexId, supportsMcpTools: true }]],
      [
        thirdId,
        [
          { instanceId: openCodeId, supportsMcpTools: false },
          { instanceId: codexId, supportsMcpTools: true },
        ],
      ],
    ]);
    expect(
      getLeadModelIneligibilityReason({
        targets: dualLeadTargets,
        providersByEnvironment: reasonPrecedence,
        instanceId: openCodeId,
      }),
    ).toBe("unsupported_mcp");
  });

  it("blocks models missing on a second Lead server even when both share the same provider ID", () => {
    const sharedProviderLeadTargets = [
      {
        environmentId: primaryId,
        capabilities: leadAndLegacyCapabilities,
        settings: DEFAULT_SERVER_SETTINGS,
      },
      {
        environmentId: secondaryId,
        capabilities: leadAndLegacyCapabilities,
        settings: DEFAULT_SERVER_SETTINGS,
      },
    ];
    const sharedCatalogs = new Map([
      [
        primaryId,
        [
          {
            instanceId: codexId,
            driver: ProviderDriverKind.make("codex"),
            supportsMcpTools: true,
            models: [
              { slug: "model-a", name: "Model A" },
              { slug: "gpt-5.4", name: "GPT-5.4", aliases: ["gpt54"] },
            ],
          },
        ],
      ],
      [
        secondaryId,
        [
          {
            instanceId: codexId,
            driver: ProviderDriverKind.make("codex"),
            supportsMcpTools: true,
            models: [
              { slug: "model-b", name: "Model B" },
              { slug: "gpt-5.4", name: "GPT-5.4", aliases: ["gpt54"] },
            ],
          },
        ],
      ],
    ]);

    expect(
      getLeadModelIneligibilityReason({
        targets: sharedProviderLeadTargets,
        providersByEnvironment: sharedCatalogs,
        instanceId: codexId,
        model: "model-a",
      }),
    ).toBe("unavailable");
    expect(
      getLeadModelIneligibilityReason({
        targets: sharedProviderLeadTargets,
        providersByEnvironment: sharedCatalogs,
        instanceId: codexId,
        model: "model-b",
      }),
    ).toBe("unavailable");
    expect(
      getLeadModelIneligibilityReason({
        targets: sharedProviderLeadTargets,
        providersByEnvironment: sharedCatalogs,
        instanceId: codexId,
        model: "gpt-5.4",
      }),
    ).toBeNull();
    expect(
      getLeadModelIneligibilityReason({
        targets: sharedProviderLeadTargets,
        providersByEnvironment: sharedCatalogs,
        instanceId: codexId,
        model: "gpt54",
      }),
    ).toBeNull();
  });

  it("reports saved Lead models missing from a Lead environment catalog in scope", () => {
    const savedSelection = { instanceId: codexId, model: "gpt-5.4" };
    const bothRetainCatalogs = new Map([
      [
        primaryId,
        [
          {
            instanceId: codexId,
            driver: ProviderDriverKind.make("codex"),
            supportsMcpTools: true,
            models: [{ slug: "gpt-5.4", name: "GPT-5.4" }],
          },
        ],
      ],
      [
        secondaryId,
        [
          {
            instanceId: codexId,
            driver: ProviderDriverKind.make("codex"),
            supportsMcpTools: true,
            models: [{ slug: "gpt-5.4", name: "GPT-5.4" }],
          },
        ],
      ],
    ]);
    const removedFromSecondaryCatalogs = new Map([
      [
        primaryId,
        [
          {
            instanceId: codexId,
            driver: ProviderDriverKind.make("codex"),
            supportsMcpTools: true,
            models: [{ slug: "gpt-5.4", name: "GPT-5.4" }],
          },
        ],
      ],
      [
        secondaryId,
        [
          {
            instanceId: codexId,
            driver: ProviderDriverKind.make("codex"),
            supportsMcpTools: true,
            models: [{ slug: "model-b", name: "Model B" }],
          },
        ],
      ],
    ]);

    const targets = [
      {
        environmentId: primaryId,
        capabilities: leadOnlyCapabilities,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          autoOrchestration: {
            ...DEFAULT_SERVER_SETTINGS.autoOrchestration,
            plannerModelSelection: savedSelection,
          },
        },
      },
      {
        environmentId: secondaryId,
        capabilities: leadOnlyCapabilities,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          autoOrchestration: {
            ...DEFAULT_SERVER_SETTINGS.autoOrchestration,
            plannerModelSelection: savedSelection,
          },
        },
      },
    ];

    expect(
      getSavedLeadSelectionIneligibilityReason({
        targets,
        providersByEnvironment: bothRetainCatalogs,
      }),
    ).toBeNull();
    expect(
      hasIneligibleSavedLeadSelection({
        targets,
        providersByEnvironment: bothRetainCatalogs,
      }),
    ).toBe(false);

    expect(
      getSavedLeadSelectionIneligibilityReason({
        targets,
        providersByEnvironment: removedFromSecondaryCatalogs,
      }),
    ).toBe("unavailable");
    expect(
      hasIneligibleSavedLeadSelection({
        targets,
        providersByEnvironment: removedFromSecondaryCatalogs,
      }),
    ).toBe(true);

    const mixedMcpAndUnavailableTargets = [
      {
        ...targets[0]!,
        settings: {
          ...targets[0]!.settings,
          autoOrchestration: {
            ...targets[0]!.settings.autoOrchestration,
            plannerModelSelection: { instanceId: openCodeId, model: "opencode/ext" },
          },
        },
      },
      targets[1]!,
    ];
    const mixedMcpCatalogs = new Map([
      [
        primaryId,
        [
          {
            instanceId: openCodeId,
            driver: ProviderDriverKind.make("opencode"),
            supportsMcpTools: false,
            models: [{ slug: "opencode/ext", name: "OpenCode Ext" }],
          },
        ],
      ],
      [
        secondaryId,
        [
          {
            instanceId: codexId,
            driver: ProviderDriverKind.make("codex"),
            supportsMcpTools: true,
            models: [{ slug: "model-b", name: "Model B" }],
          },
        ],
      ],
    ]);

    expect(
      getSavedLeadSelectionIneligibilityReason({
        targets: mixedMcpAndUnavailableTargets,
        providersByEnvironment: mixedMcpCatalogs,
      }),
    ).toBe("unsupported_mcp");
  });
});
