import { expect, it, vi } from "vite-plus/test";
import type { RealtimeVoiceAudio } from "../../native/realtimeVoiceAudio";
import { createNativeWebRtcTransport } from "./nativeWebRtcTransport";

const rtc = vi.hoisted(() => ({
  permission: true,
  adopted: true,
  track: { stop: vi.fn() },
  peerClose: vi.fn(),
  release: vi.fn(),
  addTrack: vi.fn(),
  getUserMedia: vi.fn(),
}));
vi.mock("expo-audio", () => ({
  requestRecordingPermissionsAsync: async () => ({ granted: rtc.permission }),
}));
vi.mock("react-native-webrtc", () => ({
  RTCPeerConnection: class {
    connectionState = "connected";
    iceGatheringState = "complete";
    localDescription = { sdp: "local-offer" };
    addEventListener() {}
    addTrack = rtc.addTrack;
    createDataChannel() {}
    createOffer = async () => ({ sdp: "offer" });
    setLocalDescription = async () => {};
    setRemoteDescription = async () => {};
    close = rtc.peerClose;
  },
  mediaDevices: { getUserMedia: rtc.getUserMedia },
}));

function setup(end: () => Promise<boolean> = async () => true) {
  rtc.permission = true;
  rtc.adopted = true;
  vi.clearAllMocks();
  rtc.getUserMedia.mockResolvedValue({
    getTracks: () => [rtc.track],
    getAudioTracks: () => [rtc.track],
    release: rtc.release,
  });
  let epoch = 0;
  const audio: RealtimeVoiceAudio = {
    beginStartup: () => 0,
    prepare: vi.fn(async () => 7),
    snapshot: () => ({
      installed: true,
      adopted: rtc.adopted,
      owned: true,
      generation: 7,
      armed: true,
      epoch,
    }),
    openGate: vi.fn(() => ++epoch),
    closeGate: vi.fn(() => true),
    renewLease: () => true,
    end: vi.fn(end),
    addRevokedListener: () => ({ remove: () => {} }),
  };
  const events = { connected: vi.fn(), failed: vi.fn(), prepared: vi.fn() };
  return { audio, events, transport: createNativeWebRtcTransport(audio, "native-owner", events) };
}

it("negotiates with gated input and keeps playback alive while muted", async () => {
  vi.useFakeTimers();
  using _cleanup = { [Symbol.dispose]: () => vi.useRealTimers() };
  const { audio, events, transport } = setup();
  await transport.acquireMicrophone();
  expect(events.prepared).toHaveBeenCalledWith(7);
  expect(rtc.addTrack).toHaveBeenCalledTimes(1);
  expect(audio.openGate).not.toHaveBeenCalled();
  expect(await transport.createOffer()).toBe("offer");
  await transport.setLocalDescription("offer");
  await transport.gatherIce();
  expect(transport.localSdp()).toBe("local-offer");
  await transport.setRemoteDescription("answer");
  transport.enableMicrophone();
  transport.enableMicrophone();
  expect(audio.openGate).toHaveBeenCalledTimes(1);
  transport.setMicMuted?.(true);
  expect(audio.closeGate).toHaveBeenCalledWith(1);
  expect(rtc.peerClose).not.toHaveBeenCalled();
  expect(rtc.track.stop).not.toHaveBeenCalled();
  transport.setMicMuted?.(false);
  expect(audio.openGate).toHaveBeenCalledTimes(2);
  await transport.close();
  expect(audio.end).toHaveBeenCalledWith("native-owner");
  expect(rtc.peerClose).toHaveBeenCalledTimes(1);
  expect(rtc.track.stop).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("never acquires input without permission or native device adoption", async () => {
  const { audio, transport } = setup();
  rtc.permission = false;
  await expect(transport.acquireMicrophone()).rejects.toThrow("permission denied");
  expect(audio.prepare).not.toHaveBeenCalled();
  rtc.permission = true;
  rtc.adopted = false;
  await expect(transport.acquireMicrophone()).rejects.toThrow("gated WebRTC audio is unavailable");
  expect(rtc.getUserMedia).not.toHaveBeenCalled();
  await transport.close();
});

it("confirms release when the bridge rejects after native ownership is gone", async () => {
  const end = Promise.withResolvers<boolean>();
  const { audio, transport } = setup(() => end.promise);
  await transport.acquireMicrophone();
  const cleanup = transport.close();
  vi.spyOn(audio, "snapshot").mockReturnValue({ ...audio.snapshot(), owned: false });
  end.reject(new Error("native reply lost"));
  await expect(cleanup).resolves.toBeUndefined();
});

it("finishes native teardown while capture is pending and disposes late tracks", async () => {
  const nativeRelease = Promise.withResolvers<boolean>();
  const endEntered = Promise.withResolvers<void>();
  const captureEntered = Promise.withResolvers<void>();
  const { audio, transport } = setup(() => {
    endEntered.resolve();
    return nativeRelease.promise;
  });
  const captured = {
    getTracks: () => [rtc.track],
    getAudioTracks: () => [rtc.track],
    release: rtc.release,
  };
  const lateCapture = Promise.withResolvers<typeof captured>();
  rtc.getUserMedia.mockImplementationOnce(() => {
    captureEntered.resolve();
    return lateCapture.promise;
  });
  const acquiring = transport.acquireMicrophone();
  await captureEntered.promise;
  const cleanup = transport.close();
  expect(transport.close()).toBe(cleanup);
  expect(audio.end).toHaveBeenCalledTimes(1);
  let finished = false;
  const completed = Promise.resolve(cleanup).then(() => {
    finished = true;
  });
  await endEntered.promise;
  expect(finished).toBe(false);
  nativeRelease.resolve(true);
  await completed;
  await acquiring;
  lateCapture.resolve(captured);
  await lateCapture.promise;
  expect(rtc.track.stop).toHaveBeenCalledTimes(1);
  expect(rtc.release).toHaveBeenCalledTimes(1);
  expect(rtc.addTrack).not.toHaveBeenCalled();
  expect(audio.end).toHaveBeenCalledTimes(1);
  expect(rtc.peerClose).toHaveBeenCalledTimes(1);
});
