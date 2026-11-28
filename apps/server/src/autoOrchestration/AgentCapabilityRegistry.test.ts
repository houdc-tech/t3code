import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_AUTO_ORCHESTRATION_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerProvider,
  UsageLimitSourceId,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { BUILT_IN_DRIVERS } from "../provider/builtInDrivers.ts";
import { providerProfile, quotaState, runtimeCooldownUntil } from "./AgentCapabilityRegistry.ts";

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
});
