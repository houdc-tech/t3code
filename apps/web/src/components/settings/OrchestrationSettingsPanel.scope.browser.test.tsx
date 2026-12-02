import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerConfig,
  ServerProvider,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import stylesheet from "~/index.css?inline";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { CODEX_PROVIDER } from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";
import type { EnvironmentPresentation } from "../../state/environments";

const primaryId = EnvironmentId.make("primary");
const remoteId = EnvironmentId.make("remote");
const codexId = ProviderInstanceId.make("codex");
const openCodeId = ProviderInstanceId.make("opencode");
const openAiTgId = ProviderInstanceId.make("openai-tg");

const state = vi.hoisted(() => ({
  environments: [] as EnvironmentPresentation[],
  providersByEnvironment: new Map<EnvironmentId, ReadonlyArray<ServerProvider>>(),
  updateCalls: [] as Array<{
    readonly environmentId: EnvironmentId;
    readonly input: { readonly patch: ServerSettingsPatch };
  }>,
}));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: () => ({
    isReady: true,
    networkStatus: "online" as const,
    environments: state.environments,
    presentationById: new Map(),
  }),
  usePrimaryEnvironmentId: () => primaryId,
  usePrimaryEnvironment: () => state.environments[0]!,
  readEnvironment: (environmentId: EnvironmentId) =>
    state.environments.find((candidate) => candidate.environmentId === environmentId) ?? null,
  useEnvironmentProviders: () => state.providersByEnvironment,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: () => new Set([primaryId, remoteId]),
  readEnvironmentScope: () => true,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => [],
  useServerConfigs: () =>
    new Map(
      state.environments
        .filter((candidate) => candidate.serverConfig !== null)
        .map((candidate) => [candidate.environmentId, candidate.serverConfig!]),
    ),
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      listTextGeneratorModels: {
        ...actual.serverEnvironment.listTextGeneratorModels,
        run: () => Effect.succeed({ models: [{ id: "gpt-4.1-mini", name: "GPT-4.1 Mini" }] }),
      },
    },
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() =>
    async (request: {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly patch: ServerSettingsPatch };
    }) => {
      state.updateCalls.push(request);
      return AsyncResult.success(DEFAULT_SERVER_SETTINGS);
    }) as never,
}));

import { OrchestrationSettingsPanel } from "./OrchestrationSettingsPanel";
import { SettingsScopeProvider } from "./SettingsScopeContext";

const decodeServerConfig = Schema.decodeUnknownSync(ServerConfig);
const decodeServerProvider = Schema.decodeUnknownSync(ServerProvider);

function makeProvider(options: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: string;
  readonly displayName?: string;
  readonly supportsTextGeneration?: boolean;
  readonly supportsMcpTools?: boolean;
  readonly models: ReadonlyArray<{ readonly slug: string; readonly name: string }>;
}): ServerProvider {
  return decodeServerProvider({
    ...CODEX_PROVIDER,
    instanceId: options.instanceId,
    driver: ProviderDriverKind.make(options.driver),
    ...(options.displayName === undefined ? {} : { displayName: options.displayName }),
    ...(options.supportsTextGeneration === undefined
      ? {}
      : { supportsTextGeneration: options.supportsTextGeneration }),
    ...(options.supportsMcpTools === undefined
      ? {}
      : { supportsMcpTools: options.supportsMcpTools }),
    models: options.models.map((model) => ({ ...model, isCustom: false, capabilities: null })),
  });
}

function makeEnvironment(input: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly capabilities: {
    readonly autoRouting: boolean;
    readonly multiAgentRouting: boolean;
    readonly leadMultiAgentRouting?: boolean;
  };
  readonly settings?: Record<string, unknown>;
  readonly providers: ReadonlyArray<ServerProvider>;
}): EnvironmentPresentation {
  const serverConfig = decodeServerConfig({
    environment: {
      environmentId: input.environmentId,
      label: input.label,
      platform: { os: "linux", arch: "x64" },
      serverVersion: "1.0.0",
      orchestrationProtocolVersion: 2,
      capabilities: input.capabilities,
    },
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["browser-session-cookie"],
      sessionCookieName: "t3_session",
    },
    cwd: `/workspace/${input.environmentId}`,
    keybindingsConfigPath: `/workspace/${input.environmentId}/keybindings.json`,
    keybindings: [],
    issues: [],
    providers: input.providers,
    availableEditors: [],
    observability: {
      logsDirectoryPath: `/workspace/${input.environmentId}/logs`,
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
    },
    settings: input.settings ?? {},
  });

  return {
    environmentId: input.environmentId,
    label: input.label,
    displayUrl: `http://localhost:3773/${input.environmentId}`,
    relayManaged: false,
    entry: {
      target: new PrimaryConnectionTarget({
        environmentId: input.environmentId,
        label: input.label,
        httpBaseUrl: `http://localhost:3773/${input.environmentId}`,
        wsBaseUrl: `ws://localhost:3773/${input.environmentId}/ws`,
      }),
      profile: Option.none(),
      enabled: true,
    },
    connection: { phase: "connected", error: null, traceId: null },
    refusedRouteIds: [],
    serverConfig,
  };
}

