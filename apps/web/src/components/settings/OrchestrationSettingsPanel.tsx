import { useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import {
  AutoOrchestrationTaskType,
  ExecutionMode,
  isManagedSettingPath,
  type AutoOrchestrationSettings,
  type ModelSelection,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import {
  autoTaskTypeLabel,
  getLeadModelIneligibilityReason,
  getSavedLeadSelectionIneligibilityReason,
  supportsLeadMultiAgentRouting,
  supportsMultiAgentRouting,
} from "@t3tools/client-runtime/autoOrchestration";
import { createModelSelection, resolveSelectableModel } from "@t3tools/shared/model";
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, Trash2Icon, XIcon } from "lucide-react";
import { T, useGT, useMessages } from "gt-react";

import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import {
  getAppModelOptionsForInstance,
  getTextGenerationModelOptionsByInstance,
} from "../../modelSelection";
import { type ProviderInstanceEntry, providerInstanceEntriesFor } from "../../providerInstances";
import { useEnvironmentProviders } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { useTextGenerationTargets } from "../../textGenerators";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsWriteAllowed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

function BoundedNumberField({
  value,
  min,
  max,
  placeholder,
  disabled,
  allowEmpty = false,
  ariaLabel,
  onCommit,
}: {
  readonly value: number | undefined;
  readonly min: number;
  readonly max: number;
  readonly placeholder?: string;
  readonly disabled: boolean;
  readonly allowEmpty?: boolean;
  readonly ariaLabel: string;
  readonly onCommit: (next: number | null) => void;
}) {
  const [stored, setStored] = useState<{
    readonly synced: number | undefined;
    readonly draft: string;
  }>(() => ({
    synced: value,
    draft: value === undefined ? "" : String(value),
  }));
  const current =
    stored.synced === value
      ? stored
      : { synced: value, draft: value === undefined ? "" : String(value) };
  if (current !== stored) setStored(current);

  const commit = () => {
    const trimmed = current.draft.trim();
    if (trimmed.length === 0) {
      if (allowEmpty) {
        if (value !== undefined) onCommit(null);
        setStored({ synced: value, draft: "" });
      } else {
        setStored({ synced: value, draft: value === undefined ? "" : String(value) });
      }
      return;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) {
      setStored({ synced: value, draft: value === undefined ? "" : String(value) });
      return;
    }
    const clamped = Math.min(max, Math.max(min, Math.trunc(parsed)));
    setStored({ synced: value, draft: String(clamped) });
    if (clamped !== value) {
      onCommit(clamped);
    }
  };

  return (
    <Input
      size="sm"
      type="number"
      min={min}
      max={max}
      placeholder={placeholder}
      disabled={disabled}
      value={current.draft}
      aria-label={ariaLabel}
      className="w-full sm:w-28"
      onChange={(event) => setStored({ synced: current.synced, draft: event.target.value })}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Enter") commit();
      }}
    />
  );
}

function resolvePickerFallback(
  selection: ModelSelection | undefined,
  entries: ReadonlyArray<ProviderInstanceEntry>,
): { readonly instanceId: ProviderInstanceId; readonly model: string } | null {
  if (selection !== undefined) {
    return { instanceId: selection.instanceId, model: selection.model };
  }
  const preferred =
    entries.find((entry) => entry.enabled && entry.isAvailable && entry.models.length > 0) ??
    entries.find((entry) => entry.models.length > 0) ??
    entries[0];
  if (!preferred) return null;
  const model =
    preferred.models.find((entry) => entry.isDefault)?.slug ?? preferred.models[0]?.slug ?? "";
  return { instanceId: preferred.instanceId, model };
}

