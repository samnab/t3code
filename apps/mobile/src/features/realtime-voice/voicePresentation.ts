import type { VoiceSnapshot } from "@t3tools/client-runtime/realtime-voice";
import { msg } from "gt-react-native";
import { m, type MessageResolver } from "../../i18n/messages";

export function voiceStartReason(
  input: {
    readonly ownerError: string | null;
    readonly available: boolean;
    readonly permissionDenied: boolean;
    readonly mode: VoiceSnapshot["mode"];
    readonly replacementBlocked: boolean;
  },
  resolve: MessageResolver = m,
): string | null {
  if (input.ownerError) return input.ownerError;
  if (!input.available)
    return resolve(msg("Voice conversations require iOS and the native gated WebRTC transport."));
  if (input.permissionDenied)
    return resolve(msg("Microphone permission denied. Allow microphone access in Settings."));
  if (input.replacementBlocked)
    return resolve(
      msg("The host has not confirmed the previous call ended. New calls are blocked."),
    );
  if (input.mode !== "off")
    return resolve(
      msg("A voice conversation is already active. Use its controls to return or stop it."),
    );
  return null;
}

export function showVoiceReturn(
  owner: { readonly environmentId: string; readonly threadId: string } | null,
  route: unknown,
): boolean {
  if (owner === null) return false;
  return (
    typeof route !== "object" ||
    route === null ||
    !("environmentId" in route) ||
    !("threadId" in route) ||
    owner.environmentId !== route.environmentId ||
    owner.threadId !== route.threadId
  );
}

export function voiceStatus(snapshot: VoiceSnapshot, resolve: MessageResolver = m): string {
  switch (snapshot.mode) {
    case "connecting":
      return resolve(msg("Connecting · microphone not sending"));
    case "transmitting":
      return snapshot.micMuted
        ? resolve(msg("Muted · not sending"))
        : resolve(msg("Sending microphone audio to Codex"));
    case "pausing":
      return resolve(msg("Pausing · microphone off"));
    case "paused":
      return resolve(msg("Paused · not sending"));
    case "ending":
      return resolve(msg("Ending · microphone off"));
    case "off":
      return snapshot.replacementBlocked
        ? resolve(msg("Voice blocked · microphone off"))
        : snapshot.reason
          ? resolve(msg("Voice ended · microphone off"))
          : resolve(msg("Voice conversation"));
  }
}
