import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Command, Flag, GlobalFlag } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as DirectPush from "../push/DirectPush.ts";
import { projectLocationFlags, resolveCliAuthConfig, type CliAuthLocationFlags } from "./config.ts";

const quote = Schema.encodeSync(Schema.fromJsonString(Schema.String));

const runPushCommand = Effect.fn("cli.push.run")(function* <A, E, R>(
  flags: CliAuthLocationFlags,
  run: (push: DirectPush.DirectPush["Service"]) => Effect.Effect<A, E, R>,
) {
  const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel);
  return yield* Effect.gen(function* () {
    const push = yield* DirectPush.DirectPush;
    return yield* run(push);
  }).pipe(
    Effect.provide(
      DirectPush.layer.pipe(
        Layer.provide(Layer.merge(ServerSecretStore.layer, ServerEnvironment.layerIdentity)),
        Layer.provide(ServerConfig.layer(config)),
      ),
    ),
  );
});

const configure = Command.make("configure", {
  ...projectLocationFlags,
  keyFile: Flag.String("key-file").pipe(Flag.withDescription("Path to the APNs .p8 key.")),
  keyId: Flag.String("key-id"),
  teamId: Flag.String("team-id"),
  topic: Flag.String("topic").pipe(Flag.withDescription("iOS app bundle identifier.")),
  environment: Flag.Literals("environment", ["sandbox", "production"]),
}).pipe(
  Command.withDescription("Configure the APNs key for this environment."),
  Command.withHandler(({ baseDir, ...credentials }) =>
    runPushCommand({ baseDir }, (push) =>
      push.configure(credentials).pipe(Effect.andThen(Console.log("Direct push configured."))),
    ),
  ),
);

const status = Command.make("status", projectLocationFlags).pipe(
  Command.withDescription("Show direct push configuration and registered devices."),
  Command.withHandler((flags) =>
    runPushCommand(flags, (push) =>
      Effect.gen(function* () {
        const { configuration, devices } = yield* push.status;
        yield* Console.log(`Configured: ${configuration === null ? "no" : "yes"}`);
        if (configuration !== null) {
          yield* Console.log(`Key ID: ${configuration.keyId}`);
          yield* Console.log(`Topic: ${configuration.topic}`);
          yield* Console.log(`Environment: ${configuration.environment}`);
        }
        yield* Console.log(`Devices: ${devices.length}`);
        for (const { label, deviceId, updatedAt, tokenSuffix } of devices) {
          yield* Console.log(
            `  ${quote(label)} (${quote(deviceId)})  ${updatedAt}  token …${tokenSuffix}`,
          );
        }
      }),
    ),
  ),
);

const test = Command.make("test", projectLocationFlags).pipe(
  Command.withDescription("Send a test alert to registered devices."),
  Command.withHandler((flags) =>
    runPushCommand(flags, (push) =>
      Effect.gen(function* () {
        const results = yield* push.sendTest;
        if (results.length === 0) {
          yield* Console.log("No devices registered.");
        }
        for (const { label, deviceId, status, reason, apnsId } of results) {
          yield* Console.log(
            `${quote(label)} (${quote(deviceId)}): APNs status ${status ?? "unavailable"}${reason === null ? "" : ` ${reason}`}  apns-id ${apnsId ?? "unavailable"}`,
          );
        }
        if (results.some(({ status }) => status === null || status < 200 || status >= 300)) {
          return yield* new CliError.UserError({
            cause: "Some devices did not accept the test alert.",
            userMessage: "Some devices did not accept the test alert.",
          });
        }
      }),
    ),
  ),
);

const clear = Command.make("clear", {
  ...projectLocationFlags,
  all: Flag.Boolean("all").pipe(
    Flag.withDescription("Also remove the APNs key."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Remove all registered push devices."),
  Command.withHandler((flags) =>
    runPushCommand(flags, (push) =>
      push
        .clear(flags.all)
        .pipe(
          Effect.andThen(
            Console.log(flags.all ? "Push devices and APNs key cleared." : "Push devices cleared."),
          ),
        ),
    ),
  ),
);

export const pushCommand = Command.make("push").pipe(
  Command.withDescription("Manage direct APNs alerts for this T3 Code environment."),
  Command.withSubcommands([configure, status, test, clear]),
);
