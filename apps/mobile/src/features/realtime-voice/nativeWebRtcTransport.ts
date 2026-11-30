import { requestRecordingPermissionsAsync } from "expo-audio";
import { msg } from "gt-react-native";
import type { MediaStream, RTCPeerConnection } from "react-native-webrtc";
import { m } from "../../i18n/messages";

import { createNativeMicGate } from "./nativeMicGate";
import { describeRevocation, type MobileVoiceTransportFactory } from "./nativeVoiceTransport";

/** Uses only the custom iOS audio device; an unadopted device fails before attaching input. */
export const createNativeWebRtcTransport: MobileVoiceTransportFactory = (audio, owner, events) => {
  let peer: RTCPeerConnection | null = null;
  let stream: MediaStream | null = null;
  let closed = false;
  let enabled = false;
  let cancelIce: (() => void) | null = null;
  let lease: ReturnType<typeof setInterval> | null = null;
  const gate = createNativeMicGate(audio, owner);
  const requirePeer = () => {
    if (!peer || closed) throw new Error(m(msg("Voice connection is closed.")));
    return peer;
  };
  let capture: Promise<void> | null = null;
  let cleanup: Promise<void> | null = null;
  const releaseResources = () => {
    peer?.close();
    peer = null;
    stream?.getTracks().forEach((track) => track.stop());
    stream?.release();
    stream = null;
  };
  const close = () => {
    if (cleanup !== null) return cleanup;
    closed = true;
    gate.close();
    if (lease !== null) clearInterval(lease);
    cancelIce?.();
    releaseResources();
    // getUserMedia and native prepare cannot be aborted. End only after their late result
    // is disposed, then keep the reservation until native AVAudioSession release completes.
    cleanup = (async () => {
      try {
        await capture;
      } catch {
        /* Startup failure still requires native cleanup. */
      }
      releaseResources();
      await audio.end(owner);
    })();
    return cleanup;
  };
  const acquireMicrophone = async () => {
    const startup = audio.beginStartup();
    const permission = await requestRecordingPermissionsAsync();
    if (!permission.granted) {
      throw new Error(
        m(msg("Microphone permission denied. Allow microphone access in Settings to start voice.")),
      );
    }
    if (closed) return;
    events.prepared(await audio.prepare(owner, startup));
    if (closed) return;
    // Import only on an explicit start, after the native owner has armed capture.
    const rtc = await import("react-native-webrtc");
    if (closed) return;
    peer = new rtc.RTCPeerConnection({});
    if (!audio.snapshot().adopted)
      throw new Error(m(msg("Native gated WebRTC audio is unavailable.")));
    peer.addEventListener("connectionstatechange", () => {
      if (closed) return;
      if (peer?.connectionState === "connected") {
        try {
          events.connected();
        } catch (error) {
          gate.close();
          events.failed(error instanceof Error ? error.message : String(error));
        }
      }
      if (peer?.connectionState === "failed" || peer?.connectionState === "disconnected") {
        gate.close();
        events.failed(
          m(msg("Microphone off. Voice connection was lost. Start a new call when ready.")),
        );
      }
    });
    const captured = await rtc.mediaDevices.getUserMedia({ audio: true, video: false });
    stream = captured;
    if (closed) return;
    captured.getAudioTracks().forEach((track) => requirePeer().addTrack(track, captured));
    requirePeer().createDataChannel("oai-events");
  };
  return {
    acquireMicrophone: () => {
      capture = acquireMicrophone().catch((error: unknown) => {
        if (
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          error.code === "ERR_REALTIME_VOICE_BACKGROUNDGRACEEXPIRED"
        ) {
          throw new Error(describeRevocation("backgroundGraceExpired"), { cause: error });
        }
        throw error;
      });
      return capture;
    },
    createOffer: async () => {
      // The library's createOffer return type is unvalidated; validate its boundary here.
      const offer: unknown = await requirePeer().createOffer({ offerToReceiveAudio: true });
      if (
        typeof offer !== "object" ||
        offer === null ||
        !("sdp" in offer) ||
        typeof offer.sdp !== "string"
      ) {
        throw new Error(m(msg("WebRTC returned no voice offer.")));
      }
      return offer.sdp;
    },
    setLocalDescription: (sdp) => requirePeer().setLocalDescription({ type: "offer", sdp }),
    gatherIce: () => {
      const current = requirePeer();
      if (current.iceGatheringState === "complete") return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timeout);
          current.removeEventListener("icegatheringstatechange", changed);
          cancelIce = null;
        };
        const changed = () => {
          if (current.iceGatheringState !== "complete") return;
          cleanup();
          resolve();
        };
        const timeout = setTimeout(() => {
          cleanup();
          reject(new Error(m(msg("Voice connection timed out gathering network candidates."))));
        }, 15_000);
        cancelIce = () => {
          cleanup();
          reject(new Error(m(msg("Voice connection cancelled."))));
        };
        current.addEventListener("icegatheringstatechange", changed);
        changed();
      });
    },
    localSdp: () => {
      const sdp = requirePeer().localDescription?.sdp;
      if (!sdp) throw new Error(m(msg("WebRTC returned no local voice description.")));
      return sdp;
    },
    setRemoteDescription: (sdp) => requirePeer().setRemoteDescription({ type: "answer", sdp }),
    isConnected: () => !closed && peer?.connectionState === "connected",
    enableMicrophone: () => {
      if (enabled || closed) return;
      gate.enable();
      enabled = true;
      lease = setInterval(() => {
        if (!gate.renew()) {
          gate.close();
          events.failed(describeRevocation("leaseExpired"));
        }
      }, 2_000);
    },
    setMicMuted: gate.setMuted,
    close,
  };
};