function useScopedTestState(): Disposable {
  state.environments = [];
  state.providersByEnvironment = new Map();
  state.updateCalls = [];
  return {
    [Symbol.dispose]: () => {
      state.environments = [];
      state.providersByEnvironment = new Map();
      state.updateCalls = [];
    },
  };
}

it("blocks saving a shared Lead model in All environments when another Lead server lacks MCP tools", async () => {
  using _state = useScopedTestState();
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };

  const codex = makeProvider({
    instanceId: codexId,
    driver: "codex",
    supportsTextGeneration: true,
    models: [{ slug: "gpt-5.4", name: "GPT-5.4" }],
  });
  const localOpenCode = makeProvider({
    instanceId: openCodeId,
    driver: "opencode",
    displayName: "OpenCode",
    supportsTextGeneration: true,
    supportsMcpTools: true,
    models: [{ slug: "opencode/ext", name: "OpenCode Model" }],
  });
  const externalOpenCode = makeProvider({
    instanceId: openCodeId,
    driver: "opencode",
    displayName: "OpenCode",
    supportsTextGeneration: true,
    supportsMcpTools: false,
    models: [{ slug: "opencode/ext", name: "OpenCode Model" }],
  });

  state.environments = [
    makeEnvironment({
      environmentId: primaryId,
      label: "Primary",
      capabilities: {
        autoRouting: true,
        multiAgentRouting: true,
        leadMultiAgentRouting: true,
      },
      settings: {
        providerInstances: {
          [openCodeId]: { driver: "opencode", enabled: true },
        },
      },
      providers: [codex, localOpenCode],
    }),
    makeEnvironment({
      environmentId: remoteId,
      label: "Secondary",
      capabilities: {
        autoRouting: true,
        multiAgentRouting: true,
        leadMultiAgentRouting: true,
      },
      settings: {
        providerInstances: {
          [openCodeId]: { driver: "opencode", enabled: true },
        },
        autoOrchestration: {
          plannerModelSelection: { instanceId: openCodeId, model: "opencode/ext" },
        },
      },
      providers: [codex, externalOpenCode],
    }),
  ];
  state.providersByEnvironment = new Map([
    [primaryId, [codex, localOpenCode]],
    [remoteId, [codex, externalOpenCode]],
  ]);

  await using _screen = await render(
    <SharedTooltipProvider>
      <SettingsScopeProvider search={{}} onChange={() => {}}>
        <OrchestrationSettingsPanel />
      </SettingsScopeProvider>
    </SharedTooltipProvider>,
    { router: "/settings/orchestration" },
  );

  await expect
    .element(
      page.getByText(
        "Selected lead provider does not expose T3 MCP delegation tools; Multi-Agent runs will fall back to another eligible provider.",
      ),
    )
    .toBeVisible();

  await page.getByRole("button", { name: "Automatic (prefer Orchestrator)" }).click();
  await page.getByRole("button", { name: "OpenCode" }).click();

  const openCodeOption = page.getByRole("option", { name: /OpenCode Model/ });
  await expect.element(openCodeOption).toHaveAttribute("aria-disabled", "true");
  await openCodeOption.hover();
  await expect
    .element(
      page.getByText(
        "Cannot lead Multi-Agent runs: this provider does not expose T3 MCP delegation tools.",
      ),
    )
    .toBeVisible();
  await openCodeOption.click({ force: true });
  expect(state.updateCalls).toHaveLength(0);

  await page.getByRole("button", { name: "Codex" }).click();
  await page.getByRole("option", { name: /GPT-5\.4/ }).click();
  await expect.poll(() => state.updateCalls).toHaveLength(2);
  expect(
    state.updateCalls.map((call) => ({
      environmentId: call.environmentId,
      plannerModelSelection: call.input.patch.autoOrchestration?.plannerModelSelection,
    })),
  ).toEqual([
    {
      environmentId: primaryId,
      plannerModelSelection: { instanceId: codexId, model: "gpt-5.4" },
    },
    {
      environmentId: remoteId,
      plannerModelSelection: { instanceId: codexId, model: "gpt-5.4" },
    },
  ]);
});

