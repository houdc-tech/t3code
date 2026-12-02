import { DEFAULT_SERVER_SETTINGS, type ServerSettingsPatch } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { Children, mocks, providersAtom } = vi.hoisted(() => ({
  providersAtom: Symbol("providersByEnvironmentAtom"),
  Children: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    branchNaming: { onChange: (_patch: ServerSettingsPatch) => {} },
    updateSettings: vi.fn(),
    alert: vi.fn(),
    targets: [] as ReturnType<typeof environment>[],
    providersByEnvironment: new Map<string, readonly unknown[]>(),
    readOnly: new Set<string>(),
    projectSelected: false,
    trackedFolders: undefined as ReadonlyArray<{ name: string; path: string }> | undefined,
  },
}));

vi.mock("react-native", () => ({
  View: Children,
  Alert: { alert: mocks.alert },
  Pressable: ({
    children,
    disabled,
    onPress,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    disabled?: boolean;
    onPress: () => void;
    accessibilityLabel?: string;
  }) => (
    <button disabled={disabled} onClick={onPress} aria-label={accessibilityLabel}>
      {children}
    </button>
  ),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) =>
    atom === providersAtom ? mocks.providersByEnvironment : AsyncResult.success({}),
  useAtomSet: () => () => {},
}));
vi.mock("../../state/preferences", () => ({
  mobilePreferencesAtom: {},
  saveMobilePreferences: {},
}));
vi.mock("./components/AutoSettleDaysField", () => ({ AutoSettleDaysField: () => null }));
vi.mock("./components/IssueTrackerSection", () => ({ IssueTrackerSection: () => null }));
vi.mock("./components/SourceControlProvidersSection", () => ({
  SourceControlProvidersSection: () => null,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({}) }));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: () => true,
  useEnvironmentsWithScope: () =>
    new Set(
      mocks.targets
        .map((target) => target.environmentId)
        .filter((environmentId) => !mocks.readOnly.has(environmentId)),
    ),
}));
vi.mock("../../state/server", () => ({ serverEnvironment: { updateSettings: {} } }));
vi.mock("../../state/environments", () => ({ useEnvironments: () => ({ environments: [] }) }));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: { providersByEnvironmentAtom: providersAtom },
}));
vi.mock("../../components/ui/NumberField", () => ({ NumberField: () => null }));
vi.mock("../../components/ui/ListRow", () => ({
  ListRow: ({
    label,
    description,
    disabled,
    onPress,
  }: {
    label: string;
    description?: string;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {description ? `${label} · ${description}` : label}
    </button>
  ),
}));
vi.mock("../../components/ui/ListActionRow", () => ({ ListActionRow: () => null }));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => mocks.updateSettings,
}));
vi.mock("../threads/thread-settings-options", () => ({
  RUNTIME_MODE_CHOICES: [],
  withManagedRuntimeModeLimits: (choices: readonly unknown[]) => choices,
}));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ui/AppText", () => ({ AppText: Children }));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("./components/SettingsScreen", () => ({ SettingsScreen: Children }));
vi.mock("./components/SettingsEnvironmentFilterHeader", () => ({
  useSettingsEnvironmentMenu: () => ({
    title: "Filter",
    icon: "line.3.horizontal.decrease.circle",
    items: [],
  }),
}));
vi.mock("./components/DatabaseStorageNotice", () => ({ DatabaseStorageNotice: () => null }));
vi.mock("./components/SettingsSection", () => ({
  SettingsSection: ({ children, footer }: { children?: ReactNode; footer?: ReactNode }) => (
    <>
      {children}
      {footer ? <p>{footer}</p> : null}
    </>
  ),
}));
vi.mock("../../components/ui/ListChoiceRow", () => ({
  ListChoiceRow: ({
    label,
    description,
    selected,
    disabled,
    onPress,
  }: {
    label: string;
    description?: string;
    selected?: boolean;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button role="radio" aria-checked={selected} disabled={disabled} onClick={onPress}>
      {description ? `${label} · ${description}` : label}
    </button>
  ),
}));
vi.mock("./components/SettingsSwitchRow", () => ({
  SettingsSwitchRow: ({
    label,
    value,
    disabled,
    onValueChange,
  }: {
    label: string;
    value: boolean | null;
    disabled?: boolean;
    onValueChange: (value: boolean) => void;
  }) => (
    <button
      role="switch"
      aria-checked={value ?? "mixed"}
      disabled={disabled}
      onClick={() => onValueChange(!value)}
    >
      {label}
    </button>
  ),
}));
vi.mock("./components/SettingsRow", () => ({ SettingsRow: () => null }));
vi.mock("./components/BranchNamingSettings", () => ({
  BranchNamingSettings: (props: { onChange: (patch: ServerSettingsPatch) => void }) => {
    mocks.branchNaming.onChange = props.onChange;
    return null;
  },
}));
vi.mock("./settings-environment-filter", () => ({
  useSettingsEnvironmentFilter: () => ({
    selectedTargets: mocks.targets,
    projectGroups: [
      {
        key: "project",
        label: "Project",
        members: mocks.targets.map((target) => ({
          project: {
            environmentId: target.environmentId,
            id: "project",
            ...(mocks.trackedFolders === undefined ? {} : { trackedFolders: mocks.trackedFolders }),
          },
        })),
      },
    ],
    selectedProjectKey: mocks.projectSelected ? "project" : null,
  }),
}));

import {
  SettingsOrchestrationRouteScreen,
  SettingsThreadsRouteScreen,
  SettingsWorktreesRouteScreen,
} from "./SettingsServerControlsRouteScreen";

function environment(environmentId: string, label: string) {
  return {
    environmentId,
    label,
    connection: { phase: "connected" },
    serverConfig: {
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        defaultAutoPull: false,
        sidebarAutoSettleOnMerge: false,
      },
      environment: {
        capabilities: { projectSettingsOverrides: true, threadAutoSettlement: true },
      },
    },
  };
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  mocks.targets = [environment("local", "Local")];
  mocks.providersByEnvironment = new Map();
  mocks.projectSelected = false;
  mocks.trackedFolders = undefined;
  mocks.readOnly = new Set();
  mocks.alert.mockReset();
  mocks.updateSettings.mockReset();
  mocks.updateSettings.mockResolvedValue(AsyncResult.success(undefined));
});

