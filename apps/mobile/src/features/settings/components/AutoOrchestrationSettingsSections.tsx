import { useAtomValue } from "@effect/atom-react";
import {
  AutoOrchestrationTaskType,
  DEFAULT_AUTO_ORCHESTRATION_SETTINGS,
  ExecutionMode,
  isManagedSettingPath,
  ProviderInstanceId,
  type AutoOrchestrationSettings,
  type ModelSelection,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  autoTaskTypeLabel,
  getLeadModelIneligibilityReason,
  getSavedLeadSelectionIneligibilityReason,
  supportsLeadMultiAgentRouting,
  supportsMultiAgentRouting,
} from "@t3tools/client-runtime/autoOrchestration";
import { createModelSelection } from "@t3tools/shared/model";
import type { ScopedServerSettingsPatch } from "@t3tools/shared/projectSettings";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../../components/ui/ListChoiceRow";
import { ListRow } from "../../../components/ui/ListRow";
import { NumberField } from "../../../components/ui/NumberField";
import { cn } from "../../../lib/cn";
import { environmentPresentations } from "../../../state/presentation";
import { managedSettingReason, type ScopedMobileSettingsTarget } from "../settings-scoped-server";
import { SettingsSection } from "./SettingsSection";
import { SettingsSwitchRow } from "./SettingsSwitchRow";

