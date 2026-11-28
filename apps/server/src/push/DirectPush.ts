// @effect-diagnostics nodeBuiltinImport:off - The device-store lock coordinates Node processes.
import * as NodePath from "node:path";
import {
  DirectPushRegisterDeviceInput,
  type DirectPushDeviceResult,
  type DirectPushUnregisterDeviceInput,
  type ThreadId,
} from "@t3tools/contracts";
import type { RelayAgentActivityState, RelayAgentAwarenessPhase } from "@t3tools/contracts/relay";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { lock } from "proper-lockfile";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import {
  makeApnsHttp2Client,
  parseApnsPrivateKey,
  type ApnsAlert,
  type ApnsCredentials,
  type ApnsResponse,
} from "./apnsHttp2.ts";
import { decideDirectPushAlert } from "./directPushAlerts.ts";

const credentialsSecret = "direct-push-apns";
// ponytail: JSON in the secret store, not a table. Fork migrations get renumbered on every upstream merge.
// Move to a table if device count or write contention ever matters.
const devicesSecret = "direct-push-devices";

const ApnsConfigJson = Schema.fromJsonString(
  Schema.Struct({
    keyId: Schema.String.check(Schema.isNonEmpty()),
    teamId: Schema.String.check(Schema.isNonEmpty()),
    topic: Schema.String.check(Schema.isNonEmpty()),
    environment: Schema.Literals(["sandbox", "production"]),
    privateKeyPem: Schema.String.check(Schema.isNonEmpty()),
  }),
);
const Device = Schema.Struct({
  ...DirectPushRegisterDeviceInput.fields,
  updatedAt: Schema.String,
});
type Device = typeof Device.Type;
const DevicesJson = Schema.fromJsonString(Schema.Array(Device));
const decodeCredentials = Schema.decodeUnknownOption(ApnsConfigJson);
const decodeDevices = Schema.decodeUnknownOption(DevicesJson);
const encodeCredentials = Schema.encodeEffect(ApnsConfigJson);
const encodeDevices = Schema.encodeEffect(DevicesJson);

export class DirectPushFailure extends Schema.TaggedError<DirectPushFailure>()(
  "DirectPushFailure",
  {
    reason: Schema.Literals([
      "read_configuration",
      "read_devices",
      "lock_store",
      "write_configuration",
      "write_devices",
      "invalid_key",
      "invalid_token",
      "not_configured",
      "delivery_failed",
    ]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "read_configuration":
        return "Could not read the APNs configuration.";
      case "read_devices":
        return "Could not read the push device list.";
      case "lock_store":
        return "Could not lock the direct push store for an update.";
      case "write_configuration":
        return "Could not update the APNs configuration.";
      case "write_devices":
        return "Could not update the push device list.";
      case "invalid_key":
        return "The APNs key file must contain a P-256 private key.";
      case "invalid_token":
        return "The APNs device token must be a hexadecimal string.";
      case "not_configured":
        return "Direct push is not configured. Run t3 push configure first.";
      case "delivery_failed":
        return this.cause instanceof Error
          ? `APNs delivery failed: ${this.cause.message}`
          : "APNs delivery failed.";
    }
  }
}

type DeviceStatus = Omit<Device, "pushToken"> & { readonly tokenSuffix: string };
type Delivery = {
  readonly deviceId: string;
  readonly label: string;
  readonly status: number | null;
  readonly reason: string | null;
  readonly apnsId: string | null;
};

export class DirectPush extends Context.Service<
  DirectPush,
  {
    readonly isConfigured: Effect.Effect<boolean, DirectPushFailure>;
    readonly publish: (input: {
      readonly threadId: ThreadId;
      readonly state: RelayAgentActivityState | null;
    }) => Effect.Effect<void, DirectPushFailure>;
    readonly registerDevice: (
      input: DirectPushRegisterDeviceInput,
    ) => Effect.Effect<DirectPushDeviceResult, DirectPushFailure>;
    readonly unregisterDevice: (
      input: DirectPushUnregisterDeviceInput,
    ) => Effect.Effect<DirectPushDeviceResult, DirectPushFailure>;
    readonly configure: (
      input: Omit<ApnsCredentials, "privateKeyPem"> & { readonly keyFile: string },
    ) => Effect.Effect<void, DirectPushFailure>;
    readonly clear: (all: boolean) => Effect.Effect<void, DirectPushFailure>;
    readonly status: Effect.Effect<
      {
        readonly configuration: Omit<ApnsCredentials, "privateKeyPem"> | null;
        readonly devices: ReadonlyArray<DeviceStatus>;
      },
      DirectPushFailure
    >;
    readonly sendTest: Effect.Effect<ReadonlyArray<Delivery>, DirectPushFailure>;
  }