it("keeps the MCP Lead guard active in All environments when Lead and legacy servers are mixed", async () => {
  using _state = useScopedTestState();
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };

  const codex = makeProvider({
    instanceId: codexId,
    driver: "codex",
    supportsTextGeneration: true,
    models: [{ slug: "gpt-5.4", name: "GPT-5.4" }],
  });
  const legacyOpenCode = makeProvider({
    instanceId: openCodeId,
    driver: "opencode",
    displayName: "OpenCode",
    supportsTextGeneration: true,
    models: [{ slug: "opencode/ext", name: "OpenCode Model" }],
  });
  const externalLeadOpenCode = makeProvider({
    instanceId: openCodeId,
    driver: "opencode",
    displayName: "OpenCode",
    supportsTextGeneration: true,
    supportsMcpTools: false,
    models: [{ slug: "opencode/ext", name: "OpenCode Model" }],
  });

  state.environments = [
    makeEnvironment({
      environmentId: primaryId,
      label: "Legacy Primary",
      capabilities: {
        autoRouting: true,
        multiAgentRouting: true,
      },
      settings: {
        providerInstances: {
          [openCodeId]: { driver: "opencode", enabled: true },
        },
        textGenerators: {
          [openAiTgId]: {
            kind: "openaiCompatible",
            label: "OpenAI Planner",
            baseUrl: "https://api.openai.com/v1",
            enabled: true,
          },
        },
        autoOrchestration: {
          plannerModelSelection: { instanceId: openAiTgId, model: "gpt-4.1-mini" },
        },
      },
      providers: [codex, legacyOpenCode],
    }),
    makeEnvironment({
      environmentId: remoteId,
      label: "Lead Secondary",
      capabilities: {
        autoRouting: true,
        multiAgentRouting: true,
        leadMultiAgentRouting: true,
      },
      settings: {
        providerInstances: {
          [openCodeId]: { driver: "opencode", enabled: true },
        },
        autoOrchestration: {
          plannerModelSelection: { instanceId: openCodeId, model: "opencode/ext" },
        },
      },
      providers: [codex, externalLeadOpenCode],
    }),
  ];
  state.providersByEnvironment = new Map([
    [primaryId, [codex, legacyOpenCode]],
    [remoteId, [codex, externalLeadOpenCode]],
  ]);

  await using _screen = await render(
    <SharedTooltipProvider>
      <SettingsScopeProvider search={{}} onChange={() => {}}>
        <OrchestrationSettingsPanel />
      </SettingsScopeProvider>
    </SharedTooltipProvider>,
    { router: "/settings/orchestration" },
  );

  await expect
    .element(
      page.getByText(
        "Selected lead provider does not expose T3 MCP delegation tools; Multi-Agent runs will fall back to another eligible provider.",
      ),
    )
    .toBeVisible();

  await page.getByRole("button", { name: "GPT-4.1 Mini" }).click();

  const textGenOption = page.getByRole("option", { name: /GPT-4\.1 Mini/ });
  await expect.element(textGenOption).toHaveAttribute("aria-disabled", "true");
  await textGenOption.click({ force: true });
  expect(state.updateCalls).toHaveLength(0);

  await page.getByRole("button", { name: "OpenCode" }).click();
  const openCodeOption = page.getByRole("option", { name: /OpenCode Model/ });
  await expect.element(openCodeOption).toHaveAttribute("aria-disabled", "true");
  await openCodeOption.click({ force: true });
  expect(state.updateCalls).toHaveLength(0);

  await page.getByRole("button", { name: "Codex" }).click();
  await page.getByRole("option", { name: /GPT-5\.4/ }).click();
  await expect.poll(() => state.updateCalls).toHaveLength(2);
  expect(
    state.updateCalls.map((call) => ({
      environmentId: call.environmentId,
      plannerModelSelection: call.input.patch.autoOrchestration?.plannerModelSelection,
    })),
  ).toEqual([
    {
      environmentId: primaryId,
      plannerModelSelection: { instanceId: codexId, model: "gpt-5.4" },
    },
    {
      environmentId: remoteId,
      plannerModelSelection: { instanceId: codexId, model: "gpt-5.4" },
    },
  ]);
});

