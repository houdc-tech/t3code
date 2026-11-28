import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_SERVER_SETTINGS, WS_METHODS, type ServerSettingsPatch } from "@t3tools/contracts";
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
import { answerRpc, installFakeEnvironment, type FakeDriver } from "../../../test/fakeEnvironment";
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
