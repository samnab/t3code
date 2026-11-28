import { assert, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as DirectPush from "./DirectPush.ts";

it.effect("registers, replaces, unregisters and prunes APNs devices", () =>
  Effect.gen(function* () {
    const registration = {
      label: "iPhone",
      deviceId: "phone",
      apsEnvironment: "development",
      bundleId: "com.nabeel.t3code.dev",
      pushToken: "aa".repeat(32),
    } as const;
    const credentials = {
      keyId: "test-key",
      teamId: "test-team",
      topic: registration.bundleId,
      environment: "sandbox",
      privateKeyPem: "unused by test transport",
    };
    const values = new Map<string, Uint8Array>([
      ["direct-push-apns", new TextEncoder().encode(JSON.stringify(credentials))],
    ]);
    const apnsId = "test-apns-id";
    const sent: string[] = [];
    yield* Effect.gen(function* () {
      const push = yield* DirectPush.DirectPush;
      assert.deepEqual(yield* push.registerDevice(registration), { configured: true });
      const initial = (yield* push.status).devices[0];
      assert.equal(initial?.tokenSuffix, "aaaaaaaa");
      assert.isFalse(Object.hasOwn(initial ?? {}, "pushToken"));
      assert.isFalse(Object.hasOwn((yield* push.status).configuration ?? {}, "privateKeyPem"));

      yield* TestClock.adjust("1 second");
      const replacement = { ...registration, pushToken: "bb".repeat(32) };
      yield* push.registerDevice(replacement);
      const replaced = (yield* push.status).devices;
      assert.deepEqual(
        replaced.map((device) => device.tokenSuffix),
        ["bbbbbbbb"],
      );
      assert.notEqual(replaced[0]?.updatedAt, initial?.updatedAt);

      assert.deepEqual(yield* push.unregisterDevice({ deviceId: registration.deviceId }), {
        configured: true,
      });
      assert.deepEqual((yield* push.status).devices, []);

      yield* push.registerDevice(replacement);
      assert.deepEqual(yield* push.sendTest, [
        { deviceId: "phone", label: "iPhone", status: 410, reason: "Unregistered", apnsId },
      ]);
      assert.deepEqual(sent, [replacement.pushToken]);
      assert.deepEqual((yield* push.status).devices, []);
    }).pipe(
      Effect.provide(
        DirectPush.layerWithSender(async ({ token }) => {
          sent.push(token);
          return { status: 410, reason: "Unregistered", apnsId };
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(ServerSecretStore.ServerSecretStore, {
                get: (name) => Effect.sync(() => Option.fromUndefinedOr(values.get(name))),
                set: (name, value) => Effect.sync(() => void values.set(name, value)),
                create: () => Effect.die("Unexpected secret creation"),
                getOrCreateRandom: () => Effect.die("Unexpected random secret creation"),
                remove: (name) => Effect.sync(() => void values.delete(name)),
              }),
              Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
                getEnvironmentId: Effect.succeed(EnvironmentId.make("push-environment")),
              }),
              FileSystem.layerNoop({}),
            ),
          ),
        ),
      ),
    );
  }),
);