afterEach(() => {
  act(() => root.unmount());
});

describe("SettingsServerControlsRouteScreen", () => {
  it("sends a draft saved during a pending write once that write settles", async () => {
    const pending = Promise.withResolvers<AsyncResult.Success<void>>();
    mocks.updateSettings.mockReturnValueOnce(pending.promise);
    act(() => root.render(<SettingsWorktreesRouteScreen />));

    act(() => mocks.branchNaming.onChange({ branchNamingMode: "custom" }));
    act(() => mocks.branchNaming.onChange({ branchNameInstructions: "Use issue IDs." }));
    expect(mocks.updateSettings).toHaveBeenCalledOnce();

    await act(async () => pending.resolve(AsyncResult.success(undefined)));

    expect(mocks.updateSettings).toHaveBeenCalledTimes(2);
    expect(mocks.updateSettings).toHaveBeenLastCalledWith({
      environmentId: "local",
      input: {
        patch: { branchNamingMode: "custom", branchNameInstructions: "Use issue IDs." },
      },
    });
  });

  it("holds auto-settle changes until a pending project override write settles", async () => {
    mocks.projectSelected = true;
    const pending = Promise.withResolvers<AsyncResult.Success<void>>();
    mocks.updateSettings.mockReturnValueOnce(pending.promise);
    act(() => root.render(<SettingsThreadsRouteScreen />));
    const toggle = (label: string) =>
      [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
        (button) => button.textContent === label,
      )!;

    act(() => toggle("Agent browser access").click());
    act(() => toggle("Auto-settle merged threads").click());

    // Both rewrite the whole project override, so a second write planned now would drop the first.
    expect(mocks.updateSettings).toHaveBeenCalledOnce();
    await act(async () => pending.resolve(AsyncResult.success(undefined)));
  });

  it("disables auto-settle when a selected environment cannot save settings", () => {
    const remote = environment("remote", "Remote");
    // Auto-settle rows skip a server without auto-settlement, but the page still saves to it.
    remote.serverConfig.environment.capabilities.threadAutoSettlement = false;
    mocks.targets = [environment("local", "Local"), remote];
    mocks.readOnly = new Set(["remote"]);
    act(() => root.render(<SettingsThreadsRouteScreen />));

    const autoSettle = [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
      (button) => button.textContent === "Auto-settle merged threads",
    )!;
    expect(autoSettle.disabled).toBe(true);
  });

  it("renders orchestration settings on SettingsOrchestrationRouteScreen with sparse patches", async () => {
    const local = environment("local", "Local");
    (local.serverConfig.environment.capabilities as Record<string, unknown>).autoRouting = true;
    (local.serverConfig.environment.capabilities as Record<string, unknown>).multiAgentRouting =
      true;
    mocks.targets = [local];

    act(() => root.render(<SettingsThreadsRouteScreen />));
    const threadSwitches = [
      ...container.querySelectorAll<HTMLButtonElement>('[role="switch"]'),
    ].map((button) => button.textContent);
    expect(threadSwitches).not.toContain("Enable Auto Orchestration");

    act(() => root.render(<SettingsOrchestrationRouteScreen />));
    const runtimeRetry = [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
      (button) => button.textContent === "Retry safe runtime failures",
    );
    expect(runtimeRetry).toBeDefined();
    await act(async () => runtimeRetry!.click());
    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: "local",
      input: { patch: { autoOrchestration: { fallbackOnRuntimeFailure: false } } },
    });
  });

  it("disables Multi-Agent in project-scoped orchestration settings when tracked folders run on a legacy server", () => {
    mocks.projectSelected = true;
    mocks.trackedFolders = [{ name: "api", path: "/repo/api" }];

    const legacy = environment("local", "Local");
    (legacy.serverConfig.environment.capabilities as Record<string, unknown>).autoRouting = true;
    (legacy.serverConfig.environment.capabilities as Record<string, unknown>).multiAgentRouting =
      true;
    mocks.targets = [legacy];

    act(() => root.render(<SettingsOrchestrationRouteScreen />));
    const legacyMultiRadio = [
      ...container.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
    ].find((button) => button.textContent === "Multi-Agent")!;
    const legacyEscalateSwitch = [
      ...container.querySelectorAll<HTMLButtonElement>('[role="switch"]'),
    ].find((button) => button.textContent === "Escalate complex requests")!;
    expect(legacyMultiRadio.disabled).toBe(true);
    expect(legacyEscalateSwitch.disabled).toBe(true);
  });

  it("enables Multi-Agent in project-scoped orchestration settings when tracked folders run on a Lead server", () => {
    mocks.projectSelected = true;
    mocks.trackedFolders = [{ name: "api", path: "/repo/api" }];

    const lead = environment("local", "Local");
    (lead.serverConfig.environment.capabilities as Record<string, unknown>).autoRouting = true;
    (lead.serverConfig.environment.capabilities as Record<string, unknown>).multiAgentRouting =
      true;
    (lead.serverConfig.environment.capabilities as Record<string, unknown>).leadMultiAgentRouting =
      true;
    mocks.targets = [lead];

    act(() => root.render(<SettingsOrchestrationRouteScreen />));
    const leadMultiRadio = [
      ...container.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
    ].find((button) => button.textContent === "Multi-Agent")!;
    const leadEscalateSwitch = [
      ...container.querySelectorAll<HTMLButtonElement>('[role="switch"]'),
    ].find((button) => button.textContent === "Escalate complex requests")!;
    expect(leadMultiRadio.disabled).toBe(false);
    expect(leadEscalateSwitch.disabled).toBe(false);
  });

  it("uses text-generation planner options on legacy servers in SettingsOrchestrationRouteScreen", () => {
    const legacy = environment("local", "Local");
    (legacy.serverConfig.environment.capabilities as Record<string, unknown>).autoRouting = true;
    (legacy.serverConfig.environment.capabilities as Record<string, unknown>).multiAgentRouting =
      true;
    mocks.targets = [legacy];
    mocks.providersByEnvironment = new Map([
      [
        "local",
        [
          {
            instanceId: "codex",
            driver: "codex",
            enabled: true,
            supportsTextGeneration: true,
            models: [{ slug: "gpt-5.4", name: "GPT-5.4" }],
          },
          {
            instanceId: "agentOnly",
            driver: "opencode",
            displayName: "AgentOnly",
            enabled: true,
            supportsTextGeneration: false,
            models: [{ slug: "agent-model", name: "Agent Model" }],
          },
        ],
      ],
    ]);

    act(() => root.render(<SettingsOrchestrationRouteScreen />));
    const plannerRow = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Multi-Agent planner · Built-in plan",
    );
    expect(plannerRow).toBeDefined();
    act(() => plannerRow!.click());

    const choices = [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')].map(
      (button) => button.textContent,
    );
    expect(choices).toContain("Built-in plan");
    expect(choices).toContain("Codex · GPT-5.4");
    expect(choices).not.toContain("AgentOnly · Agent Model");
  });

  it("uses all agent options for lead model on Lead servers in SettingsOrchestrationRouteScreen", () => {
    const lead = environment("local", "Local");
    (lead.serverConfig.environment.capabilities as Record<string, unknown>).autoRouting = true;
    (lead.serverConfig.environment.capabilities as Record<string, unknown>).multiAgentRouting =
      true;
    (lead.serverConfig.environment.capabilities as Record<string, unknown>).leadMultiAgentRouting =
      true;
    mocks.targets = [lead];
    mocks.providersByEnvironment = new Map([
      [
        "local",
        [
          {
            instanceId: "codex",
            driver: "codex",
            enabled: true,
            supportsTextGeneration: true,
            models: [{ slug: "gpt-5.4", name: "GPT-5.4" }],
          },
          {
            instanceId: "agentOnly",
            driver: "opencode",
            displayName: "AgentOnly",
            enabled: true,
            supportsTextGeneration: false,
            models: [{ slug: "agent-model", name: "Agent Model" }],
          },
        ],
      ],
    ]);

    act(() => root.render(<SettingsOrchestrationRouteScreen />));
    const leadRow = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Multi-Agent lead model · Automatic (prefer Orchestrator)",
    );
    expect(leadRow).toBeDefined();
    act(() => leadRow!.click());

    const choices = [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')].map(
      (button) => button.textContent,
    );
    expect(choices).toContain("Automatic (prefer Orchestrator)");
    expect(choices).toContain("Codex · GPT-5.4");
    expect(choices).toContain("AgentOnly · Agent Model");
  });

  it("disables providers without MCP tools in Lead picker and warns if pre-selected on mobile", () => {
    const lead = environment("local", "Local");
    (lead.serverConfig.environment.capabilities as Record<string, unknown>).autoRouting = true;
    (lead.serverConfig.environment.capabilities as Record<string, unknown>).multiAgentRouting =
      true;
    (lead.serverConfig.environment.capabilities as Record<string, unknown>).leadMultiAgentRouting =
      true;
    lead.serverConfig.settings.autoOrchestration = {
      ...DEFAULT_SERVER_SETTINGS.autoOrchestration,
      plannerModelSelection: { instanceId: "opencode-ext" as never, model: "ext-model" },
    };
    mocks.targets = [lead];
    mocks.providersByEnvironment = new Map([
      [
        "local",
        [
          {
            instanceId: "codex",
            driver: "codex",
            enabled: true,
            supportsTextGeneration: true,
            models: [{ slug: "gpt-5.4", name: "GPT-5.4" }],
          },
          {
            instanceId: "opencode-ext",
            driver: "opencode",
            displayName: "OpenCode External",
            enabled: true,
            supportsTextGeneration: false,
            supportsMcpTools: false,
            models: [{ slug: "ext-model", name: "External Model" }],
          },
        ],
      ],
    ]);

    act(() => root.render(<SettingsOrchestrationRouteScreen />));
    expect(container.textContent).toContain(
      "Selected lead provider does not expose T3 MCP delegation tools; Multi-Agent runs will fall back to another eligible provider.",
    );

    const leadRow = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
      button.textContent?.includes("Multi-Agent lead model · OpenCode External · External Model"),
    );
    expect(leadRow).toBeDefined();
    act(() => leadRow!.click());

    const externalChoice = [
      ...container.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
    ].find((button) => button.textContent?.includes("OpenCode External · External Model"));
    expect(externalChoice).toBeDefined();
    expect(externalChoice!.disabled).toBe(true);
    expect(externalChoice!.textContent).toContain(
      "Cannot lead Multi-Agent runs: this provider does not expose T3 MCP delegation tools.",
    );
    act(() => externalChoice!.click());
    expect(mocks.updateSettings).not.toHaveBeenCalled();

    const codexChoice = [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(
      (button) => button.textContent === "Codex · GPT-5.4",
    );
    expect(codexChoice?.disabled).toBe(false);
    act(() => codexChoice!.click());
    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: "local",
      input: {
        patch: {
          autoOrchestration: {
            plannerModelSelection: { instanceId: "codex", model: "gpt-5.4" },
          },
        },
      },
    });
  });

  it("blocks saving a shared Lead model when a second Lead environment reports supportsMcpTools: false", () => {
    const primary = environment("local", "Local");
    (primary.serverConfig.environment.capabilities as Record<string, unknown>).autoRouting = true;
    (primary.serverConfig.environment.capabilities as Record<string, unknown>).multiAgentRouting =
      true;
    (
      primary.serverConfig.environment.capabilities as Record<string, unknown>
    ).leadMultiAgentRouting = true;

    const remote = environment("remote", "Remote");
    (remote.serverConfig.environment.capabilities as Record<string, unknown>).autoRouting = true;
    (remote.serverConfig.environment.capabilities as Record<string, unknown>).multiAgentRouting =
      true;
    (
      remote.serverConfig.environment.capabilities as Record<string, unknown>
    ).leadMultiAgentRouting = true;
    remote.serverConfig.settings.autoOrchestration = {
      ...DEFAULT_SERVER_SETTINGS.autoOrchestration,
      plannerModelSelection: { instanceId: "opencode" as never, model: "opencode/ext" },
    };

    mocks.targets = [primary, remote];
    mocks.providersByEnvironment = new Map([
      [
        "local",
        [
          {
            instanceId: "codex",
            driver: "codex",
            enabled: true,
            supportsTextGeneration: true,
            supportsMcpTools: true,
            models: [{ slug: "gpt-5.4", name: "GPT-5.4" }],
          },
          {
            instanceId: "opencode",
            driver: "opencode",
            displayName: "OpenCode",
            enabled: true,
            supportsTextGeneration: true,
            supportsMcpTools: true,
            models: [{ slug: "opencode/ext", name: "OpenCode Model" }],
          },
        ],
      ],
      [
        "remote",
        [
          {
            instanceId: "codex",
            driver: "codex",
            enabled: true,
            supportsTextGeneration: true,
            supportsMcpTools: true,
            models: [{ slug: "gpt-5.4", name: "GPT-5.4" }],
          },
          {
            instanceId: "opencode",
            driver: "opencode",
            displayName: "OpenCode",
            enabled: true,
            supportsTextGeneration: true,
            supportsMcpTools: false,
            models: [{ slug: "opencode/ext", name: "OpenCode Model" }],
          },
        ],
      ],
    ]);

    act(() => root.render(<SettingsOrchestrationRouteScreen />));
    expect(container.textContent).toContain(
      "Selected lead provider does not expose T3 MCP delegation tools; Multi-Agent runs will fall back to another eligible provider.",
    );

    const leadRow = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
      button.textContent?.includes("Multi-Agent lead model · Automatic (prefer Orchestrator)"),
    );
    expect(leadRow).toBeDefined();
    act(() => leadRow!.click());

    const openCodeChoice = [
      ...container.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
    ].find((button) => button.textContent?.includes("OpenCode · OpenCode Model"));
    expect(openCodeChoice).toBeDefined();
    expect(openCodeChoice!.disabled).toBe(true);
    expect(openCodeChoice!.textContent).toContain(
      "Cannot lead Multi-Agent runs: this provider does not expose T3 MCP delegation tools.",
    );
    act(() => openCodeChoice!.click());
    expect(mocks.updateSettings).not.toHaveBeenCalled();

    const codexChoice = [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(
      (button) => button.textContent === "Codex · GPT-5.4",
    );
    expect(codexChoice?.disabled).toBe(false);
    act(() => codexChoice!.click());
    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: "local",
      input: {
        patch: {
          autoOrchestration: {
            plannerModelSelection: { instanceId: "codex", model: "gpt-5.4" },
          },
        },
      },
    });
    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: "remote",
      input: {
        patch: {
          autoOrchestration: {
            plannerModelSelection: { instanceId: "codex", model: "gpt-5.4" },
          },
        },
      },
    });
  });

  it("keeps the MCP Lead guard active when mixed Lead and legacy environments are selected", () => {
    const legacy = environment("local", "Local");
    (legacy.serverConfig.environment.capabilities as Record<string, unknown>).autoRouting = true;
    (legacy.serverConfig.environment.capabilities as Record<string, unknown>).multiAgentRouting =
      true;

    const lead = environment("remote", "Remote");
    (lead.serverConfig.environment.capabilities as Record<string, unknown>).autoRouting = true;
    (lead.serverConfig.environment.capabilities as Record<string, unknown>).multiAgentRouting =
      true;
    (lead.serverConfig.environment.capabilities as Record<string, unknown>).leadMultiAgentRouting =
      true;
    lead.serverConfig.settings.autoOrchestration = {
      ...DEFAULT_SERVER_SETTINGS.autoOrchestration,
      plannerModelSelection: { instanceId: "opencode" as never, model: "opencode/ext" },
    };

    mocks.targets = [legacy, lead];
    mocks.providersByEnvironment = new Map([
      [
        "local",
        [
          {
            instanceId: "codex",
            driver: "codex",
            enabled: true,
            supportsTextGeneration: true,
            models: [{ slug: "gpt-5.4", name: "GPT-5.4" }],
          },
          {
            instanceId: "opencode",
            driver: "opencode",
            displayName: "OpenCode",
            enabled: true,
            supportsTextGeneration: true,
            models: [{ slug: "opencode/ext", name: "OpenCode Model" }],
          },
        ],
      ],
      [
        "remote",
        [
          {
            instanceId: "codex",
            driver: "codex",
            enabled: true,
            supportsTextGeneration: true,
            supportsMcpTools: true,
            models: [{ slug: "gpt-5.4", name: "GPT-5.4" }],
          },
          {
            instanceId: "opencode",
            driver: "opencode",
            displayName: "OpenCode",
            enabled: true,
            supportsTextGeneration: true,
            supportsMcpTools: false,
            models: [{ slug: "opencode/ext", name: "OpenCode Model" }],
          },
        ],
      ],
    ]);

    act(() => root.render(<SettingsOrchestrationRouteScreen />));
    expect(container.textContent).toContain(
      "Selected lead provider does not expose T3 MCP delegation tools; Multi-Agent runs will fall back to another eligible provider.",
    );

    const plannerRow = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
      button.textContent?.includes("Multi-Agent planner · Built-in plan"),
    );
    expect(plannerRow).toBeDefined();
    act(() => plannerRow!.click());

    const openCodeChoice = [
      ...container.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
    ].find((button) => button.textContent?.includes("OpenCode · OpenCode Model"));
    expect(openCodeChoice).toBeDefined();
    expect(openCodeChoice!.disabled).toBe(true);
    expect(openCodeChoice!.textContent).toContain(
      "Cannot lead Multi-Agent runs: this provider does not expose T3 MCP delegation tools.",
    );
    act(() => openCodeChoice!.click());
    expect(mocks.updateSettings).not.toHaveBeenCalled();

    const codexChoice = [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(
      (button) => button.textContent === "Codex · GPT-5.4",
    );
    expect(codexChoice?.disabled).toBe(false);
    act(() => codexChoice!.click());
    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: "local",
      input: {
        patch: {
          autoOrchestration: {
            plannerModelSelection: { instanceId: "codex", model: "gpt-5.4" },
          },
        },
      },
    });
    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: "remote",
      input: {
        patch: {
          autoOrchestration: {
            plannerModelSelection: { instanceId: "codex", model: "gpt-5.4" },
          },
        },
      },
    });
  });

  it("blocks saving a Lead model missing on a second Lead environment sharing the same provider ID", () => {
    const primaryLead = environment("local", "Local");
    (primaryLead.serverConfig.environment.capabilities as Record<string, unknown>).autoRouting =
      true;
    (
      primaryLead.serverConfig.environment.capabilities as Record<string, unknown>
    ).multiAgentRouting = true;
    (
      primaryLead.serverConfig.environment.capabilities as Record<string, unknown>
    ).leadMultiAgentRouting = true;

    const secondaryLead = environment("remote", "Remote");
    (secondaryLead.serverConfig.environment.capabilities as Record<string, unknown>).autoRouting =
      true;
    (
      secondaryLead.serverConfig.environment.capabilities as Record<string, unknown>
    ).multiAgentRouting = true;
    (
      secondaryLead.serverConfig.environment.capabilities as Record<string, unknown>
    ).leadMultiAgentRouting = true;

    mocks.targets = [primaryLead, secondaryLead];
    mocks.providersByEnvironment = new Map([
      [
        "local",
        [
          {
            instanceId: "codex",
            driver: "codex",
            enabled: true,
            supportsTextGeneration: true,
            supportsMcpTools: true,
            models: [
              { slug: "model-a", name: "Model A" },
              { slug: "gpt-5.4", name: "GPT-5.4" },
            ],
          },
        ],
      ],
      [
        "remote",
        [
          {
            instanceId: "codex",
            driver: "codex",
            enabled: true,
            supportsTextGeneration: true,
            supportsMcpTools: true,
            models: [
              { slug: "model-b", name: "Model B" },
              { slug: "gpt-5.4", name: "GPT-5.4" },
            ],
          },
        ],
      ],
    ]);

    act(() => root.render(<SettingsOrchestrationRouteScreen />));
    const leadRow = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
      button.textContent?.includes("Multi-Agent lead model · Automatic (prefer Orchestrator)"),
    );
    expect(leadRow).toBeDefined();
    act(() => leadRow!.click());

    const modelAChoice = [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(
      (button) => button.textContent?.includes("Codex · Model A"),
    );
    expect(modelAChoice).toBeDefined();
    expect(modelAChoice!.disabled).toBe(true);
    expect(modelAChoice!.textContent).toContain(
      "Cannot lead Multi-Agent runs: this model is not available on every Lead environment in scope.",
    );
    act(() => modelAChoice!.click());
    expect(mocks.updateSettings).not.toHaveBeenCalled();

    const gptChoice = [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(
      (button) => button.textContent === "Codex · GPT-5.4",
    );
    expect(gptChoice?.disabled).toBe(false);
    act(() => gptChoice!.click());
    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: "local",
      input: {
        patch: {
          autoOrchestration: {
            plannerModelSelection: { instanceId: "codex", model: "gpt-5.4" },
          },
        },
      },
    });
    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: "remote",
      input: {
        patch: {
          autoOrchestration: {
            plannerModelSelection: { instanceId: "codex", model: "gpt-5.4" },
          },
        },
      },
    });
  });

  it("warns when a saved Lead model is missing from a Lead environment catalog in scope", () => {
    const savedSelection = { instanceId: "codex" as never, model: "gpt-5.4" };
    const primaryLead = environment("local", "Local");
    (primaryLead.serverConfig.environment.capabilities as Record<string, unknown>).autoRouting =
      true;
    (
      primaryLead.serverConfig.environment.capabilities as Record<string, unknown>
    ).multiAgentRouting = true;
    (
      primaryLead.serverConfig.environment.capabilities as Record<string, unknown>
    ).leadMultiAgentRouting = true;
    primaryLead.serverConfig.settings.autoOrchestration = {
      ...DEFAULT_SERVER_SETTINGS.autoOrchestration,
      plannerModelSelection: savedSelection,
    };

    const secondaryLead = environment("remote", "Remote");
    (secondaryLead.serverConfig.environment.capabilities as Record<string, unknown>).autoRouting =
      true;
    (
      secondaryLead.serverConfig.environment.capabilities as Record<string, unknown>
    ).multiAgentRouting = true;
    (
      secondaryLead.serverConfig.environment.capabilities as Record<string, unknown>
    ).leadMultiAgentRouting = true;
    secondaryLead.serverConfig.settings.autoOrchestration = {
      ...DEFAULT_SERVER_SETTINGS.autoOrchestration,
      plannerModelSelection: savedSelection,
    };

    mocks.targets = [primaryLead, secondaryLead];
    mocks.providersByEnvironment = new Map([
      [
        "local",
        [
          {
            instanceId: "codex",
            driver: "codex",
            displayName: "Codex",
            enabled: true,
            supportsTextGeneration: true,
            supportsMcpTools: true,
            models: [{ slug: "gpt-5.4", name: "GPT-5.4" }],
          },
        ],
      ],
      [
        "remote",
        [
          {
            instanceId: "codex",
            driver: "codex",
            displayName: "Codex",
            enabled: true,
            supportsTextGeneration: true,
            supportsMcpTools: true,
            models: [{ slug: "model-b", name: "Model B" }],
          },
        ],
      ],
    ]);

    act(() => root.render(<SettingsOrchestrationRouteScreen />));
    expect(container.textContent).toContain(
      "Selected lead model is unavailable on a Lead environment in scope; Multi-Agent runs will fall back to another eligible model.",
    );
  });
});
