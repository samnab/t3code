import {
  createRealtimeVoiceController,
  type VoiceOwner,
} from "@t3tools/client-runtime/realtime-voice";
import { msg } from "gt-react-native";
import { m } from "../../i18n/messages";

import type { RealtimeVoiceAudio } from "../../native/realtimeVoiceAudio";
import type { MicrophoneArbiter } from "./microphoneArbiter";
import {
  createRevocableTransport,
  releaseNativeVoiceAudio,
  type MobileVoiceTransportFactory,
} from "./nativeVoiceTransport";

type ControllerDeps = Parameters<typeof createRealtimeVoiceController>[0];
const STARTUP_TIMEOUT_MS = 45_000;

export const VOICE_UNAVAILABLE = "Voice conversations are not available on this device yet.";
export const VOICE_BLOCKED_BY_DICTATION = msg(
  "Finish dictation before starting a voice conversation.",
);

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
  let releaseFailure: { reason: string; retry: () => Promise<void> } | null = null;
  let cancelStartup: (() => void) | undefined;
  let startupTimedOut = false;
  const trackRelease = (release: Promise<void>, retry: () => Promise<void>) => {
    releasing = true;
    void release.then(
      () => {
        releaseFailure = null;
        releasing = false;
        publish();
      },
      (error: unknown) => {
        releaseFailure = {
          reason: m(
            msg("Could not confirm microphone release. New calls are blocked. {error}", {
              error: deps.describeError(error),
            }),
          ),
          retry,
        };
        releasing = false;
        publish();
      },
    );
  };
  const controller = createRealtimeVoiceController({
    ...deps,
    createTransport: (events) => {
      if (audio === null || transport === null) throw new Error(VOICE_UNAVAILABLE);
      const nativeOwner = deps.createOperationId();
      const nativeTransport = createRevocableTransport(audio, transport, nativeOwner, events);
      return {
        ...nativeTransport,
        close: () => {
          const release = nativeTransport.close();
          if (release) trackRelease(release, () => releaseNativeVoiceAudio(audio, nativeOwner));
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
    let next = controller.getSnapshot();
    if (next.mode === "connecting" && snapshot.mode !== "connecting") {
      startupTimedOut = false;
      cancelStartup = deps.scheduleExpiry(deps.now() + STARTUP_TIMEOUT_MS, () => {
        if (controller.getSnapshot().mode !== "connecting") return;
        startupTimedOut = true;
        controller.end(m(msg("Voice startup timed out. Microphone off.")));
      });
    } else if (next.mode !== "connecting") {
      cancelStartup?.();
      cancelStartup = undefined;
    }
    if (releasing && (next.mode === "off" || next.mode === "paused")) return;
    if (releaseFailure !== null) {
      next = {
        ...next,
        reason: [next.reason, releaseFailure.reason].filter(Boolean).join(" "),
        replacementBlocked: true,
      };
    } else if (!releasing && (next.mode === "off" || (startupTimedOut && next.mode === "ending"))) {
      arbiter.release("realtime-voice");
    }
    if (snapshot === next) return;
    snapshot = next;
    for (const listener of listeners) listener();
  };
  controller.subscribe(publish);
  let startRequest = 0;
  return {
    available: audio !== null && transport !== null,
    get canRetryRelease() {
      return releaseFailure !== null;
    },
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
      if (snapshot.mode !== "off" || snapshot.replacementBlocked) return;
      if (!arbiter.acquire("realtime-voice")) throw new Error(m(VOICE_BLOCKED_BY_DICTATION));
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
      if (reason === null && !releasing && releaseFailure !== null) {
        const { retry } = releaseFailure;
        trackRelease(retry(), retry);
      }
    },
    pause: controller.pause,
    resume: async (owner: VoiceOwner) => {
      if (snapshot.mode === "paused" && !snapshot.replacementBlocked)
        await controller.resume(owner);
    },
    setMicMuted: controller.setMicMuted,
    getSnapshot: () => snapshot,
    subscribe,
  };
}

export type MobileRealtimeVoiceOwner = ReturnType<typeof createMobileRealtimeVoiceOwner>;