>()("t3/push/DirectPush") {}

function isMatchingDevice(device: Device, credentials: ApnsCredentials): boolean {
  return (
    device.bundleId === credentials.topic &&
    device.apsEnvironment === (credentials.environment === "sandbox" ? "development" : "production")
  );
}

type SendApns = ReturnType<typeof makeApnsHttp2Client>;

const make = Effect.fn("DirectPush.make")(function* (sendApns: SendApns) {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const fs = yield* FileSystem.FileSystem;
  const startedAtMs = yield* Clock.currentTimeMillis;
  const mutationPermit = yield* Semaphore.make(1);

  const observedPhases = new Map<
    ThreadId,
    {
      readonly phase: RelayAgentAwarenessPhase;
      readonly pending?: {
        readonly previousPhase: RelayAgentAwarenessPhase | null;
        readonly settledDevices: Set<string>;
      };
    }
  >();

  // The CLI and server share the store. Hold the lock only across local file operations.
  const mutate = <A>(effect: Effect.Effect<A, DirectPushFailure>) => {
    const directory = secrets.directory;
    if (directory === undefined) return mutationPermit.withPermits(1)(effect);
    return mutationPermit.withPermits(1)(
      Effect.gen(function* () {
        const compromised = yield* Deferred.make<never, DirectPushFailure>();
        const context = yield* Effect.context<never>();
        return yield* Effect.acquireUseRelease(
          Effect.tryPromise({
            try: () =>
              lock(NodePath.join(directory, `${devicesSecret}.bin`), {
                realpath: false,
                retries: { retries: 20, factor: 1, minTimeout: 250 },
                onCompromised: (cause) =>
                  Effect.runSyncWith(context)(
                    Deferred.fail(
                      compromised,
                      new DirectPushFailure({ reason: "lock_store", cause }),
                    ),
                  ),
              }),
            catch: (cause) => new DirectPushFailure({ reason: "lock_store", cause }),
          }),
          () => Effect.raceFirst(effect, Deferred.await(compromised)),
          (release) =>
            Effect.tryPromise({
              try: () => release(),
              catch: (cause) => new DirectPushFailure({ reason: "lock_store", cause }),
            }).pipe(Effect.ignore),
        );
      }),
    );
  };

  const readCredentials = Effect.fn("DirectPush.readCredentials")(function* () {
    const stored = yield* secrets
      .get(credentialsSecret)
      .pipe(
        Effect.mapError((cause) => new DirectPushFailure({ reason: "read_configuration", cause })),
      );
    if (Option.isNone(stored)) return null;
    const decoded = decodeCredentials(new TextDecoder().decode(stored.value));
    if (Option.isNone(decoded)) {
      return yield* new DirectPushFailure({ reason: "read_configuration" });
    }
    return decoded.value;
  });

  const readDevices = Effect.fn("DirectPush.readDevices")(function* () {
    const stored = yield* secrets
      .get(devicesSecret)
      .pipe(Effect.mapError((cause) => new DirectPushFailure({ reason: "read_devices", cause })));
    if (Option.isNone(stored)) return [];
    const decoded = decodeDevices(new TextDecoder().decode(stored.value));
    if (Option.isNone(decoded)) return yield* new DirectPushFailure({ reason: "read_devices" });
    return decoded.value;
  });

  const writeDevices = (devices: ReadonlyArray<Device>) =>
    encodeDevices(devices).pipe(
      Effect.flatMap((json) => secrets.set(devicesSecret, new TextEncoder().encode(json))),
      Effect.mapError((cause) => new DirectPushFailure({ reason: "write_devices", cause })),
    );

  const isConfigured = readCredentials().pipe(
    Effect.map((credentials) => {
      if (credentials !== null) return true;
      observedPhases.clear();
      return false;
    }),
  );

  const registerDevice = Effect.fn("DirectPush.registerDevice")(function* (
    input: DirectPushRegisterDeviceInput,
  ) {
    const pushToken = input.pushToken.toLowerCase();
    if (!/^(?:[0-9a-f]{2})+$/.test(pushToken)) {
      return yield* new DirectPushFailure({ reason: "invalid_token" });
    }
    const configured = (yield* readCredentials()) !== null;
    const devices = yield* readDevices();
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    yield* writeDevices([
      ...devices.filter(
        (device) => device.deviceId !== input.deviceId && device.pushToken !== pushToken,
      ),
      { ...input, pushToken, updatedAt },
    ]);
    return { configured };
  }, mutate);

  const unregisterDevice = Effect.fn("DirectPush.unregisterDevice")(function* (
    input: DirectPushUnregisterDeviceInput,
  ) {
    const configured = (yield* readCredentials()) !== null;
    const devices = yield* readDevices();
    const next = devices.filter((device) => device.deviceId !== input.deviceId);
    if (next.length !== devices.length) yield* writeDevices(next);
    return { configured };
  }, mutate);

  const pruneDevice = Effect.fn("DirectPush.pruneDevice")(function* (rejected: Device) {
    const devices = yield* readDevices();
    const next = devices.filter(
      (device) =>
        device.deviceId !== rejected.deviceId ||
        device.pushToken !== rejected.pushToken ||
        device.bundleId !== rejected.bundleId ||
        device.apsEnvironment !== rejected.apsEnvironment ||
        device.updatedAt !== rejected.updatedAt,
    );
    if (next.length !== devices.length) yield* writeDevices(next);
  }, mutate);

  const deliver = Effect.fn("DirectPush.deliver")(function* (input: {
    readonly device: Device;
    readonly credentials: ApnsCredentials;
    readonly alert: ApnsAlert;
    readonly nowMs: number;
  }) {
    const { device, credentials, alert, nowMs } = input;
    const response = yield* Effect.tryPromise({
      try: (signal) => sendApns({ credentials, alert, nowMs, token: device.pushToken, signal }),
      catch: (cause) => new DirectPushFailure({ reason: "delivery_failed", cause }),
    });
    if (
      (response.status === 410 && response.reason === "Unregistered") ||
      (response.status === 400 && response.reason === "BadDeviceToken")
    ) {
      yield* pruneDevice(device);
    }
    return response;
  });

  const publish: DirectPush["Service"]["publish"] = Effect.fn("DirectPush.publish")(function* ({
    threadId,
    state,
  }) {
    if (state === null) {
      // Keep a finished phase so a later republish of the same finish does not alert again.
      if (
        observedPhases.get(threadId)?.phase !== "completed" &&
        observedPhases.get(threadId)?.phase !== "failed"
      ) {
        observedPhases.delete(threadId);
      }
      return;
    }
    const observed = observedPhases.get(threadId);
    const retry = observed?.phase === state.phase ? observed.pending : undefined;
    const previousPhase = retry === undefined ? (observed?.phase ?? null) : retry.previousPhase;
    const nowMs = yield* Clock.currentTimeMillis;
    const alert = decideDirectPushAlert({ previousPhase, state, startedAtMs, nowMs });
    if (alert === null) {
      observedPhases.set(threadId, { phase: state.phase });
      return;
    }

    // A retry reuses the transition and skips devices that already received it.
    const pending = retry ?? { previousPhase, settledDevices: new Set<string>() };
    observedPhases.set(threadId, { phase: state.phase, pending });
    const credentials = yield* readCredentials();
    if (credentials === null) return;
    const devices = (yield* readDevices()).filter((device) =>
      isMatchingDevice(device, credentials),
    );
    const results = yield* Effect.forEach(
      devices,
      (device) => {
        const key = JSON.stringify([device.deviceId, device.pushToken]);
        if (pending.settledDevices.has(key)) return Effect.void.pipe(Effect.result);
        return deliver({
          device,
          credentials,
          nowMs,
          alert: {
            ...alert,
            environmentId: state.environmentId,
            threadId,
            deepLink: state.deepLink,
          },
        }).pipe(
          Effect.flatMap((response) => {
            if (response.status >= 200 && response.status < 300) return Effect.void;
            return Effect.logWarning("APNs rejected a direct push alert", {
              threadId,
              status: response.status,
              reason: response.reason,
              apnsId: response.apnsId,
            }).pipe(
              Effect.andThen(
                response.status === 429 || response.status >= 500
                  ? Effect.fail(new DirectPushFailure({ reason: "delivery_failed" }))
                  : Effect.void,
              ),
            );
          }),
          Effect.tap(() => Effect.sync(() => pending.settledDevices.add(key))),
          Effect.result,
        );
      },
      { concurrency: 4 },
    );
    const failed = results.find(Result.isFailure);
    if (failed !== undefined) return yield* failed.failure;
    observedPhases.set(threadId, { phase: state.phase });
  });

  const configure = Effect.fn("DirectPush.configure")(function* ({
    keyFile,
    ...config
  }: Parameters<DirectPush["Service"]["configure"]>[0]) {
    const privateKeyPem = yield* fs
      .readFileString(keyFile)
      .pipe(Effect.mapError((cause) => new DirectPushFailure({ reason: "invalid_key", cause })));
    yield* Effect.try({
      try: () => parseApnsPrivateKey(privateKeyPem),
      catch: () => new DirectPushFailure({ reason: "invalid_key" }),
    });
    const json = yield* encodeCredentials({ ...config, privateKeyPem }).pipe(
      Effect.mapError(() => new DirectPushFailure({ reason: "write_configuration" })),
    );
    yield* mutate(
      secrets
        .set(credentialsSecret, new TextEncoder().encode(json))
        .pipe(
          Effect.mapError(
            (cause) => new DirectPushFailure({ reason: "write_configuration", cause }),
          ),
        ),
    );
  });

  const clear = Effect.fn("DirectPush.clear")(function* (all: boolean) {
    if (all) {
      yield* secrets
        .remove(credentialsSecret)
        .pipe(
          Effect.mapError(
            (cause) => new DirectPushFailure({ reason: "write_configuration", cause }),
          ),
        );
    }
    yield* secrets
      .remove(devicesSecret)
      .pipe(Effect.mapError((cause) => new DirectPushFailure({ reason: "write_devices", cause })));
  }, mutate);

  const status = Effect.fn("DirectPush.status")(function* () {
    const credentials = yield* readCredentials();
    return {
      configuration:
        credentials === null
          ? null
          : {
              keyId: credentials.keyId,
              teamId: credentials.teamId,
              topic: credentials.topic,
              environment: credentials.environment,
            },
      devices: (yield* readDevices()).map(({ pushToken, ...device }) => ({
        ...device,
        tokenSuffix: pushToken.slice(-8),
      })),
    };
  });

  const sendTest = Effect.fn("DirectPush.sendTest")(function* () {
    const credentials = yield* readCredentials();
    if (credentials === null) return yield* new DirectPushFailure({ reason: "not_configured" });
    const environmentId = yield* identity.getEnvironmentId;
    const nowMs = yield* Clock.currentTimeMillis;
    const alert = {
      title: "T3 Code",
      body: "Direct push is working.",
      environmentId,
      threadId: null,
      deepLink: "/",
    };
    return yield* Effect.forEach(
      yield* readDevices(),
      (device) => {
        const skipped = (reason: string): Omit<Delivery, "deviceId" | "label"> => ({
          status: null,
          reason,
          apnsId: null,
        });
        const send = isMatchingDevice(device, credentials)
          ? deliver({ device, credentials, alert, nowMs }).pipe(
              Effect.catchTags({
                DirectPushFailure: (error) =>
                  Effect.succeed(
                    skipped(
                      error.reason === "delivery_failed"
                        ? `RequestFailed: ${error.message}`
                        : "StoreUpdateFailed",
                    ),
                  ),
              }),
            )
          : Effect.succeed(skipped("DeviceConfigurationMismatch"));
        return send.pipe(
          Effect.map((response: ApnsResponse | Omit<Delivery, "deviceId" | "label">): Delivery => ({
            ...response,
            deviceId: device.deviceId,
            label: device.label,
          })),
        );
      },
      { concurrency: 4 },
    );
  });

  return DirectPush.of({
    isConfigured,
    publish,
    registerDevice,
    unregisterDevice,
    configure,
    clear,
    status: status(),
    sendTest: sendTest(),
  });
});

export const layerWithSender = (send: SendApns) => Layer.effect(DirectPush, make(send));

export const layer = Layer.effect(
  DirectPush,
  Effect.suspend(() => make(makeApnsHttp2Client())),
);
