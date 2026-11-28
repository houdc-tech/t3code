import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Auto picks the replay provider and records the routing choice",
  WEB,
  async ({ t3, app, screen, browser }) => {
    const project = await t3.project("Auto Orchestration");
    const thread = await t3.thread({
      project,
      title: "Auto routing",
      messages: ["Show the current result"],
      model: "multi-turn",
    });
    await t3.open(thread);
    const mode = screen.getByRole("button", "Execution mode");
    await expect(mode.getByText("Manual", { exact: true })).toBeVisible();
    await mode.tap();
    await expect(mode.getByText("Auto", { exact: true })).toBeVisible();
    await screen.getByRole("textbox").tap();
    await browser.keyboard.type("Explain the current result.");
    await browser.keyboard.press("Enter");
    await expect(
      screen.getByText("multi-turn (devReplay). Kept the current model for this task.", {
        exact: true,
      }),
    ).toBeVisible();
    await expect(screen.getByText("second fixture turn complete", { exact: true })).toBeVisible();
    await app.screenshot("auto-routing-choice");
  },
);
