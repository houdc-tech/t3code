import {
  ExecutionMode,
  isManagedSettingPath,
  type AutoOrchestrationSettings,
} from "@t3tools/contracts";
import { useGT } from "gt-react";

import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettingsWriteAllowed, useUpdateScopedSettings } from "./useScopedSettings";

export function AutoOrchestrationSettingsRows() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const write = useUpdateScopedSettings();
  const canWrite = useScopedSettingsWriteAllowed();
  const { targets, connectedEnvironments } = useSettingsScope();
  const configurations = connectedEnvironments.map((environment) => environment.serverConfig);
  const supported =
    targets.length > 0 &&
    configurations.every((config) => config?.environment.capabilities.autoRouting === true);
  const supportsMultiAgent =
    supported &&
    configurations.every((config) => config?.environment.capabilities.multiAgentRouting === true);
  const uniform = <K extends keyof AutoOrchestrationSettings>(field: K) => {
    const value = targets[0]?.settings.autoOrchestration[field];
    return value !== undefined &&
      targets.every(({ settings }) => settings.autoOrchestration[field] === value)
      ? value
      : undefined;
  };
  const managed = (field: string) => {
    const policy = configurations
      .map((config) => config?.managedPolicy)
      .find((policy) => isManagedSettingPath(policy, `autoOrchestration.${field}`));
    return policy === undefined
      ? undefined
      : gt("Managed by {organization}.", { organization: policy.organization });
  };
  const mode = uniform("defaultExecutionMode");
  const modeNames = {
    manual: gt("Manual", { $context: "manual model selection" }),
    auto: gt("Auto", { $context: "automatic model selection" }),
    "multi-agent": gt("Multi-Agent", { $context: "coordinated execution mode" }),
  } satisfies Record<ExecutionMode, string>;
  const reviewNames = {
    off: gt("Off", { $context: "setting disabled" }),
    "when-writing": gt("When code changes"),
    always: gt("Always"),
  } satisfies Record<AutoOrchestrationSettings["reviewPolicy"], string>;
  type BooleanField = "enabled" | "allowCrossProviderDelegation" | "fallbackOnStartupFailure";
  const toggle = (field: BooleanField, label: string) => (
    <Switch
      aria-label={label}
      checked={uniform(field) === true}
      disabled={!canWrite || !supported || managed(field) !== undefined}
      onCheckedChange={(checked) => write({ autoOrchestration: { [field]: checked } })}
    />
  );

  return (
    <SettingsRow
      serverScoped
      settingKeys={["autoOrchestration"]}
      managedPaths={["autoOrchestration.enabled"]}
      {...setting("auto-orchestration")}
      description={
        supported
          ? gt("Choose how new requests are routed and reviewed.")
          : gt("Update the selected environments to configure Auto Orchestration.")
      }
      control={toggle("enabled", gt("Enable Auto Orchestration"))}
    >
      {supported ? (
        <div className="pt-1">
          <SettingsRow
            title={gt("Default execution mode")}
            managed={managed("defaultExecutionMode")}
            control={
              <Select
                value={mode ?? null}
                onValueChange={(value) => {
                  if (
                    value === "manual" ||
                    value === "auto" ||
                    (value === "multi-agent" && supportsMultiAgent)
                  )
                    write({ autoOrchestration: { defaultExecutionMode: value } });
                }}
              >
                <SelectTrigger
                  disabled={!canWrite}
                  size="sm"
                  aria-label={gt("Default execution mode")}
                >
                  <SelectValue>
                    {(value: ExecutionMode | null) =>
                      value === null ? gt("Mixed") : modeNames[value]
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  {ExecutionMode.literals.map((value) => (
                    <SelectItem
                      key={value}
                      value={value}
                      disabled={value === "multi-agent" && !supportsMultiAgent}
                    >
                      {modeNames[value]}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            }
          />
          <SettingsRow
            title={gt("Allow cross-provider delegation")}
            managed={managed("allowCrossProviderDelegation")}
            control={toggle("allowCrossProviderDelegation", gt("Allow cross-provider delegation"))}
          />
          <SettingsRow
            title={gt("Retry before a prompt is sent")}
            managed={managed("fallbackOnStartupFailure")}
            control={toggle("fallbackOnStartupFailure", gt("Retry before a prompt is sent"))}
          />
          <SettingsRow
            title={gt("Independent review")}
            managed={managed("reviewPolicy")}
            control={
              <Select
                value={uniform("reviewPolicy") ?? null}
                onValueChange={(value) => {
                  if (value === "off" || value === "when-writing" || value === "always")
                    write({ autoOrchestration: { reviewPolicy: value } });
                }}
              >
                <SelectTrigger disabled={!canWrite} size="sm" aria-label={gt("Independent review")}>
                  <SelectValue>
                    {(value: keyof typeof reviewNames | null) =>
                      value === null ? gt("Mixed") : reviewNames[value]
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  {Object.entries(reviewNames).map(([value, label]) => (
                    <SelectItem key={value} value={value}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            }
          />
        </div>
      ) : null}
    </SettingsRow>
  );
}
