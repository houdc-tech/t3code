import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { ORCHESTRATION_V2_WS_METHODS, ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  answerRpc,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  PROJECT_ID,
  updateFakeServerSettings,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

it("selects Auto and Multi-Agent inside the model picker, returns to manual on a concrete model, and submits", async () => {
  using _environment = installFakeEnvironment([], { autoRouting: true, multiAgentRouting: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-auto-routing");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-auto-routing"),
    });
  const calls: unknown[] = [];
  using _launch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, (call) => {
    calls.push(call);
    return Effect.never;
  });
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  await expect
    .element(page.getByRole("button", { name: "Execution mode" }))
    .not.toBeInTheDocument();

  await page.getByRole("button", { name: "GPT-5.4" }).click();
  await expect.element(page.getByRole("option", { name: /Auto/ })).toBeVisible();
  await expect.element(page.getByRole("option", { name: /Multi-Agent/ })).toBeVisible();
  await page.getByRole("option", { name: /Smart model/ }).click();

  const autoTrigger = page.getByRole("button", { name: "Auto" });
  await expect.element(autoTrigger).toBeVisible();
  await autoTrigger.click();
  await expect.element(page.getByRole("button", { name: "Orchestration settings" })).toBeVisible();

  await page.getByRole("option", { name: /GPT-5\.4/ }).click();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("button", { name: "GPT-5.4" })).toBeVisible();

  await page.getByRole("button", { name: "GPT-5.4" }).click();
  await page.getByRole("option", { name: /Lead & delegate/ }).click();
  await expect.element(page.getByRole("button", { name: "Multi-Agent" })).toBeVisible();

  await page.getByTestId("composer-editor").click();
  await userEvent.keyboard("Explain the output.{Enter}");
  await expect.poll(() => calls[0]).toMatchObject({ executionMode: "multi-agent" });
});

it("resets executionMode to manual when choosing a concrete model after Auto", async () => {
  using _environment = installFakeEnvironment([], { autoRouting: true, multiAgentRouting: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-auto-reset-manual");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-auto-reset-manual"),
    });
  const calls: unknown[] = [];
  using _launch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, (call) => {
    calls.push(call);
    return Effect.never;
  });
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  await page.getByRole("button", { name: "GPT-5.4" }).click();
  await page.getByRole("option", { name: /Smart model/ }).click();
  await expect.element(page.getByRole("button", { name: "Auto" })).toBeVisible();

  await page.getByRole("button", { name: "Auto" }).click();
  await page.getByRole("option", { name: /GPT-5\.5/ }).click();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("button", { name: "GPT-5.5" })).toBeVisible();

  await page.getByTestId("composer-editor").click();
  await userEvent.keyboard("Run manually now.{Enter}");
  await expect
    .poll(() => calls[0])
    .toMatchObject({
      executionMode: "manual",
      modelSelection: { model: "gpt-5.5" },
    });
});

it("offers Use project default when executionMode differs and clears the override", async () => {
  using _environment = installFakeEnvironment([], { autoRouting: true, multiAgentRouting: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-use-project-default");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-use-project-default"),
    });
  const calls: unknown[] = [];
  using _launch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, (call) => {
    calls.push(call);
    return Effect.never;
  });
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  await page.getByRole("button", { name: "GPT-5.4" }).click();
  await expect
    .element(page.getByRole("option", { name: /Use project default/ }))
    .not.toBeInTheDocument();

  await page.getByRole("option", { name: /Smart model/ }).click();
  await expect.element(page.getByRole("button", { name: "Auto" })).toBeVisible();

  await page.getByRole("button", { name: "Auto" }).click();
  await expect.element(page.getByRole("option", { name: /Use project default/ })).toBeVisible();
  await page.getByRole("option", { name: /Use project default/ }).click();

  await expect.element(page.getByRole("button", { name: "GPT-5.4" })).toBeVisible();
  await page.getByTestId("composer-editor").click();
  await userEvent.keyboard("Back to project default.{Enter}");
  await expect.poll(() => calls[0]).toMatchObject({ executionMode: "manual" });
});

it("hides Multi-Agent for projects with tracked folders on legacy servers", async () => {
  using _environment = installFakeEnvironment([], {
    autoRouting: true,
    multiAgentRouting: true,
    trackedFolders: [{ name: "api", path: "/workspace/render/api" }],
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-tracked-folders-legacy");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-tracked-folders-legacy"),
    });
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  await page.getByRole("button", { name: "GPT-5.4" }).click();
  await expect.element(page.getByRole("option", { name: /Auto/ })).toBeVisible();
  await expect.element(page.getByRole("option", { name: /Multi-Agent/ })).not.toBeInTheDocument();
});

it("offers Multi-Agent for projects with tracked folders on Lead-capable servers", async () => {
  using _environment = installFakeEnvironment([], {
    autoRouting: true,
    multiAgentRouting: true,
    leadMultiAgentRouting: true,
    trackedFolders: [{ name: "api", path: "/workspace/render/api" }],
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-tracked-folders-lead");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-tracked-folders-lead"),
    });
  const calls: unknown[] = [];
  using _launch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, (call) => {
    calls.push(call);
    return Effect.never;
  });
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  await page.getByRole("button", { name: "GPT-5.4" }).click();
  await expect.element(page.getByRole("option", { name: /Multi-Agent/ })).toBeVisible();
  await page.getByRole("option", { name: /Lead & delegate/ }).click();
  await expect.element(page.getByRole("button", { name: "Multi-Agent" })).toBeVisible();

  await page.getByTestId("composer-editor").click();
  await userEvent.keyboard("Coordinate across tracked folders.{Enter}");
  await expect.poll(() => calls[0]).toMatchObject({ executionMode: "multi-agent" });
});

it("drops a stale execution override permanently when the project default changes and later returns", async () => {
  using _environment = installFakeEnvironment([], {
    autoRouting: true,
    multiAgentRouting: true,
    settings: {
      autoOrchestration: {
        enabled: true,
        defaultExecutionMode: "auto",
      },
    },
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-stale-override-bounce");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-stale-override-bounce"),
    });
  const calls: unknown[] = [];
  using _launch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, (call) => {
    calls.push(call);
    return Effect.never;
  });
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  await expect.element(page.getByRole("button", { name: "Auto" })).toBeVisible();
  await page.getByRole("button", { name: "Auto" }).click();
  await page.getByRole("option", { name: /GPT-5\.4/ }).click();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("button", { name: "GPT-5.4" })).toBeVisible();

  updateFakeServerSettings((settings) => ({
    ...settings,
    autoOrchestration: {
      ...settings.autoOrchestration,
      enabled: true,
      defaultExecutionMode: "multi-agent",
    },
  }));
  await expect.element(page.getByRole("button", { name: "Multi-Agent" })).toBeVisible();

  updateFakeServerSettings((settings) => ({
    ...settings,
    autoOrchestration: {
      ...settings.autoOrchestration,
      enabled: true,
      defaultExecutionMode: "auto",
    },
  }));
  await expect.element(page.getByRole("button", { name: "Auto" })).toBeVisible();

  await page.getByTestId("composer-editor").click();
  await userEvent.keyboard("Explain after default changed back.{Enter}");
  await expect.poll(() => calls[0]).toMatchObject({ executionMode: "auto" });
});
