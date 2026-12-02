import { createMemoryHistory } from "@tanstack/react-router";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  WS_METHODS,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import stylesheet from "~/index.css?inline";
import { getRouter } from "~/router";
import { buildSidebarProjectSnapshots } from "~/sidebarProjectGrouping";
import {
  answerRpc,
  CLAUDE_PROVIDER,
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  PROJECT_ID,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";

vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

it("saves sparse orchestration patches through /settings/orchestration", async () => {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  using _environment = installFakeEnvironment([], { autoRouting: true, multiAgentRouting: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const changes: ServerSettingsPatch[] = [];
  using _answer = answerRpc(
    WS_METHODS.serverUpdateSettings,
    ({ patch }: { patch: ServerSettingsPatch }) => {
      changes.push(patch);
      return Effect.succeed(applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, patch));
    },
  );
  const router = getRouter(createMemoryHistory({ initialEntries: ["/settings/orchestration"] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const select = page.getByRole("combobox", { name: "Default execution mode" });
  await expect.element(select).toHaveTextContent("Manual");
  await select.click();
  await page.getByRole("option", { name: "Multi-Agent", exact: true }).click();
  await expect
    .poll(() => changes[0]?.autoOrchestration)
    .toEqual({
      defaultExecutionMode: "multi-agent",
    });

  await page.getByRole("switch", { name: "Retry safe runtime failures" }).click();
  await expect
    .poll(() => changes[1]?.autoOrchestration)
    .toEqual({
      fallbackOnRuntimeFailure: false,
    });
});

it("redirects /settings/threads#auto-orchestration to /settings/orchestration", async () => {
  using _environment = installFakeEnvironment([], { autoRouting: true, multiAgentRouting: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: ["/settings/threads#auto-orchestration"] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect
    .element(page.getByRole("combobox", { name: "Default execution mode" }))
    .toBeVisible();
});

it("disables orchestration select trigger when locked by managed policy", async () => {
  using _environment = installFakeEnvironment([], {
    autoRouting: true,
    multiAgentRouting: true,
    managedPolicy: {
      organization: "Example Corp",
      lockedSettings: ["autoOrchestration.defaultExecutionMode"],
    },
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/settings/orchestration"] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect
    .element(page.getByRole("combobox", { name: "Default execution mode" }))
    .toBeDisabled();
});

const trackedProject = {
  environmentId: ENVIRONMENT_ID,
  id: PROJECT_ID,
  title: "render",
  workspaceRoot: "/workspace/render",
  repositoryIdentity: null,
  defaultModelSelection: null,
  scripts: [],
  trackedFolders: [{ name: "api", path: "/workspace/render/api" }],
  createdAt: "2026-03-17T19:12:28.000Z",
  updatedAt: "2026-03-17T19:12:28.000Z",
};

function trackedProjectKey() {
  return buildSidebarProjectSnapshots({
    projects: [trackedProject],
    settings: DEFAULT_CLIENT_SETTINGS,
    primaryEnvironmentId: ENVIRONMENT_ID,
    resolveEnvironmentLabel: () => "Render scenarios",
  })[0]!.projectKey;
}

it("disables Multi-Agent in project-scoped orchestration settings when tracked folders run on a legacy server", async () => {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  using _environment = installFakeEnvironment([], {
    autoRouting: true,
    multiAgentRouting: true,
    trackedFolders: trackedProject.trackedFolders,
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({
      initialEntries: [
        `/settings/orchestration?project=${encodeURIComponent(trackedProjectKey())}`,
      ],
    }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  await expect
    .element(page.getByRole("switch", { name: "Auto-escalate complex tasks to Multi-Agent" }))
    .toBeDisabled();
  await page.getByRole("combobox", { name: "Default execution mode" }).click();
  await expect
    .element(page.getByRole("option", { name: "Multi-Agent", exact: true }))
    .toHaveAttribute("aria-disabled", "true");
});

it("enables and saves Multi-Agent in project-scoped orchestration settings when tracked folders run on a Lead server", async () => {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  using _environment = installFakeEnvironment([], {
    autoRouting: true,
    multiAgentRouting: true,
    leadMultiAgentRouting: true,
    trackedFolders: trackedProject.trackedFolders,
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const changes: ServerSettingsPatch[] = [];
  using _answer = answerRpc(
    WS_METHODS.serverUpdateSettings,
    ({ patch }: { patch: ServerSettingsPatch }) => {
      changes.push(patch);
      return Effect.succeed(applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, patch));
    },
  );
  const router = getRouter(
    createMemoryHistory({
      initialEntries: [
        `/settings/orchestration?project=${encodeURIComponent(trackedProjectKey())}`,
      ],
    }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  await expect
    .element(page.getByRole("switch", { name: "Auto-escalate complex tasks to Multi-Agent" }))
    .toBeEnabled();
  await page.getByRole("combobox", { name: "Default execution mode" }).click();
  await page.getByRole("option", { name: "Multi-Agent", exact: true }).click();
  await expect
    .poll(() => changes[0]?.projectSettingsOverrides?.[PROJECT_ID]?.autoOrchestration)
    .toEqual({
      defaultExecutionMode: "multi-agent",
    });
});

const plannerGeneratorSettings = {
  textGenerators: {
    [ProviderInstanceId.make("openai-tg")]: {
      kind: "openaiCompatible",
      label: "OpenAI Planner",
      baseUrl: "https://api.openai.com/v1",
      enabled: true,
    },
  },
};

const plannerProviders = [CODEX_PROVIDER, { ...CLAUDE_PROVIDER, supportsTextGeneration: false }];

it("shows the text-generator planner picker on legacy servers without Lead Multi-Agent", async () => {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  using _models = answerRpc(WS_METHODS.serverListTextGeneratorModels, () =>
    Effect.succeed({ models: [{ id: "gpt-4.1-mini", name: "GPT-4.1 Mini" }] }),
  );
  using _environment = installFakeEnvironment([], {
    autoRouting: true,
    multiAgentRouting: true,
    providers: plannerProviders,
    settings: plannerGeneratorSettings,
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/settings/orchestration"] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  await expect.element(page.getByText("Multi-Agent planner model")).toBeVisible();
  const trigger = page.getByRole("button", { name: "Built-in plan" });
  await expect.element(trigger).toBeVisible();
  await trigger.click();

  await expect.element(page.getByRole("button", { name: "OpenAI Planner" })).toBeVisible();
  await page.getByRole("button", { name: "OpenAI Planner" }).click();
  await expect.element(page.getByRole("option", { name: /GPT-4\.1 Mini/ })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Claude" })).not.toBeInTheDocument();
});

it("shows the agent lead model picker on Lead Multi-Agent servers", async () => {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  using _models = answerRpc(WS_METHODS.serverListTextGeneratorModels, () =>
    Effect.succeed({ models: [{ id: "gpt-4.1-mini", name: "GPT-4.1 Mini" }] }),
  );
  using _environment = installFakeEnvironment([], {
    autoRouting: true,
    multiAgentRouting: true,
    leadMultiAgentRouting: true,
    providers: plannerProviders,
    settings: plannerGeneratorSettings,
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/settings/orchestration"] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  await expect.element(page.getByText("Multi-Agent lead model")).toBeVisible();
  const trigger = page.getByRole("button", { name: "Automatic (prefer Orchestrator)" });
  await expect.element(trigger).toBeVisible();
  await trigger.click();

  await expect.element(page.getByRole("button", { name: "Claude" })).toBeVisible();
  await page.getByRole("button", { name: "Claude" }).click();
  await expect.element(page.getByRole("option", { name: /Claude Opus 4\.6/ })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "OpenAI Planner" }))
    .not.toBeInTheDocument();
});

const mcpDisabledOpenCodeProvider = {
  ...CODEX_PROVIDER,
  instanceId: ProviderInstanceId.make("opencode-ext"),
  driver: ProviderDriverKind.make("opencode"),
  displayName: "OpenCode External",
  supportsTextGeneration: false,
  supportsMcpTools: false,
  models: [
    {
      slug: "ext/model",
      name: "External Model",
      isCustom: false,
      capabilities: null,
    },
  ],
};

it("disables providers without MCP tools in the Lead picker and warns if one is already saved", async () => {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  using _environment = installFakeEnvironment([], {
    autoRouting: true,
    multiAgentRouting: true,
    leadMultiAgentRouting: true,
    providers: [CODEX_PROVIDER, mcpDisabledOpenCodeProvider],
    settings: {
      providerInstances: {
        [mcpDisabledOpenCodeProvider.instanceId]: {
          driver: ProviderDriverKind.make("opencode"),
          enabled: true,
        },
      },
      autoOrchestration: {
        ...DEFAULT_SERVER_SETTINGS.autoOrchestration,
        plannerModelSelection: {
          instanceId: mcpDisabledOpenCodeProvider.instanceId,
          model: "ext/model",
        },
      },
    },
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const changes: ServerSettingsPatch[] = [];
  using _answer = answerRpc(
    WS_METHODS.serverUpdateSettings,
    ({ patch }: { patch: ServerSettingsPatch }) => {
      changes.push(patch);
      return Effect.succeed(applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, patch));
    },
  );
  const router = getRouter(createMemoryHistory({ initialEntries: ["/settings/orchestration"] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  await expect
    .element(
      page.getByText(
        "Selected lead provider does not expose T3 MCP delegation tools; Multi-Agent runs will fall back to another eligible provider.",
      ),
    )
    .toBeVisible();

  await page.getByRole("button", { name: /External Model/ }).click();
  await page.getByRole("button", { name: "OpenCode External" }).click();

  const externalOption = page.getByRole("option", { name: /External Model/ });
  await expect.element(externalOption).toHaveAttribute("aria-disabled", "true");
  await externalOption.hover();
  await expect
    .element(
      page.getByText(
        "Cannot lead Multi-Agent runs: this provider does not expose T3 MCP delegation tools.",
      ),
    )
    .toBeVisible();
  await externalOption.click({ force: true });
  expect(changes).toHaveLength(0);

  await page.getByRole("button", { name: "Codex" }).click();
  await page.getByRole("option", { name: /GPT-5\.4/ }).click();
  await expect
    .poll(() => changes[0]?.autoOrchestration)
    .toEqual({
      plannerModelSelection: { instanceId: CODEX_PROVIDER.instanceId, model: "gpt-5.4" },
    });
});
