import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_AUTO_ORCHESTRATION_SETTINGS,
  EventId,
  MessageId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ServerProvider,
  ThreadId,
  UsageLimitSourceId,
  type OrchestrationV2DomainEvent,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { BUILT_IN_DRIVERS } from "../provider/builtInDrivers.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as AutoOrchestrationStore from "./AutoOrchestrationStore.ts";
import {
  AgentCapabilityRegistry,
  HTTP_QUOTA_STALE_MS,
  layer as agentCapabilityLayer,
  providerProfile,
  quotaState,
  runtimeCooldownUntil,
  STARTUP_FAILURE_COOLDOWN_MS,
} from "./AgentCapabilityRegistry.ts";

const nowMs = Date.parse("2026-11-27T00:00:00Z");
const instanceId = ProviderInstanceId.make("quota-test");
const decodeProvider = Schema.decodeUnknownSync(ServerProvider);
const provider = decodeProvider({
  instanceId,
  driver: ProviderDriverKind.make("quota-test"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-11-27T00:00:00Z",
  models: [],
});
const empty = { nowMs, sources: [], cooldowns: new Map() };
const window = { id: "session", label: "Session", kind: "session", usedPercent: 100 } as const;

describe("auto orchestration capabilities", () => {
  it.each(BUILT_IN_DRIVERS.map((driver) => driver.driverKind))(
    "does not infer quota or tools from the %s driver name",
    (driver) => {
      const profile = providerProfile({
        provider: { ...provider, driver },
        settings: DEFAULT_AUTO_ORCHESTRATION_SETTINGS,
        hasAdapter: true,
        enabledForProject: true,
        supportsMcpTools: null,
        quota: empty,
      });
      assert.equal(profile.availability, "ready");
      assert.isNull(profile.supportsMcpTools);
      assert.deepEqual(profile.quota, { status: "unknown", reason: "not_reported" });
    },
  );

  it("ignores stale native readings and preserves why quota is unknown", () => {
    const usage = { checkedAt: provider.checkedAt, windows: [window] };
    assert.deepEqual(
      quotaState(
        { ...provider, usageLimits: { ...usage, unavailable: { reason: "probeFailed" } } },
        empty,
      ),
      { status: "unknown", reason: "probe_failed" },
    );
    assert.deepEqual(
      quotaState(
        {
          ...provider,
          usageLimits: { ...usage, windows: [], unavailable: { reason: "unsupported" } },
        },
        empty,
      ),
      { status: "unknown", reason: "unsupported" },
    );
  });

  it("applies model windows and runtime cooldowns without blocking other models", () => {
    const reading = {
      ...provider,
      usageLimits: {
        checkedAt: provider.checkedAt,
        windows: [{ ...window, modelIds: ["model-a"], resetsAt: "2026-11-27T01:00:00Z" }],
      },
    };
    const snapshot = {
      ...empty,
      cooldowns: new Map([[instanceId, new Map([["model-b", nowMs + 60_000]])]]),
    };
    assert.equal(quotaState(reading, snapshot).status, "unknown");
    assert.equal(quotaState(reading, snapshot, "model-a").status, "exhausted");
    assert.deepEqual(quotaState(reading, snapshot, "model-b"), {
      status: "rate_limited",
      cooldownUntil: "2026-11-27T00:01:00.000Z",
    });
    assert.equal(
      quotaState(reading, { ...snapshot, nowMs: nowMs + 60_000 }, "model-b").status,
      "unknown",
    );
  });

  it("uses HTTP quota only when a healthy reading names the exact provider instance", () => {
    const source = {
      id: UsageLimitSourceId.make("test-http"),
      kind: "http",
      label: "Test",
      checkedAt: provider.checkedAt,
      accounts: [],
      quotaAccounts: [
        { id: "unbound", label: "Unbound", windows: [window] },
        {
          id: "bound",
          label: "Bound",
          providerInstanceId: instanceId,
          windows: [{ ...window, usedPercent: 85 }],
        },
      ],
    } satisfies UsageLimitSourceSnapshot;
    assert.deepEqual(quotaState(provider, { ...empty, sources: [source] }), {
      status: "near_limit",
      headroomPercent: 15,
    });
    assert.equal(
      quotaState(
        { ...provider, instanceId: ProviderInstanceId.make("other") },
        { ...empty, sources: [source] },
      ).status,
      "unknown",
    );
    assert.equal(
      quotaState(provider, { ...empty, sources: [{ ...source, error: "offline" }] }).status,
      "unknown",
    );
  });

  it("ignores stale HTTP quota readings and handles malformed resetsAt cleanly", () => {
    const staleCheckedAt = DateTime.formatIso(
      DateTime.makeUnsafe(nowMs - HTTP_QUOTA_STALE_MS - 1_000),
    );
    const staleSource: UsageLimitSourceSnapshot = {
      id: UsageLimitSourceId.make("stale-http"),
      kind: "http",
      label: "Stale HTTP",
      checkedAt: staleCheckedAt,
      accounts: [],
      quotaAccounts: [
        {
          id: "bound",
          label: "Bound",
          providerInstanceId: instanceId,
          windows: [{ ...window, usedPercent: 10 }],
        },
      ],
    };
    assert.deepEqual(quotaState(provider, { ...empty, sources: [staleSource] }), {
      status: "unknown",
      reason: "probe_failed",
    });

    const erroredSource: UsageLimitSourceSnapshot = {
      id: UsageLimitSourceId.make("errored-http"),
      kind: "http",
      label: "Errored HTTP",
      checkedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
      accounts: [],
      error: "Could not read the HTTP quota source.",
    };
    assert.deepEqual(quotaState(provider, { ...empty, sources: [erroredSource] }), {
      status: "unknown",
      reason: "probe_failed",
    });

    const malformedReset = {
      ...provider,
      usageLimits: {
        checkedAt: provider.checkedAt,
        windows: [{ ...window, modelIds: ["model-a"], resetsAt: "not-a-date" }],
      },
    };
    assert.equal(quotaState(malformedReset, empty, "model-a").status, "exhausted");
  });

  it("keeps the auto preference separate from provider availability", () => {
    const profile = providerProfile({
      provider,
      settings: {
        ...DEFAULT_AUTO_ORCHESTRATION_SETTINGS,
        providerPolicies: { [instanceId]: { enabledForAuto: false, priority: 7 } },
      },
      hasAdapter: true,
      enabledForProject: true,
      supportsMcpTools: true,
      quota: empty,
    });
    assert.equal(profile.availability, "ready");
    assert.isFalse(profile.enabledForAuto);
    assert.isTrue(profile.supportsMcpTools);
    assert.equal(profile.priority, 7);
  });

  it("uses the reported reset or a bounded fallback for actual rate limit failures", () => {
    const failure = {
      class: "provider_error",
      code: "429",
      message: "Too many requests",
      retryable: true,
    } as const;
    assert.equal(runtimeCooldownUntil(failure, nowMs), nowMs + 60_000);
    assert.equal(
      runtimeCooldownUntil(
        { ...failure, class: "usage_limit", code: null, resetAt: "2026-11-27T01:00:00Z" },
        nowMs,
      ),
      nowMs + 3_600_000,
    );
    assert.isUndefined(runtimeCooldownUntil({ ...failure, code: "503" }, nowMs));
  });

  it.effect("records durable cooldowns when a run fails during startup", () =>
    Effect.gen(function* () {
      const queue = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const recorded = yield* Deferred.make<void>();
      const baseStoreLayer = AutoOrchestrationStore.layerDatabase(":memory:");
      const wrappedStoreLayer = Layer.effect(
        AutoOrchestrationStore.AutoOrchestrationStore,
        Effect.gen(function* () {
          const inner = yield* AutoOrchestrationStore.AutoOrchestrationStore;
          return {
            ...inner,
            recordCooldown: (cooldown, now) =>
              inner
                .recordCooldown(cooldown, now)
                .pipe(Effect.tap(() => Deferred.succeed(recorded, undefined).pipe(Effect.ignore))),
          };
        }),
      ).pipe(Layer.provide(baseStoreLayer));

      const registryLayer = agentCapabilityLayer.pipe(
        Layer.provide(
          Layer.mergeAll(
            wrappedStoreLayer,
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.fromQueue(queue),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
            Layer.mock(UsageLimitSources.UsageLimitSources)({
              current: Effect.succeed([]),
            }),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const registry = yield* AgentCapabilityRegistry;
        const occurredAt = yield* DateTime.now;
        const occurredMs = DateTime.toEpochMillis(occurredAt);
        const threadId = ThreadId.make("thread:cooldown");
        const runId = RunId.make("run:cooldown");
        yield* Queue.offer(queue, {
          id: EventId.make("event:startup-fail"),
          type: "run.updated",
          threadId,
          occurredAt,
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection: { instanceId, model: "model-cooldown" },
            autoStartupFailure: true,
            providerThreadId: null,
            userMessageId: MessageId.make("message:cooldown"),
            rootNodeId: NodeId.make("node:cooldown"),
            activeAttemptId: null,
            status: "failed",
            requestedAt: occurredAt,
            startedAt: null,
            completedAt: occurredAt,
            checkpointId: null,
            contextHandoffId: null,
          },
        });
        yield* Deferred.await(recorded);
        const snapshot = yield* registry.quotaSnapshot;
        const modelCooldown = snapshot.cooldowns.get(instanceId)?.get("model-cooldown");
        assert.isDefined(modelCooldown);
        assert.isAtLeast(modelCooldown!, occurredMs + STARTUP_FAILURE_COOLDOWN_MS);
      }).pipe(Effect.provide(registryLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
