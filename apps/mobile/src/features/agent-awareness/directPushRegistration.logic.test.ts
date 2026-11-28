import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { DIRECT_PUSH_OFF, planDirectPushSync } from "./directPushRegistration.logic";

const id = (value: string) => EnvironmentId.make(value);
const environments = [
  { environmentId: id("capable"), connected: true, directPush: true },
  { environmentId: id("settled"), connected: true, directPush: true },
  { environmentId: id("offline"), connected: false, directPush: true },
  { environmentId: id("legacy"), connected: true, directPush: false },
];

describe("planDirectPushSync", () => {
  it.each([
    {
      name: "registers connected capable environments that lack the current token",
      enabled: true,
      pushToken: "token-2",
      settled: new Map([[id("settled"), "token-2"]]),
      expected: { register: [id("capable")], unregister: [] },
    },
    {
      name: "registers again after the token rotates",
      enabled: true,
      pushToken: "token-3",
      settled: new Map([[id("settled"), "token-2"]]),
      expected: { register: [id("capable"), id("settled")], unregister: [] },
    },
    {
      name: "waits for a token",
      enabled: true,
      pushToken: null,
      settled: new Map<EnvironmentId, string>(),
      expected: { register: [], unregister: [] },
    },
    {
      name: "unregisters once when turned off",
      enabled: false,
      pushToken: "token-2",
      settled: new Map([[id("settled"), DIRECT_PUSH_OFF]]),
      expected: { register: [], unregister: [id("capable")] },
    },
  ])("$name", ({ enabled, pushToken, settled, expected }) => {
    expect(planDirectPushSync({ enabled, pushToken, environments, settled })).toEqual(expected);
  });
});
