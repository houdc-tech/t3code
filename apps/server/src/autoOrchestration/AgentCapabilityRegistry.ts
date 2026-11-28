import {
  isProviderAvailable,
  type AutoOrchestrationProviderProfile,
  type AutoOrchestrationQuotaState,
  type AutoOrchestrationSettings,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderFailure,
  type ProviderInstanceId,
  type ServerProvider,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import type { ProviderAdapterV2 } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as AutoOrchestrationStore from "./AutoOrchestrationStore.ts";

interface QuotaSnapshot {
  readonly sources: ReadonlyArray<UsageLimitSourceSnapshot>;
  readonly cooldowns: ReadonlyMap<ProviderInstanceId, ReadonlyMap<string, number>>;
  readonly nowMs: number;
}

export const HTTP_QUOTA_STALE_MS = 15 * 60_000;
export const STARTUP_FAILURE_COOLDOWN_MS = 30_000;

export const supportsMcpForNewSession = (adapter: ProviderAdapterV2["Service"]) =>
  adapter.provisionsMcpOnSessionOpen === true
    ? Effect.succeed(true)
    : adapter
        .getCapabilities()
        .pipe(Effect.map((capabilities) => capabilities.tools.supportsMcpTools));

export class AgentCapabilityRegistry extends Context.Service<
  AgentCapabilityRegistry,
  {
    readonly quotaSnapshot: Effect.Effect<QuotaSnapshot>;
  }
>()("t3/autoOrchestration/AgentCapabilityRegistry") {}

export function quotaState(
  provider: ServerProvider,
  snapshot: QuotaSnapshot,
  model?: string,
): AutoOrchestrationQuotaState {
  const now = snapshot.nowMs;
  const cooldown =
    model === undefined ? undefined : snapshot.cooldowns.get(provider.instanceId)?.get(model);
  if (cooldown !== undefined && cooldown > now) {
    return {
      status: "rate_limited",
      cooldownUntil: DateTime.formatIso(DateTime.makeUnsafe(cooldown)),
    };
  }

  const applies = (window: NonNullable<ServerProvider["usageLimits"]>["windows"][number]) =>
    (window.resetsAt === undefined ||
      !Number.isFinite(Date.parse(window.resetsAt)) ||
      Date.parse(window.resetsAt) > now) &&
    (window.modelIds === undefined || (model !== undefined && window.modelIds.includes(model))) &&
    (window.providerIds === undefined ||
      (model !== undefined && window.providerIds.includes(model.split("/")[0] ?? "")));
  const native = provider.usageLimits;
  const nativeWindows =
    native?.unavailable === undefined ? (native?.windows ?? []).filter(applies) : [];
  const httpCheckedMs = (source: UsageLimitSourceSnapshot) => Date.parse(source.checkedAt);
  const isFreshHttpSource = (source: UsageLimitSourceSnapshot) =>
    source.kind === "http" &&
    source.error === undefined &&
    Number.isFinite(httpCheckedMs(source)) &&
    now - httpCheckedMs(source) <= HTTP_QUOTA_STALE_MS;
  const hasStaleOrErroredHttpSource = snapshot.sources.some(
    (source) =>
      source.kind === "http" &&
      !isFreshHttpSource(source) &&
      (source.quotaAccounts === undefined
        ? source.error !== undefined
        : source.quotaAccounts.some(
            (account) => account.providerInstanceId === provider.instanceId,
          )),
  );
  const externalWindows = snapshot.sources.flatMap((source) =>
    !isFreshHttpSource(source)
      ? []
      : (source.quotaAccounts ?? []).flatMap((account) =>
          account.providerInstanceId === provider.instanceId ? account.windows.filter(applies) : [],
        ),
  );
  const exhausted =
    native !== undefined && nativeWindows.length > 0
      ? exhaustedUsageWindow(
          { ...provider, usageLimits: { ...native, windows: nativeWindows } },
          now,
          model,
        )
      : undefined;
  const window =
    exhausted ??
    [...externalWindows, ...nativeWindows.filter((entry) => entry.usedPercent < 100)].reduce<
      (typeof nativeWindows)[number] | undefined
    >(
      (highest, entry) =>
        highest === undefined || highest.usedPercent < entry.usedPercent ? entry : highest,
      undefined,
    );
  if (window === undefined) {
    return {
      status: "unknown",
      reason:
        native?.unavailable?.reason === "probeFailed"
          ? "probe_failed"
          : native?.unavailable?.reason === "unsupported"
            ? "unsupported"
            : hasStaleOrErroredHttpSource
              ? "probe_failed"
              : "not_reported",
    };
  }
  return {
    status:
      window.usedPercent >= 100
        ? "exhausted"
        : window.usedPercent >= 80
          ? "near_limit"
          : "available",
    headroomPercent: 100 - window.usedPercent,
    ...(window.resetsAt === undefined ? {} : { resetsAt: window.resetsAt }),
  };
}

export function providerProfile(input: {
  readonly provider: ServerProvider;
  readonly settings: AutoOrchestrationSettings;
  readonly enabledForProject: boolean;
  readonly hasAdapter: boolean;
  readonly supportsMcpTools: boolean | null;
  readonly quota: QuotaSnapshot;
}): AutoOrchestrationProviderProfile {
  const { provider, settings, enabledForProject, hasAdapter, supportsMcpTools, quota } = input;
  const policy = settings.providerPolicies[provider.instanceId];
  const availability = !isProviderAvailable(provider)
    ? "unavailable"
    : !enabledForProject || !provider.enabled || provider.status === "disabled"
      ? "disabled"
      : !hasAdapter ||
          !provider.installed ||
          provider.status === "error" ||
          provider.auth.status === "unauthenticated"
        ? "unavailable"
        : provider.status === "warning" || provider.auth.status === "unknown"
          ? "degraded"
          : "ready";
  return {
    availability,
    enabledForAuto:
      settings.enabled && enabledForProject && provider.enabled && (policy?.enabledForAuto ?? true),
    priority: policy?.priority ?? 100,
    supportsMcpTools,
    reportsContextWindow: provider.reportsContextWindow ?? null,
    ...(policy?.allowedTaskTypes === undefined
      ? {}
      : { allowedTaskTypes: policy.allowedTaskTypes }),
    quota: quotaState(provider, quota),
  };
}

const isRateLimit = (failure: OrchestrationV2ProviderFailure) =>
  failure.class === "usage_limit" || failure.code === "429";

export function runtimeCooldownUntil(failure: OrchestrationV2ProviderFailure, atMs: number) {
  if (!isRateLimit(failure)) return undefined;
  const reset = failure.resetAt == null ? NaN : Date.parse(failure.resetAt);
  return reset > atMs ? reset : atMs + 60_000;
}

const make = Effect.gen(function* () {
  const store = yield* AutoOrchestrationStore.AutoOrchestrationStore;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sources = yield* UsageLimitSources.UsageLimitSources;

  const observe = Effect.fn("AgentCapabilityRegistry.observe")(function* (
    event: OrchestrationV2DomainEvent,
  ) {
    if (
      event.type === "run.updated" &&
      event.payload.status === "failed" &&
      event.payload.autoStartupFailure === true
    ) {
      const untilMs = DateTime.toEpochMillis(event.occurredAt) + STARTUP_FAILURE_COOLDOWN_MS;
      yield* store.recordCooldown(
        {
          instanceId: event.payload.providerInstanceId,
          model: event.payload.modelSelection.model,
          untilMs,
        },
        yield* Clock.currentTimeMillis,
      );
      return;
    }
    if (
      event.type !== "turn-item.updated" ||
      event.payload.type !== "error" ||
      event.payload.runId === null
    )
      return;
    const untilMs = runtimeCooldownUntil(
      event.payload.failure,
      DateTime.toEpochMillis(event.occurredAt),
    );
    if (untilMs === undefined) return;
    const run = yield* projections.getRun(event.threadId, event.payload.runId);
    if (run === undefined || run.rootNodeId !== event.payload.nodeId) return;
    yield* store.recordCooldown(
      { instanceId: run.providerInstanceId, model: run.modelSelection.model, untilMs },
      yield* Clock.currentTimeMillis,
    );
  });
  const errors = orchestrator.streamDomainEvents.pipe(
    Stream.filter(
      (event) =>
        (event.type === "run.updated" &&
          event.payload.status === "failed" &&
          event.payload.autoStartupFailure === true) ||
        (event.type === "turn-item.updated" &&
          event.payload.type === "error" &&
          isRateLimit(event.payload.failure)),
    ),
  );
  yield* forkParked(
    errors.pipe(
      Stream.runForEach((event) =>
        observe(event).pipe(
          Effect.catch(() => Effect.logWarning("Unable to record provider cooldown")),
        ),
      ),
      Effect.catch(() => Effect.logWarning("Provider cooldown event stream stopped")),
    ),
  );

  const quotaSnapshot = Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const cooldowns = new Map<ProviderInstanceId, Map<string, number>>();
    const active = yield* store
      .activeCooldowns(nowMs)
      .pipe(
        Effect.catch(() =>
          Effect.logWarning("Unable to read provider cooldowns").pipe(Effect.as([])),
        ),
      );
    for (const { instanceId, model, untilMs } of active) {
      let byModel = cooldowns.get(instanceId);
      if (byModel === undefined) cooldowns.set(instanceId, (byModel = new Map()));
      byModel.set(model, untilMs);
    }
    return { nowMs, cooldowns, sources: yield* sources.current };
  });
  return AgentCapabilityRegistry.of({ quotaSnapshot });
});

export const layer = Layer.effect(AgentCapabilityRegistry, make);