it("blocks saving a Lead model that exists only on a legacy environment and is missing on the Lead server", async () => {
  using _state = useScopedTestState();
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };

  const codex = makeProvider({
    instanceId: codexId,
    driver: "codex",
    supportsTextGeneration: true,
    models: [{ slug: "gpt-5.4", name: "GPT-5.4" }],
  });
  const leadCodex = makeProvider({
    instanceId: codexId,
    driver: "codex",
    supportsTextGeneration: true,
    supportsMcpTools: true,
    models: [{ slug: "gpt-5.4", name: "GPT-5.4" }],
  });
  const legacyOpenCode = makeProvider({
    instanceId: openCodeId,
    driver: "opencode",
    displayName: "OpenCode",
    supportsTextGeneration: true,
    models: [{ slug: "opencode/ext", name: "OpenCode Model" }],
  });

  state.environments = [
    makeEnvironment({
      environmentId: primaryId,
      label: "Legacy Primary",
      capabilities: {
        autoRouting: true,
        multiAgentRouting: true,
      },
      settings: {
        providerInstances: {
          [openCodeId]: { driver: "opencode", enabled: true },
        },
      },
      providers: [codex, legacyOpenCode],
    }),
    makeEnvironment({
      environmentId: remoteId,
      label: "Lead Secondary",
      capabilities: {
        autoRouting: true,
        multiAgentRouting: true,
        leadMultiAgentRouting: true,
      },
      providers: [leadCodex],
    }),
  ];
  state.providersByEnvironment = new Map([
    [primaryId, [codex, legacyOpenCode]],
    [remoteId, [leadCodex]],
  ]);

  await using _screen = await render(
    <SharedTooltipProvider>
      <SettingsScopeProvider search={{}} onChange={() => {}}>
        <OrchestrationSettingsPanel />
      </SettingsScopeProvider>
    </SharedTooltipProvider>,
    { router: "/settings/orchestration" },
  );

  await expect
    .element(
      page.getByText(
        "Selected lead provider does not expose T3 MCP delegation tools; Multi-Agent runs will fall back to another eligible provider.",
      ),
    )
    .not.toBeInTheDocument();

  await page.getByRole("button", { name: "Built-in plan" }).click();
  await page.getByRole("button", { name: "OpenCode" }).click();

  const openCodeOption = page.getByRole("option", { name: /OpenCode Model/ });
  await expect.element(openCodeOption).toHaveAttribute("aria-disabled", "true");
  await openCodeOption.hover();
  await expect
    .element(
      page.getByText(
        "Cannot lead Multi-Agent runs: this model is not available on every Lead environment in scope.",
      ),
    )
    .toBeVisible();
  await openCodeOption.click({ force: true });
  expect(state.updateCalls).toHaveLength(0);

  await page.getByRole("button", { name: "Codex" }).click();
  await page.getByRole("option", { name: /GPT-5\.4/ }).click();
  await expect.poll(() => state.updateCalls).toHaveLength(2);
  expect(
    state.updateCalls.map((call) => ({
      environmentId: call.environmentId,
      plannerModelSelection: call.input.patch.autoOrchestration?.plannerModelSelection,
    })),
  ).toEqual([
    {
      environmentId: primaryId,
      plannerModelSelection: { instanceId: codexId, model: "gpt-5.4" },
    },
    {
      environmentId: remoteId,
      plannerModelSelection: { instanceId: codexId, model: "gpt-5.4" },
    },
  ]);
});

