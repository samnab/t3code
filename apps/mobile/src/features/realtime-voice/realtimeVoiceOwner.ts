import {
  createRealtimeVoiceController,
  type VoiceOwner,
} from "@t3tools/client-runtime/realtime-voice";

import type { RealtimeVoiceAudio } from "../../native/realtimeVoiceAudio";
import type { MicrophoneArbiter } from "./microphoneArbiter";
import { createRevocableTransport, type MobileVoiceTransportFactory } from "./nativeVoiceTransport";

type ControllerDeps = Parameters<typeof createRealtimeVoiceController>[0];

export const VOICE_UNAVAILABLE = "Voice conversations are not available on this device yet.";
export const VOICE_BLOCKED_BY_DICTATION = "Finish dictation before starting a voice conversation.";

/**
 * The app's single realtime voice owner on mobile. It drives the shared privacy controller and
 * adds what mobile needs around it: the native gated transport seam, terminal native revocation,
 * and the microphone claim against dictation. Both the native audio owner and a transport
 * must exist; unsupported platforms reject start.
 */
export function createMobileRealtimeVoiceOwner(
  deps: Omit<ControllerDeps, "createTransport"> & {
    readonly audio: RealtimeVoiceAudio | null;
    readonly transport: MobileVoiceTransportFactory | null;
    readonly arbiter: MicrophoneArbiter;
  },
) {
  const { audio, transport, arbiter } = deps;
  let releasing = false;
  const controller = createRealtimeVoiceController({
    ...deps,
    createTransport: (events) => {
      if (audio === null || transport === null) throw new Error(VOICE_UNAVAILABLE);
      const nativeTransport = createRevocableTransport(
        audio,
        transport,
        deps.createOperationId(),
        events,
      );
      return {
        ...nativeTransport,
        close: () => {
          const release = nativeTransport.close();
          if (!release) return;
          releasing = true;
          const settled = () => {
            releasing = false;
            publish();
          };
          void release.then(settled, settled);
        },
      };
    },
  });
  let snapshot = controller.getSnapshot();
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  // The shared controller closes transport synchronously. Keep the ending state
  // and microphone claim until the native session also finishes releasing audio.
  const publish = () => {
    const next = controller.getSnapshot();
    if (releasing && (next.mode === "off" || next.mode === "paused")) return;
    if (next.mode === "off") arbiter.release("realtime-voice");
    if (snapshot === next) return;
    snapshot = next;
    for (const listener of listeners) listener();
  };
  controller.subscribe(publish);
  let startRequest = 0;
  return {
    available: audio !== null && transport !== null,
    /** Only for an explicit user action. Nothing restarts a call on its own. */
    start: async (owner: VoiceOwner) => {
      const request = ++startRequest;
      if (audio === null || transport === null) throw new Error(VOICE_UNAVAILABLE);
      if (snapshot.mode === "ending") {
        await new Promise<void>((resolve) => {
          const unsubscribe = subscribe(() => {
            if (snapshot.mode !== "off") return;
            unsubscribe();
            resolve();
          });
        });
      }
      if (request !== startRequest) return;
      if (snapshot.mode !== "off") return;
      if (!arbiter.acquire("realtime-voice")) throw new Error(VOICE_BLOCKED_BY_DICTATION);
      try {
        await controller.start(owner);
      } finally {
        // The controller declines some starts without publishing, such as a replacement gate.
        publish();
      }
    },
    end: (reason: string | null = null) => {
      startRequest += 1;
      controller.end(reason);
    },
    pause: controller.pause,
    resume: async (owner: VoiceOwner) => {
      if (snapshot.mode === "paused") await controller.resume(owner);
    },
    setMicMuted: controller.setMicMuted,
    getSnapshot: () => snapshot,
    subscribe,
  };
}

export type MobileRealtimeVoiceOwner = ReturnType<typeof createMobileRealtimeVoiceOwner>;
