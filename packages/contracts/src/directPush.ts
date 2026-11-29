import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";

export const DirectPushRegisterDeviceInput = Schema.Struct({
  deviceId: TrimmedNonEmptyString,
  pushToken: Schema.String.check(Schema.isNonEmpty()),
  apsEnvironment: Schema.Literals(["development", "production"]),
  bundleId: Schema.String.check(Schema.isNonEmpty()),
  label: Schema.String,
});
export type DirectPushRegisterDeviceInput = typeof DirectPushRegisterDeviceInput.Type;

export const DirectPushUnregisterDeviceInput = Schema.Struct({
  deviceId: TrimmedNonEmptyString,
});
export type DirectPushUnregisterDeviceInput = typeof DirectPushUnregisterDeviceInput.Type;

export const DirectPushDeviceResult = Schema.Struct({ configured: Schema.Boolean });
export type DirectPushDeviceResult = typeof DirectPushDeviceResult.Type;

export class DirectPushError extends Schema.TaggedError<DirectPushError>()("DirectPushError", {
  message: Schema.String,
}) {}