function keyedFallbackSelections(entries: ReadonlyArray<ModelSelection>) {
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

function modelSelectionSummary(
  selection: ModelSelection,
  entries: ReadonlyArray<ProviderInstanceEntry>,
): string {
  const entry = entries.find((candidate) => candidate.instanceId === selection.instanceId);
  const providerLabel = entry?.displayName ?? selection.instanceId;
  const resolved = entry
    ? resolveSelectableModel(entry.driverKind, selection.model, entry.models)
    : null;
  const modelLabel =
    entry?.models.find((candidate) => candidate.slug === (resolved ?? selection.model))?.name ??
    selection.model;
  return `${providerLabel} · ${modelLabel}`;
}

export function OrchestrationSettingsPanel() {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const write = useUpdateScopedSettings();
  const canWrite = useScopedSettingsWriteAllowed();
  const { targets, connectedEnvironments, environment, target } = useSettingsScope();
  const providersByEnvironment = useEnvironmentProviders();
  const [selectedTaskType, setSelectedTaskType] = useState<AutoOrchestrationTaskType>("code_edit");
  const [pendingGlobalFallback, setPendingGlobalFallback] = useState<ModelSelection | null>(null);
  const [pendingTaskFallback, setPendingTaskFallback] = useState<ModelSelection | null>(null);

  const environmentId = environment?.environmentId ?? null;
  const serverProviders =
    (environment?.serverConfig
      ? providersByEnvironment.get(environment.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;
  const configurations = connectedEnvironments.map((entry) => entry.serverConfig);
  const configByEnvironmentId = new Map(
    connectedEnvironments.map((entry) => [entry.environmentId, entry.serverConfig] as const),
  );
  const supported =
    targets.length > 0 &&
    configurations.every((config) => config?.environment.capabilities.autoRouting === true);
  const supportsMultiAgent =
    supported &&
    targets.every((entry) =>
      supportsMultiAgentRouting(
        configByEnvironmentId.get(entry.environmentId)?.environment.capabilities,
        entry.project,
      ),
    );
  const supportsLeadMultiAgent =
    supported &&
    targets.every((entry) =>
      supportsLeadMultiAgentRouting(
        configByEnvironmentId.get(entry.environmentId)?.environment.capabilities,
      ),
    );

  const policy = settings.autoOrchestration;

  const uniform = <K extends keyof AutoOrchestrationSettings>(field: K) => {
    const value = targets[0]?.settings.autoOrchestration[field];
    return value !== undefined &&
      targets.every(({ settings: candidate }) => candidate.autoOrchestration[field] === value)
      ? value
      : undefined;
  };
  const managed = (field: string) => {
    const match = configurations
      .map((config) => config?.managedPolicy)
      .find(
        (candidate) =>
          isManagedSettingPath(candidate, "autoOrchestration") ||
          isManagedSettingPath(candidate, `autoOrchestration.${field}`),
      );
    return match === undefined
      ? undefined
      : gt("Managed by {organization}.", { organization: match.organization });
  };
  const fieldDisabled = (field: string) => !canWrite || !supported || managed(field) !== undefined;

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

  const textGenerationTargets = useTextGenerationTargets({
    environmentId,
    settings,
    providers: serverProviders.filter((provider) => provider.supportsTextGeneration !== false),
    projectId: target?.projectId ?? null,
    selections: supportsLeadMultiAgent
      ? [policy.routerModelSelection]
      : [policy.routerModelSelection, policy.plannerModelSelection],
  });
  const textGenOptionsByInstance = getTextGenerationModelOptionsByInstance(
    settings,
    textGenerationTargets.providers,
  );

  const agentEntries = providerInstanceEntriesFor(
    serverProviders,
    settings,
    target?.projectId ?? null,
  );
  const agentOptionsByInstance = new Map(
    agentEntries.map(
      (entry) => [entry.instanceId, getAppModelOptionsForInstance(settings, entry)] as const,
    ),
  );
  const plannerEntries = supportsLeadMultiAgent ? agentEntries : textGenerationTargets.entries;
  const plannerOptionsByInstance = supportsLeadMultiAgent
    ? agentOptionsByInstance
    : textGenOptionsByInstance;
  const scopedLeadTargets = targets.map((entry) => ({
    environmentId: entry.environmentId,
    capabilities: configByEnvironmentId.get(entry.environmentId)?.environment.capabilities,
    settings: entry.settings,
  }));
  const hasLeadMultiAgentTarget =
    supported &&
    scopedLeadTargets.some((entry) => supportsLeadMultiAgentRouting(entry.capabilities));
  const leadDisabledReason = (instanceId: ProviderInstanceId, model?: string): string | null => {
    if (!hasLeadMultiAgentTarget) return null;
    const reason = getLeadModelIneligibilityReason({
      targets: scopedLeadTargets,
      providersByEnvironment,
      instanceId,
      model,
      referenceTextGenerators: settings.textGenerators,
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
    return null;
  };
  const savedLeadIneligibilityReason = hasLeadMultiAgentTarget
    ? getSavedLeadSelectionIneligibilityReason({
        targets: scopedLeadTargets,
        providersByEnvironment,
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
        : null;
  const leadEligibleEntries = plannerEntries.filter((entry) =>
    entry.models.length > 0
      ? entry.models.some((model) => leadDisabledReason(entry.instanceId, model.slug) === null)
      : leadDisabledReason(entry.instanceId) === null,
  );

  const routerFallback = resolvePickerFallback(
    policy.routerModelSelection,
    textGenerationTargets.entries,
  );
  const plannerFallback = resolvePickerFallback(
    policy.plannerModelSelection,
    hasLeadMultiAgentTarget &&
      policy.plannerModelSelection === undefined &&
      leadEligibleEntries.length > 0
      ? leadEligibleEntries
      : plannerEntries,
  );
  const globalCandidate = pendingGlobalFallback ?? resolvePickerFallback(undefined, agentEntries);
  const currentTaskPreference = policy.taskPreferences[selectedTaskType] ?? {
    fallbacks: [],
  };
  const taskPrimaryFallback = resolvePickerFallback(currentTaskPreference.primary, agentEntries);
  const taskCandidate = pendingTaskFallback ?? resolvePickerFallback(undefined, agentEntries);

  const configuredTaskPrefCount = AutoOrchestrationTaskType.literals.filter((taskType) => {
    const entry = policy.taskPreferences[taskType];
    return entry !== undefined && (entry.primary !== undefined || entry.fallbacks.length > 0);
  }).length;

  type BooleanField =
    | "enabled"
    | "allowCrossProviderDelegation"
    | "autoEscalateToMultiAgent"
    | "fallbackOnStartupFailure"
    | "fallbackOnRuntimeFailure";
  const toggle = (field: BooleanField, label: string, extraDisabled = false) => (
    <Switch
      aria-label={label}
      checked={uniform(field) === true}
      disabled={fieldDisabled(field) || extraDisabled}
      onCheckedChange={(checked) => write({ autoOrchestration: { [field]: checked } })}
    />
  );

  const openProviderSetup =
    environmentId === null
      ? undefined
      : (instanceId: ProviderInstanceId) => {
          void navigate({
            to: "/settings/providers",
            search: { environmentId, instanceId },
          });
        };

  return (
    <SettingsPageContainer>
      <SettingsSection id="auto-orchestration" title={gt("Routing & execution")}>
        <SettingsRow
          serverScoped
          settingKeys={["autoOrchestration"]}
          managedPaths={["autoOrchestration.enabled"]}
          {...setting("auto-orchestration")}
          description={gt(
            "Route idle prompts automatically when Auto or Multi-Agent mode is active.",
          )}
          control={toggle("enabled", gt("Enable Auto Orchestration"))}
        />
        {supported ? (
          <>
            <SettingsRow
              serverScoped
              settingKeys={["autoOrchestration"]}
              managed={managed("defaultExecutionMode")}
              {...setting("orchestration-default-mode")}
              control={
                <Select
                  disabled={fieldDisabled("defaultExecutionMode")}
                  value={mode ?? null}
                  onValueChange={(value) => {
                    if (
                      value === "manual" ||
                      value === "auto" ||
                      (value === "multi-agent" && supportsMultiAgent)
                    ) {
                      write({ autoOrchestration: { defaultExecutionMode: value } });
                    }
                  }}
                >
                  <SelectTrigger
                    disabled={fieldDisabled("defaultExecutionMode")}
                    size="sm"
                    className="w-full sm:w-44"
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
              serverScoped
              settingKeys={["autoOrchestration"]}
              title={gt("Auto-escalate complex tasks to Multi-Agent")}
              description={gt(
                "Allow Auto mode to escalate complex requests into Lead-Agent coordination when Multi-Agent is available.",
              )}
              managed={managed("autoEscalateToMultiAgent")}
              control={toggle(
                "autoEscalateToMultiAgent",
                gt("Auto-escalate complex tasks to Multi-Agent"),
                !supportsMultiAgent,
              )}
            />
            <SettingsRow
              serverScoped
              settingKeys={["autoOrchestration"]}
              title={gt("Allow cross-provider delegation")}
              description={gt(
                "Let Auto select reviewers or subtasks on a different provider instance.",
              )}
              managed={managed("allowCrossProviderDelegation")}
              control={toggle(
                "allowCrossProviderDelegation",
                gt("Allow cross-provider delegation"),
              )}
            />
          </>
        ) : null}
      </SettingsSection>

      {supported ? (
        <>
          <SettingsSection
            id="orchestration-review-fallback"
            title={gt("Fallback & independent review")}
          >
            <SettingsRow
              serverScoped
              settingKeys={["autoOrchestration"]}
              title={gt("Retry before a prompt is sent")}
              description={gt("Try a fallback provider if opening the initial session fails.")}
              managed={managed("fallbackOnStartupFailure")}
              control={toggle("fallbackOnStartupFailure", gt("Retry before a prompt is sent"))}
            />
            <SettingsRow
              serverScoped
              settingKeys={["autoOrchestration"]}
              title={gt("Retry safe runtime failures")}
              description={gt(
                "Automatically switch providers on rate limits or transport errors when no side effects occurred.",
              )}
              managed={managed("fallbackOnRuntimeFailure")}
              control={toggle("fallbackOnRuntimeFailure", gt("Retry safe runtime failures"))}
            />
            <SettingsRow
              serverScoped
              settingKeys={["autoOrchestration"]}
              title={gt("Independent review")}
              managed={managed("reviewPolicy")}
              control={
                <Select
                  disabled={fieldDisabled("reviewPolicy")}
                  value={uniform("reviewPolicy") ?? null}
                  onValueChange={(value) => {
                    if (value === "off" || value === "when-writing" || value === "always") {
                      write({ autoOrchestration: { reviewPolicy: value } });
                    }
                  }}
                >
                  <SelectTrigger
                    disabled={fieldDisabled("reviewPolicy")}
                    size="sm"
                    className="w-full sm:w-44"
                    aria-label={gt("Independent review")}
                  >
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
            <SettingsRow
              serverScoped
              settingKeys={["autoOrchestration"]}
              title={gt("Max review repair rounds")}
              description={gt("Limit how many times workers address independent review findings.")}
              managed={managed("maxReviewRounds")}
              control={
                <Select
                  disabled={fieldDisabled("maxReviewRounds")}
                  value={
                    uniform("maxReviewRounds") === undefined
                      ? null
                      : String(uniform("maxReviewRounds"))
                  }
                  onValueChange={(value) => {
                    if (value === "0" || value === "1" || value === "2") {
                      write({ autoOrchestration: { maxReviewRounds: Number(value) } });
                    }
                  }}
                >
                  <SelectTrigger
                    disabled={fieldDisabled("maxReviewRounds")}
                    size="sm"
                    className="w-full sm:w-28"
                    aria-label={gt("Max review repair rounds")}
                  >
                    <SelectValue>
                      {(value: string | null) => (value === null ? gt("Mixed") : value)}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="end" alignItemWithTrigger={false}>
                    {["0", "1", "2"].map((round) => (
                      <SelectItem key={round} value={round}>
                        {round}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              }
            />
          </SettingsSection>

          <SettingsSection id="orchestration-models" title={gt("Models & fallback chain")}>
            <SettingsRow
              serverScoped
              settingKeys={["autoOrchestration"]}
              {...setting("orchestration-models")}
              description={gt(
                "Used only for ambiguous requests when classifying task type and complexity.",
              )}
              managed={managed("routerModelSelection")}
              control={
                routerFallback ? (
                  <div className="flex flex-wrap items-center justify-end gap-1.5">
                    <ProviderModelPicker
                      environmentId={environmentId}
                      activeInstanceId={routerFallback.instanceId}
                      model={routerFallback.model}
                      lockedProvider={null}
                      disabled={fieldDisabled("routerModelSelection")}
                      instanceEntries={textGenerationTargets.entries}
                      modelOptionsByInstance={textGenOptionsByInstance}
                      triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                      {...(policy.routerModelSelection === undefined
                        ? { triggerLabel: gt("Local rules only") }
                        : {})}
                      {...(openProviderSetup ? { onOpenProviderSetup: openProviderSetup } : {})}
                      onInstanceModelChange={(instanceId, model) =>
                        write({
                          autoOrchestration: {
                            routerModelSelection: createModelSelection(instanceId, model),
                          },
                        })
                      }
                    />
                    {policy.routerModelSelection !== undefined ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={fieldDisabled("routerModelSelection")}
                        aria-label={gt("Clear classifier model")}
                        onClick={() => write({ autoOrchestration: { routerModelSelection: null } })}
                      >
                        <XIcon aria-hidden />
                        <T>Clear</T>
                      </Button>
                    ) : null}
                  </div>
                ) : (
                  <span className="text-sm text-muted-foreground">
                    <T>Connect an environment to select a model.</T>
                  </span>
                )
              }
            />
            <SettingsRow
              serverScoped
              settingKeys={["autoOrchestration"]}
              title={
                supportsLeadMultiAgent
                  ? gt("Multi-Agent lead model")
                  : gt("Multi-Agent planner model")
              }
              description={
                supportsLeadMultiAgent
                  ? gt(
                      "Leads Multi-Agent runs and coordinates subtasks across enabled providers. Leave unset to prefer Antigravity Orchestrator or the highest-priority model.",
                    )
                  : gt("Proposes structured task dependencies before workers run.")
              }
              {...(savedLeadWarning !== null
                ? {
                    status: <span className="text-warning-foreground">{savedLeadWarning}</span>,
                  }
                : {})}
              managed={managed("plannerModelSelection")}
              control={
                plannerFallback ? (
                  <div className="flex flex-wrap items-center justify-end gap-1.5">
                    <ProviderModelPicker
                      environmentId={environmentId}
                      activeInstanceId={plannerFallback.instanceId}
                      model={plannerFallback.model}
                      lockedProvider={null}
                      disabled={fieldDisabled("plannerModelSelection")}
                      instanceEntries={plannerEntries}
                      modelOptionsByInstance={plannerOptionsByInstance}
                      triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                      {...(hasLeadMultiAgentTarget
                        ? { getModelDisabledReason: leadDisabledReason }
                        : {})}
                      {...(policy.plannerModelSelection === undefined
                        ? {
                            triggerLabel: supportsLeadMultiAgent
                              ? gt("Automatic (prefer Orchestrator)")
                              : gt("Built-in plan"),
                          }
                        : {})}
                      {...(openProviderSetup ? { onOpenProviderSetup: openProviderSetup } : {})}
                      onInstanceModelChange={(instanceId, model) => {
                        if (leadDisabledReason(instanceId, model) !== null) return;
                        write({
                          autoOrchestration: {
                            plannerModelSelection: createModelSelection(instanceId, model),
                          },
                        });
                      }}
                    />
                    {policy.plannerModelSelection !== undefined ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={fieldDisabled("plannerModelSelection")}
                        aria-label={
                          supportsLeadMultiAgent
                            ? gt("Clear lead model")
                            : gt("Clear planner model")
                        }
                        onClick={() =>
                          write({ autoOrchestration: { plannerModelSelection: null } })
                        }
                      >
                        <XIcon aria-hidden />
                        <T>Clear</T>
                      </Button>
                    ) : null}
                  </div>
                ) : (
                  <span className="text-sm text-muted-foreground">
                    <T>Connect an environment to select a model.</T>
                  </span>
                )
              }
            />
            <SettingsRow
              serverScoped
              settingKeys={["autoOrchestration"]}
              title={gt("Global fallback chain")}
              description={gt(
                "Ordered backup models tried when the preferred provider cannot run.",
              )}
              managed={managed("globalFallbackChain")}
              control={
                globalCandidate ? (
                  <div className="flex flex-wrap items-center justify-end gap-1.5">
                    <ProviderModelPicker
                      environmentId={environmentId}
                      activeInstanceId={globalCandidate.instanceId}
                      model={globalCandidate.model}
                      lockedProvider={null}
                      disabled={
                        fieldDisabled("globalFallbackChain") ||
                        policy.globalFallbackChain.length >= 8
                      }
                      instanceEntries={agentEntries}
                      modelOptionsByInstance={agentOptionsByInstance}
                      triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                      onInstanceModelChange={(instanceId, model) =>
                        setPendingGlobalFallback(createModelSelection(instanceId, model))
                      }
                    />
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={
                        fieldDisabled("globalFallbackChain") ||
                        policy.globalFallbackChain.length >= 8 ||
                        globalCandidate.model.length === 0
                      }
                      onClick={() => {
                        const selection = createModelSelection(
                          globalCandidate.instanceId,
                          globalCandidate.model,
                        );
                        write({
                          autoOrchestration: {
                            globalFallbackChain: [...policy.globalFallbackChain, selection].slice(
                              0,
                              8,
                            ),
                          },
                        });
                      }}
                    >
                      <PlusIcon aria-hidden />
                      <T>Add backup</T>
                    </Button>
                  </div>
                ) : null
              }
            >
              {policy.globalFallbackChain.length > 0 ? (
                <div className="flex flex-col gap-1.5 pt-2">
                  {keyedFallbackSelections(policy.globalFallbackChain).map(
                    ({ entry, position, key }) => (
                      <div
                        key={key}
                        className="flex items-center justify-between gap-2 rounded-md border border-border/60 bg-background/50 px-2.5 py-1.5 text-xs"
                      >
                        <span className="truncate font-medium">
                          {position + 1}. {modelSelectionSummary(entry, agentEntries)}
                        </span>
                        <div className="flex shrink-0 items-center gap-1">
                          <Button
                            type="button"
                            size="icon-xs"
                            variant="ghost"
                            disabled={fieldDisabled("globalFallbackChain") || position === 0}
                            aria-label={gt("Move up")}
                            onClick={() => {
                              const next = [...policy.globalFallbackChain];
                              const moved = next.splice(position, 1)[0]!;
                              next.splice(position - 1, 0, moved);
                              write({ autoOrchestration: { globalFallbackChain: next } });
                            }}
                          >
                            <ArrowUpIcon aria-hidden />
                          </Button>
                          <Button
                            type="button"
                            size="icon-xs"
                            variant="ghost"
                            disabled={
                              fieldDisabled("globalFallbackChain") ||
                              position === policy.globalFallbackChain.length - 1
                            }
                            aria-label={gt("Move down")}
                            onClick={() => {
                              const next = [...policy.globalFallbackChain];
                              const moved = next.splice(position, 1)[0]!;
                              next.splice(position + 1, 0, moved);
                              write({ autoOrchestration: { globalFallbackChain: next } });
                            }}
                          >
                            <ArrowDownIcon aria-hidden />
                          </Button>
                          <Button
                            type="button"
                            size="icon-xs"
                            variant="ghost"
                            disabled={fieldDisabled("globalFallbackChain")}
                            aria-label={gt("Remove backup")}
                            onClick={() =>
                              write({
                                autoOrchestration: {
                                  globalFallbackChain: policy.globalFallbackChain.filter(
                                    (_, candidateIndex) => candidateIndex !== position,
                                  ),
                                },
                              })
                            }
                          >
                            <Trash2Icon aria-hidden />
                          </Button>
                        </div>
                      </div>
                    ),
                  )}
                </div>
              ) : null}
            </SettingsRow>
          </SettingsSection>

          <SettingsSection id="orchestration-task-preferences" title={gt("Task preferences")}>
            <SettingsRow
              serverScoped
              settingKeys={["autoOrchestration"]}
              {...setting("orchestration-task-preferences")}
              control={
                <div className="flex items-center gap-2">
                  {configuredTaskPrefCount > 0 ? (
                    <Badge variant="secondary" size="sm">
                      {gt("{count} configured", { count: configuredTaskPrefCount })}
                    </Badge>
                  ) : null}
                  <Select
                    value={selectedTaskType}
                    onValueChange={(value) => {
                      if (
                        value &&
                        AutoOrchestrationTaskType.literals.includes(
                          value as AutoOrchestrationTaskType,
                        )
                      ) {
                        setSelectedTaskType(value as AutoOrchestrationTaskType);
                      }
                    }}
                  >
                    <SelectTrigger
                      size="sm"
                      className="w-full sm:w-44"
                      aria-label={gt("Task category")}
                    >
                      <SelectValue>
                        {(value: AutoOrchestrationTaskType | null) =>
                          value === null ? "" : autoTaskTypeLabel(value, m)
                        }
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup align="end" alignItemWithTrigger={false}>
                      {AutoOrchestrationTaskType.literals.map((taskType) => (
                        <SelectItem key={taskType} value={taskType}>
                          {autoTaskTypeLabel(taskType, m)}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              }
            />
            <SettingsRow
              serverScoped
              settingKeys={["autoOrchestration"]}
              title={gt("Primary model for {task}", {
                task: autoTaskTypeLabel(selectedTaskType, m),
              })}
              managed={managed("taskPreferences")}
              control={
                taskPrimaryFallback ? (
                  <div className="flex flex-wrap items-center justify-end gap-1.5">
                    <ProviderModelPicker
                      environmentId={environmentId}
                      activeInstanceId={taskPrimaryFallback.instanceId}
                      model={taskPrimaryFallback.model}
                      lockedProvider={null}
                      disabled={fieldDisabled("taskPreferences")}
                      instanceEntries={agentEntries}
                      modelOptionsByInstance={agentOptionsByInstance}
                      triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                      {...(currentTaskPreference.primary === undefined
                        ? { triggerLabel: gt("Automatic priority") }
                        : {})}
                      onInstanceModelChange={(instanceId, model) =>
                        write({
                          autoOrchestration: {
                            taskPreferences: {
                              [selectedTaskType]: {
                                primary: createModelSelection(instanceId, model),
                              },
                            },
                          },
                        })
                      }
                    />
                    {currentTaskPreference.primary !== undefined ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={fieldDisabled("taskPreferences")}
                        onClick={() =>
                          write({
                            autoOrchestration: {
                              taskPreferences: {
                                [selectedTaskType]: { primary: null },
                              },
                            },
                          })
                        }
                      >
                        <XIcon aria-hidden />
                        <T>Clear</T>
                      </Button>
                    ) : null}
                  </div>
                ) : null
              }
            />
            <SettingsRow
              serverScoped
              settingKeys={["autoOrchestration"]}
              title={gt("Task backup chain")}
              managed={managed("taskPreferences")}
              control={
                taskCandidate ? (
                  <div className="flex flex-wrap items-center justify-end gap-1.5">
                    <ProviderModelPicker
                      environmentId={environmentId}
                      activeInstanceId={taskCandidate.instanceId}
                      model={taskCandidate.model}
                      lockedProvider={null}
                      disabled={
                        fieldDisabled("taskPreferences") ||
                        currentTaskPreference.fallbacks.length >= 8
                      }
                      instanceEntries={agentEntries}
                      modelOptionsByInstance={agentOptionsByInstance}
                      triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                      onInstanceModelChange={(instanceId, model) =>
                        setPendingTaskFallback(createModelSelection(instanceId, model))
                      }
                    />
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={
                        fieldDisabled("taskPreferences") ||
                        currentTaskPreference.fallbacks.length >= 8 ||
                        taskCandidate.model.length === 0
                      }
                      onClick={() => {
                        const selection = createModelSelection(
                          taskCandidate.instanceId,
                          taskCandidate.model,
                        );
                        write({
                          autoOrchestration: {
                            taskPreferences: {
                              [selectedTaskType]: {
                                fallbacks: [...currentTaskPreference.fallbacks, selection].slice(
                                  0,
                                  8,
                                ),
                              },
                            },
                          },
                        });
                      }}
                    >
                      <PlusIcon aria-hidden />
                      <T>Add backup</T>
                    </Button>
                  </div>
                ) : null
              }
            >
              {currentTaskPreference.fallbacks.length > 0 ? (
                <div className="flex flex-col gap-1.5 pt-2">
                  {keyedFallbackSelections(currentTaskPreference.fallbacks).map(
                    ({ entry, position, key }) => (
                      <div
                        key={`${selectedTaskType}:${key}`}
                        className="flex items-center justify-between gap-2 rounded-md border border-border/60 bg-background/50 px-2.5 py-1.5 text-xs"
                      >
                        <span className="truncate font-medium">
                          {position + 1}. {modelSelectionSummary(entry, agentEntries)}
                        </span>
                        <div className="flex shrink-0 items-center gap-1">
                          <Button
                            type="button"
                            size="icon-xs"
                            variant="ghost"
                            disabled={fieldDisabled("taskPreferences") || position === 0}
                            aria-label={gt("Move up")}
                            onClick={() => {
                              const next = [...currentTaskPreference.fallbacks];
                              const moved = next.splice(position, 1)[0]!;
                              next.splice(position - 1, 0, moved);
                              write({
                                autoOrchestration: {
                                  taskPreferences: {
                                    [selectedTaskType]: { fallbacks: next },
                                  },
                                },
                              });
                            }}
                          >
                            <ArrowUpIcon aria-hidden />
                          </Button>
                          <Button
                            type="button"
                            size="icon-xs"
                            variant="ghost"
                            disabled={
                              fieldDisabled("taskPreferences") ||
                              position === currentTaskPreference.fallbacks.length - 1
                            }
                            aria-label={gt("Move down")}
                            onClick={() => {
                              const next = [...currentTaskPreference.fallbacks];
                              const moved = next.splice(position, 1)[0]!;
                              next.splice(position + 1, 0, moved);
                              write({
                                autoOrchestration: {
                                  taskPreferences: {
                                    [selectedTaskType]: { fallbacks: next },
                                  },
                                },
                              });
                            }}
                          >
                            <ArrowDownIcon aria-hidden />
                          </Button>
                          <Button
                            type="button"
                            size="icon-xs"
                            variant="ghost"
                            disabled={fieldDisabled("taskPreferences")}
                            aria-label={gt("Remove backup")}
                            onClick={() =>
                              write({
                                autoOrchestration: {
                                  taskPreferences: {
                                    [selectedTaskType]: {
                                      fallbacks: currentTaskPreference.fallbacks.filter(
                                        (_, candidateIndex) => candidateIndex !== position,
                                      ),
                                    },
                                  },
                                },
                              })
                            }
                          >
                            <Trash2Icon aria-hidden />
                          </Button>
                        </div>
                      </div>
                    ),
                  )}
                </div>
              ) : null}
            </SettingsRow>
          </SettingsSection>

          <SettingsSection id="orchestration-provider-policies" title={gt("Provider policies")}>
            {serverProviders.length === 0 ? (
              <SettingsRow
                {...setting("orchestration-provider-policies")}
                title={gt("No providers discovered")}
                description={gt(
                  "Connect an environment with configured providers to tune per-provider rules.",
                )}
              />
            ) : (
              serverProviders.map((provider) => {
                const instancePolicy = policy.providerPolicies[provider.instanceId] ?? {
                  enabledForAuto: true,
                  priority: 100,
                };
                const instanceLabel = provider.displayName ?? provider.instanceId;
                const allowedSet = new Set(instancePolicy.allowedTaskTypes ?? []);
                return (
                  <SettingsRow
                    key={provider.instanceId}
                    serverScoped
                    settingKeys={["autoOrchestration"]}
                    title={instanceLabel}
                    description={
                      instancePolicy.allowedTaskTypes === undefined
                        ? gt("Priority {priority} · All task types", {
                            priority: instancePolicy.priority,
                          })
                        : gt("Priority {priority} · {count} allowed tasks", {
                            priority: instancePolicy.priority,
                            count: instancePolicy.allowedTaskTypes.length,
                          })
                    }
                    managed={managed("providerPolicies")}
                    control={
                      <div className="flex flex-wrap items-center justify-end gap-2">
                        <BoundedNumberField
                          value={instancePolicy.priority}
                          min={0}
                          max={10_000}
                          disabled={fieldDisabled("providerPolicies")}
                          ariaLabel={gt("{provider} priority", { provider: instanceLabel })}
                          onCommit={(next) => {
                            if (next !== null) {
                              write({
                                autoOrchestration: {
                                  providerPolicies: {
                                    [provider.instanceId]: { priority: next },
                                  },
                                },
                              });
                            }
                          }}
                        />
                        <Select
                          disabled={fieldDisabled("providerPolicies")}
                          value={instancePolicy.preferredModel ?? "__default__"}
                          onValueChange={(value) => {
                            if (value === null) return;
                            write({
                              autoOrchestration: {
                                providerPolicies: {
                                  [provider.instanceId]: {
                                    preferredModel: value === "__default__" ? null : value,
                                  },
                                },
                              },
                            });
                          }}
                        >
                          <SelectTrigger
                            disabled={fieldDisabled("providerPolicies")}
                            size="sm"
                            className="w-full sm:w-44"
                            aria-label={gt("{provider} preferred model", {
                              provider: instanceLabel,
                            })}
                          >
                            <SelectValue>
                              {(value: string | null) =>
                                value === null || value === "__default__"
                                  ? gt("Provider default")
                                  : (provider.models.find((model) => model.slug === value)?.name ??
                                    value)
                              }
                            </SelectValue>
                          </SelectTrigger>
                          <SelectPopup align="end" alignItemWithTrigger={false}>
                            <SelectItem value="__default__">{gt("Provider default")}</SelectItem>
                            {provider.models.map((model) => (
                              <SelectItem key={model.slug} value={model.slug}>
                                {model.name}
                              </SelectItem>
                            ))}
                          </SelectPopup>
                        </Select>
                        <Switch
                          aria-label={gt("Allow Auto on {provider}", { provider: instanceLabel })}
                          checked={instancePolicy.enabledForAuto}
                          disabled={fieldDisabled("providerPolicies")}
                          onCheckedChange={(checked) =>
                            write({
                              autoOrchestration: {
                                providerPolicies: {
                                  [provider.instanceId]: { enabledForAuto: checked },
                                },
                              },
                            })
                          }
                        />
                      </div>
                    }
                  >
                    <div className="flex flex-wrap items-center gap-1 pt-2">
                      <Button
                        type="button"
                        size="xs"
                        variant={
                          instancePolicy.allowedTaskTypes === undefined ? "secondary" : "ghost"
                        }
                        disabled={fieldDisabled("providerPolicies")}
                        onClick={() =>
                          write({
                            autoOrchestration: {
                              providerPolicies: {
                                [provider.instanceId]: { allowedTaskTypes: null },
                              },
                            },
                          })
                        }
                      >
                        <T>All tasks</T>
                      </Button>
                      {AutoOrchestrationTaskType.literals.map((taskType) => {
                        const active = allowedSet.has(taskType);
                        return (
                          <Button
                            key={taskType}
                            type="button"
                            size="xs"
                            variant={active ? "secondary" : "outline"}
                            disabled={fieldDisabled("providerPolicies")}
                            onClick={() => {
                              const next = active
                                ? [...allowedSet].filter((entry) => entry !== taskType)
                                : [...allowedSet, taskType];
                              write({
                                autoOrchestration: {
                                  providerPolicies: {
                                    [provider.instanceId]: {
                                      allowedTaskTypes: next.length === 0 ? null : next,
                                    },
                                  },
                                },
                              });
                            }}
                          >
                            {autoTaskTypeLabel(taskType, m)}
                          </Button>
                        );
                      })}
                    </div>
                  </SettingsRow>
                );
              })
            )}
          </SettingsSection>

          <SettingsSection id="orchestration-budgets" title={gt("Delegation limits & budgets")}>
            <SettingsRow
              serverScoped
              settingKeys={["autoOrchestration"]}
              {...setting("orchestration-budgets")}
              managed={managed("delegation")}
              control={
                <BoundedNumberField
                  value={policy.delegation.maxConcurrentTasks}
                  min={1}
                  max={8}
                  disabled={fieldDisabled("delegation")}
                  ariaLabel={gt("Max concurrent tasks")}
                  onCommit={(next) => {
                    if (next !== null) {
                      write({ autoOrchestration: { delegation: { maxConcurrentTasks: next } } });
                    }
                  }}
                />
              }
            />
            <SettingsRow
              serverScoped
              settingKeys={["autoOrchestration"]}
              title={gt("Max delegation depth")}
              managed={managed("delegation")}
              control={
                <BoundedNumberField
                  value={policy.delegation.maxDepth}
                  min={1}
                  max={5}
                  disabled={fieldDisabled("delegation")}
                  ariaLabel={gt("Max delegation depth")}
                  onCommit={(next) => {
                    if (next !== null) {
                      write({ autoOrchestration: { delegation: { maxDepth: next } } });
                    }
                  }}
                />
              }
            />
            <SettingsRow
              serverScoped
              settingKeys={["autoOrchestration"]}
              title={gt("Max tasks per Multi-Agent plan")}
              managed={managed("delegation")}
              control={
                <BoundedNumberField
                  value={policy.delegation.maxTasksPerRun}
                  min={1}
                  max={100}
                  disabled={fieldDisabled("delegation")}
                  ariaLabel={gt("Max tasks per Multi-Agent plan")}
                  onCommit={(next) => {
                    if (next !== null) {
                      write({ autoOrchestration: { delegation: { maxTasksPerRun: next } } });
                    }
                  }}
                />
              }
            />
            <SettingsRow
              serverScoped
              settingKeys={["autoOrchestration"]}
              title={gt("Max total runs per lineage")}
              managed={managed("delegation")}
              control={
                <BoundedNumberField
                  value={policy.delegation.maxTotalRuns}
                  min={1}
                  max={200}
                  disabled={fieldDisabled("delegation")}
                  ariaLabel={gt("Max total runs per lineage")}
                  onCommit={(next) => {
                    if (next !== null) {
                      write({ autoOrchestration: { delegation: { maxTotalRuns: next } } });
                    }
                  }}
                />
              }
            />
            <SettingsRow
              serverScoped
              settingKeys={["autoOrchestration"]}
              title={gt("Estimated token budget")}
              description={gt("Leave empty for no token budget cap across delegated children.")}
              managed={managed("delegation")}
              control={
                <BoundedNumberField
                  value={policy.delegation.maxEstimatedTokens}
                  min={1_000}
                  max={50_000_000}
                  allowEmpty
                  placeholder={gt("Unlimited")}
                  disabled={fieldDisabled("delegation")}
                  ariaLabel={gt("Estimated token budget")}
                  onCommit={(next) =>
                    write({ autoOrchestration: { delegation: { maxEstimatedTokens: next } } })
                  }
                />
              }
            />
            <SettingsRow
              serverScoped
              settingKeys={["autoOrchestration"]}
              title={gt("Task timeout (seconds)")}
              description={gt(
                "Applies only to legacy task-graph Multi-Agent runs, not Lead Agent runs.",
              )}
              managed={managed("delegation")}
              control={
                <BoundedNumberField
                  value={policy.delegation.taskTimeoutSeconds}
                  min={15}
                  max={3600}
                  disabled={fieldDisabled("delegation")}
                  ariaLabel={gt("Task timeout (seconds)")}
                  onCommit={(next) => {
                    if (next !== null) {
                      write({ autoOrchestration: { delegation: { taskTimeoutSeconds: next } } });
                    }
                  }}
                />
              }
            />
            <SettingsRow
              serverScoped
              settingKeys={["autoOrchestration"]}
              title={gt("Total wall-clock timeout (seconds)")}
              description={gt(
                "Applies only to legacy task-graph Multi-Agent runs, not Lead Agent runs.",
              )}
              managed={managed("delegation")}
              control={
                <BoundedNumberField
                  value={policy.delegation.maxWallClockSeconds}
                  min={60}
                  max={7200}
                  disabled={fieldDisabled("delegation")}
                  ariaLabel={gt("Total wall-clock timeout (seconds)")}
                  onCommit={(next) => {
                    if (next !== null) {
                      write({ autoOrchestration: { delegation: { maxWallClockSeconds: next } } });
                    }
                  }}
                />
              }
            />
          </SettingsSection>
        </>
      ) : null}
    </SettingsPageContainer>
  );
}
