import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Multi-Agent runs an isolated replay worker and shows its structured result",
  WEB,
  async ({ t3, app, screen, browser }) => {
    const project = await t3.project("Orchestration review", { "README.md": "Fixture project\n" });
    const thread = await t3.thread({
      project,
      title: "Multi-Agent routing",
      messages: ["Start the review"],
      model: "orchestration-output",
    });
    await t3.open(thread);
    const mode = screen.getByRole("button", "Execution mode");
    await expect(mode.getByText("Manual", { exact: true })).toBeVisible();
    await mode.tap();
    await mode.tap();
    await expect(mode.getByText("Multi-Agent", { exact: true })).toBeVisible();
    await screen.getByRole("textbox").tap();
    await browser.keyboard.type("Explain what this repository contains.");
    await browser.keyboard.press("Enter");
    await expect(
      screen.getByText(/execute: completed\. Verified structured replay output\./),
    ).toBeVisible();
    await app.screenshot("multi-agent-worker-result");
  },
);