interface ModelOptionEntry {
  readonly key: string;
  readonly selection: ModelSelection;
  readonly label: string;
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function providerLabel(provider: ServerProvider): string {
  if (provider.displayName) return provider.displayName;
  if (provider.driver === "codex") return "Codex";
  if (provider.driver === "claudeAgent") return "Claude";
  if (provider.driver === "pi") return "Pi";
  return provider.instanceId;
}

function selectionSummary(
  selection: ModelSelection,
  providers: ReadonlyArray<ServerProvider>,
): string {
  const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
  const modelName =
    provider?.models.find((entry) => entry.slug === selection.model)?.name ?? selection.model;
  return provider ? `${providerLabel(provider)} · ${modelName}` : selection.model;
}

function sameSelection(a: ModelSelection | undefined, b: ModelSelection | undefined): boolean {
  return a?.instanceId === b?.instanceId && a?.model === b?.model;
}

function discoverProviders(
  targets: readonly ScopedMobileSettingsTarget[],
  providersByEnvironment: unknown,
): ServerProvider[] {
  if (!(providersByEnvironment instanceof Map) || targets.length === 0) return [];
  const firstId = targets[0]!.environment.environmentId;
  const rawFirst = providersByEnvironment.get(firstId);
  const firstProviders: ReadonlyArray<ServerProvider> = Array.isArray(rawFirst) ? rawFirst : [];
  if (targets.length <= 1) return [...firstProviders];
  return firstProviders.filter((provider) =>
    targets.every((target) => {
      const candidateList = providersByEnvironment.get(target.environment.environmentId);
      return (
        Array.isArray(candidateList) &&
        candidateList.some(
          (candidate: ServerProvider) => candidate.instanceId === provider.instanceId,
        )
      );
    }),
  );
}

function collectModelOptions(
  providers: ReadonlyArray<ServerProvider>,
  textGenerationOnly: boolean,
): ModelOptionEntry[] {
  const options: ModelOptionEntry[] = [];
  for (const provider of providers) {
    if (!provider.enabled) continue;
    if (textGenerationOnly && provider.supportsTextGeneration === false) continue;
    const prefix = providerLabel(provider);
    for (const model of provider.models) {
      if (textGenerationOnly && model.supportsTextGeneration === false) continue;
      options.push({
        key: `${provider.instanceId}:${model.slug}`,
        selection: createModelSelection(provider.instanceId, model.slug),
        label: `${prefix} · ${model.name}`,
      });
    }
  }
  return options;
}

function keyedSelections(entries: ReadonlyArray<ModelSelection>) {
  const counts = new Map<string, number>();
  return entries.map((entry, position) => {
    const base = `${entry.instanceId}:${entry.model}`;
    const occurrence = (counts.get(base) ?? 0) + 1;
    counts.set(base, occurrence);
    return {
      entry,
      position,
      key: occurrence === 1 ? base : `${base}#${occurrence}`,
    };
  });
}

function NumberSettingRow(props: {
  readonly label: string;
  readonly description?: string;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly disabled: boolean;
  readonly separated?: boolean;
  readonly formatValue?: (value: number) => string;
  readonly onValueChange: (value: number) => void;
}) {
  return (
    <View
      className={cn(
        "flex-row items-center justify-between gap-4 bg-grouped-card px-4 py-3 android:min-h-14",
        props.separated && "border-t border-border-subtle",
      )}
    >
      <View className="min-w-0 flex-1 gap-0.5">
        <Text className="text-base text-foreground">{props.label}</Text>
        {props.description ? (
          <Text textRole="footnote" className="text-foreground-muted">
            {props.description}
          </Text>
        ) : null}
      </View>
      <NumberField
        label={props.label}
        value={props.value}
        min={props.min}
        max={props.max}
        disabled={props.disabled}
        {...(props.formatValue === undefined ? {} : { formatValue: props.formatValue })}
        onValueChange={props.onValueChange}
      />
    </View>
  );
}

const TOKEN_BUDGET_PRESETS = [50_000, 100_000, 250_000, 1_000_000, 5_000_000] as const;

export function AutoOrchestrationSettingsSections(props: {
  readonly targets: readonly ScopedMobileSettingsTarget[];
  readonly disabled: boolean;
  readonly write: (patch: ScopedServerSettingsPatch) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { targets, disabled, write } = props;
  const [expandedPicker, setExpandedPicker] = useState<
    | null
    | "router"
    | "planner"
    | "globalBackup"
    | "taskType"
    | "taskPrimary"
    | "taskBackup"
    | "tokenBudget"
  >(null);
  const [selectedTaskType, setSelectedTaskType] = useState<AutoOrchestrationTaskType>("code_edit");

  const supported =
    targets.length > 0 &&
    targets.every(
      ({ environment }) => environment.serverConfig.environment.capabilities.autoRouting === true,
    );
  const supportsMultiAgent =
    supported &&
    targets.every(({ environment, project }) =>
      supportsMultiAgentRouting(environment.serverConfig.environment.capabilities, project),
    );
  const supportsLeadMultiAgent =
    supported &&
    targets.every(({ environment }) =>
      supportsLeadMultiAgentRouting(environment.serverConfig.environment.capabilities),
    );

  const uniform = <K extends keyof AutoOrchestrationSettings>(field: K) => {
    const value = targets[0]?.settings.autoOrchestration[field];
    return value !== undefined &&
      targets.every(({ settings }) => sameJson(settings.autoOrchestration[field], value))
      ? value
      : undefined;
  };
  const managed = (field: string) =>
    managedSettingReason(targets, ["autoOrchestration", `autoOrchestration.${field}`], m);
  const fieldLocked = (field: string) =>
    disabled ||
    targets.some(
      ({ environment }) =>
        isManagedSettingPath(environment.serverConfig.managedPolicy, "autoOrchestration") ||
        isManagedSettingPath(environment.serverConfig.managedPolicy, `autoOrchestration.${field}`),
    );

  const reference = targets[0]?.settings.autoOrchestration ?? DEFAULT_AUTO_ORCHESTRATION_SETTINGS;
  const providersByEnvironment = useAtomValue(environmentPresentations.providersByEnvironmentAtom);
  const providers = discoverProviders(targets, providersByEnvironment);
  const textGenOptions = collectModelOptions(providers, true);
  const agentOptions = collectModelOptions(providers, false);
  const plannerOptions = supportsLeadMultiAgent ? agentOptions : textGenOptions;
  const scopedLeadTargets = targets.map(({ environment, settings }) => ({
    environmentId: environment.environmentId,
    capabilities: environment.serverConfig.environment.capabilities,
    settings,
  }));
  const effectiveProvidersByEnvironment = new Map(
    targets.map(({ environment }) => {
      const live =
        providersByEnvironment instanceof Map
          ? providersByEnvironment.get(environment.environmentId)
          : undefined;
      return [environment.environmentId, Array.isArray(live) ? live : []];
    }),
  );
  const hasLeadMultiAgentTarget =
    supported &&
    scopedLeadTargets.some((entry) => supportsLeadMultiAgentRouting(entry.capabilities));
  const leadDisabledReason = (
    instanceId: ProviderInstanceId,
    model?: string,
  ): string | undefined => {
    if (!hasLeadMultiAgentTarget) return undefined;
    const reason = getLeadModelIneligibilityReason({
      targets: scopedLeadTargets,
      providersByEnvironment: effectiveProvidersByEnvironment,
      instanceId,
      model,
      referenceTextGenerators: targets[0]?.settings.textGenerators,
    });
    if (reason === "unsupported_mcp") {
      return gt(
        "Cannot lead Multi-Agent runs: this provider does not expose T3 MCP delegation tools.",
      );
    }
    if (reason === "unavailable") {
      return gt(
        "Cannot lead Multi-Agent runs: this model is not available on every Lead environment in scope.",
      );
    }
    return undefined;
  };
  const savedLeadIneligibilityReason = hasLeadMultiAgentTarget
    ? getSavedLeadSelectionIneligibilityReason({
        targets: scopedLeadTargets,
        providersByEnvironment: effectiveProvidersByEnvironment,
      })
    : null;
  const savedLeadWarning =
    savedLeadIneligibilityReason === "unsupported_mcp"
      ? gt(
          "Selected lead provider does not expose T3 MCP delegation tools; Multi-Agent runs will fall back to another eligible provider.",
        )
      : savedLeadIneligibilityReason === "unavailable"
        ? gt(
            "Selected lead model is unavailable on a Lead environment in scope; Multi-Agent runs will fall back to another eligible model.",
          )
        : undefined;
  const managedModelsReason =
    managed("plannerModelSelection") ??
    managed("routerModelSelection") ??
    managed("globalFallbackChain");
  const modelsSectionFooter =
    savedLeadWarning !== undefined && managedModelsReason !== undefined
      ? `${savedLeadWarning} ${managedModelsReason}`
      : (savedLeadWarning ?? managedModelsReason);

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

  const autoEscalateManaged = managed("autoEscalateToMultiAgent");
  const crossProviderManaged = managed("allowCrossProviderDelegation");
  const startupRetryManaged = managed("fallbackOnStartupFailure");
  const runtimeRetryManaged = managed("fallbackOnRuntimeFailure");
  const reviewRoundsManaged = managed("maxReviewRounds");

  const taskPrefsMap = new Map(Object.entries(reference.taskPreferences));
  const currentTaskPref = taskPrefsMap.get(selectedTaskType) ?? { fallbacks: [] };
  const providerPoliciesMap = new Map(Object.entries(reference.providerPolicies));
  const taskMinutes = Math.max(1, Math.round(reference.delegation.taskTimeoutSeconds / 60));
  const wallMinutes = Math.max(1, Math.round(reference.delegation.maxWallClockSeconds / 60));

  const togglePicker = (picker: NonNullable<typeof expandedPicker>) =>
    setExpandedPicker((current) => (current === picker ? null : picker));

  return (
    <>
      <SettingsSection
        title={gt("Routing & execution")}
        footer={
          supported
            ? managed("enabled")
            : gt("Update the selected environments to configure Auto Orchestration.")
        }
      >
        <SettingsSwitchRow
          label={gt("Enable Auto Orchestration")}
          value={uniform("enabled") ?? null}
          disabled={!supported || fieldLocked("enabled")}
          onValueChange={(enabled) => write({ autoOrchestration: { enabled } })}
        />
        {supported ? (
          <>
            <SettingsSwitchRow
              label={gt("Escalate complex requests")}
              subtitle={
                autoEscalateManaged ??
                gt(
                  "Automatically switch Auto turns to Lead-Agent coordination when delegation helps.",
                )
              }
              value={uniform("autoEscalateToMultiAgent") ?? null}
              disabled={!supportsMultiAgent || fieldLocked("autoEscalateToMultiAgent")}
              onValueChange={(autoEscalateToMultiAgent) =>
                write({ autoOrchestration: { autoEscalateToMultiAgent } })
              }
            />
            <SettingsSwitchRow
              label={gt("Allow cross-provider delegation")}
              {...(crossProviderManaged === undefined ? {} : { subtitle: crossProviderManaged })}
              value={uniform("allowCrossProviderDelegation") ?? null}
              disabled={fieldLocked("allowCrossProviderDelegation")}
              onValueChange={(allowCrossProviderDelegation) =>
                write({ autoOrchestration: { allowCrossProviderDelegation } })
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
                  fieldLocked("defaultExecutionMode") ||
                  (defaultExecutionMode === "multi-agent" && !supportsMultiAgent)
                }
                onPress={() => write({ autoOrchestration: { defaultExecutionMode } })}
              />
            ))}
          </SettingsSection>

          <SettingsSection
            title={gt("Fallback & independent review")}
            footer={reviewRoundsManaged ?? managed("reviewPolicy")}
          >
            <SettingsSwitchRow
              label={gt("Retry before a prompt is sent")}
              subtitle={
                startupRetryManaged ??
                gt("Try a fallback provider if opening the initial session fails.")
              }
              value={uniform("fallbackOnStartupFailure") ?? null}
              disabled={fieldLocked("fallbackOnStartupFailure")}
              onValueChange={(fallbackOnStartupFailure) =>
                write({ autoOrchestration: { fallbackOnStartupFailure } })
              }
            />
            <SettingsSwitchRow
              label={gt("Retry safe runtime failures")}
              subtitle={
                runtimeRetryManaged ??
                gt(
                  "Automatically switch providers on rate limits or transport errors when no side effects occurred.",
                )
              }
              value={uniform("fallbackOnRuntimeFailure") ?? null}
              disabled={fieldLocked("fallbackOnRuntimeFailure")}
              onValueChange={(fallbackOnRuntimeFailure) =>
                write({ autoOrchestration: { fallbackOnRuntimeFailure } })
              }
            />
            {reviewPolicies.map((reviewPolicy) => (
              <ListChoiceRow
                key={reviewPolicy}
                label={reviewNames[reviewPolicy]}
                selected={uniform("reviewPolicy") === reviewPolicy}
                separated
                disabled={fieldLocked("reviewPolicy")}
                onPress={() => write({ autoOrchestration: { reviewPolicy } })}
              />
            ))}
            <NumberSettingRow
              separated
              label={gt("Max review rounds")}
              value={uniform("maxReviewRounds") ?? reference.maxReviewRounds}
              min={0}
              max={2}
              disabled={fieldLocked("maxReviewRounds")}
              onValueChange={(maxReviewRounds) => write({ autoOrchestration: { maxReviewRounds } })}
            />
          </SettingsSection>

          <SettingsSection title={gt("Models & fallback chain")} footer={modelsSectionFooter}>
            <ListRow
              label={gt("Ambiguous prompt router")}
              description={
                reference.routerModelSelection
                  ? selectionSummary(reference.routerModelSelection, providers)
                  : gt("Local rules only")
              }
              disabled={fieldLocked("routerModelSelection")}
              onPress={() => togglePicker("router")}
            />
            {expandedPicker === "router" ? (
              <>
                <ListChoiceRow
                  separated
                  label={gt("Local rules only")}
                  selected={reference.routerModelSelection === undefined}
                  disabled={fieldLocked("routerModelSelection")}
                  onPress={() => {
                    write({ autoOrchestration: { routerModelSelection: null } });
                    setExpandedPicker(null);
                  }}
                />
                {textGenOptions.map((option) => (
                  <ListChoiceRow
                    key={`router:${option.key}`}
                    separated
                    label={option.label}
                    selected={sameSelection(reference.routerModelSelection, option.selection)}
                    disabled={fieldLocked("routerModelSelection")}
                    onPress={() => {
                      write({ autoOrchestration: { routerModelSelection: option.selection } });
                      setExpandedPicker(null);
                    }}
                  />
                ))}
              </>
            ) : null}

            <ListRow
              label={
                supportsLeadMultiAgent ? gt("Multi-Agent lead model") : gt("Multi-Agent planner")
              }
              description={
                reference.plannerModelSelection
                  ? selectionSummary(reference.plannerModelSelection, providers)
                  : supportsLeadMultiAgent
                    ? gt("Automatic (prefer Orchestrator)")
                    : gt("Built-in plan")
              }
              disabled={fieldLocked("plannerModelSelection")}
              onPress={() => togglePicker("planner")}
            />
            {expandedPicker === "planner" ? (
              <>
                <ListChoiceRow
                  separated
                  label={
                    supportsLeadMultiAgent
                      ? gt("Automatic (prefer Orchestrator)")
                      : gt("Built-in plan")
                  }
                  selected={reference.plannerModelSelection === undefined}
                  disabled={fieldLocked("plannerModelSelection")}
                  onPress={() => {
                    write({ autoOrchestration: { plannerModelSelection: null } });
                    setExpandedPicker(null);
                  }}
                />
                {plannerOptions.map((option) => {
                  const disabledReason = leadDisabledReason(
                    option.selection.instanceId,
                    option.selection.model,
                  );
                  return (
                    <ListChoiceRow
                      key={`planner:${option.key}`}
                      separated
                      label={option.label}
                      {...(disabledReason !== undefined ? { description: disabledReason } : {})}
                      selected={sameSelection(reference.plannerModelSelection, option.selection)}
                      disabled={
                        fieldLocked("plannerModelSelection") || disabledReason !== undefined
                      }
                      onPress={() => {
                        if (disabledReason !== undefined) return;
                        write({ autoOrchestration: { plannerModelSelection: option.selection } });
                        setExpandedPicker(null);
                      }}
                    />
                  );
                })}
              </>
            ) : null}

            {keyedSelections(reference.globalFallbackChain).map(({ entry, position, key }) => (
              <ListActionRow
                key={`global-fallback:${key}`}
                icon="trash"
                label={`${position + 1}. ${selectionSummary(entry, providers)}`}
                description={gt("Tap to remove backup")}
                disabled={fieldLocked("globalFallbackChain")}
                onPress={() =>
                  write({
                    autoOrchestration: {
                      globalFallbackChain: reference.globalFallbackChain.filter(
                        (_, idx) => idx !== position,
                      ),
                    },
                  })
                }
              />
            ))}

            {agentOptions.length > 0 && reference.globalFallbackChain.length < 8 ? (
              <>
                <ListRow
                  icon="plus"
                  label={gt("Add global backup model")}
                  description={gt("{count} / 8 configured", {
                    count: reference.globalFallbackChain.length,
                  })}
                  disabled={fieldLocked("globalFallbackChain")}
                  onPress={() => togglePicker("globalBackup")}
                />
                {expandedPicker === "globalBackup"
                  ? agentOptions.map((option) => (
                      <ListActionRow
                        key={`add-global:${option.key}`}
                        icon="plus"
                        label={option.label}
                        disabled={fieldLocked("globalFallbackChain")}
                        onPress={() => {
                          write({
                            autoOrchestration: {
                              globalFallbackChain: [
                                ...reference.globalFallbackChain,
                                option.selection,
                              ].slice(0, 8),
                            },
                          });
                          setExpandedPicker(null);
                        }}
                      />
                    ))
                  : null}
              </>
            ) : null}
          </SettingsSection>

          <SettingsSection title={gt("Task preferences")} footer={managed("taskPreferences")}>
            <ListRow
              label={gt("Task category")}
              detail={autoTaskTypeLabel(selectedTaskType, m)}
              disabled={fieldLocked("taskPreferences")}
              onPress={() => togglePicker("taskType")}
            />
            {expandedPicker === "taskType"
              ? AutoOrchestrationTaskType.literals.map((taskType) => (
                  <ListChoiceRow
                    key={`task-type:${taskType}`}
                    separated
                    label={autoTaskTypeLabel(taskType, m)}
                    selected={selectedTaskType === taskType}
                    disabled={fieldLocked("taskPreferences")}
                    onPress={() => {
                      setSelectedTaskType(taskType);
                      setExpandedPicker(null);
                    }}
                  />
                ))
              : null}

            <ListRow
              label={gt("Primary model")}
              description={
                currentTaskPref.primary
                  ? selectionSummary(currentTaskPref.primary, providers)
                  : gt("Automatic")
              }
              disabled={fieldLocked("taskPreferences")}
              onPress={() => togglePicker("taskPrimary")}
            />
            {expandedPicker === "taskPrimary" ? (
              <>
                <ListChoiceRow
                  separated
                  label={gt("Automatic")}
                  selected={currentTaskPref.primary === undefined}
                  disabled={fieldLocked("taskPreferences")}
                  onPress={() => {
                    write({
                      autoOrchestration: {
                        taskPreferences: { [selectedTaskType]: { primary: null } },
                      },
                    });
                    setExpandedPicker(null);
                  }}
                />
                {agentOptions.map((option) => (
                  <ListChoiceRow
                    key={`task-primary:${selectedTaskType}:${option.key}`}
                    separated
                    label={option.label}
                    selected={sameSelection(currentTaskPref.primary, option.selection)}
                    disabled={fieldLocked("taskPreferences")}
                    onPress={() => {
                      write({
                        autoOrchestration: {
                          taskPreferences: {
                            [selectedTaskType]: { primary: option.selection },
                          },
                        },
                      });
                      setExpandedPicker(null);
                    }}
                  />
                ))}
              </>
            ) : null}

            {keyedSelections(currentTaskPref.fallbacks).map(({ entry, position, key }) => (
              <ListActionRow
                key={`task-fallback:${selectedTaskType}:${key}`}
                icon="trash"
                label={`${position + 1}. ${selectionSummary(entry, providers)}`}
                description={gt("Tap to remove task backup")}
                disabled={fieldLocked("taskPreferences")}
                onPress={() =>
                  write({
                    autoOrchestration: {
                      taskPreferences: {
                        [selectedTaskType]: {
                          fallbacks: currentTaskPref.fallbacks.filter((_, idx) => idx !== position),
                        },
                      },
                    },
                  })
                }
              />
            ))}

            {agentOptions.length > 0 && currentTaskPref.fallbacks.length < 8 ? (
              <>
                <ListRow
                  icon="plus"
                  label={gt("Add task backup model")}
                  description={gt("{count} / 8 configured", {
                    count: currentTaskPref.fallbacks.length,
                  })}
                  disabled={fieldLocked("taskPreferences")}
                  onPress={() => togglePicker("taskBackup")}
                />
                {expandedPicker === "taskBackup"
                  ? agentOptions.map((option) => (
                      <ListActionRow
                        key={`add-task-backup:${selectedTaskType}:${option.key}`}
                        icon="plus"
                        label={option.label}
                        disabled={fieldLocked("taskPreferences")}
                        onPress={() => {
                          write({
                            autoOrchestration: {
                              taskPreferences: {
                                [selectedTaskType]: {
                                  fallbacks: [...currentTaskPref.fallbacks, option.selection].slice(
                                    0,
                                    8,
                                  ),
                                },
                              },
                            },
                          });
                          setExpandedPicker(null);
                        }}
                      />
                    ))
                  : null}
              </>
            ) : null}
          </SettingsSection>

          {providers.length > 0 ? (
            <SettingsSection title={gt("Provider policies")} footer={managed("providerPolicies")}>
              {providers.map((provider) => {
                const instanceId = ProviderInstanceId.make(provider.instanceId);
                const instancePolicy = providerPoliciesMap.get(provider.instanceId) ?? {
                  enabledForAuto: true,
                  priority: 100,
                };
                const label = providerLabel(provider);
                return (
                  <View key={provider.instanceId}>
                    <SettingsSwitchRow
                      label={gt("Use {provider} in Auto", { provider: label })}
                      value={instancePolicy.enabledForAuto}
                      disabled={fieldLocked("providerPolicies")}
                      onValueChange={(enabledForAuto) =>
                        write({
                          autoOrchestration: {
                            providerPolicies: { [instanceId]: { enabledForAuto } },
                          },
                        })
                      }
                    />
                    <NumberSettingRow
                      separated
                      label={gt("{provider} priority", { provider: label })}
                      description={gt("Lower runs first (default 100)")}
                      value={instancePolicy.priority}
                      min={0}
                      max={1000}
                      disabled={fieldLocked("providerPolicies")}
                      onValueChange={(priority) =>
                        write({
                          autoOrchestration: {
                            providerPolicies: { [instanceId]: { priority } },
                          },
                        })
                      }
                    />
                  </View>
                );
              })}
            </SettingsSection>
          ) : null}

          <SettingsSection title={gt("Delegation limits & budgets")} footer={managed("delegation")}>
            <NumberSettingRow
              label={gt("Max concurrent tasks")}
              value={reference.delegation.maxConcurrentTasks}
              min={1}
              max={8}
              disabled={fieldLocked("delegation")}
              onValueChange={(maxConcurrentTasks) =>
                write({ autoOrchestration: { delegation: { maxConcurrentTasks } } })
              }
            />
            <NumberSettingRow
              separated
              label={gt("Max delegation depth")}
              value={reference.delegation.maxDepth}
              min={1}
              max={5}
              disabled={fieldLocked("delegation")}
              onValueChange={(maxDepth) =>
                write({ autoOrchestration: { delegation: { maxDepth } } })
              }
            />
            <NumberSettingRow
              separated
              label={gt("Max tasks per Multi-Agent plan")}
              value={reference.delegation.maxTasksPerRun}
              min={1}
              max={100}
              disabled={fieldLocked("delegation")}
              onValueChange={(maxTasksPerRun) =>
                write({ autoOrchestration: { delegation: { maxTasksPerRun } } })
              }
            />
            <NumberSettingRow
              separated
              label={gt("Max total runs per lineage")}
              value={reference.delegation.maxTotalRuns}
              min={1}
              max={200}
              disabled={fieldLocked("delegation")}
              onValueChange={(maxTotalRuns) =>
                write({ autoOrchestration: { delegation: { maxTotalRuns } } })
              }
            />
            <NumberSettingRow
              separated
              label={gt("Task timeout (minutes)")}
              description={gt(
                "Applies only to legacy task-graph Multi-Agent runs, not Lead Agent runs.",
              )}
              value={taskMinutes}
              min={1}
              max={60}
              disabled={fieldLocked("delegation")}
              onValueChange={(minutes) =>
                write({ autoOrchestration: { delegation: { taskTimeoutSeconds: minutes * 60 } } })
              }
            />
            <NumberSettingRow
              separated
              label={gt("Wall-clock timeout (minutes)")}
              description={gt(
                "Applies only to legacy task-graph Multi-Agent runs, not Lead Agent runs.",
              )}
              value={wallMinutes}
              min={1}
              max={120}
              disabled={fieldLocked("delegation")}
              onValueChange={(minutes) =>
                write({
                  autoOrchestration: { delegation: { maxWallClockSeconds: minutes * 60 } },
                })
              }
            />
            <ListRow
              label={gt("Estimated token budget")}
              detail={
                reference.delegation.maxEstimatedTokens === undefined
                  ? gt("Unlimited")
                  : reference.delegation.maxEstimatedTokens.toLocaleString()
              }
              disabled={fieldLocked("delegation")}
              onPress={() => togglePicker("tokenBudget")}
            />
            {expandedPicker === "tokenBudget" ? (
              <>
                <ListChoiceRow
                  separated
                  label={gt("Unlimited")}
                  selected={reference.delegation.maxEstimatedTokens === undefined}
                  disabled={fieldLocked("delegation")}
                  onPress={() => {
                    write({ autoOrchestration: { delegation: { maxEstimatedTokens: null } } });
                    setExpandedPicker(null);
                  }}
                />
                {TOKEN_BUDGET_PRESETS.map((tokens) => (
                  <ListChoiceRow
                    key={`tokens:${tokens}`}
                    separated
                    label={tokens.toLocaleString()}
                    selected={reference.delegation.maxEstimatedTokens === tokens}
                    disabled={fieldLocked("delegation")}
                    onPress={() => {
                      write({ autoOrchestration: { delegation: { maxEstimatedTokens: tokens } } });
                      setExpandedPicker(null);
                    }}
                  />
                ))}
              </>
            ) : null}
          </SettingsSection>
        </>
      ) : null}
    </>
  );
}
