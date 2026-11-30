import { requireOptionalNativeModule, type EventSubscription } from "expo";

import type {
  RealtimeVoiceAudio,
  RealtimeVoiceAudioRevoked,
  RealtimeVoiceAudioSnapshot,
} from "./realtimeVoiceAudio";

export type {
  RealtimeVoiceAudio,
  RealtimeVoiceAudioRevoked,
  RealtimeVoiceAudioSnapshot,
} from "./realtimeVoiceAudio";

interface NativeRealtimeVoiceAudio {
  beginStartup(): number;
  prepare(owner: string, startup: number): Promise<number>;
  openGate(owner: string, leaseSeconds: number): number;
  renewLease(epoch: number, leaseSeconds: number): boolean;
  closeGate(epoch: number): boolean;
  end(owner: string): Promise<boolean>;
  endAndWait(owner: string): Promise<boolean>;
  snapshot(): RealtimeVoiceAudioSnapshot;
  addListener(
    event: "onRevoked",
    listener: (event: RealtimeVoiceAudioRevoked) => void,
  ): EventSubscription;
}

const native = requireOptionalNativeModule<NativeRealtimeVoiceAudio>("T3RealtimeVoiceAudio");

export function getRealtimeVoiceAudio(): RealtimeVoiceAudio | null {
  if (
    !native ||
    typeof native.beginStartup !== "function" ||
    typeof native.endAndWait !== "function" ||
    !native.snapshot().installed
  )
    return null;
  return {
    beginStartup: () => native.beginStartup(),
    prepare: (owner, startup) => native.prepare(owner, startup),
    openGate: (owner, leaseSeconds) => native.openGate(owner, leaseSeconds),
    renewLease: (epoch, leaseSeconds) => native.renewLease(epoch, leaseSeconds),
    closeGate: (epoch) => native.closeGate(epoch),
    end: (owner) => native.endAndWait(owner),
    snapshot: () => native.snapshot(),
    addRevokedListener: (listener) => native.addListener("onRevoked", listener),
  };
}

export function realtimeVoiceOwnsAudio(): boolean {
  return native?.snapshot().owned ?? false;
}
