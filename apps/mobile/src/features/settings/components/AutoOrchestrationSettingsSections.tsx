import { ExecutionMode, type AutoOrchestrationSettings } from "@t3tools/contracts";
import type { ScopedServerSettingsPatch } from "@t3tools/shared/projectSettings";
import { useGT, useMessages } from "gt-react-native";

import { ListChoiceRow } from "../../../components/ui/ListChoiceRow";
import { managedSettingReason, type ScopedMobileSettingsTarget } from "../settings-scoped-server";
import { SettingsSection } from "./SettingsSection";
import { SettingsSwitchRow } from "./SettingsSwitchRow";

export function AutoOrchestrationSettingsSections(props: {
  readonly targets: readonly ScopedMobileSettingsTarget[];
  readonly disabled: boolean;
  readonly write: (patch: ScopedServerSettingsPatch) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { targets, disabled, write } = props;
  const supported =
    targets.length > 0 &&
    targets.every(
      ({ environment }) => environment.serverConfig.environment.capabilities.autoRouting === true,
    );
  const supportsMultiAgent =
    supported &&
    targets.every(
      ({ environment }) =>
        environment.serverConfig.environment.capabilities.multiAgentRouting === true,
    );
  const uniform = <K extends keyof AutoOrchestrationSettings>(field: K) => {
    const value = targets[0]?.settings.autoOrchestration[field];
    return value !== undefined &&
      targets.every(({ settings }) => settings.autoOrchestration[field] === value)
      ? value
      : undefined;
  };
  const managed = (field: string) =>
    managedSettingReason(targets, ["autoOrchestration", `autoOrchestration.${field}`], m);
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
  const reviewPolicies = ["off", "when-writing", "always"] as const;
  const crossProviderManaged = managed("allowCrossProviderDelegation");
  const startupRetryManaged = managed("fallbackOnStartupFailure");

  return (
    <>
      <SettingsSection
        title={gt("Auto Orchestration")}
        footer={
          supported
            ? managed("enabled")
            : gt("Update the selected environments to configure Auto Orchestration.")
        }
      >
        <SettingsSwitchRow
          label={gt("Enable Auto Orchestration")}
          value={uniform("enabled") ?? null}
          disabled={disabled || !supported || managed("enabled") !== undefined}
          onValueChange={(enabled) => write({ autoOrchestration: { enabled } })}
        />
        {supported ? (
          <>
            <SettingsSwitchRow
              label={gt("Allow cross-provider delegation")}
              {...(crossProviderManaged === undefined ? {} : { subtitle: crossProviderManaged })}
              value={uniform("allowCrossProviderDelegation") ?? null}
              disabled={disabled || crossProviderManaged !== undefined}
              onValueChange={(allowCrossProviderDelegation) =>
                write({ autoOrchestration: { allowCrossProviderDelegation } })
              }
            />
            <SettingsSwitchRow
              label={gt("Retry before a prompt is sent")}
              {...(startupRetryManaged === undefined ? {} : { subtitle: startupRetryManaged })}
              value={uniform("fallbackOnStartupFailure") ?? null}
              disabled={disabled || startupRetryManaged !== undefined}
              onValueChange={(fallbackOnStartupFailure) =>
                write({ autoOrchestration: { fallbackOnStartupFailure } })
              }
            />
          </>
        ) : null}
      </SettingsSection>
      {supported ? (
        <>
          <SettingsSection
            title={gt("Default execution mode")}
            footer={managed("defaultExecutionMode")}
          >
            {ExecutionMode.literals.map((defaultExecutionMode, index) => (
              <ListChoiceRow
                key={defaultExecutionMode}
                label={modeNames[defaultExecutionMode]}
                selected={uniform("defaultExecutionMode") === defaultExecutionMode}
                separated={index > 0}
                disabled={
                  disabled ||
                  managed("defaultExecutionMode") !== undefined ||
                  (defaultExecutionMode === "multi-agent" && !supportsMultiAgent)
                }
                onPress={() => write({ autoOrchestration: { defaultExecutionMode } })}
              />
            ))}
          </SettingsSection>
          <SettingsSection title={gt("Independent review")} footer={managed("reviewPolicy")}>
            {reviewPolicies.map((reviewPolicy, index) => (
              <ListChoiceRow
                key={reviewPolicy}
                label={reviewNames[reviewPolicy]}
                selected={uniform("reviewPolicy") === reviewPolicy}
                separated={index > 0}
                disabled={disabled || managed("reviewPolicy") !== undefined}
                onPress={() => write({ autoOrchestration: { reviewPolicy } })}
              />
            ))}
          </SettingsSection>
        </>
      ) : null}
    </>
  );
}