it("blocks saving a Lead model missing on a second Lead server even when sharing a provider ID", async () => {
  using _state = useScopedTestState();
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };

  const primaryCodex = makeProvider({
    instanceId: codexId,
    driver: "codex",
    supportsTextGeneration: true,
    supportsMcpTools: true,
    models: [
      { slug: "model-a", name: "Model A" },
      { slug: "gpt-5.4", name: "GPT-5.4" },
    ],
  });
  const secondaryCodex = makeProvider({
    instanceId: codexId,
    driver: "codex",
    supportsTextGeneration: true,
    supportsMcpTools: true,
    models: [
      { slug: "model-b", name: "Model B" },
      { slug: "gpt-5.4", name: "GPT-5.4" },
    ],
  });

  state.environments = [
    makeEnvironment({
      environmentId: primaryId,
      label: "Primary Lead",
      capabilities: {
        autoRouting: true,
        multiAgentRouting: true,
        leadMultiAgentRouting: true,
      },
      providers: [primaryCodex],
    }),
    makeEnvironment({
      environmentId: remoteId,
      label: "Secondary Lead",
      capabilities: {
        autoRouting: true,
        multiAgentRouting: true,
        leadMultiAgentRouting: true,
      },
      providers: [secondaryCodex],
    }),
  ];
  state.providersByEnvironment = new Map([
    [primaryId, [primaryCodex]],
    [remoteId, [secondaryCodex]],
  ]);

  await using _screen = await render(
    <SharedTooltipProvider>
      <SettingsScopeProvider search={{}} onChange={() => {}}>
        <OrchestrationSettingsPanel />
      </SettingsScopeProvider>
    </SharedTooltipProvider>,
    { router: "/settings/orchestration" },
  );

  await page.getByRole("button", { name: "Automatic (prefer Orchestrator)" }).click();

  const modelAOption = page.getByRole("option", { name: /Model A/ });
  await expect.element(modelAOption).toHaveAttribute("aria-disabled", "true");
  await modelAOption.hover();
  await expect
    .element(
      page.getByText(
        "Cannot lead Multi-Agent runs: this model is not available on every Lead environment in scope.",
      ),
    )
    .toBeVisible();
  await modelAOption.click({ force: true });
  expect(state.updateCalls).toHaveLength(0);

  await page.getByRole("option", { name: /GPT-5\.4/ }).click();
  await expect.poll(() => state.updateCalls).toHaveLength(2);
  expect(
    state.updateCalls.map((call) => ({
      environmentId: call.environmentId,
      plannerModelSelection: call.input.patch.autoOrchestration?.plannerModelSelection,
    })),
  ).toEqual([
    {
      environmentId: primaryId,
      plannerModelSelection: { instanceId: codexId, model: "gpt-5.4" },
    },
    {
      environmentId: remoteId,
      plannerModelSelection: { instanceId: codexId, model: "gpt-5.4" },
    },
  ]);
});

it("warns when a saved Lead model is missing from a Lead environment in scope", async () => {
  using _state = useScopedTestState();
  const savedSelection = { instanceId: codexId, model: "gpt-5.4" };
  const primaryCodex = makeProvider({
    instanceId: codexId,
    driver: "codex",
    supportsTextGeneration: true,
    supportsMcpTools: true,
    models: [{ slug: "gpt-5.4", name: "GPT-5.4" }],
  });
  const secondaryCodexWithoutSaved = makeProvider({
    instanceId: codexId,
    driver: "codex",
    supportsTextGeneration: true,
    supportsMcpTools: true,
    models: [{ slug: "model-b", name: "Model B" }],
  });

  state.environments = [
    makeEnvironment({
      environmentId: primaryId,
      label: "Primary Lead",
      capabilities: {
        autoRouting: true,
        multiAgentRouting: true,
        leadMultiAgentRouting: true,
      },
      settings: {
        autoOrchestration: { plannerModelSelection: savedSelection },
      },
      providers: [primaryCodex],
    }),
    makeEnvironment({
      environmentId: remoteId,
      label: "Secondary Lead",
      capabilities: {
        autoRouting: true,
        multiAgentRouting: true,
        leadMultiAgentRouting: true,
      },
      settings: {
        autoOrchestration: { plannerModelSelection: savedSelection },
      },
      providers: [secondaryCodexWithoutSaved],
    }),
  ];
  state.providersByEnvironment = new Map([
    [primaryId, [primaryCodex]],
    [remoteId, [secondaryCodexWithoutSaved]],
  ]);

  await using _screen = await render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <OrchestrationSettingsPanel />
    </SettingsScopeProvider>,
    { router: "/settings/orchestration" },
  );

  await expect
    .element(
      page.getByText(
        "Selected lead model is unavailable on a Lead environment in scope; Multi-Agent runs will fall back to another eligible model.",
      ),
    )
    .toBeVisible();
});
