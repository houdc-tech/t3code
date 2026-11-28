import { createFileRoute } from "@tanstack/react-router";
import { OrchestrationSettingsPanel } from "../components/settings/OrchestrationSettingsPanel";

export const Route = createFileRoute("/_chat/settings/orchestration")({
  component: OrchestrationSettingsPanel,
});
