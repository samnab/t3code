import type { VoiceTransport } from "@t3tools/client-runtime/realtime-voice";
import { msg } from "gt-react-native";
import { m } from "../../i18n/messages";

import type { RealtimeVoiceAudio } from "../../native/realtimeVoiceAudio";

interface TransportEvents {
  connected(): void;
  failed(reason: string): void;
}

interface MobileVoiceTransport extends VoiceTransport {
  close(): void | Promise<void>;
}

/**
 * The single seam for the native WebRTC transport. The transport passes `nativeOwner` to
 * `audio.prepare` and reports the resolved generation through `prepared`; revocations for that
 * owner and generation end the session.
 */
export type MobileVoiceTransportFactory = (
  audio: RealtimeVoiceAudio,
  nativeOwner: string,
  events: TransportEvents & { prepared(generation: number): void },
) => MobileVoiceTransport;

export async function releaseNativeVoiceAudio(audio: RealtimeVoiceAudio, owner: string) {
  let confirmed: boolean;
  try {
    confirmed = await audio.end(owner);
  } catch (error) {
    if (audio.snapshot().owned) throw error;
    return;
  }
  if (!confirmed && audio.snapshot().owned) {
    throw new Error(m(msg("Native voice audio is still in use.")));
  }
}

export function describeRevocation(reason: string): string {
  switch (reason) {
    case "interruption":
      return m(
        msg(
          "Microphone off. A call or another app interrupted voice. Start a new call when ready.",
        ),
      );
    case "mediaServicesReset":
      return m(msg("Microphone off. iOS reset its audio services. Start a new call when ready."));
    case "audioFault":
      return m(msg("Microphone off. The audio device failed. Start a new call when ready."));
    case "leaseExpired":
      return m(msg("Microphone off. The native audio lease expired. Start a new call when ready."));
    case "backgroundGraceExpired":
      return m(
        msg(
          "Microphone off. Voice ended when background time expired. Start a new call when ready.",
        ),
      );
    default:
      return m(msg("Microphone off. The audio route changed. Start a new call when ready."));
  }
}

/**
 * Creates one transport whose native revocations are terminal for its session. Events for other
 * owners or older generations are ignored, and the subscription ends with the transport.
 */
export function createRevocableTransport(
  audio: RealtimeVoiceAudio,
  factory: MobileVoiceTransportFactory,
  nativeOwner: string,
  events: TransportEvents,
): MobileVoiceTransport {
  let generation: number | null = null;
  let open = true;
  const subscription = audio.addRevokedListener((event) => {
    // The owner token is unique to this transport, so a match before `prepared` is still ours.
    if (!open || event.owner !== nativeOwner) return;
    if (generation !== null && event.generation !== generation) return;
    open = false;
    subscription.remove();
    events.failed(describeRevocation(event.reason));
  });
  let transport: MobileVoiceTransport;
  try {
    transport = factory(audio, nativeOwner, {
      connected: () => events.connected(),
      failed: (reason) => events.failed(reason),
      prepared: (value) => {
        generation = value;
      },
    });
  } catch (error) {
    subscription.remove();
    throw error;
  }
  return {
    acquireMicrophone: () => transport.acquireMicrophone(),
    createOffer: () => transport.createOffer(),
    setLocalDescription: (offer) => transport.setLocalDescription(offer),
    gatherIce: () => transport.gatherIce(),
    localSdp: () => transport.localSdp(),
    setRemoteDescription: (sdp) => transport.setRemoteDescription(sdp),
    isConnected: () => open && transport.isConnected(),
    enableMicrophone: () => {
      if (open) transport.enableMicrophone();
    },
    ...(transport.setMicMuted
      ? {
          setMicMuted: (muted: boolean) => {
            if (open) transport.setMicMuted?.(muted);
          },
        }
      : {}),
    ...(transport.levels ? { levels: transport.levels } : {}),
    close: () => {
      open = false;
      subscription.remove();
      return transport.close();
    },
  };
}
