import type { EnvironmentId } from "@t3tools/contracts";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import { AsyncResult } from "effect/reactivity";

import { loadOrCreateAgentAwarenessDeviceId } from "../../persistence/imperative";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { supportsDirectPush } from "./capabilities";
import { DIRECT_PUSH_OFF, planDirectPushSync } from "./directPushRegistration.logic";
import { resolveApsEnvironment } from "./registrationPayload";

/** `unconfigured`: the environment stored the token but has no APNs key to send with. */
export type DirectPushRegistrationStatus = "registered" | "unconfigured";

const UNREGISTER_BEFORE_REMOVE_TIMEOUT_MS = 3_000;

let pushToken: string | null = null;
const settled = new Map<EnvironmentId, string>();
const unconfigured = new Set<EnvironmentId>();
let statuses: ReadonlyMap<EnvironmentId, DirectPushRegistrationStatus> = new Map();
const listeners = new Set<() => void>();
let running = false;
let rerun = false;

export function getDirectPushRegistrationStatuses() {
  return statuses;
}

export function subscribeDirectPushRegistrationStatuses(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function publishStatuses(): void {
  const next = new Map<EnvironmentId, DirectPushRegistrationStatus>();
  for (const [environmentId, value] of settled) {
    if (value === DIRECT_PUSH_OFF) continue;
    next.set(environmentId, unconfigured.has(environmentId) ? "unconfigured" : "registered");
  }
  const unchanged =
    next.size === statuses.size && [...next].every(([id, status]) => statuses.get(id) === status);
  if (unchanged) return;
  statuses = next;
  for (const listener of listeners) listener();
}

async function readPushToken(): Promise<string | null> {
  try {
    const token = await Notifications.getDevicePushTokenAsync();
    return typeof token.data === "string" && token.data.length > 0 ? token.data : null;
  } catch (error) {
    console.warn("[direct-push] native push token lookup failed", error);
    return null;
  }
}

// ponytail: a failed call is retried on the next connection, token or toggle change, not on a timer.
async function sync(): Promise<void> {
  const preferences = appAtomRegistry.get(mobilePreferencesAtom);
  if (!AsyncResult.isSuccess(preferences)) return;
  const enabled = preferences.value.directPushEnabled === true;
  const environments = [...appAtomRegistry.get(environmentPresentations.presentationsAtom)].map(
    ([environmentId, presentation]) => ({
      environmentId,
      connected: presentation.connection.phase === "connected",
      directPush: presentation.serverConfig?.environment.capabilities.directPush === true,
    }),
  );
  // A dropped connection registers again when it returns, since the server may have lost the token.
  for (const environment of environments) {
    if (!environment.connected) settled.delete(environment.environmentId);
  }
  if (enabled) pushToken ??= await readPushToken();
  const plan = planDirectPushSync({ enabled, pushToken, environments, settled });
  if (plan.register.length > 0 || plan.unregister.length > 0) {
    const deviceId = await loadOrCreateAgentAwarenessDeviceId();
    const bundleId = Constants.expoConfig?.ios?.bundleIdentifier?.trim();
    if (pushToken !== null && bundleId) {
      const input = {
        deviceId,
        pushToken,
        bundleId,
        apsEnvironment:
          resolveApsEnvironment(Constants.expoConfig?.extra?.appVariant) === "sandbox"
            ? ("development" as const)
            : ("production" as const),
        // oxlint-disable-next-line t3code/no-untranslated-copy -- device label stored on the environment, not shown in this app
        label: Constants.deviceName?.trim() || "iOS device",
      };
      for (const environmentId of plan.register) {
        const result = await runAtomCommand(
          appAtomRegistry,
          serverEnvironment.registerPushDevice,
          { environmentId, input },
          { reportFailure: false },
        );
        if (result._tag !== "Success") continue;
        settled.set(environmentId, input.pushToken);
        if (result.value.configured) unconfigured.delete(environmentId);
        else unconfigured.add(environmentId);
      }
    }
    for (const environmentId of plan.unregister) {
      const result = await runAtomCommand(
        appAtomRegistry,
        serverEnvironment.unregisterPushDevice,
        { environmentId, input: { deviceId } },
        { reportFailure: false },
      );
      if (result._tag === "Success") settled.set(environmentId, DIRECT_PUSH_OFF);
    }
  }
  publishStatuses();
}

function scheduleSync(): void {
  if (running) {
    rerun = true;
    return;
  }
  running = true;
  void sync()
    .catch((error: unknown) => console.warn("[direct-push] registration sync failed", error))
    .finally(() => {
      running = false;
      if (!rerun) return;
      rerun = false;
      scheduleSync();
    });
}

/**
 * App-lifetime: keeps this device's APNs token registered with every connected environment that
 * sends push itself, following the Device Notifications preference.
 */
export function installDirectPushRegistration(): () => void {
  if (!supportsDirectPush()) return () => undefined;
  const stopPreferences = appAtomRegistry.subscribe(mobilePreferencesAtom, scheduleSync, {
    immediate: true,
  });
  const stopEnvironments = appAtomRegistry.subscribe(
    environmentPresentations.presentationsAtom,
    scheduleSync,
  );
  const tokenSubscription = Notifications.addPushTokenListener((token) => {
    if (typeof token.data !== "string" || token.data.length === 0) return;
    pushToken = token.data;
    scheduleSync();
  });
  return () => {
    stopPreferences();
    stopEnvironments();
    tokenSubscription.remove();
  };
}

/** Best effort, before a connection is removed: an environment that cannot answer keeps the token. */
export async function unregisterDirectPushDevice(environmentId: EnvironmentId): Promise<void> {
  const value = settled.get(environmentId);
  if (value === undefined || value === DIRECT_PUSH_OFF) return;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), UNREGISTER_BEFORE_REMOVE_TIMEOUT_MS);
  try {
    const deviceId = await loadOrCreateAgentAwarenessDeviceId();
    await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.unregisterPushDevice,
      { environmentId, input: { deviceId } },
      { reportFailure: false, signal: abort.signal },
    );
  } catch (error) {
    console.warn("[direct-push] unregister before removal failed", error);
  } finally {
    clearTimeout(timer);
    settled.delete(environmentId);
    publishStatuses();
  }
}
