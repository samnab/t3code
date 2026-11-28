import type { EnvironmentId } from "@t3tools/contracts";

export interface DirectPushEnvironment {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
  readonly directPush: boolean;
}

/** What `settled` records for an environment this device was unregistered from. */
export const DIRECT_PUSH_OFF = "off";

/**
 * Decides which environments need a register or unregister call. `settled` holds, per environment,
 * the push token it last accepted or `DIRECT_PUSH_OFF`, so a repeated sync sends nothing.
 */
export function planDirectPushSync(input: {
  readonly enabled: boolean;
  readonly pushToken: string | null;
  readonly environments: ReadonlyArray<DirectPushEnvironment>;
  readonly settled: ReadonlyMap<EnvironmentId, string>;
}): {
  readonly register: ReadonlyArray<EnvironmentId>;
  readonly unregister: ReadonlyArray<EnvironmentId>;
} {
  const targets = input.environments
    .filter((environment) => environment.connected && environment.directPush)
    .map((environment) => environment.environmentId);
  if (!input.enabled) {
    return {
      register: [],
      unregister: targets.filter((id) => input.settled.get(id) !== DIRECT_PUSH_OFF),
    };
  }
  const pushToken = input.pushToken;
  return {
    register: pushToken === null ? [] : targets.filter((id) => input.settled.get(id) !== pushToken),
    unregister: [],
  };
}
